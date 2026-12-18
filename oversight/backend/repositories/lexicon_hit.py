from __future__ import annotations

from typing import Iterable
from uuid import UUID

from sqlalchemy import select

from backend.models.lexicon_hit import LexiconHit
from backend.repositories.base import BaseRepository


class LexiconHitRepository(BaseRepository[LexiconHit]):
    model = LexiconHit

    def create_hit(
        self,
        *,
        lexicon_id: UUID,
        recording_id: UUID,
        transcript_segment_id: UUID | None,
        matched_text: str,
        excerpt: str | None = None,
        start: float | None = None,
        end: float | None = None,
        confidence: float | None = None,
    ) -> LexiconHit:
        return self.create(
            lexicon_id=lexicon_id,
            recording_id=recording_id,
            transcript_segment_id=transcript_segment_id,
            matched_text=matched_text,
            excerpt=excerpt,
            start=start,
            end=end,
            confidence=confidence,
        )

    def list_for_recording(self, recording_id: UUID) -> Iterable[LexiconHit]:
        statement = select(LexiconHit).where(LexiconHit.recording_id == recording_id)
        return self.session.execute(statement).scalars().all()

