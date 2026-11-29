from __future__ import annotations

import asyncio
import logging
import time
from typing import Any

logger = logging.getLogger(__name__)


class MusicSleepMixin:
    """Sleep timer and fade-out management for music playback."""

    SLEEP_FADE_SECONDS = 15.0

    sleep_tasks: dict[int, asyncio.Task]
    sleep_deadlines: dict[int, float]
    sleep_volume: dict[int, int]

    def get_player(self, guild_id: int) -> Any: ...
    def _require_player(self, guild_id: int) -> Any: ...
    async def notify(self, guild_id: int | None, category: str, title: str, body: str = "") -> None: ...

    def set_sleep(self, guild_id: int, seconds: float | None) -> float | None:
        """Schedule a fade-out + pause; None cancels. Returns the deadline."""
        old_task = self.sleep_tasks.pop(guild_id, None)
        if old_task is not None:
            old_task.cancel()
        if seconds is None:
            self.sleep_deadlines.pop(guild_id, None)
            self.sleep_volume.pop(guild_id, None)
            return None
        deadline = time.monotonic() + seconds
        self.sleep_deadlines[guild_id] = deadline
        self.sleep_tasks[guild_id] = asyncio.create_task(self._sleep_run(guild_id, seconds))
        return deadline

    def cancel_sleep(self, guild_id: int) -> None:
        """Undo a fired sleep timer (the user resumed playback manually)."""
        task = self.sleep_tasks.pop(guild_id, None)
        if task is not None:
            task.cancel()
        self.sleep_deadlines.pop(guild_id, None)
        volume = self.sleep_volume.pop(guild_id, None)
        player = self.get_player(guild_id)
        if volume is not None and player is not None:

            async def _restore_vol() -> None:
                try:
                    await player.set_volume(volume)
                except Exception:  # noqa: BLE001
                    pass

            asyncio.create_task(_restore_vol())

    async def _sleep_run(self, guild_id: int, seconds: float) -> None:
        try:
            player = self._require_player(guild_id)
            fade = min(self.SLEEP_FADE_SECONDS, max(seconds, 0.0))
            base = player.volume or 100
            self.sleep_volume[guild_id] = base
            if fade > 0:
                await asyncio.sleep(seconds - fade)
                steps = 10
                for n in range(1, steps + 1):
                    if guild_id not in self.sleep_deadlines:
                        return
                    await player.set_volume(max(1, round(base * (1.0 - n / steps))))
                    await asyncio.sleep(fade / steps)
            if guild_id not in self.sleep_deadlines:
                return
            if player.playing:
                await player.pause(True)
            await self.notify(guild_id, "player", "Sleep timer", "Playback paused, sleep timer done.")
        except asyncio.CancelledError:
            raise
        except Exception:  # noqa: BLE001
            logger.exception("Sleep timer failed for guild %s", guild_id)
        finally:
            self.sleep_tasks.pop(guild_id, None)

    def sleep_remaining(self, guild_id: int) -> int | None:
        deadline = self.sleep_deadlines.get(guild_id)
        if deadline is None:
            return None
        return max(0, round(deadline - time.monotonic()))
