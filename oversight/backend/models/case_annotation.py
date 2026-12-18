from __future__ import annotations

from sqlalchemy import Column, ForeignKey, String, Text
from sqlalchemy.orm import relationship

from backend.db.base import Base
from backend.models.base import TimestampMixin, UUIDPrimaryKeyMixin, GUID


class CaseAnnotation(Base, UUIDPrimaryKeyMixin, TimestampMixin):
    __tablename__ = "case_annotations"

    case_id = Column(GUID(), ForeignKey("cases.id", ondelete="CASCADE"), nullable=False, index=True)
    body = Column(Text, nullable=False)
    created_by = Column(String(255), nullable=True)

    case = relationship("Case", back_populates="annotations")
