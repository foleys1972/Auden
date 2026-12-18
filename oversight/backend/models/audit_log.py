from __future__ import annotations

from sqlalchemy import Column, Integer, JSON, String

from backend.db.base import Base
from backend.models.base import TimestampMixin, UUIDPrimaryKeyMixin


class AuditLog(Base, UUIDPrimaryKeyMixin, TimestampMixin):
    __tablename__ = "audit_logs"

    method = Column(String(16), nullable=False, index=True)
    path = Column(String(1024), nullable=False, index=True)
    status_code = Column(Integer, nullable=False, index=True)

    # Who made the request. Null for a request made without signing in.
    user_id = Column(String(36), nullable=True, index=True)
    username = Column(String(255), nullable=True, index=True)

    client_host = Column(String(255), nullable=True)
    user_agent = Column(String(512), nullable=True)

    query_params = Column(JSON, nullable=True)
    duration_ms = Column(Integer, nullable=True)
    error = Column(String(2048), nullable=True)
