from __future__ import annotations

import json
import shutil
from pathlib import Path
from typing import TYPE_CHECKING, Any

from fastapi import APIRouter, Depends, HTTPException
from fastapi.responses import FileResponse, PlainTextResponse, Response
from pydantic import BaseModel

from app.api.deps import CurrentUser, get_config, get_db, get_recorder, require_section_access
from app.core.db import Database
from app.core.services.recorder import RecordingError, format_transcript_srt, format_transcript_txt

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
    user_id: int | None = None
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
        if isinstance(data, dict):
            return data.get("segments", [])
        if isinstance(data, list):
            return data
    except Exception:
        return None
    return None


@router.get("")
async def list_recordings(
    guild_id: int,
    limit: int = 50,
    offset: int = 0,
    user: CurrentUser = Depends(section),
    db: Database = Depends(get_db),
) -> list[dict[str, Any]]:
    return await db.list_voice_recordings(guild_id, limit=limit, offset=offset)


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


@router.get("/active")
async def active_recording(
    guild_id: int,
    user: CurrentUser = Depends(section),
    recorder: Any = Depends(get_recorder),
) -> dict[str, Any] | None:
    if recorder is None:
        return None
    session = recorder.session(guild_id)
    if session is None:
        return None
    return {
        "recording_id": session.recording_id,
        "guild_id": session.guild_id,
        "channel_id": session.channel_id,
        "started_by": session.started_by,
        "prompt": getattr(session, "prompt", ""),
        "language": getattr(session, "language", ""),
        "speakers": list(session.usernames.keys()) if getattr(session, "usernames", None) else [],
    }


@router.get("/{recording_id}")
async def recording_details(
    guild_id: int,
    recording_id: int,
    user: CurrentUser = Depends(section),
    db: Database = Depends(get_db),
    config: Config = Depends(get_config),
) -> dict[str, Any]:
    recording = await db.get_recording(recording_id, guild_id)
    if recording is None:
        raise HTTPException(status_code=404, detail="Recording not found")
    segments = _load_file_segments(config, guild_id, recording_id)
    if segments is None:
        segments = await db.get_segments(recording_id)
    speakers: dict[int, str] = {}
    for seg in segments:
        speakers.setdefault(seg["user_id"], seg.get("username") or f"user {seg['user_id']}")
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
    recording["speakers"] = [{"user_id": uid, "username": name} for uid, name in speakers.items()]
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
    if recording["started_by"] != user.discord_id and not user.is_superadmin:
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
    recorder: Any = Depends(get_recorder),
) -> dict[str, Any]:
    if recorder is None:
        raise HTTPException(status_code=503, detail="Recorder service is not available")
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
    recorder: Any = Depends(get_recorder),
) -> list[dict[str, Any]]:
    if recorder is None:
        raise HTTPException(status_code=503, detail="Recorder service is not available")
    try:
        return await recorder.retranscribe_range(
            recording_id=recording_id,
            guild_id=guild_id,
            start_s=payload.start_s,
            end_s=payload.end_s,
            user_id=payload.user_id,
            language=payload.language,
            prompt=payload.prompt,
        )
    except RecordingError as exc:
        raise HTTPException(status_code=400, detail=str(exc))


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
                        "user_id": seg["user_id"],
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
            return PlainTextResponse(
                srt_file.read_text(encoding="utf-8"),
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
            return PlainTextResponse(
                json_file.read_text(encoding="utf-8"),
                media_type="application/json",
                headers={"Content-Disposition": f'attachment; filename="recording-{recording_id}.json"'},
            )
        segments = _load_file_segments(config, guild_id, recording_id)
        if segments is None:
            segments = await db.get_segments(recording_id)
        return PlainTextResponse(
            json.dumps(
                {"recording_id": recording_id, "guild_id": guild_id, "segments": segments},
                ensure_ascii=False,
                indent=2,
            ),
            media_type="application/json",
            headers={"Content-Disposition": f'attachment; filename="recording-{recording_id}.json"'},
        )
    txt_file = directory / "transcript.txt"
    if txt_file.is_file():
        return PlainTextResponse(
            txt_file.read_text(encoding="utf-8"),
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
    user_id: str = "mixed",  # "mixed" for full call mix, or specific numeric user_id
    user: CurrentUser = Depends(section),
    db: Database = Depends(get_db),
    config: Config = Depends(get_config),
) -> FileResponse:
    if user_id != "mixed" and not user_id.isdigit():
        raise HTTPException(status_code=400, detail="Invalid user_id parameter")
    recording = await db.get_recording(recording_id, guild_id)
    if recording is None:
        raise HTTPException(status_code=404, detail="Recording not found")
    directory = _recording_dir(config, guild_id, recording_id)

    # Prefer lightweight .opus, fall back to .wav
    path_opus = directory / f"{user_id}.opus"
    path_wav = directory / f"{user_id}.wav"

    if path_opus.is_file():
        return FileResponse(
            path=path_opus,
            media_type="audio/ogg",
            filename=f"recording-{recording_id}-{user_id}.opus",
            content_disposition_type="inline",
        )
    if path_wav.is_file():
        return FileResponse(
            path=path_wav,
            media_type="audio/wav",
            filename=f"recording-{recording_id}-{user_id}.wav",
            content_disposition_type="inline",
        )
    raise HTTPException(status_code=404, detail="Audio file not found")


@router.get("/{recording_id}/audio/{user_id}")
async def recording_audio(
    guild_id: int,
    recording_id: int,
    user_id: int,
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
) -> dict[str, str]:
    recording = await db.get_recording(recording_id, guild_id)
    if recording is None:
        raise HTTPException(status_code=404, detail="Recording not found")
    # The person who started it may clean up after themselves; otherwise
    # only a bot super-admin (the section itself is already admin-gated).
    if recording["started_by"] != user.discord_id and not user.is_superadmin:
        raise HTTPException(
            status_code=403, detail="Only the starter or a super-admin can delete a recording"
        )
    if not await db.delete_recording(recording_id, guild_id):
        raise HTTPException(status_code=404, detail="Recording not found")
    shutil.rmtree(_recording_dir(config, guild_id, recording_id), ignore_errors=True)
    return {"status": "ok"}
