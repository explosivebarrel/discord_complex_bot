"""Voice-call recording with per-speaker transcription.

Discord gives every speaker their own opus stream (SSRC), so no ML
diarization is needed: the sink writes one wav per user, faster-whisper
transcribes each stream separately, and every transcript line is
attributed to the exact Discord user.

Exclusive mode by design — one voice connection per guild belongs to
Lavalink while music plays, so recording and playback never coexist:
starting a recording refuses while a track is playing, and
MusicService.connect refuses while a recording is live.
"""

from __future__ import annotations

import asyncio
import contextlib
import json
import logging
import shutil
import time
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

import numpy as np

try:
    import discord
    from discord.ext import voice_recv
except ImportError:  # pragma: no cover - allows unit tests without discord
    discord = None  # type: ignore[assignment]
    voice_recv = None  # type: ignore[assignment]

from app.core.config import Config
from app.core.db.database import Database
from app.core.services.recorder_sink import (
    SpeakerSink,
    _dave_decrypt_frame,
    _process_packet_dave,
)
from app.core.services.recorder_utils import (
    PCM_RATE,
    WHISPER_RATE,
    RecordingError,
    audio_to_whisper_array,
    compress_recording_audio,
    detect_speech_language,
    format_transcript_srt,
    format_transcript_txt,
    wav_to_whisper_array,
)

__all__ = [
    "PCM_RATE",
    "WHISPER_RATE",
    "RecorderService",
    "RecordingError",
    "RecordingSession",
    "SpeakerSink",
    "_dave_decrypt_frame",
    "_process_packet_dave",
    "audio_to_whisper_array",
    "compress_recording_audio",
    "detect_speech_language",
    "format_transcript_srt",
    "format_transcript_txt",
    "wav_to_whisper_array",
]

logger = logging.getLogger(__name__)


@dataclass
class RecordingSession:
    recording_id: int
    guild_id: int
    channel_id: int
    started_by: int
    vc: object = None  # voice_recv.VoiceRecvClient at runtime
    sink: object = None  # SpeakerSink at runtime
    watch_task: asyncio.Task | None = None
    # Populated on stop, before the transcription runs.
    speaker_files: dict[int, Path] = field(default_factory=dict)
    usernames: dict[int, str] = field(default_factory=dict)
    first_offsets: dict[int, float] = field(default_factory=dict)
    prompt: str = ""
    language: str = ""
    chunks: list[dict[str, Any]] = field(default_factory=list)
    started_at: float = field(default_factory=time.monotonic)


class RecorderService:
    """Per-guild recording sessions; one live session per guild.

    Transcription runs through a single-worker FIFO queue: whisper on CPU
    is the heaviest thing this process does, and concurrent runs would
    starve the voice/websocket loops (and each other) on a small VPS.
    """

    def __init__(self, bot, db: Database, config: Config) -> None:
        self.bot = bot
        self.db = db
        self.config = config
        self.hub = None  # set from main.py, like music.hub
        self.sessions: dict[int, RecordingSession] = {}
        self._queue: asyncio.Queue[RecordingSession] = asyncio.Queue()
        self._worker_task: asyncio.Task | None = None
        # Dedicated recorder bot (only when RECORDER_BOT_TOKEN is set);
        # started lazily on the first recording and stays online after.
        self._client = None
        self._client_task: asyncio.Task | None = None
        self._model = None
        self._model_lock = asyncio.Lock()

    # --- status ---

    def is_recording(self, guild_id: int) -> bool:
        return guild_id in self.sessions

    def session(self, guild_id: int) -> RecordingSession | None:
        return self.sessions.get(guild_id)

    def exclusive(self) -> bool:
        """True when recordings share the main bot's voice connection and
        cannot run while music plays (no dedicated recorder token set)."""
        return not self.config.recorder_bot_token

    async def _ensure_client(self):
        """Lazily start the dedicated recorder bot; it stays online after.

        A second Discord user owns its own voice session, so recordings do
        not touch the main bot's Lavalink connection at all — music and
        recording run in parallel, and the main bot's playback never
        reaches the sink (bot users are skipped there anyway).
        """
        if self._client is not None:
            return self._client
        raw_token = self.config.recorder_bot_token or ""
        token = "".join(c for c in str(raw_token).strip().strip("\"'") if 32 < ord(c) < 127)
        if not token:
            raise RecordingError("RECORDER_BOT_TOKEN is not configured or contains invalid characters.")
        client = discord.Client(intents=discord.Intents.default())
        self._client = client
        task = asyncio.create_task(client.start(token), name="recorder-client")
        self._client_task = task

        def _dropped(t: asyncio.Task) -> None:
            if self._client is client:
                self._client = None
                self._client_task = None

        task.add_done_callback(_dropped)
        for _ in range(240):  # up to 2 minutes for the first login
            await asyncio.sleep(0.5)
            if client.is_ready():
                logger.info("Recorder bot ready as %s#%s", client.user.name, client.user.discriminator)
                return client
            if task.done():
                exc = task.exception()
                self._client = None
                self._client_task = None
                raise RecordingError(f"The recorder bot failed to start: {exc}")
        self._client = None
        self._client_task = None
        raise RecordingError("The recorder bot did not come online in time.")

    # --- lifecycle ---

    async def start(
        self,
        guild_id: int,
        channel_id: int,
        requester_id: int,
        title: str | None = None,
        prompt: str | None = None,
        language: str | None = None,
    ) -> dict:
        if self.is_recording(guild_id):
            raise RecordingError("A recording is already running in this server.")

        # Guard against recording when host storage is critically low
        min_free_mb = max(100, getattr(self.config, "recording_min_disk_mb", 2048))
        try:
            rec_root = Path(self.config.recordings_dir)
            rec_root.mkdir(parents=True, exist_ok=True)
            free_mb = shutil.disk_usage(rec_root).free // (1024 * 1024)
            if free_mb < min_free_mb:
                raise RecordingError(
                    f"Insufficient disk space to start recording: {free_mb} MB available "
                    f"(minimum {min_free_mb} MB required)."
                )
        except RecordingError:
            raise
        except Exception:
            logger.exception("Failed to check disk usage before recording start")

        # voice receive decodes opus locally (the music path leaves it to
        # Lavalink), so the shared libopus must be loaded once per process.
        # discord.py 2.7's load_opus demands an explicit library name.
        try:
            import ctypes.util

            lib = ctypes.util.find_library("opus")
            if lib is None:
                raise RecordingError(
                    "libopus is not installed in the container — recordings cannot decode audio."
                )
            discord.opus.load_opus(lib)
        except RecordingError:
            raise
        except Exception:
            logger.exception("Failed to load libopus — recording will not capture audio")

        if self.exclusive():
            # One voice connection for everything: refuse while music
            # plays, evict an idle player connection.
            music = getattr(self.bot, "music", None)
            player = music.get_player(guild_id) if music is not None else None
            if player is not None and player.playing:
                raise RecordingError("Stop playback first — recording and music cannot run together.")
            if player is not None:
                await music.disconnect(guild_id)
            client = self.bot
        else:
            client = await self._ensure_client()

        guild = client.get_guild(guild_id)
        if guild is None:
            if self.exclusive():
                raise RecordingError("Bot is not on this server.")
            raise RecordingError("The recorder bot is not on this server — invite it first.")
        channel = guild.get_channel(channel_id)
        if channel is None or not isinstance(channel, (discord.VoiceChannel, discord.StageChannel)):
            raise RecordingError("Voice channel not found.")

        prompt_val = (prompt or "").strip()
        lang_val = (language or "").strip()
        row = await self.db.add_voice_recording(
            guild_id,
            channel.id,
            requester_id,
            title or channel.name,
            prompt=prompt_val,
            language=lang_val,
        )
        session_dir = Path(self.config.recordings_dir) / str(guild_id) / str(row["id"])
        session_dir.mkdir(parents=True, exist_ok=True)

        sink = SpeakerSink(session_dir, dump_dave=self.config.record_debug, record_bots=True)
        try:
            vc = await channel.connect(cls=voice_recv.VoiceRecvClient, self_deaf=False)
        except discord.ClientException as exc:
            await self.db.update_recording_status(row["id"], "failed", error=str(exc)[:500])
            raise RecordingError(f"Failed to connect: {exc}") from exc
        vc.listen(sink)
        state = getattr(vc, "_connection", None)
        logger.info(
            "Recording #%s voice recv: dave_protocol_version=%s session_ready=%s",
            row["id"],
            getattr(state, "dave_protocol_version", 0),
            bool(getattr(getattr(state, "dave_session", None), "ready", False)),
        )

        session = RecordingSession(
            recording_id=row["id"],
            guild_id=guild_id,
            channel_id=channel.id,
            started_by=requester_id,
            vc=vc,
            sink=sink,
            prompt=prompt_val,
            language=lang_val,
        )
        self.sessions[guild_id] = session
        session.watch_task = asyncio.create_task(self._watch(session), name=f"recording-watch-{guild_id}")
        await self.db.audit(
            "record.start",
            guild_id=guild_id,
            actor_id=requester_id,
            details={"channel_id": channel.id, "recording_id": row["id"]},
        )
        await self.notify(guild_id, "Recording started", f"{channel.name} — the call is being recorded.")
        logger.info("Recording #%s started in guild %s / %s", row["id"], guild_id, channel.name)
        return row

    async def stop(self, guild_id: int, requester_id: int | None = None) -> dict:
        session = self.sessions.get(guild_id)
        if session is None:
            raise RecordingError("No recording is running in this server.")
        self.sessions.pop(guild_id, None)
        if session.watch_task is not None:
            session.watch_task.cancel()
        vc, sink = session.vc, session.sink
        session.vc = None
        try:
            await vc.disconnect()
        except Exception:
            logger.exception("Recording voice client disconnect failed")
        sink.cleanup()  # closes the wav files
        session.speaker_files = {
            uid: Path(self.config.recordings_dir) / str(guild_id) / str(session.recording_id) / f"{uid}.wav"
            for uid in sink._users
        }
        session.usernames = dict(sink._users)
        session.first_offsets = dict(sink._first_offset)
        session.chunks = list(getattr(sink, "_chunks_meta", []))

        total_bytes = sum(p.stat().st_size for p in session.speaker_files.values() if p.exists())
        if total_bytes <= 44:  # a bare wav header = nothing was captured
            await self.db.update_recording_status(
                session.recording_id,
                "failed",
                error="No speech was captured (nobody talked or the voice stream was silent).",
            )
            await self.notify(guild_id, "Recording failed", "No speech was captured.")
            return await self.db.get_recording(session.recording_id, guild_id)

        await self.db.update_recording_status(session.recording_id, "queued")
        await self.db.audit(
            "record.stop",
            guild_id=guild_id,
            actor_id=requester_id,
            details={"recording_id": session.recording_id},
        )
        await self.notify(
            guild_id, "Recording stopped", f"Queued for transcription (position {self._queue.qsize() + 1})."
        )
        self._enqueue(session)
        return await self.db.get_recording(session.recording_id, guild_id)

    async def retranscribe(
        self,
        recording_id: int,
        guild_id: int,
        prompt: str | None = None,
        language: str | None = None,
    ) -> dict[str, Any]:
        if not await self.db.claim_recording_for_transcription(recording_id, guild_id):
            raise RecordingError("Recording is currently active or being transcribed.")
        row = await self.db.get_recording(recording_id, guild_id)
        if row is None:
            raise RecordingError("Recording not found.")

        session_dir = Path(self.config.recordings_dir) / str(guild_id) / str(recording_id)
        if not session_dir.exists():
            raise RecordingError("Recording audio files not found on disk.")

        if prompt is not None or language is not None:
            await self.db.update_recording_metadata(
                recording_id,
                guild_id,
                prompt=prompt if prompt is not None else row.get("prompt", ""),
                language=language if language is not None else row.get("language", ""),
            )
            row = await self.db.get_recording(recording_id, guild_id)

        speaker_files = {}
        # Look for .wav files first, then fall back to .opus
        for audio_file in sorted(session_dir.glob("*.wav")) + sorted(session_dir.glob("*.opus")):
            try:
                if audio_file.stem == "mixed":
                    continue
                uid = int(audio_file.stem)
                if uid not in speaker_files:
                    speaker_files[uid] = audio_file
            except ValueError:
                pass

        if not speaker_files:
            raise RecordingError("No speaker audio files found on disk.")

        session = RecordingSession(
            recording_id=recording_id,
            guild_id=guild_id,
            channel_id=row["channel_id"],
            started_by=row["started_by"],
            speaker_files=speaker_files,
            usernames={uid: f"user {uid}" for uid in speaker_files},
            prompt=row.get("prompt", "") or "",
            language=row.get("language", "") or "",
        )

        self._enqueue(session)
        return await self.db.get_recording(recording_id, guild_id)

    async def _watch(self, session: RecordingSession) -> None:
        """Auto-stop when the voice client dies (kick, channel delete, crash).

        Also catches a dead audio reader: voice_recv stops the reader thread
        on a packet-processing error (e.g. missing libopus) while the voice
        connection itself stays alive — without this the session would run
        on capturing nothing.
        """
        while True:
            await asyncio.sleep(30)
            vc = session.vc
            reader_error = getattr(getattr(vc, "_reader", None), "error", None)
            if reader_error is not None:
                logger.error("Recording #%s reader crashed: %s", session.recording_id, reader_error)
                try:
                    await self.stop(session.guild_id)
                except RecordingError:
                    pass
                return
            # Periodic DAVE health: the session becomes ready seconds after
            # connect (MLS commit processed); if it never flips, frames stay
            # ciphertext and the transcript is noise.
            state = getattr(vc, "_connection", None)
            dave_session = getattr(state, "dave_session", None)
            try:
                if dave_session is None:
                    logger.info(
                        "Recording #%s DAVE: session is None (protocol version %s)",
                        session.recording_id,
                        getattr(state, "dave_protocol_version", "?"),
                    )
                else:
                    line = (
                        f"Recording #{session.recording_id} DAVE: ready={dave_session.ready} "
                        f"epoch={dave_session.epoch} status={dave_session.status}"
                    )
                    try:
                        stats = dave_session.get_decryption_stats(state.user.id)
                        line += (
                            f" decrypted={getattr(stats, 'successes', '?')}"
                            f" failed={getattr(stats, 'failures', '?')}"
                            f" passthrough={getattr(stats, 'passthroughs', '?')}"
                        )
                    except Exception:
                        pass
                    logger.info(line)
            except Exception:
                logger.exception("Recording #%s DAVE health check failed", session.recording_id)
            if vc is None or not vc.is_connected():
                logger.warning("Recording #%s lost its voice client; auto-stopping", session.recording_id)
                try:
                    await self.stop(session.guild_id)
                except RecordingError:
                    pass
                return

            max_seconds = max(1, getattr(self.config, "recording_max_hours", 6)) * 3600
            if time.monotonic() - getattr(session, "started_at", time.monotonic()) > max_seconds:
                logger.warning(
                    "Recording #%s reached maximum duration limit (%s h); auto-stopping",
                    session.recording_id,
                    getattr(self.config, "recording_max_hours", 6),
                )
                try:
                    await self.stop(session.guild_id)
                except RecordingError:
                    pass
                await self.notify(
                    session.guild_id,
                    "Recording auto-stopped",
                    f"Reached maximum allowed duration ({getattr(self.config, 'recording_max_hours', 6)}h).",
                )
                return

            # Disk space safety guard: auto-stop if free storage drops below threshold
            min_free_mb = max(100, getattr(self.config, "recording_min_disk_mb", 2048))
            try:
                rec_dir = Path(self.config.recordings_dir)
                free_mb = shutil.disk_usage(rec_dir).free // (1024 * 1024)
                if free_mb < min_free_mb:
                    logger.warning(
                        "Recording #%s: free disk space critically low (%d MB < %d MB); auto-stopping",
                        session.recording_id,
                        free_mb,
                        min_free_mb,
                    )
                    try:
                        await self.stop(session.guild_id)
                    except RecordingError:
                        pass
                    await self.notify(
                        session.guild_id,
                        "Recording auto-stopped",
                        f"Critically low disk space ({free_mb} MB). Recording stopped to protect storage.",
                    )
                    return
            except Exception:
                logger.exception("Failed to check disk usage for recording #%s", session.recording_id)

    async def purge_stale_wavs(self) -> int:
        """Purge raw .wav files older than wav_retention_days where .opus exists.

        Saves ~95% disk space on long calls while preserving audio in opus format.
        """
        days = getattr(self.config, "wav_retention_days", 7)
        if days <= 0:
            return 0
        cutoff = time.time() - (days * 86400)
        purged = 0
        root = Path(self.config.recordings_dir)
        if not root.is_dir():
            return 0
        try:
            for guild_dir in root.iterdir():
                if not guild_dir.is_dir():
                    continue
                for rec_dir in guild_dir.iterdir():
                    if not rec_dir.is_dir():
                        continue
                    # Only purge WAVs if mixed.opus or speaker .opus exist
                    has_opus = (rec_dir / "mixed.opus").is_file() or any(rec_dir.glob("*.opus"))
                    if not has_opus:
                        continue
                    for wav in rec_dir.glob("*.wav"):
                        try:
                            if wav.stat().st_mtime < cutoff:
                                wav.unlink(missing_ok=True)
                                purged += 1
                        except OSError:
                            pass
            if purged:
                logger.info("Purged %d stale raw .wav files older than %d days", purged, days)
        except Exception:
            logger.exception("Failed to purge stale .wav files")
        return purged

    # --- transcription queue ---

    def _enqueue(self, session: RecordingSession) -> None:
        self._queue.put_nowait(session)
        if self._worker_task is None or self._worker_task.done():
            self._worker_task = asyncio.create_task(self._transcribe_worker(), name="transcribe-worker")

    async def _transcribe_worker(self) -> None:
        while True:
            session = await self._queue.get()
            try:
                await self.db.update_recording_status(session.recording_id, "transcribing")
                await self._transcribe(session)
            except Exception:
                # _transcribe handles its own failures; this is a safety net
                # so the worker never dies with the queue still full.
                logger.exception("Transcription worker error on recording #%s", session.recording_id)
            finally:
                self._queue.task_done()

    async def fail_stale_recordings(self) -> None:
        """Mark in-flight work dead after a restart: no session or worker
        survives the process, so those rows would sit queued forever."""
        try:
            n = await self.db.fail_stale_recordings()
            if n:
                logger.warning("Marked %s stale recording(s) as failed after restart", n)
        except Exception:
            logger.exception("Stale-recording cleanup failed")

    async def _get_model(self):
        async with self._model_lock:
            if self._model is None:
                from faster_whisper import WhisperModel

                size = self.config.transcribe_model
                threads = max(1, getattr(self.config, "transcribe_threads", 2))
                logger.info(
                    "Loading faster-whisper model %r with %d CPU thread(s) (first use may download it)",
                    size,
                    threads,
                )
                self._model = await asyncio.to_thread(
                    WhisperModel,
                    size,
                    device="cpu",
                    compute_type="int8",
                    cpu_threads=threads,
                    download_root=str(Path(self.config.recordings_dir) / "models"),
                )
            return self._model

    async def _transcribe(self, session: RecordingSession) -> None:
        segments_out: list[dict] = []
        try:
            model = await self._get_model()
            session_dir = Path(self.config.recordings_dir) / str(session.guild_id) / str(session.recording_id)
            session_dir.mkdir(parents=True, exist_ok=True)

            # Extract chunks archive if needed
            chunks_tar = session_dir / "chunks.tar.gz"
            chunks_dir = session_dir / "chunks"
            if chunks_tar.is_file() and not chunks_dir.exists():
                try:
                    import tarfile

                    with tarfile.open(chunks_tar, "r:gz") as tar:
                        tar.extractall(session_dir)
                except Exception:
                    logger.exception(
                        "Failed to extract chunks.tar.gz for recording #%s", session.recording_id
                    )

            rec_row = await self.db.get_recording(session.recording_id, session.guild_id)
            initial_prompt = (session.prompt or (rec_row.get("prompt") if rec_row else "") or "").strip()
            session_lang = (session.language or (rec_row.get("language") if rec_row else "") or "").strip()

            cfg_lang = (self.config.transcribe_language or "").strip().lower()
            if session_lang and session_lang != "auto":
                target_lang = session_lang
            elif cfg_lang and cfg_lang != "auto":
                target_lang = cfg_lang
            else:
                target_lang = ""

            def _transcribe_section(
                chunk: np.ndarray, lang: str | None = None
            ) -> list[tuple[float, float, str, list[dict]]]:
                chosen_lang = lang
                if not chosen_lang:
                    det_l, prob, all_probs = model.detect_language(chunk)
                    probs = dict(all_probs[:10])
                    # If model hallucinates exotic language (e.g. ko/ja on short english words),
                    # prioritize en/ru if they have meaningful weight (>= 3%).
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
                    vad_parameters=dict(min_silence_duration_ms=400, speech_pad_ms=150),
                    word_timestamps=True,
                    condition_on_previous_text=False,
                    repetition_penalty=1.15,
                    initial_prompt=initial_prompt if initial_prompt else None,
                )

                out: list[tuple[float, float, str, list[dict]]] = []
                for seg in segs:
                    if getattr(seg, "no_speech_prob", 0.0) > 0.65:
                        continue
                    txt = seg.text.strip()
                    if not txt:
                        continue
                    low = txt.lower()
                    if "субтитр" in low or "dimatext" in low:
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

            def _run(
                audio: np.ndarray, lang: str | None = None
            ) -> list[tuple[float, float, str, list[dict]]]:
                # If explicit language is set (e.g. from session or user config), transcribe directly.
                if lang or target_lang:
                    return _transcribe_section(audio, lang=lang or target_lang)

                # Multilingual adaptive transcription:
                # If audio is longer than 5s, split at natural conversational pauses (>= 0.30s)
                # so language transitions (e.g. English intro -> Russian talk) are transcribed natively.
                from faster_whisper.vad import VadOptions, get_speech_timestamps

                try:
                    ts = get_speech_timestamps(
                        audio, VadOptions(min_speech_duration_ms=400, min_silence_duration_ms=400)
                    )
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

                # If only 1 section, transcribe normally
                if len(sections) <= 1:
                    return _transcribe_section(audio, lang=None)

                out_segments = []
                pad = int(0.15 * WHISPER_RATE)
                for s_idx, e_idx in sections:
                    s_pad = max(0, s_idx - pad)
                    e_pad = min(len(audio), e_idx + pad)
                    chunk = audio[s_pad:e_pad]
                    sec_res = _transcribe_section(chunk, lang=None)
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

            # Speaker language profiling: pre-detect language per speaker if target_lang is pinned
            speaker_langs: dict[int, str] = {}
            if target_lang:
                speaker_langs = {
                    uid: target_lang for uid in (session.usernames.keys() or session.speaker_files.keys())
                }

            chunks_json_path = session_dir / "chunks.json"
            chunks = []
            if chunks_json_path.is_file():
                try:
                    chunks = json.loads(chunks_json_path.read_text(encoding="utf-8"))
                except Exception:
                    chunks = []

            if chunks:
                speaker_audios: dict[int, np.ndarray] = {}
                for chunk in chunks:
                    uid = int(chunk["user_id"])
                    if uid not in speaker_audios:
                        sp_path = session_dir / f"{uid}.wav"
                        if not sp_path.is_file():
                            sp_path = session_dir / f"{uid}.opus"
                        if sp_path.is_file() and sp_path.stat().st_size > 44:
                            speaker_audios[uid] = await asyncio.to_thread(audio_to_whisper_array, sp_path)
                        else:
                            speaker_audios[uid] = np.zeros(0, dtype=np.float32)

                    sp_audio = speaker_audios[uid]
                    c_path = session_dir / chunk.get("filename", "")
                    if c_path.is_file() and c_path.stat().st_size > 44:
                        audio = await asyncio.to_thread(audio_to_whisper_array, c_path)
                    elif len(sp_audio) > 0:
                        if "frame_offset" in chunk and "frame_count" in chunk:
                            # Slicing from in-memory speaker array:
                            # sp_audio is 16kHz mono (WHISPER_RATE)
                            # frame_offset is in 48kHz (PCM_RATE)
                            s_idx = int(chunk["frame_offset"] * WHISPER_RATE / PCM_RATE)
                            dur = int(chunk["frame_count"] * WHISPER_RATE / PCM_RATE)
                            audio = sp_audio[s_idx : min(len(sp_audio), s_idx + dur)]
                        else:
                            # Fallback: slice by time
                            s_idx = int(chunk["offset_start"] * WHISPER_RATE)
                            e_idx = int(chunk["offset_end"] * WHISPER_RATE)
                            audio = sp_audio[s_idx : min(len(sp_audio), e_idx)]
                    else:
                        continue

                    if len(audio) < WHISPER_RATE // 4:  # shorter than 0.25s
                        continue
                    raw_segments = await asyncio.to_thread(_run, audio, speaker_langs.get(uid))
                    base_offset = float(chunk["offset_start"])
                    uname = chunk.get("username") or session.usernames.get(uid, "")
                    for start, duration, text, words in raw_segments:
                        if not text:
                            continue
                        segments_out.append(
                            {
                                "user_id": uid,
                                "username": uname,
                                "offset_s": round(base_offset + start, 2),
                                "duration_s": round(duration, 2),
                                "text": text,
                                "words": [
                                    {
                                        **w,
                                        "start": round(base_offset + w["start"], 2),
                                        "end": round(base_offset + w["end"], 2),
                                    }
                                    for w in words
                                ],
                            }
                        )
            else:
                for uid, path in session.speaker_files.items():
                    if not path.exists() or path.stat().st_size <= 44:
                        continue
                    audio = await asyncio.to_thread(audio_to_whisper_array, path)
                    if len(audio) < WHISPER_RATE // 2:  # shorter than 0.5s
                        continue
                    raw_segments = await asyncio.to_thread(_run, audio, speaker_langs.get(uid))
                    base = session.first_offsets.get(uid, 0.0)
                    for start, duration, text, words in raw_segments:
                        if not text:
                            continue
                        segments_out.append(
                            {
                                "user_id": uid,
                                "username": session.usernames.get(uid, ""),
                                "offset_s": round(base + start, 2),
                                "duration_s": round(duration, 2),
                                "text": text,
                                "words": [
                                    {
                                        **w,
                                        "start": round(base + w["start"], 2),
                                        "end": round(base + w["end"], 2),
                                    }
                                    for w in words
                                ],
                            }
                        )
            segments_out.sort(key=lambda s: s["offset_s"])

            # 1. transcript.json: structured format with per-word timestamps
            transcript_data = {
                "recording_id": session.recording_id,
                "guild_id": session.guild_id,
                "segments": segments_out,
            }
            try:
                (session_dir / "transcript.json").write_text(
                    json.dumps(transcript_data, ensure_ascii=False, indent=2),
                    encoding="utf-8",
                )
            except Exception:
                logger.exception("Failed to write transcript.json for recording #%s", session.recording_id)

            # 2. transcript.txt: human-readable timestamped text
            try:
                (session_dir / "transcript.txt").write_text(
                    format_transcript_txt(segments_out, session.usernames),
                    encoding="utf-8",
                )
            except Exception:
                logger.exception("Failed to write transcript.txt for recording #%s", session.recording_id)

            # 3. transcript.srt: standard subtitle format
            try:
                (session_dir / "transcript.srt").write_text(
                    format_transcript_srt(segments_out, session.usernames),
                    encoding="utf-8",
                )
            except Exception:
                logger.exception("Failed to write transcript.srt for recording #%s", session.recording_id)

            # Remove temporary chunk directories/archives to free up disk space
            if chunks_dir.exists():
                shutil.rmtree(chunks_dir, ignore_errors=True)
            chunks_tar = session_dir / "chunks.tar.gz"
            if chunks_tar.is_file():
                with contextlib.suppress(OSError):
                    chunks_tar.unlink(missing_ok=True)

            # Backwards compatibility: keep database write
            db_segments = [
                {
                    **seg,
                    "words": json.dumps(seg["words"], ensure_ascii=False)
                    if not isinstance(seg["words"], str)
                    else seg["words"],
                }
                for seg in segments_out
            ]
            await self.db.add_recording_segments(session.recording_id, db_segments)
            await self.db.update_recording_status(session.recording_id, "done")
            # Prune temporary debug dumps to free disk space once transcription succeeded
            if session_dir.exists():
                for bin_file in session_dir.glob("dave_*.bin"):
                    with contextlib.suppress(OSError):
                        bin_file.unlink(missing_ok=True)
            # Compress speaker WAVs to Opus and generate mixed track
            await asyncio.to_thread(compress_recording_audio, session_dir)

            await self.notify(
                session.guild_id,
                "Transcript ready",
                f"Recording #{session.recording_id}: {len(segments_out)} lines.",
            )
            logger.info("Recording #%s transcribed: %s lines", session.recording_id, len(segments_out))
        except Exception as exc:
            logger.exception("Transcription of recording #%s failed", session.recording_id)
            await self.db.update_recording_status(session.recording_id, "failed", error=str(exc)[:500])
            await self.notify(session.guild_id, "Transcription failed", str(exc)[:200])

    # --- plumbing ---

    async def notify(self, guild_id: int, title: str, body: str) -> None:
        try:
            row = await self.db.add_notification(guild_id, "recording", title, body)
            if self.hub is not None:
                await self.hub.broadcast({"type": "notification", "notification": row}, guild_id=guild_id)
        except Exception:
            logger.exception("Recording notification failed")

    def close_all(self) -> None:
        """App shutdown: drop live sessions (the files stay on disk)."""
        if self._worker_task is not None:
            self._worker_task.cancel()
        if self._client is not None:
            client, self._client = self._client, None
            if self._client_task is not None:
                self._client_task.cancel()
            try:
                asyncio.get_running_loop().create_task(client.close())
            except Exception:
                pass
        for guild_id in list(self.sessions):
            session = self.sessions.pop(guild_id)
            if session.watch_task is not None:
                session.watch_task.cancel()
            if session.vc is not None:
                try:
                    asyncio.get_running_loop().create_task(session.vc.disconnect())
                except Exception:
                    pass
            session.sink.cleanup()
