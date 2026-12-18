from __future__ import annotations

from typing import Optional

from sqlalchemy import desc, select
from sqlalchemy.orm import Session

from backend.models.case import Case


class CaseRepository:
    def __init__(self, session: Session) -> None:
        self.session = session

    def create(self, *, title: str, description: Optional[str] = None, created_by: Optional[str] = None) -> Case:
        item = Case(title=title, description=description, created_by=created_by)
        self.session.add(item)
        self.session.flush()
        return item

    def get(self, case_id: str) -> Optional[Case]:
        stmt = select(Case).where(Case.id == case_id)
        return self.session.execute(stmt).scalars().first()

    def list(self, *, offset: int = 0, limit: int = 200) -> list[Case]:
        stmt = select(Case).order_by(desc(Case.created_at)).offset(offset).limit(limit)
        return list(self.session.execute(stmt).scalars().all())
