from __future__ import annotations

import uuid

from sqlalchemy import CHAR, Column, DateTime, func
from sqlalchemy.types import TypeDecorator
from sqlalchemy.dialects.postgresql import UUID as PG_UUID

from backend.db.base import Base


class GUID(TypeDecorator):
    """Platform-independent GUID/UUID type."""

    impl = CHAR
    cache_ok = True

    def load_dialect_impl(self, dialect):
        if dialect.name == "postgresql":
            # Use PostgreSQL native UUID type
            return dialect.type_descriptor(PG_UUID(as_uuid=True))
        return dialect.type_descriptor(CHAR(36))

    def process_bind_param(self, value, dialect):
        if value is None:
            return value
        if dialect.name == "postgresql":
            # For PostgreSQL, pass UUID objects directly
            if isinstance(value, uuid.UUID):
                return value
            if isinstance(value, str):
                return uuid.UUID(value)
            return uuid.UUID(str(value))
        else:
            # For SQLite, always return a plain string
            if isinstance(value, uuid.UUID):
                return str(value)
            if isinstance(value, str):
                return value
            return str(value)

    def process_result_value(self, value, dialect):
        if value is None:
            return value
        # PostgreSQL returns UUID objects when as_uuid=True
        if isinstance(value, uuid.UUID):
            return value
        # Convert string to UUID
        return uuid.UUID(str(value))


class TimestampMixin:
    created_at = Column(DateTime(timezone=True), server_default=func.now(), nullable=False)
    updated_at = Column(DateTime(timezone=True), server_default=func.now(), onupdate=func.now(), nullable=False)


class UUIDPrimaryKeyMixin:
    id = Column(GUID(), primary_key=True, default=uuid.uuid4)

