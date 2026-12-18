from __future__ import annotations

from sqlalchemy import select

from backend.models.technology import Technology
from backend.repositories.base import BaseRepository


class TechnologyRepository(BaseRepository[Technology]):
    model = Technology

    def list_all(self) -> list[Technology]:
        stmt = select(Technology).order_by(Technology.name.asc())
        return list(self.session.execute(stmt).scalars().all())

    def find_by_name(self, name: str) -> Technology | None:
        stmt = select(Technology).where(Technology.name == name)
        return self.session.execute(stmt).scalars().first()
