from __future__ import annotations

from sqlalchemy import Column, ForeignKey, String
from sqlalchemy.orm import relationship

from backend.models.base import GUID, TimestampMixin, UUIDPrimaryKeyMixin
from backend.db.base import Base


class FileArtifact(Base, UUIDPrimaryKeyMixin, TimestampMixin):
    __tablename__ = "file_artifacts"

    recording_id = Column(GUID(), ForeignKey("recordings.id", ondelete="CASCADE"), nullable=True, index=True)
    transcript_id = Column(GUID(), ForeignKey("transcripts.id", ondelete="CASCADE"), nullable=True, index=True)
    kind = Column(String(64), nullable=False)
    storage_uri = Column(String(1024), nullable=False)
    mime_type = Column(String(128), nullable=True)

    recording = relationship("Recording", backref="artifacts")
    transcript = relationship("Transcript", backref="artifacts")

