from __future__ import annotations

import json
from datetime import datetime
from typing import Any

from sqlalchemy import delete, func, select

from app.core.db.models import (
    AvailabilityRollup,
    AvailabilitySample,
    Notification,
    SearchCache,
    SystemSetting,
    UserApiToken,
    utcnow,
)
from app.core.db.repositories.base import BaseRepoMixin


class SystemRepoMixin(BaseRepoMixin):
    """Database operations for system settings, API tokens, availability, cache, notifications."""

    async def get_system_setting(self, key: str) -> dict[str, Any] | None:
        async with self.session_factory() as session:
            row = await session.get(SystemSetting, key)
            return json.loads(row.value) if row is not None else None

    async def set_system_setting(self, key: str, value: dict[str, Any]) -> None:
        async with self.session_factory() as session:
            row = await session.get(SystemSetting, key)
            val_json = json.dumps(value, ensure_ascii=False)
            if row is None:
                row = SystemSetting(key=key, value=val_json)
                session.add(row)
            else:
                row.value = val_json
            await session.commit()

    async def delete_system_setting(self, key: str) -> None:
        async with self.session_factory() as session:
            row = await session.get(SystemSetting, key)
            if row is not None:
                await session.delete(row)
                await session.commit()

    async def create_user_api_token(
        self, token_hash: str, *, discord_id: int, username: str, global_name: str, label: str
    ) -> None:
        async with self.session_factory() as session:
            session.add(
                UserApiToken(
                    id=token_hash,
                    discord_id=discord_id,
                    username=username[:128],
                    global_name=global_name[:128],
                    label=label[:128],
                )
            )
            await session.commit()

    async def get_user_api_token(self, token_hash: str) -> UserApiToken | None:
        async with self.session_factory() as session:
            return await session.get(UserApiToken, token_hash)

    async def touch_user_api_token(self, token_hash: str) -> None:
        async with self.session_factory() as session:
            row = await session.get(UserApiToken, token_hash)
            if row is not None:
                row.last_used_at = utcnow()
                await session.commit()

    async def list_user_api_tokens(self, discord_id: int) -> list[UserApiToken]:
        async with self.session_factory() as session:
            rows = (
                (
                    await session.execute(
                        select(UserApiToken)
                        .where(UserApiToken.discord_id == discord_id, UserApiToken.revoked == False)  # noqa: E712
                        .order_by(UserApiToken.created_at.desc())
                    )
                )
                .scalars()
                .all()
            )
            return list(rows)

    async def revoke_user_api_token(self, token_hash: str, discord_id: int) -> bool:
        """Revoke only if the key belongs to the caller; True when found."""
        async with self.session_factory() as session:
            row = await session.get(UserApiToken, token_hash)
            if row is None or row.discord_id != discord_id:
                return False
            row.revoked = True
            await session.commit()
            return True

    async def revoke_user_api_token_by_prefix(self, id_prefix: str, discord_id: int) -> bool:
        async with self.session_factory() as session:
            rows = (
                (
                    await session.execute(
                        select(UserApiToken).where(
                            UserApiToken.discord_id == discord_id,
                            UserApiToken.revoked == False,  # noqa: E712
                        )
                    )
                )
                .scalars()
                .all()
            )
            row = next((r for r in rows if r.id.startswith(id_prefix)), None)
            if row is None:
                return False
            row.revoked = True
            await session.commit()
            return True

    async def add_availability_sample(self, statuses: dict[str, int | None], details: dict[str, Any]) -> None:
        """One probe pass: per-service 2=up / 1=degraded / 0=down / NULL=n/a."""
        async with self.session_factory() as session:
            session.add(AvailabilitySample(ts=utcnow(), details=json.dumps(details), **statuses))
            await session.commit()

    async def availability_samples_between(self, start: datetime, end: datetime) -> list[AvailabilitySample]:
        async with self.session_factory() as session:
            rows = await session.execute(
                select(AvailabilitySample)
                .where(AvailabilitySample.ts >= start, AvailabilitySample.ts < end)
                .order_by(AvailabilitySample.ts)
            )
            return list(rows.scalars())

    async def availability_last_rollup_hour(self) -> datetime | None:
        async with self.session_factory() as session:
            row = await session.execute(select(func.max(AvailabilityRollup.hour_start)))
            return row.scalar_one_or_none()

    async def upsert_availability_rollup(
        self, hour_start: datetime, service: str, counts: dict[str, int]
    ) -> None:
        async with self.session_factory() as session:
            row = await session.get(AvailabilityRollup, (hour_start, service))
            if row is None:
                row = AvailabilityRollup(hour_start=hour_start, service=service, **counts)
                session.add(row)
            else:
                for key, value in counts.items():
                    setattr(row, key, value)
            await session.commit()

    async def availability_rollups_since(self, since: datetime) -> list[AvailabilityRollup]:
        async with self.session_factory() as session:
            rows = await session.execute(
                select(AvailabilityRollup)
                .where(AvailabilityRollup.hour_start >= since)
                .order_by(AvailabilityRollup.hour_start)
            )
            return list(rows.scalars())

    async def prune_availability(self, raw_before: datetime, rollup_before: datetime) -> None:
        async with self.session_factory() as session:
            await session.execute(delete(AvailabilitySample).where(AvailabilitySample.ts < raw_before))
            await session.execute(
                delete(AvailabilityRollup).where(AvailabilityRollup.hour_start < rollup_before)
            )
            await session.commit()

    async def get_search_cache(self, key: str) -> dict[str, Any] | None:
        async with self.session_factory() as session:
            row = await session.get(SearchCache, key)
            if row is None:
                return None
            return {"payload": json.loads(row.payload), "created_at": row.created_at}

    async def upsert_search_cache(self, key: str, payload: list[dict[str, Any]]) -> None:
        async with self.session_factory() as session:
            row = await session.get(SearchCache, key)
            if row is None:
                row = SearchCache(key=key, payload=json.dumps(payload))
                session.add(row)
            else:
                row.payload = json.dumps(payload)
                row.created_at = utcnow()
            await session.commit()

    async def prune_search_cache(self, before: datetime) -> None:
        async with self.session_factory() as session:
            await session.execute(delete(SearchCache).where(SearchCache.created_at < before))
            await session.commit()

    async def add_notification(
        self, guild_id: int | None, category: str, title: str, body: str = ""
    ) -> dict[str, Any]:
        async with self.session_factory() as session:
            row = Notification(guild_id=guild_id, category=category, title=title, body=body)
            session.add(row)
            await session.commit()
            return {
                "id": row.id,
                "guild_id": row.guild_id,
                "category": row.category,
                "title": row.title,
                "body": row.body,
                "created_at": row.created_at.isoformat(),
            }

    async def list_notifications(self, limit: int = 30) -> list[dict[str, Any]]:
        async with self.session_factory() as session:
            rows = await session.execute(
                select(Notification)
                .order_by(Notification.created_at.desc(), Notification.id.desc())
                .limit(limit)
            )
            return [
                {
                    "id": r.id,
                    "guild_id": r.guild_id,
                    "category": r.category,
                    "title": r.title,
                    "body": r.body,
                    "created_at": r.created_at.isoformat(),
                }
                for r in rows.scalars()
            ]

    async def prune_notifications(self, before: datetime) -> None:
        async with self.session_factory() as session:
            await session.execute(delete(Notification).where(Notification.created_at < before))
            await session.commit()

    async def clear_notifications(self) -> None:
        async with self.session_factory() as session:
            await session.execute(delete(Notification))
            await session.commit()
