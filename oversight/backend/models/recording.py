from __future__ import annotations

from sqlalchemy import Boolean, Column, DateTime, ForeignKey, Integer, String, JSON
from sqlalchemy.orm import relationship

from backend.models.base import TimestampMixin, UUIDPrimaryKeyMixin
from backend.db.base import Base
from backend.models.case_recording import case_recordings


class RecordingStatus(str):
    PENDING = "pending"
    PROCESSING = "processing"
    READY = "ready"
    FAILED = "failed"


class Recording(Base, UUIDPrimaryKeyMixin, TimestampMixin):
    __tablename__ = "recordings"

    # Foreign keys to projects/users - removed until those models exist
    # Can be added back later when Project and User models are created
    project_id = Column(String(36), nullable=True)  # UUID as string for now
    uploader_id = Column(String(36), nullable=True)  # UUID as string for now
    original_filename = Column(String(255), nullable=False)
    storage_uri = Column(String(1024), nullable=False)
    source_format = Column(String(32), nullable=False)
    mime_type = Column(String(128), nullable=True)
    duration_seconds = Column(Integer, nullable=True)
    status = Column(String(32), nullable=False, default=RecordingStatus.PENDING)
    extra = Column(JSON, nullable=True)
    uploaded_at = Column(DateTime(timezone=True), nullable=False)

    legal_hold = Column(Boolean, nullable=False, default=False, index=True)

    # Relationships - commented out until Project and User models exist
    # project = relationship("Project", backref="recordings")
    # uploader = relationship("User", backref="uploads")
    conversion_jobs = relationship(
        "ConversionJob",
        back_populates="recording",
        cascade="all, delete-orphan",
        passive_deletes=True,
    )
    transcription_jobs = relationship(
        "TranscriptionJob",
        back_populates="recording",
        cascade="all, delete-orphan",
        passive_deletes=True,
    )
    lexicon_hits = relationship(
        "LexiconHit",
        back_populates="recording",
        cascade="all, delete-orphan",
        passive_deletes=True,
    )

    cases = relationship(
        "Case",
        secondary=case_recordings,
        back_populates="recordings",
        passive_deletes=True,
    )

