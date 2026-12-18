"""The migrations build the schema the models describe, on new and old databases."""
from __future__ import annotations

import pytest
from alembic.autogenerate import compare_metadata
from alembic.migration import MigrationContext
from sqlalchemy import create_engine, inspect, text

from backend.db.base import Base
from backend.db.migrate import VERSION_TABLE, current_revision, head_revision, upgrade_database


@pytest.fixture()
def engine(tmp_path):
    eng = create_engine(f"sqlite:///{(tmp_path / 'schema.db').as_posix()}", future=True)
    try:
        yield eng
    finally:
        eng.dispose()


def _as_before_migrations(engine) -> None:
    """A database as create_all left it: the baseline tables and no migration history."""
    upgrade_database(engine, "0001_baseline")
    with engine.begin() as conn:
        conn.execute(text(f"DROP TABLE {VERSION_TABLE}"))


def _tables(engine) -> set[str]:
    return set(inspect(engine).get_table_names())


def test_new_database_gets_every_table(engine):
    assert upgrade_database(engine) == head_revision()
    assert _tables(engine) == set(Base.metadata.tables) | {VERSION_TABLE}


def test_migrations_match_the_models(engine):
    """Fails when a model changes without a migration to go with it."""
    upgrade_database(engine)
    with engine.connect() as conn:
        diff = compare_metadata(MigrationContext.configure(conn), Base.metadata)
    assert diff == [], f"models and migrations disagree: {diff}"


def test_upgrade_twice_changes_nothing(engine):
    upgrade_database(engine)
    before = _tables(engine)
    assert upgrade_database(engine) == head_revision()
    assert _tables(engine) == before


def test_database_from_before_migrations_is_adopted_with_its_data(engine):
    # Without a table that was added to the models late on.
    _as_before_migrations(engine)
    with engine.begin() as conn:
        conn.execute(text("DROP TABLE capture_reviews"))
        conn.execute(text("INSERT INTO app_settings (key, value) VALUES ('llm.model', '\"kept\"')"))
    assert current_revision(engine) is None

    assert upgrade_database(engine) == head_revision()

    assert "capture_reviews" in _tables(engine)
    with engine.connect() as conn:
        assert conn.execute(text("SELECT value FROM app_settings WHERE key = 'llm.model'")).scalar() == '"kept"'


def test_adopted_database_gains_a_missing_index_and_matches_the_models(engine):
    _as_before_migrations(engine)
    with engine.begin() as conn:
        conn.execute(text("DROP INDEX ix_case_annotations_case_id"))

    upgrade_database(engine)

    names = {index["name"] for index in inspect(engine).get_indexes("case_annotations")}
    assert "ix_case_annotations_case_id" in names
    with engine.connect() as conn:
        assert compare_metadata(MigrationContext.configure(conn), Base.metadata) == []


def test_old_sqlite_database_gains_its_missing_columns(engine):
    _as_before_migrations(engine)
    with engine.begin() as conn:
        conn.execute(text("ALTER TABLE sites DROP COLUMN retention_days"))
    assert "retention_days" not in {c["name"] for c in inspect(engine).get_columns("sites")}

    upgrade_database(engine)

    assert "retention_days" in {c["name"] for c in inspect(engine).get_columns("sites")}


def test_application_database_is_at_head(client):
    from backend.db.session import get_engine

    assert current_revision(get_engine()) == head_revision()
