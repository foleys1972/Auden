from __future__ import annotations

from sqlalchemy import Column, ForeignKey, Integer, String

from backend.db.base import Base
from backend.models.base import GUID, TimestampMixin, UUIDPrimaryKeyMixin


class Organisation(Base, UUIDPrimaryKeyMixin, TimestampMixin):
    __tablename__ = "organisations"

    site_id = Column(GUID(), ForeignKey("sites.id", ondelete="CASCADE"), nullable=False, index=True)
    name = Column(String(255), nullable=False, index=True)
    retention_days = Column(Integer, nullable=True)
