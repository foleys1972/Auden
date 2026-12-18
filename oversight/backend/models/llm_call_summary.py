from __future__ import annotations

from sqlalchemy import Column, ForeignKey, String, Text
from sqlalchemy.orm import relationship

from backend.db.base import Base
from backend.models.base import GUID, TimestampMixin, UUIDPrimaryKeyMixin


class LLMCallSummary(Base, UUIDPrimaryKeyMixin, TimestampMixin):
    __tablename__ = "llm_call_summaries"

    recording_id = Column(GUID(), ForeignKey("recordings.id", ondelete="CASCADE"), nullable=False, index=True)
    provider = Column(String(64), nullable=False)
    model = Column(String(128), nullable=False)
    overall_risk = Column(String(32), nullable=True)
    summary = Column(Text, nullable=True)
    raw = Column(Text, nullable=True)

    recording = relationship("Recording", backref="llm_summaries")
