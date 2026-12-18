from __future__ import annotations

from sqlalchemy import Column, Integer, String

from backend.db.base import Base
from backend.models.base import TimestampMixin, UUIDPrimaryKeyMixin


class Site(Base, UUIDPrimaryKeyMixin, TimestampMixin):
    __tablename__ = "sites"

    name = Column(String(255), nullable=False, unique=True, index=True)
    retention_days = Column(Integer, nullable=True)
