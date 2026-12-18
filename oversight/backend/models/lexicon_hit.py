from __future__ import annotations

from sqlalchemy import Column, Float, ForeignKey, Text
from sqlalchemy.orm import relationship

from backend.models.base import GUID, TimestampMixin, UUIDPrimaryKeyMixin
from backend.db.base import Base


class LexiconHit(Base, UUIDPrimaryKeyMixin, TimestampMixin):
    __tablename__ = "lexicon_hits"

    lexicon_id = Column(GUID(), ForeignKey("lexicons.id", ondelete="CASCADE"), nullable=False, index=True)
    recording_id = Column(GUID(), ForeignKey("recordings.id", ondelete="CASCADE"), nullable=False, index=True)
    transcript_segment_id = Column(GUID(), ForeignKey("transcript_segments.id", ondelete="SET NULL"), nullable=True)
    matched_text = Column(Text, nullable=False)
    excerpt = Column(Text, nullable=True)
    start = Column(Float, nullable=True)
    end = Column(Float, nullable=True)
    confidence = Column(Float, nullable=True)

    lexicon = relationship("Lexicon", back_populates="hits")
    recording = relationship("Recording", back_populates="lexicon_hits")
    segment = relationship("TranscriptSegment", backref="lexicon_hits")

