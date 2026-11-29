from __future__ import annotations

import asyncio
import json
import logging
import shutil
from pathlib import Path
from typing import TYPE_CHECKING, Any

from fastapi import APIRouter, Depends, HTTPException
from fastapi.responses import FileResponse, PlainTextResponse, Response
from pydantic import BaseModel

from app.api.deps import CurrentUser, get_bot, get_config, get_db, get_recorder, require_section_access
from app.core.db import Database
from app.core.services.recorder import RecordingError, format_transcript_srt, format_transcript_txt

logger = logging.getLogger(__name__)

if TYPE_CHECKING:
    from app.core.config import Config

router = APIRouter(prefix="/api/guilds/{guild_id}/recordings", tags=["recordings"])
section = require_section_access("recordings")


class StartRecordingPayload(BaseModel):
    channel_id: int
    title: str | None = None
    prompt: str | None = None
    language: str | None = None


class UpdateRecordingPayload(BaseModel):
    title: str | None = None
    prompt: str | None = None
    language: str | None = None


class RetranscribePayload(BaseModel):
    prompt: str | None = None
    language: str | None = None


class RetranscribeRangePayload(BaseModel):
    start_s: float
    end_s: float
    user_id: int | str | None = None
    language: str | None = None
    prompt: str | None = None


def _recording_dir(config: Config, guild_id: int, recording_id: int) -> Path:
    return Path(config.recordings_dir) / str(guild_id) / str(recording_id)


def _load_file_segments(config: Config, guild_id: int, recording_id: int) -> list[dict[str, Any]] | None:
    path = _recording_dir(config, guild_id, recording_id) / "transcript.json"
    if not path.is_file():
        return None
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
        segs: list[dict[str, Any]] = []
        if isinstance(data, dict):
            segs = data.get("segments", [])
        elif isinstance(data, list):
            segs = data
        for s in segs:
            if "user_id" in s:
                s["user_id"] = str(s["user_id"])
        return segs
    except Exception:
        return None
    return None


@router.get("")
async def list_recordings(
    guild_id: int,
    limit: int = 50,
    offset: int = 0,
    status: str | None = None,
    started_after: str | None = None,
    started_before: str | None = None,
    min_duration_s: float | None = None,
    max_duration_s: float | None = None,
    participant: int | None = None,
    search: str | None = None,
    user: CurrentUser = Depends(section),
    db: Database = Depends(get_db),
) -> dict[str, Any]:
    recordings, total = await db.list_voice_recordings(
        guild_id,
        limit=limit,
        offset=offset,
        status=status or None,
        started_after=started_after or None,
        started_before=started_before or None,
        min_duration_s=min_duration_s,
        max_duration_s=max_duration_s,
        participant=participant,
        search=search or None,
    )
    return {"recordings": recordings, "total": total}


@router.post("/start")
async def start_recording(
    guild_id: int,
    payload: StartRecordingPayload,
    user: CurrentUser = Depends(section),
    recorder: Any = Depends(get_recorder),
) -> dict[str, Any]:
    if recorder is None:
        raise HTTPException(status_code=503, detail="Recorder service is not available")
    try:
        return await recorder.start(
            guild_id=guild_id,
            channel_id=payload.channel_id,
            requester_id=user.discord_id,
            title=payload.title,
            prompt=payload.prompt,
            language=payload.language,
        )
    except RecordingError as exc:
        raise HTTPException(status_code=400, detail=str(exc))


@router.post("/stop")
async def stop_recording(
    guild_id: int,
    user: CurrentUser = Depends(section),
    recorder: Any = Depends(get_recorder),
) -> dict[str, Any]:
    if recorder is None:
        raise HTTPException(status_code=503, detail="Recorder service is not available")
    try:
        return await recorder.stop(guild_id=guild_id, requester_id=user.discord_id)
    except RecordingError as exc:
        raise HTTPException(status_code=400, detail=str(exc))


@router.get("/my-channel")
async def my_voice_channel(
    guild_id: int,
    user: CurrentUser = Depends(section),
    bot: Any = Depends(get_bot),
) -> dict[str, Any] | None:
    """The viewer's current voice channel — the default REC target."""
    guild = bot.get_guild(guild_id) if bot else None
    member = guild.get_member(user.discord_id) if guild else None
    voice = getattr(member, "voice", None)
    channel = getattr(voice, "channel", None) if voice is not None else None
    if channel is None:
        return None
    return {"channel_id": str(channel.id), "channel_name": channel.name}


@router.get("/active")
async def active_recording(
    guild_id: int,
    user: CurrentUser = Depends(section),
    recorder: Any = Depends(get_recorder),
) -> dict[str, Any] | None:
    if recorder is None:
        return None
    return recorder.active_payload(guild_id)


@router.get("/{recording_id}")
async def recording_details(
    guild_id: int,
    recording_id: int,
    user: CurrentUser = Depends(section),
    db: Database = Depends(get_db),
    config: Config = Depends(get_config),
    bot: Any = Depends(get_bot),
) -> dict[str, Any]:
    recording = await db.get_recording(recording_id, guild_id)
    if recording is None:
        raise HTTPException(status_code=404, detail="Recording not found")
    segments = _load_file_segments(config, guild_id, recording_id)
    if segments is None:
        segments = await db.get_segments(recording_id)
    speakers: dict[int, str] = {}
    for seg in segments:
        try:
            uid = int(seg["user_id"])
        except (KeyError, TypeError, ValueError):
            continue
        name = seg.get("username")
        existing_name = speakers.get(uid)
        if existing_name is None or (
            existing_name.startswith("user ") and name and not name.startswith("user ")
        ):
            speakers[uid] = name or f"user {uid}"
    directory = _recording_dir(config, guild_id, recording_id)
    # Speakers with audio on disk (the transcript may lag the files).
    for audio_file in sorted(directory.glob("*.opus")) + sorted(directory.glob("*.wav")):
        try:
            if audio_file.stem == "mixed":
                continue
            uid = int(audio_file.stem)
            speakers.setdefault(uid, f"user {uid}")
        except ValueError:
            pass
    # Resolve raw fallback names against the guild member cache or Discord API
    guild = bot.get_guild(guild_id) if bot else None
    resolved: list[dict[str, Any]] = []
    for uid, name in speakers.items():
        member = guild.get_member(uid) if guild else None
        user_obj = None
        if not member and bot:
            if bot.user and bot.user.id == uid:
                member = guild.me if guild else None
            if not member:
                user_obj = bot.get_user(uid)
                if not user_obj:
                    try:
                        user_obj = await bot.fetch_user(uid)
                    except Exception:
                        pass

        display_name = name
        avatar_url = None
        is_bot = False
        if member:
            display_name = member.display_name
            avatar_url = member.display_avatar.url if getattr(member, "display_avatar", None) else None
            is_bot = bool(getattr(member, "bot", False))
        elif user_obj:
            display_name = (
                getattr(user_obj, "global_name", None)
                or getattr(user_obj, "display_name", None)
                or user_obj.name
            )
            avatar_url = user_obj.display_avatar.url if getattr(user_obj, "display_avatar", None) else None
            is_bot = bool(getattr(user_obj, "bot", False))
        elif bot and bot.user and bot.user.id == uid:
            display_name = bot.user.display_name or str(bot.user)
            avatar_url = bot.user.display_avatar.url if getattr(bot.user, "display_avatar", None) else None
            is_bot = True

        resolved.append(
            {
                "user_id": str(uid),
                "username": display_name,
                "avatar_url": avatar_url,
                "is_bot": is_bot,
            }
        )
    recording["speakers"] = resolved
    recording["has_mixed_audio"] = (directory / "mixed.opus").is_file() or (directory / "mixed.wav").is_file()
    return recording


@router.patch("/{recording_id}")
async def update_recording_metadata(
    guild_id: int,
    recording_id: int,
    payload: UpdateRecordingPayload,
    user: CurrentUser = Depends(section),
    db: Database = Depends(get_db),
) -> dict[str, Any]:
    recording = await db.get_recording(recording_id, guild_id)
    if recording is None:
        raise HTTPException(status_code=404, detail="Recording not found")
    if str(recording["started_by"]) != str(user.discord_id) and not user.is_superadmin:
        raise HTTPException(status_code=403, detail="Forbidden")
    updated = await db.update_recording_metadata(
        recording_id,
        guild_id,
        title=payload.title,
        prompt=payload.prompt,
        language=payload.language,
    )
    if updated is None:
        raise HTTPException(status_code=404, detail="Recording not found")
    return updated


@router.post("/{recording_id}/retranscribe")
async def retranscribe_recording(
    guild_id: int,
    recording_id: int,
    payload: RetranscribePayload = RetranscribePayload(),
    user: CurrentUser = Depends(section),
    db: Database = Depends(get_db),
    recorder: Any = Depends(get_recorder),
) -> dict[str, Any]:
    if recorder is None:
        raise HTTPException(status_code=503, detail="Recorder service is not available")
    recording = await db.get_recording(recording_id, guild_id)
    if recording is None:
        raise HTTPException(status_code=404, detail="Recording not found")
    if str(recording["started_by"]) != str(user.discord_id) and not user.is_superadmin:
        raise HTTPException(status_code=403, detail="Forbidden")
    try:
        return await recorder.retranscribe(
            recording_id=recording_id,
            guild_id=guild_id,
            prompt=payload.prompt,
            language=payload.language,
        )
    except RecordingError as exc:
        raise HTTPException(status_code=400, detail=str(exc))


@router.post("/{recording_id}/retranscribe-range")
async def retranscribe_recording_range(
    guild_id: int,
    recording_id: int,
    payload: RetranscribeRangePayload,
    user: CurrentUser = Depends(section),
    db: Database = Depends(get_db),
    recorder: Any = Depends(get_recorder),
) -> list[dict[str, Any]]:
    if recorder is None:
        raise HTTPException(status_code=503, detail="Recorder service is not available")
    recording = await db.get_recording(recording_id, guild_id)
    if recording is None:
        raise HTTPException(status_code=404, detail="Recording not found")
    if str(recording["started_by"]) != str(user.discord_id) and not user.is_superadmin:
        raise HTTPException(status_code=403, detail="Forbidden")
    try:
        user_id_val: int | None = None
        if payload.user_id is not None:
            raw_uid = str(payload.user_id).strip()
            if raw_uid.isdigit():
                user_id_val = int(raw_uid)
        return await recorder.retranscribe_range(
            recording_id=recording_id,
            guild_id=guild_id,
            start_s=payload.start_s,
            end_s=payload.end_s,
            user_id=user_id_val,
            language=payload.language,
            prompt=payload.prompt,
        )
    except RecordingError as exc:
        raise HTTPException(status_code=400, detail=str(exc))


@router.get("/{recording_id}/draft")
async def recording_draft_catchup(
    guild_id: int,
    recording_id: int,
    since_seq: int = 0,
    user: CurrentUser = Depends(section),
    recorder: Any = Depends(get_recorder),
) -> dict[str, Any]:
    """Replay buffered live-draft segments since a sequence number."""
    if recorder is None:
        return {"segments": [], "last_seq": 0}
    session = recorder.session(guild_id)
    if session is None or session.recording_id != recording_id:
        return {"segments": [], "last_seq": 0}
    return await recorder.draft_catchup(recording_id, since_seq)


@router.get("/{recording_id}/peaks")
async def recording_peaks(
    guild_id: int,
    recording_id: int,
    user_id: str = "mixed",
    buckets: int = 400,
    user: CurrentUser = Depends(section),
    db: Database = Depends(get_db),
    config: Config = Depends(get_config),
) -> dict[str, Any]:
    """Downsampled amplitude peaks (0..1) for waveform rendering, cached on disk."""
    if user_id != "mixed":
        parts = [p.strip() for p in user_id.split(",") if p.strip()]
        if not parts or not all(p.isdigit() for p in parts):
            raise HTTPException(status_code=400, detail="Invalid user_id parameter")
    recording = await db.get_recording(recording_id, guild_id)
    if recording is None:
        raise HTTPException(status_code=404, detail="Recording not found")
    buckets = max(50, min(buckets, 4000))
    directory = _recording_dir(config, guild_id, recording_id)

    # Resolve the audio source first: its mtime keys the cache so stale
    # flat peaks (e.g. computed before a re-transcribe) never resurface.
    source: Path | None = None
    use_opus = False
    if user_id == "mixed":
        for candidate in (directory / "mixed.opus", directory / "mixed.wav"):
            if candidate.is_file():
                source = candidate
                use_opus = candidate.suffix == ".opus"
                break
    elif "," in user_id:
        from app.core.services.recorder_utils import mix_speaker_tracks

        uids = [u.strip() for u in user_id.split(",") if u.strip().isdigit()]
        if uids:
            mixed_custom = await asyncio.to_thread(mix_speaker_tracks, directory, uids)
            if mixed_custom and mixed_custom.is_file():
                source = mixed_custom
                use_opus = mixed_custom.suffix == ".opus"
    else:
        clean_uid = user_id.strip()
        candidates = [directory / f"{clean_uid}.opus", directory / f"{clean_uid}.wav"]
        for candidate in candidates:
            if candidate.is_file():
                source = candidate
                use_opus = candidate.suffix == ".opus"
                break
    if source is None:
        # Fall back to mixed or the first per-speaker file on disk.
        for candidate in (directory / "mixed.opus", directory / "mixed.wav"):
            if candidate.is_file():
                source = candidate
                use_opus = candidate.suffix == ".opus"
                break
    if source is None:
        for candidate in sorted(directory.glob("*.opus")) + sorted(directory.glob("*.wav")):
            if candidate.stem != "mixed":
                source = candidate
                use_opus = candidate.suffix == ".opus"
                break
    if source is None:
        raise HTTPException(status_code=404, detail="Audio not found")

    import hashlib

    clean_key = (
        hashlib.md5(user_id.encode("utf-8")).hexdigest()[:12]
        if ("," in user_id or len(user_id) > 24)
        else user_id
    )
    cache = directory / f"peaks_{clean_key}_{buckets}_{int(source.stat().st_mtime)}.json"
    return await asyncio.to_thread(_compute_peaks_sync, source, cache, use_opus, buckets)


def _compute_peaks_sync(source: Path, cache: Path, use_opus: bool, buckets: int) -> dict[str, Any]:
    if cache.is_file():
        try:
            return {"peaks": json.loads(cache.read_text(encoding="utf-8")), "cached": True}
        except Exception:
            pass

    import numpy as np

    peaks: list[float] = []
    if use_opus:
        import subprocess

        if not shutil.which("ffmpeg"):
            raise HTTPException(status_code=500, detail="ffmpeg not installed")
        # Fast single-pass decode to 8kHz s16le mono for waveform visualization
        cmd = [
            "ffmpeg",
            "-nostdin",
            "-threads",
            "1",
            "-i",
            str(source),
            "-f",
            "s16le",
            "-ac",
            "1",
            "-ar",
            "8000",
            "-",
        ]
        res = subprocess.run(cmd, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=30)
        if res.returncode == 0 and res.stdout:
            raw_samples = np.frombuffer(res.stdout, dtype=np.int16).astype(np.float32) / 32768.0
            if len(raw_samples) > 0:
                chunks = np.array_split(raw_samples, buckets)
                raw_peaks = [float(np.max(np.abs(c))) if len(c) else 0.0 for c in chunks]
                max_peak = max(raw_peaks) if raw_peaks else 0.0
                if max_peak > 1e-4:
                    peaks = [round(min(p / max_peak, 1.0), 3) for p in raw_peaks]
                else:
                    peaks = [0.0] * buckets
        if not peaks:
            peaks = [0.0] * buckets
    else:
        # WAV: single pass over frames, bucket by frame ranges (bounded RAM).
        import wave as _wave

        frames_total = 0
        n_channels = 1
        try:
            with _wave.open(str(source), "rb") as wf:
                frames_total = wf.getnframes()
                n_channels = wf.getnchannels()
        except Exception:
            pass
        if frames_total <= 0:
            raise HTTPException(status_code=404, detail="Audio not found")
        frames_per_bucket = max(1, frames_total // buckets)
        raw_peaks = []
        with _wave.open(str(source), "rb") as wf:
            for i in range(buckets):
                off = i * frames_per_bucket
                count = min(frames_per_bucket, frames_total - off)
                if count <= 0:
                    raw_peaks.append(0.0)
                    continue
                wf.setpos(off)
                raw = wf.readframes(count)
                samples = np.frombuffer(raw[: (len(raw) // 2) * 2], dtype=np.int16).astype(np.float32)
                if n_channels == 2:
                    samples = samples.reshape(-1, 2).mean(axis=1)
                peak = float(np.max(np.abs(samples)) / 32768.0) if len(samples) else 0.0
                raw_peaks.append(peak)
        max_peak = max(raw_peaks) if raw_peaks else 0.0
        if max_peak > 1e-4:
            peaks = [round(min(p / max_peak, 1.0), 3) for p in raw_peaks]
        else:
            peaks = [0.0] * buckets

    try:
        cache.write_text(json.dumps(peaks), encoding="utf-8")
    except Exception:
        pass
    return {"peaks": peaks, "cached": False}


@router.get("/{recording_id}/transcript")
async def recording_transcript(
    guild_id: int,
    recording_id: int,
    fmt: str = "segments",  # segments (phrases with nested words) | words (flat timeline)
    user: CurrentUser = Depends(section),
    db: Database = Depends(get_db),
    config: Config = Depends(get_config),
) -> list[dict[str, Any]]:
    recording = await db.get_recording(recording_id, guild_id)
    if recording is None:
        raise HTTPException(status_code=404, detail="Recording not found")
    segments = _load_file_segments(config, guild_id, recording_id)
    if segments is None:
        segments = await db.get_segments(recording_id)
    for seg in segments:
        seg["user_id"] = str(seg["user_id"])
    if fmt == "words":
        # Flat per-word timeline across all speakers — for karaoke-style
        # UIs, seeking and word-level analytics.
        words: list[dict[str, Any]] = []
        for seg in segments:
            for w in seg.get("words", []):
                words.append(
                    {
                        "w": w["w"],
                        "start": w["start"],
                        "end": w["end"],
                        "user_id": str(seg["user_id"]),
                        "username": seg.get("username", ""),
                    }
                )
        words.sort(key=lambda w: w["start"])
        return words
    return segments


@router.get("/{recording_id}/download")
async def recording_download(
    guild_id: int,
    recording_id: int,
    fmt: str = "txt",
    user: CurrentUser = Depends(section),
    db: Database = Depends(get_db),
    config: Config = Depends(get_config),
) -> Response:
    recording = await db.get_recording(recording_id, guild_id)
    if recording is None:
        raise HTTPException(status_code=404, detail="Recording not found")
    directory = _recording_dir(config, guild_id, recording_id)
    if fmt == "srt":
        srt_file = directory / "transcript.srt"
        if srt_file.is_file():
            content = await asyncio.to_thread(srt_file.read_text, encoding="utf-8")
            return PlainTextResponse(
                content,
                media_type="application/x-subrip",
                headers={"Content-Disposition": f'attachment; filename="recording-{recording_id}.srt"'},
            )
        segments = _load_file_segments(config, guild_id, recording_id)
        if segments is None:
            segments = await db.get_segments(recording_id)
        usernames = {s["user_id"]: s.get("username", "") for s in segments}
        return PlainTextResponse(
            format_transcript_srt(segments, usernames),
            media_type="application/x-subrip",
            headers={"Content-Disposition": f'attachment; filename="recording-{recording_id}.srt"'},
        )
    if fmt == "json":
        json_file = directory / "transcript.json"
        if json_file.is_file():
            content = await asyncio.to_thread(json_file.read_text, encoding="utf-8")
            return PlainTextResponse(
                content,
                media_type="application/json",
                headers={"Content-Disposition": f'attachment; filename="recording-{recording_id}.json"'},
            )
        segments = _load_file_segments(config, guild_id, recording_id)
        if segments is None:
            segments = await db.get_segments(recording_id)
        return PlainTextResponse(
            json.dumps(
                {"recording_id": recording_id, "guild_id": str(guild_id), "segments": segments},
                ensure_ascii=False,
                indent=2,
            ),
            media_type="application/json",
            headers={"Content-Disposition": f'attachment; filename="recording-{recording_id}.json"'},
        )
    txt_file = directory / "transcript.txt"
    if txt_file.is_file():
        content = await asyncio.to_thread(txt_file.read_text, encoding="utf-8")
        return PlainTextResponse(
            content,
            media_type="text/plain",
            headers={"Content-Disposition": f'attachment; filename="recording-{recording_id}.txt"'},
        )
    segments = _load_file_segments(config, guild_id, recording_id)
    if segments is None:
        segments = await db.get_segments(recording_id)
    usernames = {s["user_id"]: s.get("username", "") for s in segments}
    return PlainTextResponse(
        format_transcript_txt(segments, usernames),
        media_type="text/plain",
        headers={"Content-Disposition": f'attachment; filename="recording-{recording_id}.txt"'},
    )


@router.get("/{recording_id}/audio")
async def recording_audio_stream(
    guild_id: int,
    recording_id: int,
    user_id: str = "mixed",  # "mixed" for full call mix, specific user_id, or comma-separated user_ids
    user: CurrentUser = Depends(section),
    db: Database = Depends(get_db),
    config: Config = Depends(get_config),
) -> FileResponse:
    if user_id != "mixed":
        parts = [p.strip() for p in user_id.split(",") if p.strip()]
        if not parts or not all(p.isdigit() for p in parts):
            raise HTTPException(status_code=400, detail="Invalid user_id parameter")
    recording = await db.get_recording(recording_id, guild_id)
    if recording is None:
        raise HTTPException(status_code=404, detail="Recording not found")
    directory = _recording_dir(config, guild_id, recording_id)

    # 1. Multiple speakers specified via comma-separated list (e.g. "254560254614831104,1438956688156790985")
    if "," in user_id:
        from app.core.services.recorder_utils import mix_speaker_tracks

        uids = [u.strip() for u in user_id.split(",") if u.strip().isdigit()]
        if uids:
            mixed_custom = await asyncio.to_thread(mix_speaker_tracks, directory, uids)
            if mixed_custom and mixed_custom.is_file():
                return FileResponse(
                    path=mixed_custom,
                    media_type="audio/ogg" if mixed_custom.suffix == ".opus" else "audio/wav",
                    filename=f"recording-{recording_id}-custom.opus",
                    content_disposition_type="inline",
                )

    # 2. Single speaker file
    if user_id != "mixed":
        clean_uid = user_id.strip()
        path_opus = directory / f"{clean_uid}.opus"
        path_wav = directory / f"{clean_uid}.wav"
        if path_opus.is_file():
            return FileResponse(
                path=path_opus,
                media_type="audio/ogg",
                filename=f"recording-{recording_id}-{clean_uid}.opus",
                content_disposition_type="inline",
            )
        if path_wav.is_file():
            return FileResponse(
                path=path_wav,
                media_type="audio/wav",
                filename=f"recording-{recording_id}-{clean_uid}.wav",
                content_disposition_type="inline",
            )

    # 3. Default "mixed" track
    path_opus = directory / "mixed.opus"
    path_wav = directory / "mixed.wav"

    if path_opus.is_file():
        return FileResponse(
            path=path_opus,
            media_type="audio/ogg",
            filename=f"recording-{recording_id}-mixed.opus",
            content_disposition_type="inline",
        )
    if path_wav.is_file():
        return FileResponse(
            path=path_wav,
            media_type="audio/wav",
            filename=f"recording-{recording_id}-mixed.wav",
            content_disposition_type="inline",
        )

    # If mixed audio was requested but doesn't exist, fall back to speaker audio or on-the-fly mix
    if directory.is_dir():
        from app.core.services.recorder_utils import compress_recording_audio

        speaker_opuses = sorted(p for p in directory.glob("*.opus") if p.name != "mixed.opus")
        speaker_wavs = sorted(
            p for p in directory.glob("*.wav") if p.name != "mixed.wav" and p.stat().st_size > 44
        )
        if len(speaker_wavs) > 1:
            try:
                await asyncio.to_thread(compress_recording_audio, directory, timeout=30.0)
                if path_opus.is_file():
                    return FileResponse(
                        path=path_opus,
                        media_type="audio/ogg",
                        filename=f"recording-{recording_id}-mixed.opus",
                        content_disposition_type="inline",
                    )
            except Exception:
                logger.warning("On-the-fly mix failed for recording #%s", recording_id, exc_info=True)
        if speaker_opuses:
            return FileResponse(
                path=speaker_opuses[0],
                media_type="audio/ogg",
                filename=f"recording-{recording_id}-mixed.opus",
                content_disposition_type="inline",
            )
        if speaker_wavs:
            return FileResponse(
                path=speaker_wavs[0],
                media_type="audio/wav",
                filename=f"recording-{recording_id}-mixed.wav",
                content_disposition_type="inline",
            )

    raise HTTPException(status_code=404, detail="Audio file not found")


@router.get("/{recording_id}/audio/{user_id}")
async def recording_audio(
    guild_id: int,
    recording_id: int,
    user_id: str,
    user: CurrentUser = Depends(section),
    db: Database = Depends(get_db),
    config: Config = Depends(get_config),
) -> Response:
    return await recording_audio_stream(
        guild_id=guild_id,
        recording_id=recording_id,
        user_id=str(user_id),
        user=user,
        db=db,
        config=config,
    )


@router.delete("/{recording_id}")
async def delete_recording(
    guild_id: int,
    recording_id: int,
    user: CurrentUser = Depends(section),
    db: Database = Depends(get_db),
    config: Config = Depends(get_config),
    recorder: Any = Depends(get_recorder),
) -> dict[str, str]:
    recording = await db.get_recording(recording_id, guild_id)
    if recording is None:
        raise HTTPException(status_code=404, detail="Recording not found")
    # The person who started it may clean up after themselves; otherwise
    # only a bot super-admin (the section itself is already admin-gated).
    if str(recording["started_by"]) != str(user.discord_id) and not user.is_superadmin:
        raise HTTPException(
            status_code=403, detail="Only the starter or a super-admin can delete a recording"
        )
    if recording["status"] == "recording":
        raise HTTPException(status_code=409, detail="Stop the active recording before deleting it")
    if recorder is not None:
        recorder.cancel_recording(recording_id)
    if not await db.delete_recording(recording_id, guild_id):
        raise HTTPException(status_code=404, detail="Recording not found")
    await asyncio.to_thread(shutil.rmtree, _recording_dir(config, guild_id, recording_id), True)
    return {"status": "ok"}
