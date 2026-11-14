from __future__ import annotations

import time
from collections import deque
from typing import TYPE_CHECKING, Any

import wavelink

from app.core.services.music_types import (
    PLAYLIST_PAGE_SIZE,
    PLAYLIST_SESSIONS_MAX,
    PLAYLIST_WINDOW,
    MusicServiceError,
    PlaylistSession,
    QueueItem,
)

if TYPE_CHECKING:
    from app.core.db import Database


class MusicPlaylistMixin:
    """Playlist session caching, browser pagination, and lazy markers."""

    playlist_sessions: dict[int, PlaylistSession]
    _playlist_seq: int
    current_items: dict[int, QueueItem]
    db: Database

    def get_player(self, guild_id: int) -> Any: ...
    def _queue(self, guild_id: int) -> deque[QueueItem]: ...
    def _is_playlist_url(self, query: str) -> bool: ...
    def _detect_source(self, query: str, source: str) -> str: ...
    async def _lavalink_load_with_retry(self, query: str) -> Any: ...
    async def _vk_token(self) -> tuple[str, str]: ...
    async def _vk_playlist_entries(self, token: str, query: str, ua: str = "") -> tuple[str, list[Any]]: ...
    async def _resolve_playlist(self, query: str) -> tuple[str, list[dict[str, Any]]]: ...
    async def _play_item(self, guild_id: int, item: QueueItem) -> None: ...

    def looks_like_playlist(self, query: str, source: str) -> bool:
        return self._is_playlist_url(query) and self._detect_source(query, source) in ("yt", "sc", "ym", "vk")

    async def open_playlist(self, query: str, source: str) -> PlaylistSession:
        """Read a playlist into a cached session for the panel browser."""
        source = self._detect_source(query, source)
        if source == "ym":
            result = await self._lavalink_load_with_retry(query)
            entries = list(getattr(result, "tracks", None) or [])
            title = str(getattr(result, "name", None) or "Playlist")
        elif source == "vk":
            token, ua = await self._vk_token()
            title, entries = await self._vk_playlist_entries(token, query, ua=ua)
            title = title or "Playlist"
        else:
            title, entries = await self._resolve_playlist(query)
            title = title or "Playlist"
        if not entries:
            raise MusicServiceError("The playlist is empty or cannot be read.")
        self._playlist_seq += 1

        session = PlaylistSession(
            id=self._playlist_seq,
            title=title,
            source=source,
            url=query,
            entries=entries[:3000],
            created=time.monotonic(),
        )
        self._store_session(session)
        return session

    def _store_session(self, session: PlaylistSession) -> None:
        for pid in [p for p, s in self.playlist_sessions.items() if s.expired()]:
            del self.playlist_sessions[pid]
        if len(self.playlist_sessions) >= PLAYLIST_SESSIONS_MAX:
            oldest = min(self.playlist_sessions, key=lambda p: self.playlist_sessions[p].created)
            del self.playlist_sessions[oldest]
        self.playlist_sessions[session.id] = session

    def _session(self, playlist_id: int) -> PlaylistSession:
        session = self.playlist_sessions.get(playlist_id)
        if session is None or session.expired():
            raise MusicServiceError("This playlist preview has expired. Open the link again.")
        return session

    def playlist_export(self, playlist_id: int) -> dict[str, Any]:
        """Every entry of an open playlist session, mapped for the personal playlist importer."""
        session = self._session(playlist_id)
        return {
            "title": session.title,
            "source": session.source,
            "tracks": [
                {
                    "title": self._entry_title(e),
                    "author": self._entry_author(e),
                    "uri": self._entry_uri(e),
                    "length_ms": self._entry_length(e),
                    "artwork": self._entry_artwork(e),
                }
                for e in session.entries
            ],
        }

    def playlist_page(self, playlist_id: int, page: int, query: str = "") -> dict[str, Any]:
        """One page of the playlist for the panel browser, with a filter."""
        session = self._session(playlist_id)
        needle = query.strip().lower()
        entries = [
            (i, e)
            for i, e in enumerate(session.entries)
            if not needle or needle in self._entry_title(e).lower() or needle in self._entry_author(e).lower()
        ]
        pages = max(1, -(-len(entries) // PLAYLIST_PAGE_SIZE))
        page = max(0, min(page, pages - 1))
        chunk = entries[page * PLAYLIST_PAGE_SIZE : (page + 1) * PLAYLIST_PAGE_SIZE]
        return {
            "id": session.id,
            "title": session.title,
            "source": session.source,
            "total": len(session.entries),
            "matched": len(entries),
            "page": page,
            "pages": pages,
            "tracks": [
                {
                    "index": i,
                    "title": self._entry_title(e),
                    "author": self._entry_author(e),
                    "length": self._entry_length(e),
                    "artwork": self._entry_artwork(e),
                    "uri": self._entry_uri(e),
                }
                for i, e in chunk
            ],
        }

    @staticmethod
    def _entry_title(entry: Any) -> str:
        return str(entry.title if isinstance(entry, wavelink.Playable) else entry.get("title") or "?")

    @staticmethod
    def _entry_author(entry: Any) -> str:
        return str(
            (entry.author or "") if isinstance(entry, wavelink.Playable) else entry.get("author") or ""
        )

    @staticmethod
    def _entry_length(entry: Any) -> int:
        return int(entry.length if isinstance(entry, wavelink.Playable) else entry.get("duration") or 0)

    @staticmethod
    def _entry_artwork(entry: Any) -> str | None:
        return entry.artwork if isinstance(entry, wavelink.Playable) else entry.get("artwork")

    @staticmethod
    def _entry_uri(entry: Any) -> str:
        return str(entry.uri if isinstance(entry, wavelink.Playable) else entry.get("url") or "")

    def _entry_to_item(
        self, entry: Any, session: PlaylistSession, requester_id: int, requester_name: str
    ) -> QueueItem:
        if isinstance(entry, wavelink.Playable):
            return QueueItem(
                track=entry,
                requested_by_id=requester_id,
                requested_by_name=requester_name,
                source=session.source,
            )
        return QueueItem(
            track=None,
            requested_by_id=requester_id,
            requested_by_name=requester_name,
            source=session.source,
            pending_url=entry.get("url") or "",
            title=self._entry_title(entry),
            author=self._entry_author(entry),
            length=self._entry_length(entry),
            artwork=self._entry_artwork(entry),
        )

    def _playlist_marker(
        self,
        playlist_id: int,
        next_index: int,
        remaining: int,
        requester_id: int,
        requester_name: str,
        url: str = "",
        source: str = "",
    ) -> QueueItem:
        return QueueItem(
            track=None,
            requested_by_id=requester_id,
            requested_by_name=requester_name,
            source="playlist",
            title=f"{remaining} more tracks",
            more_from_playlist=(playlist_id, next_index),
            playlist_url=url,
            playlist_source=source,
        )

    def _expand_marker(self, marker: QueueItem) -> tuple[list[QueueItem], int | None]:
        """The next window of a lazy playlist. None next index = the end."""
        playlist_id, next_index = marker.more_from_playlist or (0, 0)
        session = self.playlist_sessions.get(playlist_id)
        if session is None or session.expired() or next_index >= len(session.entries):
            return [], None
        window = session.entries[next_index : next_index + PLAYLIST_WINDOW]
        items = [
            self._entry_to_item(e, session, marker.requested_by_id, marker.requested_by_name) for e in window
        ]
        new_next = next_index + len(window)
        return items, (new_next if new_next < len(session.entries) else None)

    async def add_playlist_tracks(
        self, guild_id: int, playlist_id: int, indices: list[int], requester_id: int, requester_name: str
    ) -> int:
        """Queue selected playlist tracks (the panel caps the list size)."""
        session = self._session(playlist_id)
        picked = sorted({i for i in indices if 0 <= i < len(session.entries)})[:200]
        if not picked:
            raise MusicServiceError("No tracks selected.")
        player = self.get_player(guild_id)
        queue = self._queue(guild_id)
        was_idle = not queue and (player is None or not player.playing)
        items = [
            self._entry_to_item(session.entries[i], session, requester_id, requester_name) for i in picked
        ]
        queue.extend(items)
        if was_idle and player is not None and items:
            first = queue.popleft()
            self.current_items[guild_id] = first
            await self._play_item(guild_id, first)
        await self.db.audit(
            "music.playlist_add",
            guild_id=guild_id,
            actor_id=requester_id,
            details={"playlist": session.title, "added": len(items)},
        )
        return len(items)

    async def queue_entire_playlist(
        self, guild_id: int, playlist_id: int, requester_id: int, requester_name: str
    ) -> dict[str, Any]:
        """Lazy "add all": the first window now, a marker pulls the rest."""
        session = self._session(playlist_id)
        player = self.get_player(guild_id)
        queue = self._queue(guild_id)
        was_idle = not queue and (player is None or not player.playing)
        window, next_index = self._expand_marker(
            self._playlist_marker(session.id, 0, len(session.entries), requester_id, requester_name)
        )
        if not window:
            raise MusicServiceError("The playlist is empty or cannot be read.")
        queue.extend(window)
        remaining = len(session.entries) - len(window)
        if next_index is not None:
            queue.append(
                self._playlist_marker(
                    session.id,
                    next_index,
                    remaining,
                    requester_id,
                    requester_name,
                    url=session.url,
                    source=session.source,
                )
            )
        if was_idle and player is not None:
            first = queue.popleft()
            self.current_items[guild_id] = first
            await self._play_item(guild_id, first)
        await self.db.audit(
            "music.playlist_add_all",
            guild_id=guild_id,
            actor_id=requester_id,
            details={"playlist": session.title, "total": len(session.entries)},
        )
        return {"queued": len(window), "remaining": remaining, "total": len(session.entries)}

    async def expand_queue_playlist(self, guild_id: int, index: int, requester_id: int) -> dict[str, Any]:
        queue = self._queue(guild_id)
        if index < 0 or index >= len(queue):
            raise MusicServiceError("That queue position does not exist.")
        marker = queue[index]
        if marker.more_from_playlist is None:
            raise MusicServiceError("That entry is not a playlist marker.")
        session = self.playlist_sessions.get(marker.more_from_playlist[0])
        if session is None or session.expired():
            if not marker.playlist_url:
                raise MusicServiceError("This playlist preview has expired. Open the link again.")
            session = await self.open_playlist(marker.playlist_url, marker.playlist_source or "yt")
        next_index = marker.more_from_playlist[1]
        chunk = session.entries[next_index : next_index + PLAYLIST_PAGE_SIZE]
        if not chunk:
            del queue[index]
            return {"expanded": 0, "remaining": 0, "total": len(session.entries)}
        items = [
            self._entry_to_item(e, session, marker.requested_by_id, marker.requested_by_name) for e in chunk
        ]
        del queue[index]
        for offset, it in enumerate(items):
            queue.insert(index + offset, it)
        new_next = next_index + len(chunk)
        remaining = max(0, len(session.entries) - new_next)
        if remaining > 0:
            queue.insert(
                index + len(items),
                self._playlist_marker(
                    session.id,
                    new_next,
                    remaining,
                    marker.requested_by_id,
                    marker.requested_by_name,
                    url=session.url,
                    source=session.source,
                ),
            )
        await self.db.audit(
            "music.playlist_expand",
            guild_id=guild_id,
            actor_id=requester_id,
            details={"playlist": session.title, "expanded": len(items), "remaining": remaining},
        )
        return {"expanded": len(items), "remaining": remaining, "total": len(session.entries)}
