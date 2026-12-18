"""Bring the database up to the current schema with Alembic.

The application calls `upgrade_database` at startup. A new database is built
from the migrations. A database made before migrations existed is brought in
line first (see `_adopt`), then follows the same migrations.
"""
from __future__ import annotations

import logging
import sys
from pathlib import Path

from alembic import command
from alembic.config import Config
from alembic.script import ScriptDirectory
from sqlalchemy import inspect, text
from sqlalchemy.engine import Engine

from backend.db.schema_patch import apply_schema_patches

logger = logging.getLogger(__name__)

VERSION_TABLE = "alembic_version"


def script_location() -> Path:
    """Where the migration scripts are: the repository, or the packaged copy."""
    if getattr(sys, "frozen", False):
        base = Path(getattr(sys, "_MEIPASS", Path(sys.executable).parent))
        return base / "migrations"
    return Path(__file__).resolve().parents[2] / "alembic"


def _config() -> Config:
    cfg = Config()
    cfg.set_main_option("script_location", str(script_location()).replace("%", "%%"))
    return cfg


def head_revision() -> str | None:
    return ScriptDirectory.from_config(_config()).get_current_head()


def current_revision(engine: Engine) -> str | None:
    with engine.connect() as conn:
        if VERSION_TABLE not in inspect(conn).get_table_names():
            return None
        return conn.execute(text(f"SELECT version_num FROM {VERSION_TABLE}")).scalar()


def _adopt(engine: Engine) -> None:
    """Prepare a database that create_all built, before migrations existed.

    Older SQLite databases lack columns that were added to the models later;
    `apply_schema_patches` adds them. The baseline migration then creates any
    table that is missing and leaves the rest alone.
    """
    logger.info("Database predates migrations; bringing it to the baseline")
    apply_schema_patches(engine)


def upgrade_database(engine: Engine, revision: str = "head") -> str | None:
    """Apply every outstanding migration. Returns the revision the database is at."""
    with engine.connect() as conn:
        tables = set(inspect(conn).get_table_names())
    if tables and VERSION_TABLE not in tables:
        _adopt(engine)

    cfg = _config()
    with engine.begin() as conn:
        cfg.attributes["connection"] = conn
        command.upgrade(cfg, revision)
    return current_revision(engine)
