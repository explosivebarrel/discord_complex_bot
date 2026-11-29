from __future__ import annotations

import json
import logging
import threading
import time
import wave
from collections import deque
from pathlib import Path
from typing import Any

import numpy as np

from app.core.services.recorder_utils import PCM_RATE

logger = logging.getLogger(__name__)

try:
    import discord
    from discord.ext import voice_recv
except ImportError:  # pragma: no cover
    discord = None  # type: ignore[assignment]
    voice_recv = None  # type: ignore[assignment]

try:
    import davey
except ImportError:  # pragma: no cover
    davey = None  # type: ignore[assignment]

_last_drop_log = 0.0


def _dave_decrypt_frame(decoder: Any, packet: Any) -> None:
    state = getattr(decoder.sink.voice_client, "_connection", None)
    session = getattr(state, "dave_session", None)
    if session is None or getattr(state, "dave_protocol_version", 0) == 0:
        return
    if not packet or not hasattr(packet, "decrypted_data"):
        return
    payload = bytes(packet.decrypted_data)
    if payload == b"\xf8\xff\xfe":
        return
    if davey is not None and not (session.ready or session.status == davey.SessionStatus.active):
        return
    user_id = decoder._cached_id or decoder.sink.voice_client._get_id_from_ssrc(decoder.ssrc)
    if user_id is None:
        return
    decoder._cached_id = user_id
    if hasattr(session, "get_user_ids"):
        user_ids = {str(uid) for uid in session.get_user_ids()}
        if user_ids and str(user_id) not in user_ids:
            return
    sink = decoder.sink
    dumping = getattr(sink, "_dump_dave", False)
    if dumping:
        sink._dump_write(decoder.ssrc, "pre", payload)
    out = session.decrypt(int(user_id), davey.MediaType.audio if davey is not None else 0, payload)
    if dumping:
        sink._dump_write(decoder.ssrc, "post", bytes(out))
    packet.decrypted_data = out


def _process_packet_dave(decoder: Any, packet: Any) -> Any:
    global _last_drop_log
    try:
        _dave_decrypt_frame(decoder, packet)
    except Exception as exc:
        err_msg = str(exc)
        if "NoDecryptorForUser" in err_msg:
            return _upstream_process_packet(decoder, packet)
        if "UnencryptedWhenPassthroughDisabled" in err_msg:
            if packet and hasattr(packet, "decrypted_data"):
                packet.decrypted_data = b"\xf8\xff\xfe"
            return _upstream_process_packet(decoder, packet)

        if time.monotonic() - _last_drop_log > 5:
            _last_drop_log = time.monotonic()
            logger.warning("DAVE decrypt failed for ssrc %s: %s", decoder.ssrc, exc)
        if packet and hasattr(packet, "decrypted_data"):
            packet.decrypted_data = b"\xf8\xff\xfe"
    return _upstream_process_packet(decoder, packet)


if voice_recv is not None:
    # Patch discord-ext-voice-recv UDP keepalive
    if hasattr(voice_recv, "reader") and hasattr(voice_recv.reader, "UDPKeepAlive"):
        voice_recv.reader.UDPKeepAlive.delay = 5

    logging.getLogger("discord.ext.voice_recv.reader").setLevel(logging.WARNING)

    _upstream_pop_data = voice_recv.opus.PacketDecoder.pop_data

    def _pop_data_resilient(self: Any, *, timeout: float = 0) -> Any:
        global _last_drop_log
        for _ in range(64):
            try:
                return _upstream_pop_data(self, timeout=timeout)
            except Exception as exc:
                if time.monotonic() - _last_drop_log > 5:
                    _last_drop_log = time.monotonic()
                    logger.warning("Dropping corrupt voice packets (ssrc %s): %s", self.ssrc, exc)
        return None

    voice_recv.opus.PacketDecoder.pop_data = _pop_data_resilient
    _upstream_process_packet = voice_recv.opus.PacketDecoder._process_packet

    if davey is not None:
        for _op in ("process_commit", "process_welcome", "process_proposals"):
            _upstream_mls = getattr(davey.DaveSession, _op)

            def _mls_logged(
                self: Any, *args: Any, _op: str = _op, _up: Any = _upstream_mls, **kwargs: Any
            ) -> Any:
                try:
                    return _up(self, *args, **kwargs)
                except Exception as exc:
                    logger.error("DAVE MLS %s failed: %r", _op, exc)
                    raise

            setattr(davey.DaveSession, _op, _mls_logged)

        voice_recv.opus.PacketDecoder._process_packet = _process_packet_dave


_BaseAudioSink = voice_recv.AudioSink if voice_recv is not None else object


class SpeakerSink(_BaseAudioSink):  # type: ignore[misc]
    """Writes per-speaker audio in speech activity chunks with exact timecodes."""

    def __init__(
        self,
        session_dir: Path,
        dump_dave: bool = False,
        record_bots: bool = False,
        gap_threshold: float = 1.0,
        max_chunk_s: float = 7.0,
    ) -> None:
        if voice_recv is not None:
            super().__init__()
        self._dir = session_dir
        self._dir.mkdir(parents=True, exist_ok=True)
        self._dump_dave = dump_dave
        self._record_bots = record_bots
        self._gap_threshold = gap_threshold
        self._max_chunk_s = max_chunk_s

        self._t0 = time.monotonic()
        self._frames = 0
        self._users: dict[int, str] = {}
        self._first_offset: dict[int, float] = {}

        # Chunk tracking per user (in-memory, avoids duplicating audio files on disk)
        self._frame_count: dict[int, int] = {}
        self._chunk_idx: dict[int, int] = {}
        self._chunk_start_time: dict[int, float] = {}
        self._chunk_start_frame: dict[int, int] = {}
        self._in_chunk: dict[int, bool] = {}
        self._last_time: dict[int, float] = {}
        # Monotonic timestamp of the last decoded packet per uid — the
        # speaking-indicator source of truth (0.4s activity window).
        self._last_packet_at: dict[int, float] = {}
        self._last_level: dict[int, float] = {}
        self._band_bufs: dict[int, deque[np.ndarray]] = {}
        self._chunks_meta: list[dict[str, Any]] = []
        self._timeline: dict[int, list[list[Any]]] = {}

        # Master concatenated wave files per user (mono 48kHz s16le)
        self._files: dict[int, wave.Wave_write] = {}
        self._dumps: dict[tuple[int, str], Any] = {}
        self._lock = threading.Lock()

    def reset_t0(self) -> None:
        """Align the timeline origin after voice connect completes."""
        with self._lock:
            self._t0 = time.monotonic()

    def snapshot_users(self) -> dict[int, str]:
        with self._lock:
            return dict(self._users)

    def snapshot_speaking(self) -> tuple[dict[int, float], dict[int, str]]:
        with self._lock:
            return dict(self._last_packet_at), dict(self._users)

    def snapshot_level(self, max_age_s: float = 0.45) -> float:
        now = time.monotonic()
        with self._lock:
            best = 0.0
            for uid, t in self._last_packet_at.items():
                if uid > 0 and (now - t) < max_age_s:
                    lvl = self._last_level.get(uid, 0.0)
                    if lvl > best:
                        best = lvl
            return best

    def snapshot_bands(self, max_age_s: float = 0.45) -> list[float]:
        """Compute 4-band FFT spectrum [low, low_mid, high_mid, high] in [0, 1]."""
        now = time.monotonic()
        active_chunks: list[np.ndarray] = []
        with self._lock:
            for uid, t in self._last_packet_at.items():
                if uid > 0 and (now - t) < max_age_s:
                    buf = self._band_bufs.get(uid)
                    if buf:
                        active_chunks.append(np.concatenate(list(buf)))
        if not active_chunks:
            return [0.0, 0.0, 0.0, 0.0]

        band_ranges = ((60.0, 250.0), (250.0, 1000.0), (1000.0, 3500.0), (3500.0, 12000.0))
        band_gains = (2.4, 2.8, 3.8, 5.2)
        best = [0.0, 0.0, 0.0, 0.0]
        for samples in active_chunks:
            n = len(samples)
            if n < 256:
                continue
            windowed = samples.astype(np.float32) * np.hanning(n)
            spec = np.abs(np.fft.rfft(windowed))
            freqs = np.fft.rfftfreq(n, 1.0 / PCM_RATE)
            norm = n * 0.35 * 32768.0
            for idx, ((lo, hi), gain) in enumerate(zip(band_ranges, band_gains, strict=True)):
                mask = (freqs >= lo) & (freqs < hi)
                if not np.any(mask):
                    continue
                energy = float(np.sqrt(np.sum(spec[mask] ** 2))) / norm
                val = min(1.0, (energy**0.55) * gain)
                if val > best[idx]:
                    best[idx] = val
        return best

    def snapshot_chunks(self) -> tuple[list[dict[str, Any]], dict[int, str]]:
        with self._lock:
            return list(self._chunks_meta), dict(self._users)

    def snapshot_first_offsets(self) -> dict[int, float]:
        with self._lock:
            return dict(self._first_offset)

    def snapshot_last_time(self) -> dict[int, float]:
        with self._lock:
            return dict(self._last_time)

    def _dump_write(self, ssrc: int, kind: str, payload: bytes) -> None:
        """Append one length-prefixed frame to a debug dump file."""
        import struct

        key = (ssrc, kind)
        f = self._dumps.get(key)
        if f is None:
            f = open(self._dir / f"dave_{kind}_{ssrc}.bin", "wb")
            self._dumps[key] = f
        f.write(struct.pack(">H", len(payload)) + payload)

    def wants_opus(self) -> bool:
        return False

    def write(self, user: Any, data: Any) -> None:
        vc = getattr(self, "voice_client", None)
        bot_id = getattr(getattr(vc, "user", None), "id", None)
        main_bot_id = getattr(getattr(getattr(vc, "client", None), "user", None), "id", None)

        uid: int | None = None
        is_bot = False
        name: str = ""
        if user is not None:
            uid = getattr(user, "id", None)
            is_bot = bool(getattr(user, "bot", False))
            name = getattr(user, "display_name", None) or getattr(user, "name", str(uid) if uid else "")
        else:
            ssrc = getattr(getattr(data, "packet", None), "ssrc", None)
            if ssrc is not None and vc is not None:
                resolved_id = vc._get_id_from_ssrc(ssrc)
                if resolved_id:
                    uid = resolved_id
                    member = vc.guild.get_member(uid) if vc.guild else None
                    if member:
                        is_bot = bool(getattr(member, "bot", False))
                        name = member.display_name
                    else:
                        name = f"user_{uid}"
                else:
                    uid = -int(ssrc)
                    name = f"Speaker #{ssrc}"
            else:
                return

        if uid is None:
            return
        # Drop the recording bot's own frames if discord.py loops them
        if bot_id is not None and uid == bot_id:
            return
        if main_bot_id is not None and uid == main_bot_id:
            return
        if is_bot and not self._record_bots:
            return

        pcm_raw = data.pcm if data is not None else None
        if pcm_raw:
            # Downmix stereo to mono: Discord sends 48kHz stereo s16le (duplicate L/R channels)
            if len(pcm_raw) % 4 == 0:
                pcm_mono = np.frombuffer(pcm_raw, dtype=np.int16)[::2].tobytes()
            else:
                pcm_mono = pcm_raw
            frames_count = len(pcm_mono) // 2
        else:
            pcm_mono = b""
            frames_count = 0

        with self._lock:
            if getattr(self, "_cleaned", False):
                return
            now = time.monotonic() - self._t0
            self._last_packet_at[uid] = time.monotonic()
            if uid not in self._files:
                self._users[uid] = name
                self._first_offset[uid] = now
                wf = wave.open(str(self._dir / f"{uid}.wav"), "wb")
                wf.setnchannels(1)  # Mono 48kHz s16le saves 50% storage
                wf.setsampwidth(2)
                wf.setframerate(PCM_RATE)
                self._files[uid] = wf
                self._frame_count[uid] = 0
                self._chunk_idx[uid] = 0
                self._in_chunk[uid] = False
                self._last_time[uid] = now

            if frames_count <= 0:
                return

            last_t = self._last_time.get(uid, now)
            in_chunk = self._in_chunk.get(uid, False)
            chunk_age = now - self._chunk_start_time.get(uid, now)
            should_split = (
                (now - last_t) > self._gap_threshold
                or (chunk_age >= self._max_chunk_s and (now - last_t) > 0.12)
                or chunk_age >= (self._max_chunk_s + 3.0)
            )
            if in_chunk and should_split:
                start_t = self._chunk_start_time.get(uid, last_t)
                start_f = self._chunk_start_frame.get(uid, 0)
                cur_f = self._frame_count.get(uid, 0)
                dur_f = max(1, cur_f - start_f)
                idx = self._chunk_idx.get(uid, 0)
                self._chunks_meta.append(
                    {
                        "user_id": uid,
                        "username": name,
                        "chunk_index": idx,
                        "offset_start": round(start_t, 3),
                        "offset_end": round(last_t + 0.02, 3),
                        "duration_s": round(max(0.02, (last_t + 0.02) - start_t), 3),
                        "frame_offset": start_f,
                        "frame_count": dur_f,
                        "filename": f"chunks/{uid}_{idx}.wav",
                    }
                )
                self._chunk_idx[uid] = idx + 1
                in_chunk = False

            if not in_chunk:
                self._in_chunk[uid] = True
                self._chunk_start_time[uid] = now
                self._chunk_start_frame[uid] = self._frame_count.get(uid, 0)

            try:
                cur_f = self._frame_count.get(uid, 0)
                tl = self._timeline.setdefault(uid, [])
                if not tl or (now - last_t) > 0.06:
                    tl.append([round(now, 3), cur_f, frames_count])
                else:
                    tl[-1][2] += frames_count

                self._files[uid].writeframes(pcm_mono)
                samples = np.frombuffer(pcm_mono, dtype=np.int16)
                if len(samples) > 0:
                    rms = float(np.sqrt(np.mean(samples.astype(np.float32) ** 2)))
                    self._last_level[uid] = min(1.0, rms / 6000.0)
                    buf = self._band_bufs.get(uid)
                    if buf is None:
                        buf = deque(maxlen=3)
                        self._band_bufs[uid] = buf
                    buf.append(samples.copy())
                self._frame_count[uid] = cur_f + frames_count
                self._frames += frames_count
                self._last_time[uid] = now
            except Exception:
                logger.exception("Failed to write voice frames for user %s", uid)

    def cleanup(self) -> None:
        with self._lock:
            if getattr(self, "_cleaned", False):
                return
            self._cleaned = True
            for uid in list(self._files.keys()):
                if self._in_chunk.get(uid, False):
                    start_t = self._chunk_start_time.get(uid, 0.0)
                    last_t = self._last_time.get(uid, start_t)
                    start_f = self._chunk_start_frame.get(uid, 0)
                    cur_f = self._frame_count.get(uid, 0)
                    dur_f = max(1, cur_f - start_f)
                    idx = self._chunk_idx.get(uid, 0)
                    self._chunks_meta.append(
                        {
                            "user_id": uid,
                            "username": self._users.get(uid, f"user {uid}"),
                            "chunk_index": idx,
                            "offset_start": round(start_t, 3),
                            "offset_end": round(last_t + 0.02, 3),
                            "duration_s": round(max(0.02, (last_t + 0.02) - start_t), 3),
                            "frame_offset": start_f,
                            "frame_count": dur_f,
                            "filename": f"chunks/{uid}_{idx}.wav",
                        }
                    )
                    self._in_chunk[uid] = False

            if self._chunks_meta:
                try:
                    self._chunks_meta.sort(key=lambda c: (c["offset_start"], c["user_id"]))
                    (self._dir / "chunks.json").write_text(
                        json.dumps(self._chunks_meta, ensure_ascii=False, indent=2),
                        encoding="utf-8",
                    )
                except Exception:
                    logger.exception("Failed to write chunks.json")

            if self._timeline:
                try:
                    tl_out = {str(uid): entries for uid, entries in self._timeline.items() if entries}
                    if tl_out:
                        (self._dir / "timeline.json").write_text(
                            json.dumps(tl_out, ensure_ascii=False),
                            encoding="utf-8",
                        )
                except Exception:
                    logger.exception("Failed to write timeline.json")

            for wf in self._files.values():
                try:
                    wf.close()
                except Exception:
                    pass
            self._files.clear()
            for f in self._dumps.values():
                try:
                    f.close()
                except Exception:
                    pass
            self._dumps.clear()
