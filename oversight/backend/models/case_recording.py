from __future__ import annotations

from sqlalchemy import Column, DateTime, ForeignKey, Table, func

from backend.db.base import Base
from backend.models.base import GUID


case_recordings = Table(
    "case_recordings",
    Base.metadata,
    Column("case_id", GUID(), ForeignKey("cases.id", ondelete="CASCADE"), primary_key=True),
    Column("recording_id", GUID(), ForeignKey("recordings.id", ondelete="CASCADE"), primary_key=True),
    Column("created_at", DateTime(timezone=True), server_default=func.now(), nullable=False),
)
