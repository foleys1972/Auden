from __future__ import annotations

from sqlalchemy import Column, Float, ForeignKey, Text, JSON
from sqlalchemy.orm import relationship

from backend.models.base import GUID, TimestampMixin, UUIDPrimaryKeyMixin
from backend.db.base import Base


class TranscriptSegment(Base, UUIDPrimaryKeyMixin, TimestampMixin):
    __tablename__ = "transcript_segments"

    transcript_id = Column(GUID(), ForeignKey("transcripts.id", ondelete="CASCADE"), nullable=False, index=True)
    start = Column(Float, nullable=False)
    end = Column(Float, nullable=False)
    speaker_label = Column(Text, nullable=True)
    text = Column(Text, nullable=False)
    confidence = Column(Float, nullable=True)
    words = Column(JSON, nullable=True)  # Word-level timestamps from WhisperX

    transcript = relationship("Transcript", backref="segments")

