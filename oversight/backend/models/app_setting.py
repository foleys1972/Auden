from __future__ import annotations

from sqlalchemy import Column, JSON, String

from backend.db.base import Base
from backend.models.base import TimestampMixin


class AppSetting(Base, TimestampMixin):
    __tablename__ = "app_settings"

    key = Column(String(255), primary_key=True)
    value = Column(JSON, nullable=True)
