from __future__ import annotations

import json
from datetime import timedelta
from typing import Any

from sqlalchemy import delete, func, select

from app.core.db.models import (
    FavoriteTrack,
    LyricsCache,
    MusicSnapshot,
    TrackArtwork,
    UserPlaylist,
    UserPlaylistTrack,
    utcnow,
)
from app.core.db.repositories.base import BaseRepoMixin


class PlaylistRepoMixin(BaseRepoMixin):
    """Database operations for favorites, playlists, snapshots, lyrics, and artwork."""

    async def list_favorites(self, user_id: int, limit: int = 100) -> list[dict[str, Any]]:
        async with self.session_factory() as session:
            result = await session.execute(
                select(FavoriteTrack)
                .where(FavoriteTrack.user_id == user_id)
                .order_by(FavoriteTrack.added_at.desc())
                .limit(limit)
            )
            favorites = [
                {
                    "id": row.id,
                    "title": row.title,
                    "author": row.author,
                    "uri": row.uri,
                    "source": row.source,
                    "length_ms": row.length_ms,
                    "artwork": row.artwork,
                    "added_at": row.added_at.isoformat(),
                }
                for row in result.scalars()
            ]
            await self.fill_track_artworks(favorites)
            return favorites

    async def add_favorite(
        self,
        user_id: int,
        *,
        title: str,
        author: str,
        uri: str,
        source: str,
        length_ms: int,
        artwork: str | None,
    ) -> int:
        async with self.session_factory() as session:
            existing = await session.execute(
                select(FavoriteTrack).where(FavoriteTrack.user_id == user_id, FavoriteTrack.uri == uri)
            )
            row = existing.scalars().first()
            if row is not None:
                row.title = title[:256]
                row.author = author[:256]
                row.source = source[:32]
                row.length_ms = length_ms
                row.artwork = artwork
                await session.commit()
                return row.id
            row = FavoriteTrack(
                user_id=user_id,
                title=title[:256],
                author=author[:256],
                uri=uri[:2048],
                source=source[:32],
                length_ms=length_ms,
                artwork=artwork,
            )
            session.add(row)
            await session.commit()
            return row.id

    async def remove_favorite(self, user_id: int, favorite_id: int) -> bool:
        async with self.session_factory() as session:
            row = await session.get(FavoriteTrack, favorite_id)
            if row is None or row.user_id != user_id:
                return False
            await session.delete(row)
            await session.commit()
            return True

    async def find_favorite_by_uri(self, user_id: int, uris: list[str]) -> dict[str, int]:
        if not uris:
            return {}
        async with self.session_factory() as session:
            result = await session.execute(
                select(FavoriteTrack.uri, FavoriteTrack.id).where(
                    FavoriteTrack.user_id == user_id, FavoriteTrack.uri.in_(uris)
                )
            )
            return {r.uri: r.id for r in result.all()}

    async def create_user_playlist(self, user_id: int, name: str) -> int | None:
        async with self.session_factory() as session:
            exists = await session.execute(
                select(UserPlaylist).where(UserPlaylist.user_id == user_id, UserPlaylist.name == name)
            )
            if exists.scalars().first() is not None:
                return None
            row = UserPlaylist(user_id=user_id, name=name[:100])
            session.add(row)
            await session.commit()
            return row.id

    async def list_user_playlists(self, user_id: int) -> list[dict[str, Any]]:
        async with self.session_factory() as session:
            result = await session.execute(
                select(UserPlaylist).where(UserPlaylist.user_id == user_id).order_by(UserPlaylist.created_at)
            )
            playlists = result.scalars().all()
            if not playlists:
                return []
            counts = await session.execute(
                select(UserPlaylistTrack.playlist_id, func.count(UserPlaylistTrack.id))
                .where(UserPlaylistTrack.playlist_id.in_([p.id for p in playlists]))
                .group_by(UserPlaylistTrack.playlist_id)
            )
            track_counts = dict(counts.all())
            covers = await session.execute(
                select(UserPlaylistTrack.playlist_id, UserPlaylistTrack.position, UserPlaylistTrack.artwork)
                .where(
                    UserPlaylistTrack.playlist_id.in_([p.id for p in playlists]),
                    UserPlaylistTrack.artwork.is_not(None),
                    UserPlaylistTrack.artwork != "",
                )
                .order_by(UserPlaylistTrack.playlist_id, UserPlaylistTrack.position)
            )
            mosaic: dict[int, list[str]] = {}
            for pid, _pos, art in covers.all():
                bucket = mosaic.setdefault(pid, [])
                if art not in bucket:
                    bucket.append(art)
            return [
                {
                    "id": p.id,
                    "name": p.name,
                    "tracks": track_counts.get(p.id, 0),
                    "artworks": mosaic.get(p.id, [])[:4],
                    "artwork": (mosaic.get(p.id) or [None])[0],
                    "created_at": p.created_at.isoformat(),
                }
                for p in playlists
            ]

    async def get_user_playlist(self, user_id: int, playlist_id: int) -> dict[str, Any] | None:
        async with self.session_factory() as session:
            row = await session.get(UserPlaylist, playlist_id)
            if row is None or row.user_id != user_id:
                return None
            tracks = await session.execute(
                select(UserPlaylistTrack)
                .where(UserPlaylistTrack.playlist_id == playlist_id)
                .order_by(UserPlaylistTrack.position, UserPlaylistTrack.id)
            )
            result = {
                "id": row.id,
                "name": row.name,
                "tracks": [
                    {
                        "id": t.id,
                        "position": t.position,
                        "title": t.title,
                        "author": t.author,
                        "uri": t.uri,
                        "source": t.source,
                        "length_ms": t.length_ms,
                        "artwork": t.artwork,
                    }
                    for t in tracks.scalars().all()
                ],
            }
            await self.fill_track_artworks(result["tracks"])
            return result

    async def delete_user_playlist(self, user_id: int, playlist_id: int) -> bool:
        async with self.session_factory() as session:
            row = await session.get(UserPlaylist, playlist_id)
            if row is None or row.user_id != user_id:
                return False
            await session.execute(
                delete(UserPlaylistTrack).where(UserPlaylistTrack.playlist_id == playlist_id)
            )
            await session.delete(row)
            await session.commit()
            return True

    async def add_user_playlist_tracks(
        self, user_id: int, playlist_id: int, tracks: list[dict[str, Any]]
    ) -> tuple[int, int]:
        async with self.session_factory() as session:
            row = await session.get(UserPlaylist, playlist_id)
            if row is None or row.user_id != user_id:
                return (0, 0)
            existing = await session.execute(
                select(UserPlaylistTrack.uri).where(UserPlaylistTrack.playlist_id == playlist_id)
            )
            known = {u for (u,) in existing.all() if u}
            last = await session.execute(
                select(func.max(UserPlaylistTrack.position)).where(
                    UserPlaylistTrack.playlist_id == playlist_id
                )
            )
            position = (last.scalar() or 0) + 1
            added = 0
            skipped = 0
            for t in tracks:
                uri = str(t.get("uri") or "")
                if uri and uri in known:
                    skipped += 1
                    continue
                if uri:
                    known.add(uri)
                session.add(
                    UserPlaylistTrack(
                        playlist_id=playlist_id,
                        position=position,
                        title=str(t.get("title") or "")[:256],
                        author=str(t.get("author") or "")[:256],
                        uri=uri,
                        source=str(t.get("source") or "")[:32],
                        length_ms=int(t.get("length_ms") or 0),
                        artwork=t.get("artwork"),
                    )
                )
                position += 1
                added += 1
            await session.commit()
            return (added, skipped)

    async def get_playlist_by_id(self, playlist_id: int) -> dict[str, Any] | None:
        async with self.session_factory() as session:
            row = await session.get(UserPlaylist, playlist_id)
            if row is None:
                return None
            tracks = await session.execute(
                select(UserPlaylistTrack)
                .where(UserPlaylistTrack.playlist_id == playlist_id)
                .order_by(UserPlaylistTrack.position, UserPlaylistTrack.id)
            )
            result = {
                "id": row.id,
                "name": row.name,
                "tracks": [
                    {
                        "id": t.id,
                        "title": t.title,
                        "author": t.author,
                        "uri": t.uri,
                        "source": t.source,
                        "length_ms": t.length_ms,
                        "artwork": t.artwork,
                    }
                    for t in tracks.scalars().all()
                ],
            }
            await self.fill_track_artworks(result["tracks"])
            return result

    async def remove_user_playlist_track(self, user_id: int, playlist_id: int, track_id: int) -> bool:
        async with self.session_factory() as session:
            playlist = await session.get(UserPlaylist, playlist_id)
            if playlist is None or playlist.user_id != user_id:
                return False
            row = await session.get(UserPlaylistTrack, track_id)
            if row is None or row.playlist_id != playlist_id:
                return False
            await session.delete(row)
            await session.commit()
            return True

    async def save_music_snapshot(self, guild_id: int, data: dict[str, Any]) -> None:
        async with self.session_factory() as session:
            row = await session.get(MusicSnapshot, guild_id)
            if row is None:
                row = MusicSnapshot(guild_id=guild_id)
                session.add(row)
            row.queue = json.dumps(data.get("queue") or [], ensure_ascii=False)
            row.played = json.dumps(data.get("played") or [], ensure_ascii=False)
            row.repeat = str(data.get("repeat") or "off")
            row.voice_channel_id = data.get("voice_channel_id")
            row.effect = data.get("effect")
            row.saved_at = utcnow()
            await session.commit()

    async def delete_music_snapshot(self, guild_id: int) -> None:
        async with self.session_factory() as session:
            row = await session.get(MusicSnapshot, guild_id)
            if row is not None:
                await session.delete(row)
                await session.commit()

    async def load_music_snapshots(self) -> dict[int, dict[str, Any]]:
        async with self.session_factory() as session:
            rows = (await session.execute(select(MusicSnapshot))).scalars().all()
            return {
                row.guild_id: {
                    "queue": json.loads(row.queue or "[]"),
                    "played": json.loads(row.played or "[]"),
                    "repeat": row.repeat,
                    "voice_channel_id": row.voice_channel_id,
                    "effect": row.effect,
                    "saved_at": row.saved_at.isoformat() if row.saved_at else None,
                }
                for row in rows
            }

    @staticmethod
    def lyrics_key(artist: str, title: str) -> str:
        return f"{(artist or '').strip().lower()}|{(title or '').strip().lower()}"[:320]

    async def get_lyrics(self, key: str, max_age_s: float | None = None) -> dict[str, Any] | None:
        async with self.session_factory() as session:
            row = await session.get(LyricsCache, key)
            if row is None:
                return None
            if max_age_s is not None and row.created_at is not None:
                if utcnow() - row.created_at > timedelta(seconds=max_age_s):
                    return None
            return json.loads(row.data)

    async def save_lyrics(self, key: str, data: dict[str, Any]) -> None:
        async with self.session_factory() as session:
            row = await session.get(LyricsCache, key)
            if row is None:
                row = LyricsCache(key=key)
                session.add(row)
            row.data = json.dumps(data, ensure_ascii=False)
            row.created_at = utcnow()
            await session.commit()

    @staticmethod
    def artwork_key(title: str, author: str) -> str:
        return f"{(title or '').strip().lower()}|{(author or '').strip().lower()}"[:320]

    async def upsert_track_artworks(self, pairs: list[tuple[str, str]]) -> None:
        deduped = {k: a for k, a in pairs if k and a}
        if not deduped:
            return
        async with self.session_factory() as session:
            existing_rows = (
                (
                    await session.execute(
                        select(TrackArtwork).where(TrackArtwork.key.in_(list(deduped.keys())))
                    )
                )
                .scalars()
                .all()
            )
            existing = {r.key: r for r in existing_rows}
            for key, artwork in deduped.items():
                row = existing.get(key)
                if row is None:
                    session.add(TrackArtwork(key=key, artwork=artwork))
                elif row.artwork != artwork:
                    row.artwork = artwork
            await session.commit()

    async def get_track_artworks(self, keys: list[str]) -> dict[str, str]:
        keys = [k for k in keys if k]
        if not keys:
            return {}
        async with self.session_factory() as session:
            rows = await session.execute(
                select(TrackArtwork.key, TrackArtwork.artwork).where(TrackArtwork.key.in_(keys))
            )
            return dict(rows.all())

    async def fill_track_artworks(self, rows: list[dict[str, Any]]) -> None:
        missing = [self.artwork_key(r.get("title"), r.get("author")) for r in rows if not r.get("artwork")]
        if not missing:
            return
        try:
            covers = await self.get_track_artworks(missing)
        except Exception:  # noqa: BLE001
            return
        for row in rows:
            if not row.get("artwork"):
                row["artwork"] = covers.get(self.artwork_key(row.get("title"), row.get("author")))
