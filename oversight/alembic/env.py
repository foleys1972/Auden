"""Alembic environment for Auden Oversight.

Run from the command line (`alembic upgrade head`) it connects with the
application's database settings. Run by the application at startup
(`backend.db.migrate`), it is handed the application's own connection.
"""
import os
import sys
from logging.config import fileConfig
from pathlib import Path

from sqlalchemy import engine_from_config
from sqlalchemy import pool

from alembic import context

# Make `backend` importable when alembic is run from the repository root.
sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from backend.config import get_settings  # noqa: E402
from backend.db.base import Base  # noqa: E402
from backend.models import *  # noqa: E402,F401,F403  registers every table

config = context.config

# Only the command line has an ini file. The application keeps its own logging.
if config.config_file_name is not None:
    fileConfig(config.config_file_name)

# A percent sign in a password would otherwise be read as ini interpolation.
config.set_main_option("sqlalchemy.url", get_settings().database_url.replace("%", "%%"))

target_metadata = Base.metadata

# AUDEN_BASELINE_AUTOGEN is set only while the baseline is being generated,
# so that it is written as plain create_table / create_index calls.
_BATCH = os.environ.get("AUDEN_BASELINE_AUTOGEN") != "1"


def run_migrations_offline() -> None:
    """Write the SQL to the output without connecting."""
    context.configure(
        url=config.get_main_option("sqlalchemy.url"),
        target_metadata=target_metadata,
        literal_binds=True,
        dialect_opts={"paramstyle": "named"},
    )
    with context.begin_transaction():
        context.run_migrations()


def _run(connection) -> None:
    context.configure(
        connection=connection,
        target_metadata=target_metadata,
        # SQLite cannot alter most things in place, so changes rebuild the table.
        render_as_batch=_BATCH and connection.dialect.name == "sqlite",
    )
    with context.begin_transaction():
        context.run_migrations()


def run_migrations_online() -> None:
    connection = config.attributes.get("connection")
    if connection is not None:
        _run(connection)
        return

    connectable = engine_from_config(
        config.get_section(config.config_ini_section, {}),
        prefix="sqlalchemy.",
        poolclass=pool.NullPool,
    )
    with connectable.connect() as connection:
        _run(connection)


if context.is_offline_mode():
    run_migrations_offline()
else:
    run_migrations_online()
