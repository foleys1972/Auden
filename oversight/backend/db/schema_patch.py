from __future__ import annotations

from typing import Iterable

from sqlalchemy import text
from sqlalchemy.engine import Engine


def _sqlite_has_table(engine: Engine, *, table: str) -> bool:
    with engine.connect() as conn:
        row = conn.execute(
            text("SELECT name FROM sqlite_master WHERE type='table' AND name = :name"),
            {"name": table},
        ).fetchone()
    return row is not None


def _sqlite_has_column(engine: Engine, *, table: str, column: str) -> bool:
    if not _sqlite_has_table(engine, table=table):
        return False
    with engine.connect() as conn:
        rows = conn.execute(text(f"PRAGMA table_info({table})")).fetchall()
    for row in rows:
        # row format: (cid, name, type, notnull, dflt_value, pk)
        if len(row) >= 2 and str(row[1]).lower() == column.lower():
            return True
    return False


def _sqlite_create_table(engine: Engine, *, create_sql: str) -> None:
    with engine.begin() as conn:
        conn.execute(text(create_sql))


def _sqlite_add_column(engine: Engine, *, table: str, column_def_sql: str) -> None:
    with engine.begin() as conn:
        conn.execute(text(f"ALTER TABLE {table} ADD COLUMN {column_def_sql}"))


def apply_schema_patches(engine: Engine) -> None:
    """Add the columns that SQLite databases made before migrations may lack.

    This list is closed. It runs once, when `backend.db.migrate` first meets
    a database with no migration history. Every schema change since is a
    migration in alembic/versions.
    """

    if engine.dialect.name != "sqlite":
        return

    # qa_reports.monitoring_job_id
    if _sqlite_has_table(engine, table="qa_reports"):
        if not _sqlite_has_column(engine, table="qa_reports", column="monitoring_job_id"):
            # GUID is stored as CHAR(36) in SQLite
            _sqlite_add_column(engine, table="qa_reports", column_def_sql="monitoring_job_id CHAR(36)")

    # qa_monitoring_jobs.job_type
    if _sqlite_has_table(engine, table="qa_monitoring_jobs"):
        if not _sqlite_has_column(engine, table="qa_monitoring_jobs", column="job_type"):
            _sqlite_add_column(engine, table="qa_monitoring_jobs", column_def_sql="job_type VARCHAR(32) NOT NULL DEFAULT 'QA'")

    # qa_monitoring_jobs.config
    if _sqlite_has_table(engine, table="qa_monitoring_jobs"):
        if not _sqlite_has_column(engine, table="qa_monitoring_jobs", column="config"):
            # store JSON as TEXT for SQLite
            _sqlite_add_column(engine, table="qa_monitoring_jobs", column_def_sql="config TEXT")

    # qa_monitoring_jobs.folder_id
    if _sqlite_has_table(engine, table="qa_monitoring_jobs"):
        if not _sqlite_has_column(engine, table="qa_monitoring_jobs", column="folder_id"):
            # GUID is stored as CHAR(36) in SQLite
            _sqlite_add_column(engine, table="qa_monitoring_jobs", column_def_sql="folder_id CHAR(36)")

    # sites.retention_days
    if _sqlite_has_table(engine, table="sites"):
        if not _sqlite_has_column(engine, table="sites", column="retention_days"):
            _sqlite_add_column(engine, table="sites", column_def_sql="retention_days INTEGER")

    # organisations.retention_days
    if _sqlite_has_table(engine, table="organisations"):
        if not _sqlite_has_column(engine, table="organisations", column="retention_days"):
            _sqlite_add_column(engine, table="organisations", column_def_sql="retention_days INTEGER")

    # folders.retention_days
    if _sqlite_has_table(engine, table="folders"):
        if not _sqlite_has_column(engine, table="folders", column="retention_days"):
            _sqlite_add_column(engine, table="folders", column_def_sql="retention_days INTEGER")

    # folders.technology_id
    if _sqlite_has_table(engine, table="folders"):
        if not _sqlite_has_column(engine, table="folders", column="technology_id"):
            # GUID is stored as CHAR(36) in SQLite
            _sqlite_add_column(engine, table="folders", column_def_sql="technology_id CHAR(36)")

    # folders.technology_label
    if _sqlite_has_table(engine, table="folders"):
        if not _sqlite_has_column(engine, table="folders", column="technology_label"):
            _sqlite_add_column(engine, table="folders", column_def_sql="technology_label VARCHAR(255)")

    # monitored_users.company_user_id
    if _sqlite_has_table(engine, table="monitored_users"):
        if not _sqlite_has_column(engine, table="monitored_users", column="company_user_id"):
            _sqlite_add_column(engine, table="monitored_users", column_def_sql="company_user_id VARCHAR(255)")

    # recordings.legal_hold
    if _sqlite_has_table(engine, table="recordings"):
        if not _sqlite_has_column(engine, table="recordings", column="legal_hold"):
            _sqlite_add_column(engine, table="recordings", column_def_sql="legal_hold BOOLEAN NOT NULL DEFAULT 0")

    # case_recordings join table (many-to-many)
    if not _sqlite_has_table(engine, table="case_recordings"):
        _sqlite_create_table(
            engine,
            create_sql=(
                "CREATE TABLE case_recordings ("
                "case_id CHAR(36) NOT NULL,"
                "recording_id CHAR(36) NOT NULL,"
                "created_at DATETIME DEFAULT (CURRENT_TIMESTAMP) NOT NULL,"
                "PRIMARY KEY (case_id, recording_id),"
                "FOREIGN KEY(case_id) REFERENCES cases(id) ON DELETE CASCADE,"
                "FOREIGN KEY(recording_id) REFERENCES recordings(id) ON DELETE CASCADE"
                ")"
            ),
        )

    # case_annotations
    if not _sqlite_has_table(engine, table="case_annotations"):
        _sqlite_create_table(
            engine,
            create_sql=(
                "CREATE TABLE case_annotations ("
                "id CHAR(36) NOT NULL,"
                "case_id CHAR(36) NOT NULL,"
                "body TEXT NOT NULL,"
                "created_by VARCHAR(255),"
                "created_at DATETIME DEFAULT (CURRENT_TIMESTAMP) NOT NULL,"
                "updated_at DATETIME DEFAULT (CURRENT_TIMESTAMP) NOT NULL,"
                "PRIMARY KEY (id),"
                "FOREIGN KEY(case_id) REFERENCES cases(id) ON DELETE CASCADE"
                ")"
            ),
        )
