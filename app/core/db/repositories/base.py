from __future__ import annotations

from typing import TYPE_CHECKING

if TYPE_CHECKING:
    from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker


class BaseRepoMixin:
    """Base mixin providing session factory access for domain repositories."""

    session_factory: async_sessionmaker[AsyncSession]
