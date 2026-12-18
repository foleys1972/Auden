from __future__ import annotations

from sqlalchemy import Column, Integer, String, Text

from backend.db.base import Base
from backend.models.base import TimestampMixin, UUIDPrimaryKeyMixin


class CaptureReview(Base, UUIDPrimaryKeyMixin, TimestampMixin):
    """AI review of a call that stays in the Auden Capture archive."""

    __tablename__ = "capture_reviews"

    capture_recording_id = Column(Integer, nullable=False, unique=True, index=True)
    title = Column(String(255), nullable=True)
    party = Column(String(255), nullable=True)
    media_type = Column(String(32), nullable=True)
    call_start = Column(String(64), nullable=True)
    status = Column(String(16), nullable=False, index=True)  # reviewed | error
    overall_risk = Column(String(32), nullable=True)
    summary = Column(Text, nullable=True)
    error = Column(Text, nullable=True)
