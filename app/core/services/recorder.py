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
from collections import deque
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
    normalize_recording_audio,
    read_opus_chunk,
    read_wav_chunk,
    transcribe_audio_with_vad,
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
    "read_opus_chunk",
    "read_wav_chunk",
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
    draft_task: asyncio.Task | None = None
    speaking_task: asyncio.Task | None = None
    # Populated on stop, before the transcription runs.
    speaker_files: dict[int, Path] = field(default_factory=dict)
    usernames: dict[int, str] = field(default_factory=dict)
    first_offsets: dict[int, float] = field(default_factory=dict)
    prompt: str = ""
    language: str = ""
    chunks: list[dict[str, Any]] = field(default_factory=list)
    started_at: float = field(default_factory=time.monotonic)
    # Wall-clock epoch at start — the panel timer derives HH:MM:SS.sss from it.
    started_at_wall: float = field(default_factory=time.time)
    # Live draft transcription: monotonic sequence, in-memory buffer for the
    # WS catch-up, currently-speaking user ids, count of draft subscribers.
    draft_seq: int = 0
    draft_buffer: deque = field(default_factory=lambda: deque(maxlen=1000))
    draft_chunk_cursor: int = 0
    speaking: set[int] = field(default_factory=set)
    duration_s: float = 0.0


class _TranscriptionCancelled(Exception):
    """Raised when a recording is deleted while queued or transcribing."""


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
        # Live draft transcription: lightweight model singleton and the
        # number of panel viewers subscribed per guild (0 = pipeline off).
        self._live_model = None
        self._live_model_lock = asyncio.Lock()
        self.draft_subscribers: dict[int, int] = {}
        self._draft_tasks: dict[int, asyncio.Task] = {}
        self._cancelled_ids: set[int] = set()

    def cancel_recording(self, recording_id: int) -> None:
        """Mark a queued or transcribing recording as deleted so the worker aborts cleanly."""
        self._cancelled_ids.add(recording_id)

    async def _ensure_not_cancelled(self, recording_id: int, guild_id: int) -> None:
        if recording_id in self._cancelled_ids:
            raise _TranscriptionCancelled()
        if await self.db.get_recording(recording_id, guild_id) is None:
            raise _TranscriptionCancelled()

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
            await asyncio.to_thread(rec_root.mkdir, parents=True, exist_ok=True)
            free_mb = (await asyncio.to_thread(shutil.disk_usage, rec_root)).free // (1024 * 1024)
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

        sink = SpeakerSink(
            session_dir, dump_dave=self.config.record_debug, record_bots=self.config.record_bots
        )
        try:
            vc = await channel.connect(cls=voice_recv.VoiceRecvClient, self_deaf=False)
        except Exception as exc:
            await asyncio.to_thread(sink.cleanup)
            await self.db.update_recording_status(row["id"], "failed", error=str(exc)[:500])
            raise RecordingError(f"Failed to connect: {exc}") from exc
        sink.reset_t0()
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
        session.speaking_task = asyncio.create_task(
            self._speaking_loop(session), name=f"recording-speaking-{guild_id}"
        )
        await self._broadcast_recording_state(guild_id)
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
        if session.draft_task is not None:
            session.draft_task.cancel()
        if session.speaking_task is not None:
            session.speaking_task.cancel()
        draft_task = self._draft_tasks.pop(guild_id, None)
        if draft_task is not None:
            draft_task.cancel()
        self.draft_subscribers.pop(guild_id, None)
        session.speaking.clear()
        vc, sink = session.vc, session.sink
        session.vc = None
        try:
            await vc.disconnect()
        except Exception:
            logger.exception("Recording voice client disconnect failed")
        await asyncio.to_thread(sink.cleanup)  # closes the wav files
        users = (
            sink.snapshot_users() if hasattr(sink, "snapshot_users") else dict(getattr(sink, "_users", {}))
        )
        session.speaker_files = {
            uid: Path(self.config.recordings_dir) / str(guild_id) / str(session.recording_id) / f"{uid}.wav"
            for uid in users
        }
        session.usernames = users
        session.first_offsets = (
            sink.snapshot_first_offsets()
            if hasattr(sink, "snapshot_first_offsets")
            else dict(getattr(sink, "_first_offset", {}))
        )
        session.chunks = (
            sink.snapshot_chunks()[0]
            if hasattr(sink, "snapshot_chunks")
            else list(getattr(sink, "_chunks_meta", []))
        )
        # Recording duration: the latest per-user activity timestamp the
        # sink tracked (recording-relative seconds).
        last_times = (
            sink.snapshot_last_time()
            if hasattr(sink, "snapshot_last_time")
            else getattr(sink, "_last_time", {})
        )
        duration_s = max(last_times.values(), default=0.0)
        session.duration_s = round(duration_s, 2)

        total_bytes = sum(p.stat().st_size for p in session.speaker_files.values() if p.exists())
        if total_bytes <= 44:  # a bare wav header = nothing was captured
            await self.db.update_recording_status(
                session.recording_id,
                "failed",
                error="No speech was captured (nobody talked or the voice stream was silent).",
            )
            await self.db.update_recording_duration(session.recording_id, session.duration_s)
            await self._broadcast_recording_state(guild_id)
            await self.notify(guild_id, "Recording failed", "No speech was captured.")
            return await self.db.get_recording(session.recording_id, guild_id)

        await self._broadcast_recording_state(guild_id)  # ended -> state None
        # Pre-processing before transcription and compression: per-speaker
        # high-pass + EBU R128 loudness normalization in place (ffmpeg).
        for path in session.speaker_files.values():
            if path.exists():
                await asyncio.to_thread(normalize_recording_audio, path)
        await self.db.update_recording_status(session.recording_id, "queued")
        await self.db.update_recording_duration(session.recording_id, session.duration_s)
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

        # Resolve real names from the existing transcript so a re-run never
        # replaces them with "user <id>" placeholders.
        existing = await self.db.get_segments(recording_id)
        resolved = await self._resolve_speaker_names(guild_id, speaker_files, existing)
        session = RecordingSession(
            recording_id=recording_id,
            guild_id=guild_id,
            channel_id=row["channel_id"],
            started_by=row["started_by"],
            speaker_files=speaker_files,
            usernames=resolved,
            prompt=row.get("prompt", "") or "",
            language=row.get("language", "") or "",
        )

        self._enqueue(session)
        return await self.db.get_recording(recording_id, guild_id)

    async def _resolve_speaker_names(
        self, guild_id: int, speaker_files: dict[int, Path], existing_segments: list[dict[str, Any]]
    ) -> dict[int, str]:
        """Real display names for speaker files: transcript first, then the
        guild member cache — raw "user <id>" placeholders are last resort."""
        names: dict[int, str] = {}
        for seg in existing_segments:
            names.setdefault(seg["user_id"], seg.get("username") or "")
        guild = getattr(self.bot, "get_guild", lambda _gid: None)(guild_id)
        for uid in speaker_files:
            if names.get(uid):
                continue
            member = guild.get_member(uid) if guild else None
            names[uid] = member.display_name if member else f"user {uid}"
        return names

    async def retranscribe_range(
        self,
        recording_id: int,
        guild_id: int,
        start_s: float,
        end_s: float,
        user_id: int | None = None,
        language: str | None = None,
        prompt: str | None = None,
    ) -> list[dict[str, Any]]:
        start_s = max(0.0, float(start_s))
        end_s = float(end_s)
        if end_s <= start_s:
            raise RecordingError("End time must be greater than start time.")
        if end_s - start_s > 1800:
            raise RecordingError("Retranscription range cannot exceed 30 minutes.")

        rec = await self.db.get_recording(recording_id, guild_id)
        if rec is None:
            raise RecordingError("Recording not found.")
        if rec.get("status") in ("recording", "transcribing", "queued"):
            raise RecordingError("Cannot retranscribe a recording that is currently active or processing.")

        session_dir = Path(self.config.recordings_dir) / str(guild_id) / str(recording_id)
        if not session_dir.exists():
            raise RecordingError("Recording audio files not found on disk.")

        speaker_files: dict[int, tuple[Path, str]] = {}
        for f in sorted(session_dir.glob("*.wav")):
            if f.stem.isdigit():
                uid = int(f.stem)
                if user_id is None or user_id == uid:
                    speaker_files[uid] = (f, "wav")
        for f in sorted(session_dir.glob("*.opus")):
            if f.stem.isdigit():
                uid = int(f.stem)
                if (user_id is None or user_id == uid) and uid not in speaker_files:
                    speaker_files[uid] = (f, "opus")

        if not speaker_files:
            raise RecordingError("No audio files found for the requested speaker(s).")

        existing_segments = await self.db.get_segments(recording_id)
        usernames: dict[int, str] = {
            s["user_id"]: s.get("username", "") for s in existing_segments if s.get("username")
        }

        model = await self._get_model()
        target_lang = (language or "").strip().lower()
        if target_lang == "auto":
            target_lang = ""
        initial_prompt = (prompt if prompt is not None else rec.get("prompt", "") or "").strip()

        new_segments: list[dict[str, Any]] = []
        for uid, (path, fmt) in speaker_files.items():
            if fmt == "wav":
                frame_offset = int(start_s * PCM_RATE)
                frame_count = int((end_s - start_s) * PCM_RATE)
                audio_arr = await asyncio.to_thread(read_wav_chunk, path, frame_offset, frame_count)
            else:
                audio_arr = await asyncio.to_thread(
                    read_opus_chunk, path, offset_s=start_s, duration_s=(end_s - start_s)
                )

            if audio_arr is None or len(audio_arr) < WHISPER_RATE // 4:
                continue

            raw_segs = await asyncio.to_thread(
                transcribe_audio_with_vad,
                model,
                audio_arr,
                target_lang=target_lang,
                initial_prompt=initial_prompt,
            )

            uname = usernames.get(uid) or f"user {uid}"
            for s_rel, dur_s, text, words in raw_segs:
                if not text:
                    continue
                abs_offset = round(start_s + s_rel, 2)
                adj_words = [
                    {
                        **w,
                        "start": round(start_s + w["start"], 2),
                        "end": round(start_s + w["end"], 2),
                    }
                    for w in words
                ]
                new_segments.append(
                    {
                        "user_id": uid,
                        "username": uname,
                        "offset_s": abs_offset,
                        "duration_s": dur_s,
                        "text": text,
                        "words": adj_words,
                    }
                )

        await self.db.replace_recording_segments_in_range(
            recording_id=recording_id,
            start_s=start_s,
            end_s=end_s,
            new_segments=new_segments,
            user_id=user_id,
        )

        all_segments = await self.db.get_segments(recording_id)
        all_segments.sort(key=lambda s: s["offset_s"])

        transcript_json_path = session_dir / "transcript.json"
        try:
            transcript_data = {
                "recording_id": recording_id,
                "guild_id": guild_id,
                "segments": all_segments,
            }
            if transcript_json_path.is_file():
                try:
                    data = json.loads(transcript_json_path.read_text(encoding="utf-8"))
                    data["segments"] = all_segments
                    transcript_data = data
                except Exception:
                    pass
            transcript_json_path.write_text(
                json.dumps(transcript_data, ensure_ascii=False, indent=2),
                encoding="utf-8",
            )
        except Exception:
            logger.exception("Failed to update transcript.json for recording #%s", recording_id)

        all_usernames = {s["user_id"]: s.get("username", "") for s in all_segments}
        for uid, uname in usernames.items():
            all_usernames.setdefault(uid, uname)

        try:
            (session_dir / "transcript.txt").write_text(
                format_transcript_txt(all_segments, all_usernames),
                encoding="utf-8",
            )
        except Exception:
            logger.exception("Failed to update transcript.txt for recording #%s", recording_id)

        try:
            (session_dir / "transcript.srt").write_text(
                format_transcript_srt(all_segments, all_usernames),
                encoding="utf-8",
            )
        except Exception:
            logger.exception("Failed to update transcript.srt for recording #%s", recording_id)

        return all_segments

    # --- live panel state (payload + ws broadcasts) ---

    def _session_size_bytes(self, session: RecordingSession) -> int:
        """Approximate size of the captured audio in bytes without blocking disk walks."""
        sink = session.sink
        if sink is not None and hasattr(sink, "_frames"):
            return int(getattr(sink, "_frames", 0)) * 2
        return 0

    def _participant_entries(self, session: RecordingSession) -> list[dict[str, Any]]:
        """Everyone connected to the voice channel (not only speakers), with
        avatar urls — the graph vertices and the participant lists."""
        guild = getattr(self.bot, "get_guild", lambda _gid: None)(session.guild_id)
        channel = guild.get_channel(session.channel_id) if guild else None
        entries: dict[int, dict[str, Any]] = {}
        for member in getattr(channel, "members", []) or []:
            entries[member.id] = {
                "user_id": str(member.id),
                "username": member.display_name,
                "avatar_url": member.display_avatar.url,
                "speaking": member.id in session.speaking,
            }
        # Speakers without a cached member (rare) still show up.
        sink = session.sink
        if sink is not None and hasattr(sink, "snapshot_users"):
            users = sink.snapshot_users()
        else:
            users = dict(getattr(sink, "_users", {})) if sink is not None else {}
        for uid, name in users.items():
            if uid not in entries:
                entries[uid] = {
                    "user_id": str(uid),
                    "username": name,
                    "avatar_url": None,
                    "speaking": uid in session.speaking,
                }
        return list(entries.values())

    def active_payload(self, guild_id: int) -> dict[str, Any] | None:
        """Everything the Recorder page live view needs in one snapshot."""
        session = self.session(guild_id)
        if session is None:
            return None
        channel = self.bot.get_channel(session.channel_id) if self.bot else None
        return {
            "recording_id": session.recording_id,
            "guild_id": str(session.guild_id),
            "channel_id": str(session.channel_id),
            "channel_name": channel.name if channel is not None else "",
            "started_by": str(session.started_by),
            "started_at": (time.strftime("%Y-%m-%dT%H:%M:%S", time.gmtime(session.started_at_wall)) + "Z"),
            "elapsed_s": round(time.time() - session.started_at_wall, 2),
            "prompt": session.prompt,
            "language": session.language,
            "participants": self._participant_entries(session),
            "speaking": [str(uid) for uid in sorted(session.speaking)],
            "draft_seq": session.draft_seq,
            "size_bytes": self._session_size_bytes(session),
        }

    async def _broadcast_recording_state(self, guild_id: int) -> None:
        if self.hub is None:
            return
        try:
            await self.hub.broadcast(
                {"type": "recording_state", "state": self.active_payload(guild_id)},
                guild_id=guild_id,
            )
        except Exception:
            logger.exception("Recording state broadcast failed")

    async def _speaking_loop(self, session: RecordingSession) -> None:
        """Diff the packet-activity speaking set every 0.2s and broadcast
        changes + live voice level; every ~4s also push the full recording state."""
        tick = 0
        last_level = 0.0
        last_bands = [0.0, 0.0, 0.0, 0.0]
        while True:
            await asyncio.sleep(0.2)
            tick += 1
            try:
                if tick % 20 == 0:
                    await self._broadcast_recording_state(session.guild_id)
                now = time.monotonic()
                sink = session.sink
                if sink is None:
                    return
                if hasattr(sink, "snapshot_speaking"):
                    last_packet_at, users_map = sink.snapshot_speaking()
                else:
                    last_packet_at = dict(getattr(sink, "_last_packet_at", {}))
                    users_map = dict(getattr(sink, "_users", {}))
                active = {uid for uid, t in last_packet_at.items() if now - t < 0.45 and uid > 0}
                for uid in sorted(active | set(session.speaking)):
                    name = users_map.get(uid, f"user {uid}")
                    if uid in active and uid not in session.speaking:
                        session.speaking.add(uid)
                        await self._broadcast_speaking(session.guild_id, uid, name, True)
                    elif uid not in active and uid in session.speaking:
                        session.speaking.discard(uid)
                        await self._broadcast_speaking(session.guild_id, uid, name, False)
                level = sink.snapshot_level() if hasattr(sink, "snapshot_level") else (0.5 if active else 0.0)
                bands = (
                    sink.snapshot_bands() if hasattr(sink, "snapshot_bands") else [level, level, level, level]
                )
                bands_changed = any(abs(b - lb) >= 0.04 for b, lb in zip(bands, last_bands, strict=True))
                if self.hub is not None and (
                    abs(level - last_level) >= 0.05
                    or bands_changed
                    or (level == 0.0 and (last_level > 0.0 or any(lb > 0.0 for lb in last_bands)))
                ):
                    last_level = level
                    last_bands = list(bands)
                    await self.hub.broadcast(
                        {
                            "type": "recording_level",
                            "level": round(level, 3),
                            "bands": [round(b, 3) for b in bands],
                        },
                        guild_id=session.guild_id,
                    )
            except asyncio.CancelledError:
                raise
            except Exception:
                logger.exception("Speaking loop error")

    async def _broadcast_speaking(self, guild_id: int, user_id: int, username: str, speaking: bool) -> None:
        if self.hub is None:
            return
        try:
            await self.hub.broadcast(
                {
                    "type": "recording_speaking",
                    "user_id": str(user_id),
                    "username": username,
                    "speaking": speaking,
                },
                guild_id=guild_id,
            )
        except Exception:
            logger.exception("Speaking broadcast failed")

    # --- live draft transcription (A.2) ---

    def draft_subscribers_inc(self, guild_id: int) -> int:
        count = self.draft_subscribers.get(guild_id, 0) + 1
        self.draft_subscribers[guild_id] = count
        self._ensure_draft_task(guild_id)
        return count

    def draft_subscribers_dec(self, guild_id: int) -> int:
        count = max(0, self.draft_subscribers.get(guild_id, 0) - 1)
        if count:
            self.draft_subscribers[guild_id] = count
        else:
            self.draft_subscribers.pop(guild_id, None)
        return count

    def _ensure_draft_task(self, guild_id: int) -> None:
        session = self.session(guild_id)
        if session is None:
            return
        task = self._draft_tasks.get(guild_id)
        if task is None or task.done():
            self._draft_tasks[guild_id] = asyncio.create_task(
                self._draft_loop(session), name=f"recording-draft-{guild_id}"
            )
            session.draft_task = self._draft_tasks[guild_id]

    async def draft_catchup(self, recording_id: int, since_seq: int) -> dict[str, Any]:
        """Replay draft segments buffered in memory since a sequence number."""
        for session in self.sessions.values():
            if session.recording_id != recording_id:
                continue
            segments = [d for d in session.draft_buffer if d["seq"] > since_seq]
            return {"segments": segments, "last_seq": session.draft_seq}
        return {"segments": [], "last_seq": 0}

    async def _get_live_model(self):
        async with self._live_model_lock:
            if self._live_model is None:
                from faster_whisper import WhisperModel

                size = self.config.transcribe_live_model
                logger.info("Loading live draft model %r", size)
                self._live_model = await asyncio.to_thread(
                    WhisperModel,
                    size,
                    device="cpu",
                    compute_type="int8",
                    cpu_threads=1,
                    download_root=str(Path(self.config.recordings_dir) / "models"),
                )
            return self._live_model

    async def _draft_loop(self, session: RecordingSession) -> None:
        """Transcribe finalized utterance chunks with the tiny model while
        panel viewers are subscribed. Chunks are metadata ranges over the
        master per-user wav; the reader thread appends to `_chunks_meta`."""
        from app.core.services.recorder_utils import read_raw_pcm_slice, transcribe_audio_with_vad

        processed = session.draft_chunk_cursor
        while True:
            await asyncio.sleep(0.4)
            sink = session.sink
            if sink is not None and hasattr(sink, "snapshot_chunks"):
                meta, _ = sink.snapshot_chunks()
            else:
                meta = list(getattr(sink, "_chunks_meta", [])) if sink else []
            if self.draft_subscribers.get(session.guild_id, 0) <= 0:
                # Nobody is subscribed to live drafts: keep cursor at the tip so
                # we don't backfill ancient chunks when someone opens the tab later!
                processed = len(meta)
                session.draft_chunk_cursor = processed
                continue
            if self.sessions.get(session.guild_id) is not session:
                return
            if session.vc is None or not session.vc.is_connected():
                continue
            new_chunks = meta[processed:]
            if not new_chunks:
                continue
            # Real-time guarantee: cap to the latest 4 chunks so we never lag behind live speech
            if len(new_chunks) > 4:
                new_chunks = new_chunks[-4:]
            processed = len(meta)
            session.draft_chunk_cursor = processed
            model = await self._get_live_model()
            for chunk in new_chunks:
                path = (
                    Path(self.config.recordings_dir)
                    / str(session.guild_id)
                    / str(session.recording_id)
                    / f"{chunk['user_id']}.wav"
                )
                audio = await asyncio.to_thread(
                    read_raw_pcm_slice, path, chunk.get("frame_offset", 0), chunk.get("frame_count", 0)
                )
                if len(audio) < WHISPER_RATE // 3:
                    continue
                target_lang = session.language or ""
                if target_lang == "auto":
                    target_lang = ""
                raw_segs = await asyncio.to_thread(
                    transcribe_audio_with_vad,
                    model,
                    audio,
                    target_lang,
                    session.prompt or "",
                    False,
                )
                base = chunk.get("offset_start", 0.0)
                segs = []
                for start, dur, text, _words in raw_segs:
                    if not text:
                        continue
                    session.draft_seq += 1
                    seg = {
                        "seq": session.draft_seq,
                        "user_id": str(chunk["user_id"]),
                        "username": chunk.get("username", ""),
                        "offset_s": round(base + start, 2),
                        "duration_s": round(dur, 2),
                        "text": text,
                    }
                    segs.append(seg)
                    session.draft_buffer.append(seg)
                if segs and self.hub is not None:
                    try:
                        await self.hub.broadcast(
                            {
                                "type": "recording_draft",
                                "recording_id": session.recording_id,
                                "segments": segs,
                            },
                            guild_id=session.guild_id,
                        )
                    except Exception:
                        logger.exception("Draft broadcast failed")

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
                free_mb = (await asyncio.to_thread(shutil.disk_usage, rec_dir)).free // (1024 * 1024)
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

        def _purge_sync() -> int:
            count = 0
            for guild_dir in root.iterdir():
                if not guild_dir.is_dir():
                    continue
                for rec_dir in guild_dir.iterdir():
                    if not rec_dir.is_dir():
                        continue
                    has_opus = (rec_dir / "mixed.opus").is_file() or any(rec_dir.glob("*.opus"))
                    if not has_opus:
                        continue
                    for wav in rec_dir.glob("*.wav"):
                        try:
                            if wav.stat().st_mtime < cutoff:
                                wav.unlink(missing_ok=True)
                                count += 1
                        except OSError:
                            pass
            return count

        try:
            purged = await asyncio.to_thread(_purge_sync)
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
                if session.recording_id in self._cancelled_ids:
                    self._cancelled_ids.discard(session.recording_id)
                    continue
                await self.db.update_recording_status(session.recording_id, "transcribing")
                await self._transcribe(session)
            except Exception:
                # _transcribe handles its own failures; this is a safety net
                # so the worker never dies with the queue still full.
                logger.exception("Transcription worker error on recording #%s", session.recording_id)
            finally:
                self._queue.task_done()

    async def backfill_durations(self) -> None:
        """Older recordings predate the duration column: derive it from the
        transcript bundle / wav frames / ffprobe once at startup."""
        try:
            rows = await self.db.recordings_without_duration()
            if not rows:
                return
            from app.core.services.recorder_utils import probe_recording_duration

            fixed = 0
            for row in rows:
                session_dir = Path(self.config.recordings_dir) / str(row["guild_id"]) / str(row["id"])
                duration = round(await asyncio.to_thread(probe_recording_duration, session_dir), 2)
                if duration > 0:
                    await self.db.update_recording_duration(row["id"], duration)
                    fixed += 1
            if fixed:
                logger.info("Backfilled duration for %s recording(s)", fixed)
        except Exception:
            logger.exception("Duration backfill failed")

    async def fail_stale_recordings(self) -> None:
        """Recover in-flight work after a restart:
        - If audio files exist on disk, re-queue them for transcription so work is never lost.
        - If no audio exists at all, mark as failed.
        """
        try:
            stale = await self.db.get_stale_recordings()
            requeued = 0
            failed = 0
            for row in stale:
                rid = row["id"]
                gid = row["guild_id"]
                session_dir = Path(self.config.recordings_dir) / str(gid) / str(rid)
                has_audio = False
                audio_files: list[Path] = []
                if session_dir.is_dir():
                    audio_files = [f for f in session_dir.glob("*.wav") if f.stat().st_size > 44] + [
                        f for f in session_dir.glob("*.opus") if f.stat().st_size > 100
                    ]
                    has_audio = len(audio_files) > 0

                if has_audio:
                    try:
                        await self.db.update_recording_status(rid, "queued", error="")
                        await self.retranscribe(rid, gid)
                        requeued += 1
                        logger.info(
                            "Re-queued recording #%s after restart (%s audio file(s) found)",
                            rid,
                            len(audio_files),
                        )
                    except Exception:
                        logger.exception("Failed to re-queue recording #%s", rid)
                        await self.db.update_recording_status(
                            rid, "failed", error="Interrupted by a bot restart."
                        )
                        failed += 1
                else:
                    await self.db.update_recording_status(
                        rid, "failed", error="No audio was captured before restart."
                    )
                    failed += 1
            if requeued or failed:
                logger.info(
                    "Startup recording recovery: %s re-queued for transcription, %s marked failed",
                    requeued,
                    failed,
                )
        except Exception:
            logger.exception("Stale-recording recovery failed")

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
        session_dir = Path(self.config.recordings_dir) / str(session.guild_id) / str(session.recording_id)
        try:
            await self._ensure_not_cancelled(session.recording_id, session.guild_id)
            model = await self._get_model()
            await self._ensure_not_cancelled(session.recording_id, session.guild_id)
            session_dir.mkdir(parents=True, exist_ok=True)

            # Extract chunks archive if needed
            chunks_tar = session_dir / "chunks.tar.gz"
            chunks_dir = session_dir / "chunks"
            if chunks_tar.is_file() and not chunks_dir.exists():
                try:
                    import tarfile

                    def _extract_tar() -> None:
                        with tarfile.open(chunks_tar, "r:gz") as tar:
                            tar.extractall(session_dir, filter="data")

                    await asyncio.to_thread(_extract_tar)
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

            def _run(
                audio: np.ndarray, lang: str | None = None
            ) -> list[tuple[float, float, str, list[dict]]]:
                return transcribe_audio_with_vad(
                    model,
                    audio,
                    target_lang=lang or target_lang,
                    initial_prompt=initial_prompt,
                )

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
                for chunk in chunks:
                    if session.recording_id in self._cancelled_ids:
                        raise _TranscriptionCancelled()
                    uid = int(chunk["user_id"])
                    sp_wav = session_dir / f"{uid}.wav"
                    sp_opus = session_dir / f"{uid}.opus"
                    old_c_path = session_dir / chunk.get("filename", "")

                    if old_c_path.is_file() and old_c_path.stat().st_size > 44:
                        audio = await asyncio.to_thread(audio_to_whisper_array, old_c_path)
                    elif sp_wav.is_file() and "frame_offset" in chunk and "frame_count" in chunk:
                        # Stream-read ONLY this chunk's frames into a small RAM buffer (< 1 MB)
                        audio = await asyncio.to_thread(
                            read_wav_chunk, sp_wav, chunk["frame_offset"], chunk["frame_count"]
                        )
                    elif sp_opus.is_file():
                        # Stream-read slice from Opus using FFmpeg seeking (< 1 MB)
                        dur = float(chunk.get("duration_s", 0.0))
                        audio = await asyncio.to_thread(
                            read_opus_chunk, sp_opus, float(chunk.get("offset_start", 0.0)), dur
                        )
                    elif sp_wav.is_file():
                        # Fallback for legacy WAV chunks without frame_offset
                        s_f = int(float(chunk.get("offset_start", 0.0)) * PCM_RATE)
                        dur_f = int(float(chunk.get("duration_s", 0.0)) * PCM_RATE)
                        audio = await asyncio.to_thread(read_wav_chunk, sp_wav, s_f, dur_f)
                    else:
                        continue

                    if len(audio) < WHISPER_RATE // 4:  # shorter than 0.25s
                        continue
                    raw_segments = await asyncio.to_thread(_run, audio, speaker_langs.get(uid))
                    del audio  # immediately release chunk buffer from RAM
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
                    if session.recording_id in self._cancelled_ids:
                        raise _TranscriptionCancelled()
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
            await self._ensure_not_cancelled(session.recording_id, session.guild_id)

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
            await self._ensure_not_cancelled(session.recording_id, session.guild_id)
            await self.db.add_recording_segments(session.recording_id, db_segments)
            # Compress speaker WAVs to timeline-aligned Opus and generate mixed track before marking done
            await asyncio.to_thread(compress_recording_audio, session_dir)
            await self._ensure_not_cancelled(session.recording_id, session.guild_id)
            await self.db.update_recording_status(session.recording_id, "done")
            # Prune temporary debug dumps to free disk space once transcription succeeded
            if session_dir.exists():
                for bin_file in session_dir.glob("dave_*.bin"):
                    with contextlib.suppress(OSError):
                        bin_file.unlink(missing_ok=True)

            await self.notify(
                session.guild_id,
                "Transcript ready",
                f"Recording #{session.recording_id}: {len(segments_out)} lines.",
            )
            logger.info("Recording #%s transcribed: %s lines", session.recording_id, len(segments_out))
        except _TranscriptionCancelled:
            self._cancelled_ids.discard(session.recording_id)
            if session_dir.exists():
                await asyncio.to_thread(shutil.rmtree, session_dir, True)
            logger.info("Transcription of recording #%s cancelled (recording deleted)", session.recording_id)
        except Exception as exc:
            if (
                session.recording_id in self._cancelled_ids
                or await self.db.get_recording(session.recording_id, session.guild_id) is None
            ):
                self._cancelled_ids.discard(session.recording_id)
                if session_dir.exists():
                    await asyncio.to_thread(shutil.rmtree, session_dir, True)
                logger.info("Transcription of recording #%s aborted after deletion", session.recording_id)
                return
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
            for t in (session.watch_task, session.draft_task, session.speaking_task):
                if t is not None:
                    t.cancel()
            draft_t = self._draft_tasks.pop(guild_id, None)
            if draft_t is not None:
                draft_t.cancel()
            if session.vc is not None:
                try:
                    asyncio.get_running_loop().create_task(session.vc.disconnect())
                except Exception:
                    pass
            session.sink.cleanup()
