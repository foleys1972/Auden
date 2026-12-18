from __future__ import annotations

from typing import Iterable, Sequence
from uuid import UUID

from sqlalchemy import delete

from backend.models.transcript_segment import TranscriptSegment
from backend.repositories.base import BaseRepository


class TranscriptSegmentRepository(BaseRepository[TranscriptSegment]):
    model = TranscriptSegment

    def create_segments(
        self,
        transcript_id: UUID,
        segments: Iterable[dict],
    ) -> Sequence[TranscriptSegment]:
        payload = [{**segment, "transcript_id": transcript_id} for segment in segments]
        return self.create_many(payload)

    def get_by_transcript_id(self, transcript_id: UUID) -> Sequence[TranscriptSegment]:
        """Get all segments for a specific transcript, ordered by start time."""
        return self.list(filters={"transcript_id": str(transcript_id)})

    def delete_for_transcript(self, transcript_id: UUID) -> None:
        statement = delete(TranscriptSegment).where(TranscriptSegment.transcript_id == transcript_id)
        self.session.execute(statement)

