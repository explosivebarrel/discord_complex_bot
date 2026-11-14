from __future__ import annotations

from datetime import datetime, timedelta, timezone
from typing import Any

from sqlalchemy import func, select

from app.core.db.models import PlayHistory, WebSession
from app.core.db.repositories.base import BaseRepoMixin


class HistoryRepoMixin(BaseRepoMixin):
    """Database operations for playback history, statistics, and panel users."""

    async def add_play_history(
        self,
        guild_id: int,
        *,
        title: str,
        author: str,
        uri: str,
        source: str,
        length_ms: int,
        requested_by_id: int | None,
        requested_by_name: str,
    ) -> None:
        async with self.session_factory() as session:
            session.add(
                PlayHistory(
                    guild_id=guild_id,
                    title=title[:256],
                    author=author[:256],
                    uri=uri[:2048],
                    source=source[:32],
                    length_ms=length_ms,
                    requested_by_id=requested_by_id,
                    requested_by_name=requested_by_name[:128],
                )
            )
            await session.commit()

    async def top_tracks(self, guild_id: int, days: int = 30, limit: int = 10) -> list[dict[str, Any]]:
        since = datetime.now(timezone.utc).replace(tzinfo=None) - timedelta(days=days)
        async with self.session_factory() as session:
            result = await session.execute(
                select(
                    PlayHistory.title,
                    PlayHistory.author,
                    PlayHistory.source,
                    func.count().label("plays"),
                )
                .where(PlayHistory.guild_id == guild_id, PlayHistory.played_at >= since)
                .group_by(PlayHistory.title, PlayHistory.author, PlayHistory.source)
                .order_by(func.count().desc())
                .limit(limit)
            )
            return [
                {"title": r.title, "author": r.author, "source": r.source, "plays": r.plays}
                for r in result.all()
            ]

    async def top_requesters(self, guild_id: int, days: int = 30, limit: int = 10) -> list[dict[str, Any]]:
        since = datetime.now(timezone.utc).replace(tzinfo=None) - timedelta(days=days)
        async with self.session_factory() as session:
            result = await session.execute(
                select(
                    PlayHistory.requested_by_name,
                    func.count().label("plays"),
                )
                .where(PlayHistory.guild_id == guild_id, PlayHistory.played_at >= since)
                .group_by(PlayHistory.requested_by_name)
                .order_by(func.count().desc())
                .limit(limit)
            )
            return [
                {"name": r.requested_by_name or "unknown", "id": None, "plays": r.plays} for r in result.all()
            ]

    async def recent_history(self, guild_id: int, limit: int = 20) -> list[dict[str, Any]]:
        async with self.session_factory() as session:
            result = await session.execute(
                select(PlayHistory)
                .where(PlayHistory.guild_id == guild_id)
                .order_by(PlayHistory.played_at.desc())
                .limit(limit)
            )
            return [
                {
                    "title": row.title,
                    "author": row.author,
                    "source": row.source,
                    "requested_by": row.requested_by_name,
                    "played_at": row.played_at.isoformat(),
                }
                for row in result.scalars()
            ]

    async def plays_by_source(self, guild_id: int, days: int = 30, limit: int = 10) -> list[dict[str, Any]]:
        since = datetime.now(timezone.utc).replace(tzinfo=None) - timedelta(days=days)
        async with self.session_factory() as session:
            result = await session.execute(
                select(PlayHistory.source, func.count().label("plays"))
                .where(PlayHistory.guild_id == guild_id, PlayHistory.played_at >= since)
                .group_by(PlayHistory.source)
                .order_by(func.count().desc())
                .limit(limit)
            )
            return [{"source": r.source or "unknown", "plays": r.plays} for r in result.all()]

    async def top_authors(self, guild_id: int, days: int = 30, limit: int = 10) -> list[dict[str, Any]]:
        since = datetime.now(timezone.utc).replace(tzinfo=None) - timedelta(days=days)
        async with self.session_factory() as session:
            result = await session.execute(
                select(PlayHistory.author, func.count().label("plays"))
                .where(
                    PlayHistory.guild_id == guild_id, PlayHistory.played_at >= since, PlayHistory.author != ""
                )
                .group_by(PlayHistory.author)
                .order_by(func.count().desc())
                .limit(limit)
            )
            return [{"author": r.author, "plays": r.plays} for r in result.all()]

    async def plays_by_day(self, guild_id: int, days: int = 30) -> list[dict[str, Any]]:
        """Per-day play counts for the activity chart, oldest day first."""
        since = datetime.now(timezone.utc).replace(tzinfo=None) - timedelta(days=days)
        async with self.session_factory() as session:
            result = await session.execute(
                select(
                    func.date(PlayHistory.played_at).label("day"),
                    func.count().label("plays"),
                )
                .where(PlayHistory.guild_id == guild_id, PlayHistory.played_at >= since)
                .group_by(func.date(PlayHistory.played_at))
                .order_by(func.date(PlayHistory.played_at))
            )
            return [{"day": str(r.day), "plays": r.plays} for r in result.all()]

    async def history_totals(self, guild_id: int, days: int = 30) -> dict[str, int]:
        since = datetime.now(timezone.utc).replace(tzinfo=None) - timedelta(days=days)
        async with self.session_factory() as session:
            total_all = await session.scalar(
                select(func.count()).select_from(PlayHistory).where(PlayHistory.guild_id == guild_id)
            )
            recent = await session.scalar(
                select(func.count())
                .select_from(PlayHistory)
                .where(PlayHistory.guild_id == guild_id, PlayHistory.played_at >= since)
            )
            unique = await session.scalar(
                select(func.count(func.distinct(PlayHistory.title))).where(PlayHistory.guild_id == guild_id)
            )
            track_length = (PlayHistory.length_ms > 0) & (PlayHistory.length_ms < 86_400_000)
            minutes_30d = await session.scalar(
                select(func.sum(PlayHistory.length_ms)).where(
                    PlayHistory.guild_id == guild_id, PlayHistory.played_at >= since, track_length
                )
            )
            minutes_total = await session.scalar(
                select(func.sum(PlayHistory.length_ms)).where(PlayHistory.guild_id == guild_id, track_length)
            )
            return {
                "plays_total": int(total_all or 0),
                "plays_30d": int(recent or 0),
                "unique_tracks": int(unique or 0),
                "minutes_30d": int(minutes_30d or 0) // 60000,
                "minutes_total": int(minutes_total or 0) // 60000,
            }

    async def list_panel_users(self, limit: int = 200) -> list[dict[str, Any]]:
        """Discord accounts that logged into the panel, latest session first."""
        async with self.session_factory() as session:
            result = await session.execute(
                select(
                    WebSession.discord_id,
                    WebSession.username,
                    WebSession.global_name,
                    WebSession.avatar,
                    func.max(WebSession.created_at).label("last_seen"),
                )
                .group_by(
                    WebSession.discord_id, WebSession.username, WebSession.global_name, WebSession.avatar
                )
                .order_by(func.max(WebSession.created_at).desc())
                .limit(limit)
            )
            return [
                {
                    "id": str(r.discord_id),
                    "username": r.username,
                    "global_name": r.global_name,
                    "avatar": r.avatar,
                }
                for r in result.all()
            ]
