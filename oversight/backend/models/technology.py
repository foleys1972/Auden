from __future__ import annotations

from sqlalchemy import Boolean, Column, JSON, String, Text

from backend.db.base import Base
from backend.models.base import TimestampMixin, UUIDPrimaryKeyMixin


class Technology(Base, UUIDPrimaryKeyMixin, TimestampMixin):
    __tablename__ = "technologies"

    name = Column(String(255), nullable=False, unique=True, index=True)
    description = Column(Text, nullable=True)
    active = Column(Boolean, nullable=False, default=True)

    # Flexible per-system criteria for parsing/matching metadata (CSV/JSON)
    criteria = Column(JSON, nullable=True)
