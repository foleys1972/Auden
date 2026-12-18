from __future__ import annotations

from sqlalchemy import Boolean, Column, String

from backend.db.base import Base
from backend.models.base import TimestampMixin, UUIDPrimaryKeyMixin


class CategorySetting(Base, UUIDPrimaryKeyMixin, TimestampMixin):
    __tablename__ = "category_settings"

    category_name = Column(String(255), nullable=False, unique=True, index=True)
    result_on_match = Column(String(8), nullable=False, default="FAIL")
    description = Column(String(1000), nullable=True)
    active = Column(Boolean, nullable=False, default=True)
