from __future__ import annotations

from sqlalchemy import Boolean, Column, DateTime, ForeignKey, String, Text
from sqlalchemy.orm import relationship

from backend.models.base import GUID, TimestampMixin, UUIDPrimaryKeyMixin
from backend.db.base import Base


class TranscriptionJobStatus(str):
    PENDING = "pending"
    RUNNING = "running"
    SUCCEEDED = "succeeded"
    FAILED = "failed"
    CANCELED = "canceled"


class TranscriptionJob(Base, UUIDPrimaryKeyMixin, TimestampMixin):
    __tablename__ = "transcription_jobs"

    recording_id = Column(GUID(), ForeignKey("recordings.id", ondelete="CASCADE"), nullable=False, index=True)
    conversion_job_id = Column(GUID(), ForeignKey("conversion_jobs.id", ondelete="SET NULL"), nullable=True)
    model_size = Column(String(32), nullable=False, default="base")
    language = Column(String(16), nullable=True)
    translate = Column(Boolean, nullable=False, default=False)
    status = Column(String(32), nullable=False, default=TranscriptionJobStatus.PENDING)
    error = Column(Text, nullable=True)
    started_at = Column(DateTime(timezone=True), nullable=True)
    finished_at = Column(DateTime(timezone=True), nullable=True)
    transcript_uri = Column(String(1024), nullable=True)

    recording = relationship("Recording", back_populates="transcription_jobs")
    conversion_job = relationship("ConversionJob", back_populates="transcription_jobs")

