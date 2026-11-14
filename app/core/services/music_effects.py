from __future__ import annotations

from typing import TYPE_CHECKING, Any

import wavelink

from app.core.services.music_types import MusicServiceError

if TYPE_CHECKING:
    pass

EFFECT_PRESETS: dict[str, str] = {
    "none": "Clear",
    "nightcore": "Nightcore",
    "slowed": "Slowed",
    "chipmunk": "Chipmunk",
    "deep": "Deep voice",
    "speed15": "×1.5 speed",
    "bass": "Bass boost",
    "underwater": "Underwater",
    "8d": "8D audio",
    "robot": "Robot",
    "karaoke": "Karaoke",
}


class MusicEffectsMixin:
    """Effects and Lavalink audio filter presets."""

    EFFECT_PRESETS = EFFECT_PRESETS
    effects: dict[int, str]

    def get_player(self, guild_id: int) -> Any: ...

    def _effect_filters(self, preset: str) -> wavelink.Filters | None:
        """Build the filter payload; None clears everything back to plain."""
        f = wavelink.Filters()
        if preset == "nightcore":
            f.timescale.set(speed=1.25, pitch=1.22)
        elif preset == "slowed":
            f.timescale.set(speed=0.82, pitch=0.85)
        elif preset == "chipmunk":
            f.timescale.set(speed=1.3, pitch=1.7)
        elif preset == "deep":
            f.timescale.set(pitch=0.7)
        elif preset == "speed15":
            f.timescale.set(rate=1.5)
        elif preset == "bass":
            f.equalizer.set(
                bands=[{"band": n, "gain": g} for n, g in ((0, 0.5), (1, 0.45), (2, 0.3), (3, 0.15))]
            )
        elif preset == "underwater":
            f.low_pass.set(smoothing=250.0)
            f.tremolo.set(frequency=2.0, depth=0.3)
        elif preset == "8d":
            f.rotation.set(rotationHz=0.15)
        elif preset == "robot":
            f.vibrato.set(frequency=8.0, depth=0.9)
            f.tremolo.set(frequency=6.0, depth=0.5)
        elif preset == "karaoke":
            f.karaoke.set(level=1.0, monoLevel=1.0, filterBand=220.0, filterWidth=100.0)
        else:
            return None
        return f

    async def set_effect(self, guild_id: int, name: str) -> None:
        if name not in self.EFFECT_PRESETS:
            raise MusicServiceError("Unknown effect.")
        player = self.get_player(guild_id)
        if player is None:
            raise MusicServiceError("Bot is not connected to a voice channel.")
        await player.set_filters(self._effect_filters(name), seek=True)
        self.effects[guild_id] = name
