from __future__ import annotations

import json
from typing import Any

from sqlalchemy import delete, select, text, update

from app.core.db.models import VoiceRecording, VoiceRecordingSegment, utcnow
from app.core.db.repositories.base import BaseRepoMixin


class RecordingsRepoMixin(BaseRepoMixin):
    """Database operations for voice recordings, transcription segments, and claims."""

    async def add_voice_recording(
        self,
        guild_id: int,
        channel_id: int,
        started_by: int,
        title: str,
        prompt: str = "",
        language: str = "",
    ) -> dict[str, Any]:
        async with self.session_factory() as session:
            row = VoiceRecording(
                guild_id=guild_id,
                channel_id=channel_id,
                started_by=started_by,
                title=title,
                prompt=prompt,
                language=language,
            )
            session.add(row)
            await session.commit()
            return self._recording_dict(row)

    async def update_recording_metadata(
        self,
        recording_id: int,
        guild_id: int,
        title: str | None = None,
        prompt: str | None = None,
        language: str | None = None,
    ) -> dict[str, Any] | None:
        async with self.session_factory() as session:
            row = await session.get(VoiceRecording, recording_id)
            if row is None or row.guild_id != guild_id:
                return None
            if title is not None:
                row.title = title
            if prompt is not None:
                row.prompt = prompt
            if language is not None:
                row.language = language
            await session.commit()
            return self._recording_dict(row)

    async def claim_recording_for_transcription(self, recording_id: int, guild_id: int) -> bool:
        async with self.session_factory() as session:
            stmt = (
                update(VoiceRecording)
                .where(
                    VoiceRecording.id == recording_id,
                    VoiceRecording.guild_id == guild_id,
                    VoiceRecording.status.notin_(["queued", "transcribing", "recording"]),
                )
                .values(status="queued")
            )
            result = await session.execute(stmt)
            await session.commit()
            return result.rowcount > 0

    async def update_recording_status(
        self, recording_id: int, status: str, error: str = "", title: str | None = None
    ) -> None:
        async with self.session_factory() as session:
            row = await session.get(VoiceRecording, recording_id)
            if row is None:
                return
            row.status = status
            row.error = error
            if status in ("transcribing", "done", "failed"):
                row.ended_at = utcnow()
            if title is not None:
                row.title = title
            await session.commit()

    async def add_recording_segments(self, recording_id: int, segments: list[dict[str, Any]]) -> None:
        async with self.session_factory() as session:
            for seg in segments:
                words = seg.pop("words", "[]")
                if isinstance(words, list):
                    words = json.dumps(words, ensure_ascii=False)
                session.add(VoiceRecordingSegment(recording_id=recording_id, words=words, **seg))
            await session.commit()

    async def replace_recording_segments_in_range(
        self,
        recording_id: int,
        start_s: float,
        end_s: float,
        new_segments: list[dict[str, Any]],
        user_id: int | None = None,
    ) -> None:
        async with self.session_factory() as session:
            cond = [
                VoiceRecordingSegment.recording_id == recording_id,
                VoiceRecordingSegment.offset_s < end_s,
                (VoiceRecordingSegment.offset_s + VoiceRecordingSegment.duration_s) > start_s,
            ]
            if user_id is not None:
                cond.append(VoiceRecordingSegment.user_id == user_id)
            await session.execute(delete(VoiceRecordingSegment).where(*cond))

            for seg in new_segments:
                seg_dict = dict(seg)
                words = seg_dict.pop("words", "[]")
                if isinstance(words, list):
                    words = json.dumps(words, ensure_ascii=False)
                session.add(VoiceRecordingSegment(recording_id=recording_id, words=words, **seg_dict))
            await session.commit()

    async def list_voice_recordings(
        self, guild_id: int, limit: int = 50, offset: int = 0
    ) -> list[dict[str, Any]]:
        async with self.session_factory() as session:
            rows = await session.execute(
                select(VoiceRecording)
                .where(VoiceRecording.guild_id == guild_id)
                .order_by(VoiceRecording.started_at.desc(), VoiceRecording.id.desc())
                .limit(limit)
                .offset(offset)
            )
            return [self._recording_dict(r) for r in rows.scalars()]

    async def get_recording(self, recording_id: int, guild_id: int) -> dict[str, Any] | None:
        async with self.session_factory() as session:
            row = await session.get(VoiceRecording, recording_id)
            if row is None or row.guild_id != guild_id:
                return None
            return self._recording_dict(row)

    async def get_segments(self, recording_id: int) -> list[dict[str, Any]]:
        async with self.session_factory() as session:
            rows = await session.execute(
                select(VoiceRecordingSegment)
                .where(VoiceRecordingSegment.recording_id == recording_id)
                .order_by(VoiceRecordingSegment.offset_s, VoiceRecordingSegment.id)
            )
            return [
                {
                    "user_id": r.user_id,
                    "username": r.username,
                    "offset_s": r.offset_s,
                    "duration_s": r.duration_s,
                    "text": r.text,
                    "words": json.loads(r.words or "[]"),
                }
                for r in rows.scalars()
            ]

    async def delete_recording(self, recording_id: int, guild_id: int) -> bool:
        async with self.session_factory() as session:
            row = await session.get(VoiceRecording, recording_id)
            if row is None or row.guild_id != guild_id:
                return False
            await session.execute(
                delete(VoiceRecordingSegment).where(VoiceRecordingSegment.recording_id == recording_id)
            )
            await session.delete(row)
            await session.commit()
            return True

    async def fail_stale_recordings(self) -> int:
        async with self.session_factory() as session:
            try:
                res = await session.execute(text("PRAGMA table_info(voice_recordings)"))
                cols = {row[1] for row in res.fetchall()}
                if cols and "prompt" not in cols:
                    await session.execute(
                        text("ALTER TABLE voice_recordings ADD COLUMN prompt TEXT DEFAULT ''")
                    )
                if cols and "language" not in cols:
                    await session.execute(
                        text("ALTER TABLE voice_recordings ADD COLUMN language VARCHAR(16) DEFAULT ''")
                    )
                await session.commit()
            except Exception:
                pass

            result = await session.execute(
                update(VoiceRecording)
                .where(VoiceRecording.status.in_(("recording", "queued", "transcribing")))
                .values(status="failed", error="Interrupted by a bot restart.", ended_at=utcnow())
            )
            await session.commit()
            return result.rowcount

    @staticmethod
    def _recording_dict(row: VoiceRecording) -> dict[str, Any]:
        return {
            "id": row.id,
            "guild_id": row.guild_id,
            "channel_id": row.channel_id,
            "started_by": row.started_by,
            "started_at": row.started_at.isoformat(),
            "ended_at": row.ended_at.isoformat() if row.ended_at else None,
            "status": row.status,
            "error": row.error,
            "title": row.title,
            "prompt": getattr(row, "prompt", "") or "",
            "language": getattr(row, "language", "") or "",
        }
