from __future__ import annotations

from typing import Optional
from uuid import UUID

from sqlalchemy import select
from sqlalchemy.orm import Session

from backend.models.llm_call_summary import LLMCallSummary


class LLMCallSummaryRepository:
    def __init__(self, session: Session) -> None:
        self.session = session

    def get_latest_for_recording(self, recording_id: UUID) -> Optional[LLMCallSummary]:
        stmt = (
            select(LLMCallSummary)
            .where(LLMCallSummary.recording_id == recording_id)
            .order_by(LLMCallSummary.created_at.desc())
        )
        return self.session.execute(stmt).scalars().first()

    def create_summary(
        self,
        *,
        recording_id: UUID,
        provider: str,
        model: str,
        overall_risk: str | None,
        summary: str | None,
        raw: str | None,
    ) -> LLMCallSummary:
        item = LLMCallSummary(
            recording_id=recording_id,
            provider=provider,
            model=model,
            overall_risk=overall_risk,
            summary=summary,
            raw=raw,
        )
        self.session.add(item)
        self.session.flush()
        return item
