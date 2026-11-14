from __future__ import annotations

import asyncio
import logging
from collections import deque
from typing import TYPE_CHECKING, Any

from app.core.services.music_types import PLAYED_LIMIT, QueueItem

if TYPE_CHECKING:
    from app.core.db import Database

logger = logging.getLogger(__name__)


class MusicPersistenceMixin:
    """State snapshot persistence, restore on reboot, and marker rebinding."""

    queues: dict[int, deque[QueueItem]]
    current_items: dict[int, QueueItem]
    played: dict[int, deque[QueueItem]]
    repeat_modes: dict[int, str]
    effects: dict[int, str]
    pending_rejoin: dict[int, dict[str, Any]]
    np_recreate: set[int]
    rejoined: bool
    bot: Any
    db: Database

    def get_player(self, guild_id: int) -> Any: ...
    def _played_key(self, item: QueueItem) -> str: ...
    async def connect(self, guild_id: int, channel_id: int, requester_id: int) -> Any: ...
    async def set_effect(self, guild_id: int, name: str) -> None: ...
    async def open_playlist(self, query: str, source: str) -> Any: ...
    def _playlist_marker(self, *args: Any, **kwargs: Any) -> QueueItem: ...

    @staticmethod
    def _item_from_payload(d: dict[str, Any]) -> QueueItem:
        if d.get("source") == "playlist" and d.get("playlist_id") is not None:
            return QueueItem(
                track=None,
                requested_by_id=int(d.get("requested_by_id") or 0),
                requested_by_name=str(d.get("requested_by") or ""),
                source="playlist",
                title=str(d.get("title") or ""),
                more_from_playlist=(int(d["playlist_id"]), int(d.get("playlist_next") or 0)),
                playlist_url=str(d.get("playlist_url") or ""),
                playlist_source=str(d.get("playlist_source") or ""),
            )
        return QueueItem(
            track=None,
            requested_by_id=int(d.get("requested_by_id") or 0),
            requested_by_name=str(d.get("requested_by") or ""),
            source=str(d.get("source") or ""),
            pending_url=str(d.get("uri") or ""),
            title=str(d.get("title") or ""),
            author=str(d.get("author") or ""),
            length=int(d.get("length") or 0),
            artwork=d.get("artwork"),
        )

    def _guild_state_payload(self, guild_id: int) -> dict[str, Any] | None:
        """The snapshot to save, or None when the guild has nothing worth keeping."""
        queue_items = list(self.queues.get(guild_id) or [])
        current = self.current_items.get(guild_id)
        if (
            current is not None
            and current.track is not None
            and not current.is_autoplay
            and current.more_from_playlist is None
        ):
            queue_items = [current] + queue_items
        history = list(self.played.get(guild_id) or [])
        repeat = self.repeat_modes.get(guild_id, "off")
        player = self.get_player(guild_id) if self.bot is not None else None
        if not queue_items and not history and repeat == "off":
            return None
        return {
            "queue": [i.to_dict() for i in queue_items],
            "played": [i.to_dict() for i in reversed(history)],
            "repeat": repeat,
            "voice_channel_id": player.channel.id if player is not None and player.channel else None,
            "effect": self.effects.get(guild_id),
        }

    async def persist_state(self) -> None:
        """Write the music state of every guild into the database."""
        guilds = (
            set(self.queues)
            | set(self.current_items)
            | set(self.played)
            | {g for g, m in self.repeat_modes.items() if m != "off"}
        )
        saved: set[int] = set()
        for gid in guilds:
            payload = self._guild_state_payload(gid)
            if payload is None:
                continue
            await self.db.save_music_snapshot(gid, payload)
            saved.add(gid)
        for gid in await self.db.load_music_snapshots():
            if gid not in saved:
                await self.db.delete_music_snapshot(gid)

    async def restore_state(self) -> None:
        """Rebuild queues, history and repeat modes saved before a restart."""
        snapshots = await self.db.load_music_snapshots()
        markers: list[tuple[int, QueueItem]] = []
        for raw_gid, data in snapshots.items():
            gid = int(raw_gid)
            queue_items = [self._item_from_payload(d) for d in data.get("queue") or []]
            if queue_items:
                self.queues[gid] = deque(queue_items)
                markers.extend((gid, it) for it in queue_items if it.more_from_playlist is not None)
            history = [self._item_from_payload(d) for d in reversed(data.get("played") or [])]
            if history:
                seen: set[str] = set()
                deduped: list[QueueItem] = []
                for it in reversed(history):
                    key = self._played_key(it)
                    if key in seen:
                        continue
                    seen.add(key)
                    deduped.append(it)
                self.played[gid] = deque(reversed(deduped[-PLAYED_LIMIT:]), maxlen=PLAYED_LIMIT)
            repeat = data.get("repeat")
            if repeat in ("off", "one", "all") and repeat != "off":
                self.repeat_modes[gid] = repeat
            if data.get("voice_channel_id"):
                self.pending_rejoin[gid] = {
                    "channel_id": int(data["voice_channel_id"]),
                    "effect": data.get("effect"),
                }
        if markers:
            task = asyncio.create_task(self._rebind_markers(markers))
            task.add_done_callback(lambda t: t.exception() and logger.exception("Marker rebind failed"))

    async def rejoin_voice(self) -> None:
        """Rejoin the voice channels saved before a restart and resume queues."""
        if self.rejoined:
            return
        self.rejoined = True
        for gid, job in list(self.pending_rejoin.items()):
            try:
                await self.connect(gid, int(job["channel_id"]), 0)
                effect = job.get("effect")
                if effect and effect != "none":
                    await self.set_effect(gid, effect)
                self.np_recreate.add(gid)
                logger.info("Rejoined voice in guild %s after restart", gid)
            except Exception as exc:  # noqa: BLE001
                logger.warning("Voice rejoin skipped for guild %s: %s", gid, exc)
            finally:
                self.pending_rejoin.pop(gid, None)

    async def _rebind_markers(self, pairs: list[tuple[int, QueueItem]]) -> None:
        changed = False
        for gid, marker in pairs:
            try:
                fresh = await self.open_playlist(marker.playlist_url, marker.playlist_source or "yt")
            except Exception:  # noqa: BLE001
                logger.warning("Could not re-read playlist %s for a marker", marker.playlist_url)
                continue
            queue = self.queues.get(gid)
            if not queue:
                continue
            next_index = marker.more_from_playlist[1]
            for i, it in enumerate(queue):
                if (
                    it.more_from_playlist is not None
                    and it.playlist_url == marker.playlist_url
                    and it.more_from_playlist[1] == next_index
                ):
                    queue[i] = self._playlist_marker(
                        fresh.id,
                        next_index,
                        max(0, len(fresh.entries) - next_index),
                        it.requested_by_id,
                        it.requested_by_name,
                        url=fresh.url,
                        source=fresh.source,
                    )
                    changed = True
                    break
        if changed:
            await self.persist_state()

    async def periodic_persist(self, interval: float = 15.0) -> None:
        while True:
            await asyncio.sleep(interval)
            try:
                await self.persist_state()
            except Exception:  # noqa: BLE001
                logger.exception("Failed to persist the music state")
