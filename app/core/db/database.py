from __future__ import annotations

from typing import Any

from sqlalchemy import event
from sqlalchemy.ext.asyncio import AsyncEngine, async_sessionmaker, create_async_engine

from app.core.config import Config
from app.core.db.models import Base
from app.core.db.repositories import (
    GuildRepoMixin,
    HistoryRepoMixin,
    ModerationRepoMixin,
    PlaylistRepoMixin,
    RecordingsRepoMixin,
    SystemRepoMixin,
)


class Database(
    GuildRepoMixin,
    HistoryRepoMixin,
    ModerationRepoMixin,
    PlaylistRepoMixin,
    RecordingsRepoMixin,
    SystemRepoMixin,
):
    """Core database facade for discord_complex_bot.

    Composed of domain-specific repository mixins:
    - GuildRepoMixin: settings, admin roles, audit logs
    - HistoryRepoMixin: playback history, stats, analytics rollups, panel users
    - ModerationRepoMixin: warnings, recent mod actions
    - PlaylistRepoMixin: favorites, personal playlists, snapshots, lyrics, artwork
    - RecordingsRepoMixin: voice recordings, transcription segments, claim management
    - SystemRepoMixin: system settings, API tokens, availability, notifications, search cache
    """

    def __init__(self, config: Config) -> None:
        self.engine: AsyncEngine = create_async_engine(config.database_url, echo=False)
        if config.database_url.startswith("sqlite"):

            @event.listens_for(self.engine.sync_engine, "connect")
            def _set_sqlite_pragma(dbapi_connection: Any, connection_record: Any) -> None:
                cursor = dbapi_connection.cursor()
                cursor.execute("PRAGMA journal_mode=WAL")
                cursor.execute("PRAGMA synchronous=NORMAL")
                cursor.execute("PRAGMA busy_timeout=5000")
                cursor.execute("PRAGMA foreign_keys=ON")
                cursor.close()

        self.session_factory = async_sessionmaker(self.engine, expire_on_commit=False)

    async def create_all(self) -> None:
        # Helper for development / tests. In production, Alembic migrations are used.
        async with self.engine.begin() as conn:
            await conn.run_sync(Base.metadata.create_all)

            def _migrate_columns(sync_conn: Any) -> None:
                from sqlalchemy import text

                res = sync_conn.execute(text("PRAGMA table_info(voice_recordings)"))
                cols = {row[1] for row in res.fetchall()}
                if cols and "prompt" not in cols:
                    sync_conn.execute(text("ALTER TABLE voice_recordings ADD COLUMN prompt TEXT DEFAULT ''"))
                if cols and "language" not in cols:
                    sync_conn.execute(
                        text("ALTER TABLE voice_recordings ADD COLUMN language VARCHAR(16) DEFAULT ''")
                    )
                if cols and "duration_s" not in cols:
                    sync_conn.execute(
                        text("ALTER TABLE voice_recordings ADD COLUMN duration_s FLOAT NOT NULL DEFAULT 0.0")
                    )

                seg_res = sync_conn.execute(text("PRAGMA table_info(voice_recording_segments)"))
                seg_cols = {row[1] for row in seg_res.fetchall()}
                if seg_cols and "words" not in seg_cols:
                    sync_conn.execute(
                        text(
                            "ALTER TABLE voice_recording_segments "
                            "ADD COLUMN words TEXT NOT NULL DEFAULT '[]'"
                        )
                    )

            await conn.run_sync(_migrate_columns)

    async def dispose(self) -> None:
        await self.engine.dispose()
