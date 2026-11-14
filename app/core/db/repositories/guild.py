from __future__ import annotations

import json
from typing import Any

from sqlalchemy import select

from app.core.db.models import AuditLog, GuildAdmin, GuildSettings
from app.core.db.repositories.base import BaseRepoMixin


class GuildRepoMixin(BaseRepoMixin):
    """Database operations for guild settings, administrators, and audit logging."""

    async def get_guild_settings(self, guild_id: int) -> GuildSettings:
        async with self.session_factory() as session:
            settings = await session.get(GuildSettings, guild_id)
            if settings is None:
                settings = GuildSettings(guild_id=guild_id)
                session.add(settings)
                await session.commit()
            return settings

    async def update_guild_settings(
        self,
        guild_id: int,
        name: str | None = None,
        default_voice_channel_id: int | None = None,
        admin_role_ids: list[int] | None = None,
        autoplay_enabled: bool | None = None,
        autoplay_query: str | None = None,
        autoplay_playlist_id: int | None = None,
        *,
        clear_autoplay_playlist: bool = False,
        clear_np_channel: bool = False,
        stats_access: str | None = None,
        posts_access: str | None = None,
        moderation_access: str | None = None,
        mod_log_channel_id: int | None = None,
        vote_skip: bool | None = None,
        np_channel_id: int | None = None,
        np_message_id: int | None = None,
        volume_access: str | None = None,
        effects_access: str | None = None,
        queue_clear_access: str | None = None,
        seek_access: str | None = None,
        recordings_access: str | None = None,
    ) -> GuildSettings:
        async with self.session_factory() as session:
            settings = await session.get(GuildSettings, guild_id)
            if settings is None:
                settings = GuildSettings(guild_id=guild_id)
                session.add(settings)
            if name is not None:
                settings.name = name
            if default_voice_channel_id is not None:
                settings.default_voice_channel_id = default_voice_channel_id
            if admin_role_ids is not None:
                settings.admin_role_ids = json.dumps(admin_role_ids)
            if autoplay_enabled is not None:
                settings.autoplay_enabled = autoplay_enabled
            if autoplay_query is not None:
                settings.autoplay_query = autoplay_query
            if clear_autoplay_playlist:
                settings.autoplay_playlist_id = None
            elif autoplay_playlist_id is not None:
                settings.autoplay_playlist_id = autoplay_playlist_id
            if stats_access is not None:
                settings.stats_access = stats_access
            if posts_access is not None:
                settings.posts_access = posts_access
            if moderation_access is not None:
                settings.moderation_access = moderation_access
            if mod_log_channel_id is not None:
                settings.mod_log_channel_id = mod_log_channel_id
            if vote_skip is not None:
                settings.vote_skip = vote_skip
            if clear_np_channel:
                settings.np_channel_id = None
                settings.np_message_id = None
            else:
                if np_channel_id is not None:
                    settings.np_channel_id = np_channel_id
                if np_message_id is not None:
                    settings.np_message_id = np_message_id
            for field, value in (
                ("volume_access", volume_access),
                ("effects_access", effects_access),
                ("queue_clear_access", queue_clear_access),
                ("seek_access", seek_access),
                ("recordings_access", recordings_access),
            ):
                if value is not None:
                    setattr(settings, field, value)
            await session.commit()
            return settings

    async def list_guild_admins(self, guild_id: int) -> list[int]:
        async with self.session_factory() as session:
            result = await session.execute(
                select(GuildAdmin.discord_id).where(GuildAdmin.guild_id == guild_id)
            )
            return [row[0] for row in result.all()]

    async def add_guild_admin(self, guild_id: int, discord_id: int, added_by: int | None) -> None:
        async with self.session_factory() as session:
            exists = await session.get(GuildAdmin, (guild_id, discord_id))
            if exists is None:
                session.add(GuildAdmin(guild_id=guild_id, discord_id=discord_id, added_by=added_by))
                await session.commit()

    async def remove_guild_admin(self, guild_id: int, discord_id: int) -> None:
        async with self.session_factory() as session:
            admin = await session.get(GuildAdmin, (guild_id, discord_id))
            if admin is not None:
                await session.delete(admin)
                await session.commit()

    async def audit(
        self,
        action: str,
        guild_id: int | None = None,
        actor_id: int | None = None,
        actor_kind: str = "user",
        details: dict[str, Any] | None = None,
    ) -> None:
        async with self.session_factory() as session:
            session.add(
                AuditLog(
                    guild_id=guild_id,
                    actor_id=actor_id,
                    actor_kind=actor_kind,
                    action=action,
                    details=json.dumps(details or {}, ensure_ascii=False),
                )
            )
            await session.commit()
