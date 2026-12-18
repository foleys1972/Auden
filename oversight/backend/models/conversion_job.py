from __future__ import annotations

from sqlalchemy import Column, DateTime, ForeignKey, String, Text
from sqlalchemy.orm import relationship

from backend.models.base import GUID, TimestampMixin, UUIDPrimaryKeyMixin
from backend.db.base import Base


class ConversionJobStatus(str):
    PENDING = "pending"
    RUNNING = "running"
    SUCCEEDED = "succeeded"
    FAILED = "failed"
    CANCELED = "canceled"


class ConversionJob(Base, UUIDPrimaryKeyMixin, TimestampMixin):
    __tablename__ = "conversion_jobs"

    recording_id = Column(GUID(), ForeignKey("recordings.id", ondelete="CASCADE"), nullable=False, index=True)
    status = Column(String(32), nullable=False, default=ConversionJobStatus.PENDING)
    error = Column(Text, nullable=True)
    started_at = Column(DateTime(timezone=True), nullable=True)
    finished_at = Column(DateTime(timezone=True), nullable=True)
    output_uri = Column(String(1024), nullable=True)

    recording = relationship("Recording", back_populates="conversion_jobs")
    transcription_jobs = relationship(
        "TranscriptionJob",
        back_populates="conversion_job",
        cascade="all, delete-orphan",
        passive_deletes=True,
    )

