import logging
import os
from dataclasses import dataclass, field
from pathlib import Path

from dotenv import load_dotenv

logger = logging.getLogger(__name__)

# Project root: app/core/config.py -> app/core -> app -> root
BASE_DIR = Path(__file__).resolve().parents[2]


def _split_ids(raw: str) -> list[int]:
    return [int(part) for part in raw.replace(",", " ").split() if part.strip()]


@dataclass(frozen=True)
class Config:
    discord_bot_token: str
    discord_client_id: str
    discord_client_secret: str
    discord_redirect_uri: str
    superadmin_ids: list[int]
    session_secret: str
    base_url: str
    database_url: str
    lavalink_host: str
    lavalink_port: int
    lavalink_password: str
    lavalink_secure: bool
    yandex_music_token: str
    vk_music_token: str
    log_level: str
    data_dir: Path = field(default_factory=lambda: BASE_DIR / "data")
    music_library_dir: Path = field(default_factory=lambda: BASE_DIR / "data" / "music")
    # Voice-call recordings (per-speaker wav) and the whisper model cache
    # live under here; /data is bind-mounted so models survive rebuilds.
    recordings_dir: Path = field(default_factory=lambda: BASE_DIR / "data" / "voice")
    max_upload_mb: int = 50
    internal_base_url: str = "http://localhost:8000"
    bot_name: str = "discord_complex_bot"
    # The logged-in browser sidecar (vkresolver/): empty = disabled.
    vk_resolver_url: str = ""
    # Local faster-whisper transcription: model size (tiny/base/small/...)
    # and the spoken language. Empty = auto-detect per recording (the model
    # covers 99 languages; pin one only for a single-language server).
    transcribe_model: str = "small"
    transcribe_language: str = ""
    transcribe_threads: int = 2
    # Lightweight model for the live draft transcription (tiny = fastest).
    transcribe_live_model: str = "tiny"
    # Optional dedicated bot for recordings: recordings then run as a
    # second user and can run while the main bot plays music. Empty =
    # exclusive mode (recording and music share the one voice connection).
    recorder_bot_token: str = ""
    # Dump raw DAVE frames and their decryption results next to each
    # recording (dave_pre_*.bin / dave_post_*.bin) for offline analysis.
    record_debug: bool = False
    record_bots: bool = False
    # Number of days to keep heavy raw .wav files before purging them (keeps .opus intact)
    wav_retention_days: int = 7
    recording_max_hours: int = 6
    recording_min_disk_mb: int = 2048
    # Spectral noise reduction (post-stop, optional): heavy on CPU and can
    # add artifacts; off by default.
    record_denoise: bool = False
    # Optional web analytics (e.g. Umami)
    analytics_url: str = ""
    analytics_website_id: str = ""

    def __repr__(self) -> str:
        return (
            f"Config(bot_name={self.bot_name!r}, base_url={self.base_url!r}, "
            f"lavalink_host={self.lavalink_host!r}:{self.lavalink_port})"
        )


def _int_env(name: str, default: int) -> int:
    raw = os.getenv(name)
    if raw is None or not raw.strip():
        return default
    try:
        return int(raw.strip())
    except ValueError as exc:
        raise RuntimeError(f"Invalid integer for {name}: {raw!r}") from exc


def _clean_token(value: str | None) -> str:
    if not value:
        return ""
    # Strip quotes, whitespace, and filter out any non-printable/control chars (0x00-0x1F, 0x7F)
    return "".join(c for c in str(value).strip().strip("\"'") if 32 < ord(c) < 127)


def load_config() -> Config:
    load_dotenv(BASE_DIR / ".env")
    base_url_value = os.getenv("BASE_URL", "http://localhost:8000")
    data_dir_value = Path(os.getenv("DATA_DIR", str(BASE_DIR / "data")))
    db_url = os.getenv("DATABASE_URL", "sqlite+aiosqlite:///./data/bot.db")
    if "sqlite" in db_url and ":memory:" not in db_url:
        # A relative sqlite path must not depend on the working directory.
        db_path = Path(db_url.split("///", 1)[-1])
        if not db_path.is_absolute():
            db_path = BASE_DIR / db_path
            scheme = db_url.split("://", 1)[0]
            db_url = f"{scheme}:///{db_path.as_posix()}"
        db_path.parent.mkdir(parents=True, exist_ok=True)
    return Config(
        discord_bot_token=_clean_token(os.getenv("DISCORD_BOT_TOKEN")),
        discord_client_id=os.getenv("DISCORD_CLIENT_ID", "").strip(),
        discord_client_secret=os.getenv("DISCORD_CLIENT_SECRET", "").strip(),
        discord_redirect_uri=os.getenv(
            "DISCORD_REDIRECT_URI", "http://localhost:8000/api/auth/callback"
        ).strip(),
        superadmin_ids=_split_ids(os.getenv("SUPERADMIN_IDS", "")),
        session_secret=os.getenv("SESSION_SECRET", "change-me").strip(),
        base_url=base_url_value.strip(),
        database_url=db_url.strip(),
        lavalink_host=os.getenv("LAVALINK_HOST", "localhost").strip(),
        lavalink_port=_int_env("LAVALINK_PORT", 2333),
        lavalink_password=os.getenv("LAVALINK_PASSWORD", "change-me-too").strip(),
        lavalink_secure=os.getenv("LAVALINK_SECURE", "false").strip().lower() == "true",
        yandex_music_token=_clean_token(os.getenv("YANDEX_MUSIC_TOKEN")),
        vk_music_token=_clean_token(os.getenv("VK_MUSIC_TOKEN")),
        vk_resolver_url=os.getenv("VK_RESOLVER_URL", "").strip(),
        log_level=os.getenv("LOG_LEVEL", "INFO").strip().upper(),
        music_library_dir=Path(os.getenv("MUSIC_LIBRARY_DIR", str(data_dir_value / "music")).strip()),
        recordings_dir=Path(os.getenv("RECORDINGS_DIR", str(data_dir_value / "voice")).strip()),
        max_upload_mb=_int_env("MAX_UPLOAD_MB", 50),
        internal_base_url=os.getenv("INTERNAL_BASE_URL", base_url_value).strip(),
        bot_name=os.getenv("BOT_NAME", "discord_complex_bot").strip(),
        transcribe_model=os.getenv("TRANSCRIBE_MODEL", "small").strip(),
        transcribe_live_model=os.getenv("TRANSCRIBE_LIVE_MODEL", "tiny").strip(),
        transcribe_language=os.getenv("TRANSCRIBE_LANGUAGE", "").strip(),
        transcribe_threads=_int_env("TRANSCRIBE_THREADS", 2),
        recorder_bot_token=_clean_token(os.getenv("RECORDER_BOT_TOKEN")),
        record_debug=os.getenv("RECORD_DEBUG", "").strip().lower() in ("1", "true", "yes"),
        record_bots=os.getenv("RECORD_BOTS", "").strip().lower() in ("1", "true", "yes"),
        record_denoise=os.getenv("RECORD_DENOISE", "").strip().lower() in ("1", "true", "yes"),
        wav_retention_days=_int_env("WAV_RETENTION_DAYS", 7),
        recording_max_hours=_int_env("RECORDING_MAX_HOURS", 6),
        recording_min_disk_mb=_int_env("RECORDING_MIN_DISK_MB", 2048),
        analytics_url=os.getenv("ANALYTICS_URL", "").strip(),
        analytics_website_id=os.getenv("ANALYTICS_WEBSITE_ID", "").strip(),
    )


def validate_config(config: Config) -> None:
    """Stop the app at startup if the config is not complete.

    Alembic calls load_config only. The app calls this function before it starts.
    """
    problems = []
    if not config.discord_bot_token:
        problems.append("DISCORD_BOT_TOKEN is not set")
    if not config.discord_client_id:
        problems.append("DISCORD_CLIENT_ID is not set")
    if not config.discord_client_secret:
        problems.append("DISCORD_CLIENT_SECRET is not set")
    if config.session_secret in ("", "change-me"):
        problems.append("SESSION_SECRET is not set (do not use the default value)")
    if problems:
        raise RuntimeError(
            "The config is not complete. Fix these problems in .env and restart:\n  - "
            + "\n  - ".join(problems)
        )
    if not config.superadmin_ids:
        logger.warning("SUPERADMIN_IDS is empty. No user gets super-admin rights in the web panel.")
    if config.lavalink_password in ("", "change-me-too"):
        logger.warning("LAVALINK_PASSWORD is using the default value; set a strong password in .env.")


def setup_logging(level: str) -> None:
    logging.basicConfig(
        level=getattr(logging, level, logging.INFO),
        format="%(asctime)s %(levelname)-8s [%(name)s] %(message)s",
    )
    logging.getLogger("discord").setLevel(logging.INFO)
    logging.getLogger("discord.gateway").setLevel(logging.INFO)
    logging.getLogger("wavelink").setLevel(logging.WARNING)
    logging.getLogger("uvicorn.access").setLevel(logging.WARNING)
