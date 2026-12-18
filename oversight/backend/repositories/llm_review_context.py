from __future__ import annotations

from typing import Sequence

from sqlalchemy import select

from backend.models.llm_review_context import LLMReviewContext
from backend.repositories.base import BaseRepository


class LLMReviewContextRepository(BaseRepository[LLMReviewContext]):
    model = LLMReviewContext

    def list_all(self) -> Sequence[LLMReviewContext]:
        statement = select(LLMReviewContext).order_by(LLMReviewContext.name.asc())
        return self.session.execute(statement).scalars().all()

    def list_active(self) -> Sequence[LLMReviewContext]:
        statement = (
            select(LLMReviewContext)
            .where(LLMReviewContext.active == True)
            .order_by(LLMReviewContext.name.asc())
        )
        return self.session.execute(statement).scalars().all()

    def find_by_name(self, name: str) -> LLMReviewContext | None:
        statement = select(LLMReviewContext).where(LLMReviewContext.name == name)
        return self.session.execute(statement).scalars().first()
