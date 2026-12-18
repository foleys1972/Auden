from __future__ import annotations

from sqlalchemy import Column, ForeignKey, Integer, String, Text

from backend.db.base import Base
from backend.models.base import GUID, TimestampMixin, UUIDPrimaryKeyMixin


class Folder(Base, UUIDPrimaryKeyMixin, TimestampMixin):
    __tablename__ = "folders"

    organisation_id = Column(GUID(), ForeignKey("organisations.id", ondelete="CASCADE"), nullable=False, index=True)
    technology_id = Column(GUID(), ForeignKey("technologies.id", ondelete="SET NULL"), nullable=True, index=True)

    technology_label = Column(String(255), nullable=True)

    name = Column(String(255), nullable=False, index=True)
    description = Column(Text, nullable=True)
    retention_days = Column(Integer, nullable=True)
