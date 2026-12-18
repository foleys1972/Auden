from __future__ import annotations

from sqlalchemy import Boolean, Column, ForeignKey, String, Text
from sqlalchemy.orm import relationship

from backend.db.base import Base
from backend.models.base import TimestampMixin, UUIDPrimaryKeyMixin
from backend.models.case_recording import case_recordings


class Case(Base, UUIDPrimaryKeyMixin, TimestampMixin):
    __tablename__ = "cases"

    title = Column(String(255), nullable=False)
    description = Column(Text, nullable=True)

    status = Column(String(32), nullable=False, default="open")

    # Placeholder for future legal hold functionality
    legal_hold = Column(Boolean, nullable=False, default=False)

    created_by = Column(String(255), nullable=True)

    recordings = relationship(
        "Recording",
        secondary=case_recordings,
        back_populates="cases",
        passive_deletes=True,
    )

    annotations = relationship(
        "CaseAnnotation",
        back_populates="case",
        cascade="all, delete-orphan",
        passive_deletes=True,
    )
