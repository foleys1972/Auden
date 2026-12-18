from __future__ import annotations

from typing import Optional, Sequence
from uuid import UUID

from sqlalchemy import select

from backend.models.transcript import Transcript
from backend.repositories.base import BaseRepository


class TranscriptRepository(BaseRepository[Transcript]):
    model = Transcript

    def create_transcript(
        self,
        *,
        recording_id: UUID,
        transcription_job_id: Optional[UUID],
        text: str,
        summary: Optional[str] = None,
        language: Optional[str] = None,
        word_count: Optional[int] = None,
    ) -> Transcript:
        computed_word_count = word_count if word_count is not None else len(text.split())
        return self.create(
            recording_id=recording_id,
            transcription_job_id=transcription_job_id,
            text=text,
            summary=summary,
            language=language,
            word_count=computed_word_count,
        )

    def update_summary(self, transcript: Transcript, summary: str) -> Transcript:
        return self.update(transcript, summary=summary)

    def list_all(self, limit: int = 100, offset: int = 0) -> Sequence[Transcript]:
        """Get all transcripts ordered by creation time (newest first)."""
        statement = (
            select(Transcript)
            .order_by(Transcript.created_at.desc())
            .offset(offset)
            .limit(limit)
        )
        return self.session.execute(statement).scalars().all()

    def get_with_segments(self, transcript_id: UUID) -> Optional[Transcript]:
        statement = select(Transcript).where(Transcript.id == transcript_id)
        return self.session.execute(statement).scalars().first()

    def get_latest_for_recording(self, recording_id: UUID) -> Optional[Transcript]:
        statement = (
            select(Transcript)
            .where(Transcript.recording_id == recording_id)
            .order_by(Transcript.created_at.desc())
        )
        return self.session.execute(statement).scalars().first()

