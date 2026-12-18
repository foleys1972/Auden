from __future__ import annotations

from sqlalchemy import Column, ForeignKey, Integer, String, Text
from sqlalchemy.orm import relationship

from backend.models.base import GUID, TimestampMixin, UUIDPrimaryKeyMixin
from backend.db.base import Base


class Transcript(Base, UUIDPrimaryKeyMixin, TimestampMixin):
    __tablename__ = "transcripts"

    recording_id = Column(GUID(), ForeignKey("recordings.id", ondelete="CASCADE"), nullable=False, index=True)
    transcription_job_id = Column(GUID(), ForeignKey("transcription_jobs.id", ondelete="SET NULL"), nullable=True)
    text = Column(Text, nullable=False)
    summary = Column(Text, nullable=True)
    language = Column(String(16), nullable=True)
    word_count = Column(Integer, nullable=True)

    recording = relationship("Recording", backref="transcript")
    job = relationship("TranscriptionJob", backref="transcript")

