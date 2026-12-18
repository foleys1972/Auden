from __future__ import annotations

from sqlalchemy import Column, ForeignKey, String
from sqlalchemy.orm import relationship

from backend.db.base import Base
from backend.models.base import GUID, TimestampMixin, UUIDPrimaryKeyMixin


class CallTag(Base, UUIDPrimaryKeyMixin, TimestampMixin):
    __tablename__ = "call_tags"

    recording_id = Column(GUID(), ForeignKey("recordings.id", ondelete="CASCADE"), nullable=False, index=True)
    tag = Column(String(128), nullable=False, index=True)
    source = Column(String(32), nullable=False, default="llm", index=True)  # llm|lexicon|manual

    recording = relationship("Recording", backref="call_tags")
