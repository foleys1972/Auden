from __future__ import annotations

from typing import Sequence

from sqlalchemy import select

from backend.models.category_setting import CategorySetting
from backend.repositories.base import BaseRepository


class CategorySettingRepository(BaseRepository[CategorySetting]):
    model = CategorySetting

    def list_all(self) -> Sequence[CategorySetting]:
        statement = select(CategorySetting).order_by(CategorySetting.category_name.asc())
        return self.session.execute(statement).scalars().all()

    def list_active(self) -> Sequence[CategorySetting]:
        statement = (
            select(CategorySetting)
            .where(CategorySetting.active == True)
            .order_by(CategorySetting.category_name.asc())
        )
        return self.session.execute(statement).scalars().all()

    def find_by_category_name(self, category_name: str) -> CategorySetting | None:
        statement = select(CategorySetting).where(CategorySetting.category_name == category_name)
        return self.session.execute(statement).scalars().first()
