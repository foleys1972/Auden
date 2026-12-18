from __future__ import annotations

from typing import Any, Optional

from sqlalchemy import select
from sqlalchemy.orm import Session

from backend.models.app_setting import AppSetting


class AppSettingRepository:
    def __init__(self, session: Session) -> None:
        self.session = session

    def get(self, key: str) -> Optional[AppSetting]:
        stmt = select(AppSetting).where(AppSetting.key == key)
        res = self.session.execute(stmt)
        return res.scalars().first()

    def upsert(self, key: str, value: Any) -> AppSetting:
        existing = self.get(key)
        if existing is None:
            setting = AppSetting(key=key, value=value)
            self.session.add(setting)
            self.session.flush()
            return setting

        existing.value = value
        self.session.flush()
        return existing

    def list_all(self) -> list[AppSetting]:
        stmt = select(AppSetting).order_by(AppSetting.key.asc())
        res = self.session.execute(stmt)
        return list(res.scalars().all())
