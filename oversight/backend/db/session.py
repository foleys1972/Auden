from __future__ import annotations

from contextlib import contextmanager
from typing import Generator, Optional

from sqlalchemy import create_engine
from sqlalchemy.engine import Engine
from sqlalchemy.orm import Session, sessionmaker

from backend.config import get_settings

_engine: Optional[Engine] = None
_SessionLocal: Optional[sessionmaker] = None


def _initialise_engine() -> None:
    global _engine, _SessionLocal

    if _engine is not None and _SessionLocal is not None:
        return

    # Use PostgreSQL database URL from settings
    settings = get_settings()
    database_url = settings.database_url

    # For SQLite, use StaticPool with check_same_thread=False to handle concurrent access
    # This allows multiple threads to use the same connection safely
    if database_url.startswith("sqlite"):
        _engine = create_engine(
            database_url,
            connect_args={
                "check_same_thread": False,
                "timeout": 20.0  # Increase timeout for SQLite operations
            },
            pool_pre_ping=True,
            future=True,
            echo=False
        )
    else:
        # For other databases (PostgreSQL, etc.), use default pooling with larger size
        _engine = create_engine(
            database_url,
            pool_size=20,
            max_overflow=30,
            pool_pre_ping=True,
            pool_recycle=3600,
            future=True
        )
    
    _SessionLocal = sessionmaker(bind=_engine, autocommit=False, autoflush=False, future=True)


def get_engine() -> Engine:
    _initialise_engine()
    assert _engine is not None
    return _engine


def get_sessionmaker() -> sessionmaker:
    _initialise_engine()
    assert _SessionLocal is not None
    return _SessionLocal


@contextmanager
def session_scope() -> Generator[Session, None, None]:
    SessionLocal = get_sessionmaker()
    session: Session = SessionLocal()
    try:
        yield session
        session.commit()
    except Exception:
        session.rollback()
        raise
    finally:
        session.close()


def get_db_session() -> Generator[Session, None, None]:
    """FastAPI dependency for database sessions."""
    SessionLocal = get_sessionmaker()
    session: Session = SessionLocal()
    try:
        yield session
    finally:
        session.close()


def reset_engine() -> None:
    """Dispose the current engine/session so the next request rebuilds them."""
    global _engine, _SessionLocal
    if _engine is not None:
        try:
            _engine.dispose()
        except Exception:
            # Ignore dispose errors; a fresh engine will be created next time.
            pass
    _engine = None
    _SessionLocal = None

