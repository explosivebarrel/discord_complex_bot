from __future__ import annotations

import contextlib
import json
import logging
import shutil
import subprocess
import wave
from pathlib import Path
from typing import Any

import numpy as np

logger = logging.getLogger(__name__)

PCM_RATE = 48000
WHISPER_RATE = 16000


class RecordingError(Exception):
    """User-facing recording failure."""


def audio_to_whisper_array(path: Path) -> np.ndarray:
    """Load audio file (WAV or Opus) as mono 16kHz float32 for Whisper."""
    if path.suffix.lower() == ".wav":
        return wav_to_whisper_array(path)
    # If WAV has been purged, decode directly from .opus via ffmpeg
    if not shutil.which("ffmpeg"):
        raise RecordingError("ffmpeg is required to decode opus audio")
    cmd = [
        "ffmpeg",
        "-nostdin",
        "-threads",
        "1",
        "-i",
        str(path),
        "-f",
        "f32le",
        "-ac",
        "1",
        "-ar",
        "16000",
        "-",
    ]
    try:
        res = subprocess.run(cmd, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=120)
    except subprocess.TimeoutExpired:
        logger.warning("ffmpeg timed out decoding %s", path)
        return np.zeros(0, dtype=np.float32)
    if res.returncode != 0 or not res.stdout:
        return np.zeros(0, dtype=np.float32)
    audio = np.frombuffer(res.stdout, dtype=np.float32).copy()
    audio = audio - float(np.mean(audio))
    peak = float(np.max(np.abs(audio)))
    if peak > 1e-4:
        audio = (audio / peak * 0.90).astype(np.float32)
    return audio


def read_wav_chunk(path: Path, frame_offset: int, frame_count: int) -> np.ndarray:
    """Read a bounded chunk directly from a WAV file without loading the whole file into RAM.

    Seeks to frame_offset via wave.setpos and reads frame_count frames, resampling
    to 16kHz float32 mono for Whisper. Peak memory is strictly bounded by the chunk buffer (< 1 MB).
    """
    if not path.is_file() or frame_count <= 0:
        return np.zeros(0, dtype=np.float32)
    with wave.open(str(path), "rb") as wf:
        n_frames = wf.getnframes()
        if frame_offset >= n_frames:
            return np.zeros(0, dtype=np.float32)
        wf.setpos(max(0, frame_offset))
        actual_count = min(frame_count, n_frames - frame_offset)
        raw = wf.readframes(actual_count)
        n_channels = wf.getnchannels()

    if not raw:
        return np.zeros(0, dtype=np.float32)

    samples = np.frombuffer(raw, dtype=np.int16).astype(np.float32) / 32768.0
    if n_channels == 2:
        samples = samples.reshape(-1, 2).mean(axis=1)

    target_len = int(len(samples) * WHISPER_RATE / PCM_RATE)
    if target_len == 0:
        return np.zeros(0, dtype=np.float32)
    x_new = np.linspace(0, len(samples) - 1, target_len)
    audio = np.interp(x_new, np.arange(len(samples)), samples).astype(np.float32)
    audio = audio - float(np.mean(audio))
    peak = float(np.max(np.abs(audio)))
    if peak > 1e-4:
        audio = (audio / peak * 0.90).astype(np.float32)
    return audio


def read_opus_chunk(path: Path, offset_s: float, duration_s: float) -> np.ndarray:
    """Stream-decode a bounded time slice from an Opus file using FFmpeg seeking."""
    if not path.is_file() or duration_s <= 0:
        return np.zeros(0, dtype=np.float32)
    if not shutil.which("ffmpeg"):
        raise RecordingError("ffmpeg is required to decode opus audio")
    cmd = [
        "ffmpeg",
        "-nostdin",
        "-threads",
        "1",
        "-ss",
        str(max(0.0, offset_s)),
        "-t",
        str(duration_s),
        "-i",
        str(path),
        "-f",
        "f32le",
        "-ac",
        "1",
        "-ar",
        "16000",
        "-",
    ]
    try:
        res = subprocess.run(cmd, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=120)
    except subprocess.TimeoutExpired:
        logger.warning("ffmpeg timed out decoding %s", path)
        return np.zeros(0, dtype=np.float32)
    if res.returncode != 0 or not res.stdout:
        return np.zeros(0, dtype=np.float32)
    audio = np.frombuffer(res.stdout, dtype=np.float32).copy()
    audio = audio - float(np.mean(audio))
    peak = float(np.max(np.abs(audio)))
    if peak > 1e-4:
        audio = (audio / peak * 0.90).astype(np.float32)
    return audio


def wav_to_whisper_array(path: Path) -> np.ndarray:
    """Load a per-speaker wav (48kHz mono or stereo s16le) as mono 16kHz float32."""
    with wave.open(str(path), "rb") as wf:
        n_channels = wf.getnchannels()
        raw = wf.readframes(wf.getnframes())
    samples = np.frombuffer(raw, dtype=np.int16).astype(np.float32) / 32768.0
    # Stereo -> mono if 2 channels; if already mono, samples is already 1D.
    if n_channels == 2:
        samples = samples.reshape(-1, 2).mean(axis=1)
    # Linear resampling 48k -> 16k (exactly 1/3).
    target_len = int(len(samples) * WHISPER_RATE / PCM_RATE)
    if target_len == 0:
        return np.zeros(0, dtype=np.float32)
    x_new = np.linspace(0, len(samples) - 1, target_len)
    audio = np.interp(x_new, np.arange(len(samples)), samples).astype(np.float32)
    # Remove DC offset (eliminates low-frequency electrical/mic rumble)
    audio = audio - float(np.mean(audio))
    # Peak normalization: boost quiet microphones into Whisper's ideal dynamic range
    peak = float(np.max(np.abs(audio)))
    if peak > 1e-4:
        audio = (audio / peak * 0.90).astype(np.float32)
    return audio


def transcribe_audio_with_vad(
    model: Any,
    audio: np.ndarray,
    target_lang: str = "",
    initial_prompt: str = "",
    word_timestamps: bool = True,
) -> list[tuple[float, float, str, list[dict]]]:
    """Transcribes an audio buffer using Whisper with multilingual VAD pause splitting."""
    if len(audio) < WHISPER_RATE // 4:
        return []

    def _transcribe_section(
        chunk: np.ndarray, lang: str | None = None
    ) -> list[tuple[float, float, str, list[dict]]]:
        chosen_lang = lang
        if not chosen_lang:
            det_l, prob, all_probs = model.detect_language(chunk)
            probs = dict(all_probs[:10])
            if det_l not in ("en", "ru", "uk"):
                if probs.get("en", 0) >= 0.03:
                    det_l = "en"
                elif probs.get("ru", 0) >= 0.03:
                    det_l = "ru"
            chosen_lang = det_l

        segs, _info = model.transcribe(
            chunk,
            language=chosen_lang,
            vad_filter=True,
            vad_parameters=dict(min_silence_duration_ms=300, speech_pad_ms=150),
            word_timestamps=word_timestamps,
            condition_on_previous_text=False,
            repetition_penalty=1.2,
            no_speech_threshold=0.55,
            initial_prompt=initial_prompt if initial_prompt else None,
        )

        out: list[tuple[float, float, str, list[dict]]] = []
        for seg in segs:
            if getattr(seg, "no_speech_prob", 0.0) > 0.55:
                continue
            if getattr(seg, "compression_ratio", 0.0) > 2.4:
                continue
            txt = seg.text.strip()
            if not txt:
                continue
            low = txt.lower()
            if any(
                h in low
                for h in (
                    "субтитр",
                    "dimatext",
                    "see you in the next video",
                    "thanks for watching",
                    "thank you for watching",
                    "subscribe to my channel",
                )
            ):
                continue
            dur = seg.end - seg.start
            words = [
                {
                    "w": w.word.strip(),
                    "start": round(w.start, 2),
                    "end": round(w.end, 2),
                }
                for w in (seg.words or [])
            ]
            out.append((round(seg.start, 2), round(dur, 2), txt, words))
        return out

    if target_lang:
        return _transcribe_section(audio, lang=target_lang)

    from faster_whisper.vad import VadOptions, get_speech_timestamps

    try:
        ts = get_speech_timestamps(audio, VadOptions(min_speech_duration_ms=400, min_silence_duration_ms=400))
    except Exception:
        ts = []

    if not ts or len(audio) < WHISPER_RATE * 5:
        return _transcribe_section(audio, lang=None)

    sections = []
    cur_start = ts[0]["start"]
    cur_end = ts[0]["end"]
    for b in ts[1:]:
        pause_s = (b["start"] - cur_end) / WHISPER_RATE
        if pause_s >= 0.30:
            sections.append((cur_start, cur_end))
            cur_start = b["start"]
            cur_end = b["end"]
        else:
            cur_end = b["end"]
    sections.append((cur_start, cur_end))

    if len(sections) <= 1:
        return _transcribe_section(audio, lang=None)

    out_segments = []
    pad = int(0.15 * WHISPER_RATE)
    for s_idx, e_idx in sections:
        s_pad = max(0, s_idx - pad)
        e_pad = min(len(audio), e_idx + pad)
        sec_chunk = audio[s_pad:e_pad]
        sec_res = _transcribe_section(sec_chunk, lang=None)
        offset_delta = s_pad / WHISPER_RATE
        for start_s, dur_s, text, words in sec_res:
            adj_words = [
                {
                    **w,
                    "start": round(offset_delta + w["start"], 2),
                    "end": round(offset_delta + w["end"], 2),
                }
                for w in words
            ]
            out_segments.append((round(offset_delta + start_s, 2), dur_s, text, adj_words))
    return out_segments


def format_transcript_txt(segments: list[dict[str, Any]], usernames: dict[int, str]) -> str:
    lines = []
    for seg in segments:
        name = seg.get("username") or usernames.get(seg["user_id"], f"user {seg['user_id']}")
        ts = int(seg["offset_s"])
        lines.append(f"[{ts // 3600:02d}:{ts // 60 % 60:02d}:{ts % 60:02d}] {name}: {seg['text']}")
    return "\n".join(lines)


def format_transcript_srt(segments: list[dict[str, Any]], usernames: dict[int, str]) -> str:
    def _stamp(seconds: float) -> str:
        ms = int(round(seconds * 1000))
        h, ms = divmod(ms, 3600000)
        m, ms = divmod(ms, 60000)
        s, ms = divmod(ms, 1000)
        return f"{h:02d}:{m:02d}:{s:02d},{ms:03d}"

    blocks = []
    for i, seg in enumerate(segments, 1):
        name = seg.get("username") or usernames.get(seg["user_id"], f"user {seg['user_id']}")
        start = _stamp(seg["offset_s"])
        end = _stamp(seg["offset_s"] + max(seg.get("duration_s", 0.0), 1.0))
        blocks.append(f"{i}\n{start} --> {end}\n{name}: {seg['text']}")
    return "\n\n".join(blocks) + "\n"


def detect_speech_language(audio: np.ndarray, model: Any, default: str = "ru") -> str:
    """VAD-guided speech language detection.

    Samples solid speech blocks across the audio timeline (avoiding silence/noise)
    and uses Whisper to detect the spoken language with high confidence.
    """
    if len(audio) < WHISPER_RATE:
        return default
    try:
        from faster_whisper.vad import VadOptions, get_speech_timestamps

        ts = get_speech_timestamps(audio, VadOptions(min_speech_duration_ms=500, min_silence_duration_ms=400))
        if not ts:
            return default
        solid = [b for b in ts if (b["end"] - b["start"]) >= WHISPER_RATE * 1.5]
        if not solid:
            solid = ts

        # Take up to 3 distributed samples across the timeline
        n_samples = min(3, len(solid))
        step = len(solid) // n_samples
        sampled_blocks = [solid[i * step] for i in range(n_samples)]

        composite_parts = []
        for b in sampled_blocks:
            c = audio[b["start"] : b["end"]]
            composite_parts.append(c[: min(len(c), int(3.5 * WHISPER_RATE))])

        sample = np.concatenate(composite_parts)
        lang, prob, _ = model.detect_language(sample)
        logger.info("VAD speech language profiling: detected '%s' (confidence %.2f)", lang, prob)
        if prob >= 0.40:
            return lang
    except Exception:
        logger.exception("VAD speech language detection failed; falling back to %r", default)
    return default


def _load_speaker_timelines(session_dir: Path) -> dict[str, list[list[float | int]]]:
    """Load per-speaker [offset_s, frame_offset, frame_count] intervals."""
    tl_path = session_dir / "timeline.json"
    if tl_path.is_file():
        try:
            data = json.loads(tl_path.read_text(encoding="utf-8"))
            if isinstance(data, dict):
                return {str(k): v for k, v in data.items() if isinstance(v, list) and v}
        except Exception:
            pass
    chunks_path = session_dir / "chunks.json"
    if chunks_path.is_file():
        try:
            chunks = json.loads(chunks_path.read_text(encoding="utf-8"))
            if isinstance(chunks, list):
                by_uid: dict[str, list[list[float | int]]] = {}
                for c in chunks:
                    if "frame_offset" in c and "frame_count" in c and "offset_start" in c:
                        uid = str(c["user_id"])
                        by_uid.setdefault(uid, []).append(
                            [float(c["offset_start"]), int(c["frame_offset"]), int(c["frame_count"])]
                        )
                return by_uid
        except Exception:
            pass
    return {}


def _encode_wav_with_timeline(
    wav_path: Path,
    out_opus: Path,
    intervals: list[list[float | int]],
    timeout: float,
) -> bool:
    """Stream PCM chunks from compact WAV into ffmpeg stdin, inserting silence gaps."""
    cmd = [
        "ffmpeg",
        "-y",
        "-f",
        "s16le",
        "-ar",
        str(PCM_RATE),
        "-ac",
        "1",
        "-i",
        "-",
        "-c:a",
        "libopus",
        "-b:a",
        "64k",
        str(out_opus),
    ]
    proc = subprocess.Popen(cmd, stdin=subprocess.PIPE, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    silence_1s = b"\x00" * (PCM_RATE * 2)
    try:
        assert proc.stdin is not None
        written_frames = 0
        with wave.open(str(wav_path), "rb") as wf:
            total_frames = wf.getnframes()
            for entry in intervals:
                offset_s = float(entry[0])
                f_off = int(entry[1])
                f_cnt = int(entry[2])
                if f_off >= total_frames or f_cnt <= 0:
                    continue
                f_cnt = min(f_cnt, total_frames - f_off)
                target_frame = max(0, int(round(offset_s * PCM_RATE)))
                if target_frame > written_frames:
                    rem_sil = target_frame - written_frames
                    while rem_sil > 0:
                        step = min(rem_sil, PCM_RATE)
                        proc.stdin.write(silence_1s if step == PCM_RATE else b"\x00" * (step * 2))
                        rem_sil -= step
                    written_frames = target_frame
                wf.setpos(f_off)
                rem = f_cnt
                while rem > 0:
                    step = min(rem, PCM_RATE)
                    data = wf.readframes(step)
                    if not data:
                        break
                    proc.stdin.write(data)
                    actual_f = len(data) // 2
                    written_frames += actual_f
                    rem -= step
        proc.stdin.close()
        rc = proc.wait(timeout=timeout)
        return rc == 0 and out_opus.is_file()
    except subprocess.TimeoutExpired:
        proc.kill()
        proc.wait()
        logger.error("FFmpeg timeline compression timed out after %ss for %s", timeout, wav_path.name)
        out_opus.unlink(missing_ok=True)
        return False
    except Exception:
        with contextlib.suppress(Exception):
            proc.kill()
            proc.wait()
        out_opus.unlink(missing_ok=True)
        raise


def compress_recording_audio(session_dir: Path, timeout: float = 300.0) -> dict[str, str]:
    """Compresses speaker WAV files to timeline-aligned Opus and creates a mixed call track.

    Uses ffmpeg when available. Returns a mapping of created opus files.
    """
    if not shutil.which("ffmpeg"):
        return {}
    results: dict[str, str] = {}
    try:
        wavs = sorted(p for p in session_dir.glob("*.wav") if p.is_file() and p.stat().st_size > 44)
        if not wavs:
            return {}

        timelines = _load_speaker_timelines(session_dir)
        speaker_opuses: list[Path] = []
        for w in wavs:
            out_opus = w.with_suffix(".opus")
            tl = timelines.get(w.stem)
            if tl:
                ok = _encode_wav_with_timeline(w, out_opus, tl, timeout=timeout)
                if ok:
                    results[w.stem] = out_opus.name
                    speaker_opuses.append(out_opus)
                continue

            cmd = ["ffmpeg", "-y", "-i", str(w), "-c:a", "libopus", "-b:a", "64k", str(out_opus)]
            try:
                res = subprocess.run(
                    cmd, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=timeout
                )
                if res.returncode == 0 and out_opus.is_file():
                    results[w.stem] = out_opus.name
                    speaker_opuses.append(out_opus)
            except subprocess.TimeoutExpired:
                logger.error("FFmpeg compression timed out after %ss for %s", timeout, w.name)
                out_opus.unlink(missing_ok=True)

        # Mix from timeline-aligned Opus tracks so every speaker aligns at t0=0
        mix_sources = speaker_opuses if len(speaker_opuses) == len(wavs) else wavs
        out_mix = session_dir / "mixed.opus"
        inputs: list[str] = []
        for src in mix_sources:
            inputs.extend(["-i", str(src)])

        if len(mix_sources) == 1:
            cmd = ["ffmpeg", "-y", "-i", str(mix_sources[0]), "-c:a", "libopus", "-b:a", "96k", str(out_mix)]
        else:
            filter_complex = f"amix=inputs={len(mix_sources)}:duration=longest:dropout_transition=2"
            cmd = [
                "ffmpeg",
                "-y",
                *inputs,
                "-filter_complex",
                filter_complex,
                "-c:a",
                "libopus",
                "-b:a",
                "96k",
                str(out_mix),
            ]

        try:
            res = subprocess.run(cmd, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=timeout)
            if res.returncode == 0 and out_mix.is_file():
                results["mixed"] = out_mix.name
                logger.info(
                    "Compressed call audio into %s (%d KB)", out_mix.name, out_mix.stat().st_size // 1024
                )
        except subprocess.TimeoutExpired:
            logger.error("FFmpeg mixing timed out after %ss for %s", timeout, session_dir)
            out_mix.unlink(missing_ok=True)
    except Exception:
        logger.exception("Failed to compress recording audio in %s", session_dir)
    return results


def mix_speaker_tracks(session_dir: Path, user_ids: list[int | str], timeout: float = 30.0) -> Path | None:
    """Mix audio from a custom subset of speakers, cached in session_dir."""
    if not shutil.which("ffmpeg") or not user_ids:
        return None
    valid_uids = [str(u) for u in user_ids if str(u).isdigit()]
    if not valid_uids:
        return None
    if len(valid_uids) == 1:
        uid = valid_uids[0]
        for candidate in (session_dir / f"{uid}.opus", session_dir / f"{uid}.wav"):
            if candidate.is_file() and candidate.stat().st_size > 44:
                return candidate
        return None

    # Sorted key for deterministic caching
    key = "_".join(sorted(valid_uids))
    target_opus = session_dir / f"mix_{key}.opus"
    if target_opus.is_file() and target_opus.stat().st_size > 100:
        return target_opus

    inputs: list[str] = []
    for uid in valid_uids:
        sp_opus = session_dir / f"{uid}.opus"
        sp_wav = session_dir / f"{uid}.wav"
        if sp_opus.is_file() and sp_opus.stat().st_size > 100:
            inputs.extend(["-i", str(sp_opus)])
        elif sp_wav.is_file() and sp_wav.stat().st_size > 44:
            inputs.extend(["-i", str(sp_wav)])

    if not inputs:
        return None
    count = len(inputs) // 2
    if count == 1:
        return Path(inputs[1])

    filter_complex = f"amix=inputs={count}:duration=longest:dropout_transition=2"
    cmd = [
        "ffmpeg",
        "-y",
        "-nostdin",
        *inputs,
        "-filter_complex",
        filter_complex,
        "-c:a",
        "libopus",
        "-b:a",
        "96k",
        str(target_opus),
    ]
    try:
        res = subprocess.run(cmd, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=timeout)
        if res.returncode == 0 and target_opus.is_file() and target_opus.stat().st_size > 100:
            return target_opus
    except Exception:
        logger.exception("Failed to mix speaker tracks %s", valid_uids)
        target_opus.unlink(missing_ok=True)
    return None


def read_raw_pcm_slice(path: Path, frame_offset: int, frame_count: int) -> np.ndarray:
    """Read a bounded PCM slice from a master wav that is still being written.

    The sink appends s16le mono frames right after the 44-byte RIFF header and
    only patches the header on close, so wave.open('rb') sees a stale frame
    count while the recording is live. Reading the raw data region by byte
    offset sidesteps that. Resamples to 16 kHz float32 for Whisper.
    """
    import numpy as np

    byte_offset = 44 + frame_offset * 2
    if not path.is_file() or frame_count <= 0:
        return np.zeros(0, dtype=np.float32)
    try:
        with open(path, "rb") as f:
            f.seek(byte_offset)
            raw = f.read(frame_count * 2)
    except OSError:
        return np.zeros(0, dtype=np.float32)
    if len(raw) < 2:
        return np.zeros(0, dtype=np.float32)
    usable = (len(raw) // 2) * 2
    samples = np.frombuffer(raw[:usable], dtype=np.int16).astype(np.float32) / 32768.0
    target_len = int(len(samples) * WHISPER_RATE / PCM_RATE)
    if target_len == 0:
        return np.zeros(0, dtype=np.float32)
    x_new = np.linspace(0, len(samples) - 1, target_len)
    audio = np.interp(x_new, np.arange(len(samples)), samples).astype(np.float32)
    audio = audio - float(np.mean(audio))
    peak = float(np.max(np.abs(audio)))
    if peak > 1e-4:
        audio = (audio / peak * 0.90).astype(np.float32)
    return audio


def probe_recording_duration(session_dir: Path) -> float:
    """Best-effort duration of a finished recording (seconds).

    Tries the transcript bundle (last segment end), then per-speaker wav
    frame counts, then ffprobe on the mixed opus. 0 when nothing works.
    """
    import json as _json

    try:
        bundle = session_dir / "transcript.json"
        if bundle.is_file():
            data = _json.loads(bundle.read_text(encoding="utf-8"))
            segments = data.get("segments", []) if isinstance(data, dict) else data
            ends = [s.get("offset_s", 0) + s.get("duration_s", 0) for s in segments]
            if ends:
                return float(max(ends))
    except Exception:
        pass

    try:
        total = 0.0
        for wav in session_dir.glob("*.wav"):
            if wav.stem == "mixed":
                continue
            with wave.open(str(wav), "rb") as wf:
                total = max(total, wf.getnframes() / float(wf.getframerate() or PCM_RATE))
        if total > 0:
            return total
    except Exception:
        pass

    try:
        import subprocess as _sub

        mixed = session_dir / "mixed.opus"
        if mixed.is_file() and shutil.which("ffprobe"):
            res = _sub.run(
                [
                    "ffprobe",
                    "-v",
                    "error",
                    "-show_entries",
                    "format=duration",
                    "-of",
                    "default=noprint_wrappers=1:nokey=1",
                    str(mixed),
                ],
                stdout=_sub.PIPE,
                stderr=_sub.DEVNULL,
                timeout=15,
            )
            if res.returncode == 0 and res.stdout.strip():
                return float(res.stdout.strip())
    except Exception:
        pass
    return 0.0


def normalize_recording_audio(path: Path, timeout: float = 300.0) -> bool:
    """Post-stop preprocessing in place: high-pass filter against rumble and
    EBU R128 loudness normalization to a consistent per-speaker target.
    ffmpeg is required; returns True when the file was rewritten."""

    if not shutil.which("ffmpeg") or not path.is_file() or path.stat().st_size <= 44:
        return False
    tmp = path.with_suffix(".norm.tmp.wav")
    cmd = [
        "ffmpeg",
        "-y",
        "-nostdin",
        "-i",
        str(path),
        "-af",
        "highpass=f=80,loudnorm=I=-16:TP=-1.5:LRA=11",
        "-ar",
        str(PCM_RATE),
        "-ac",
        "1",
        "-c:a",
        "pcm_s16le",
        str(tmp),
    ]
    try:
        res = subprocess.run(cmd, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=timeout)
        if res.returncode != 0 or not tmp.is_file() or tmp.stat().st_size <= 44:
            tmp.unlink(missing_ok=True)
            return False
        tmp.replace(path)
        return True
    except subprocess.TimeoutExpired:
        tmp.unlink(missing_ok=True)
        return False
    except Exception:
        logger.warning("Failed to normalize %s", path, exc_info=True)
        tmp.unlink(missing_ok=True)
        return False
