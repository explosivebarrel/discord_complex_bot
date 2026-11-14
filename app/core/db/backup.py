from __future__ import annotations

import logging
import sqlite3
from datetime import datetime, timezone
from pathlib import Path

logger = logging.getLogger(__name__)


def perform_sqlite_backup(db_file: Path, backup_dir: Path, retention_days: int = 7) -> Path | None:
    """Creates an atomic, consistent online backup of a SQLite database using the SQLite Backup API.

    Safely backs up live SQLite databases in WAL mode without locking or interrupting active transactions.
    Rotates backups older than retention_days.
    """
    if not db_file.is_file():
        return None
    backup_dir.mkdir(parents=True, exist_ok=True)
    timestamp = datetime.now(timezone.utc).strftime("%Y%m%d_%H%M%S")
    dst_path = backup_dir / f"{db_file.stem}_{timestamp}.db"

    try:
        src = sqlite3.connect(str(db_file))
        dst = sqlite3.connect(str(dst_path))
        try:
            src.backup(dst)
        finally:
            dst.close()
            src.close()
        logger.info(
            "SQLite database backed up successfully to %s (%d KB)",
            dst_path.name,
            dst_path.stat().st_size // 1024,
        )
    except Exception:
        logger.exception("Failed to create SQLite backup for %s", db_file)
        dst_path.unlink(missing_ok=True)
        return None

    # Rotate old backups
    if retention_days > 0:
        cutoff = datetime.now(timezone.utc).timestamp() - (retention_days * 86400)
        for old in backup_dir.glob(f"{db_file.stem}_*.db"):
            try:
                if old.stat().st_mtime < cutoff:
                    old.unlink(missing_ok=True)
                    logger.info("Purged old database backup: %s", old.name)
            except OSError:
                pass

    return dst_path
