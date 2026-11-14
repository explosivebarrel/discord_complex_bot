from __future__ import annotations

import time
from dataclasses import dataclass, field
from typing import Any

VOLUME_MIN, VOLUME_MAX = 0, 1000
PLAYLIST_LIMIT = 100
PLAYED_LIMIT = 20
PLAYLIST_PAGE_SIZE = 50
PLAYLIST_WINDOW = 100
PLAYLIST_SESSION_TTL = 900.0
PLAYLIST_SESSIONS_MAX = 24
TRACK_CACHE_MAX = 1000


@dataclass
class QueueItem:
    """One queued entry.

    A pending item has no track yet: it keeps the page URL and metadata
    and resolves the direct stream right before playback (playlists can
    add a hundred of these in an instant). A resolved item carries the
    ready Playable.
    """

    track: Any | None
    requested_by_id: int
    requested_by_name: str = field(default="")
    source: str = ""
    pending_url: str = ""
    title: str = ""
    author: str = ""
    length: int = 0
    artwork: str | None = None
    is_autoplay: bool = False
    more_from_playlist: tuple[int, int] | None = None
    playlist_url: str = ""
    playlist_source: str = ""

    @property
    def display_title(self) -> str:
        return self.title if self.track is None else self.track.title

    def to_dict(self) -> dict[str, Any]:
        if self.track is not None:
            return {
                "title": self.track.title,
                "author": self.track.author,
                "uri": self.track.uri,
                "length": self.track.length,
                "artwork": self.track.artwork,
                "source": self.source or self.track.source,
                "requested_by": self.requested_by_name,
            }
        base: dict[str, Any] = {
            "title": self.title or self.pending_url,
            "author": self.author,
            "uri": self.pending_url,
            "length": self.length,
            "artwork": self.artwork,
            "source": self.source,
            "requested_by": self.requested_by_name,
            "requested_by_id": self.requested_by_id,
        }
        if self.more_from_playlist is not None:
            base["source"] = "playlist"
            base["playlist_id"] = self.more_from_playlist[0]
            base["playlist_next"] = self.more_from_playlist[1]
            base["playlist_url"] = self.playlist_url
            base["playlist_source"] = self.playlist_source
        return base


class MusicServiceError(Exception):
    """Error in music control. Show the message text to the user."""


@dataclass
class PlaylistSession:
    """A cached flat playlist for the panel browser."""

    id: int
    title: str
    source: str
    url: str
    entries: list[Any]
    created: float

    def expired(self) -> bool:
        return (time.monotonic() - self.created) > PLAYLIST_SESSION_TTL
