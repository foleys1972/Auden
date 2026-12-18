from __future__ import annotations

from datetime import datetime, timezone
from typing import Optional
from uuid import UUID

from backend.models.transcription_job import TranscriptionJob, TranscriptionJobStatus
from backend.repositories.base import BaseRepository


class TranscriptionJobRepository(BaseRepository[TranscriptionJob]):
    model = TranscriptionJob

    def create_job(
        self,
        *,
        recording_id: UUID,
        conversion_job_id: Optional[UUID],
        model_size: str,
        language: Optional[str],
        translate: bool,
    ) -> TranscriptionJob:
        return self.create(
            recording_id=recording_id,
            conversion_job_id=conversion_job_id,
            model_size=model_size,
            language=language,
            translate=translate,
        )

    def mark_started(self, job: TranscriptionJob) -> TranscriptionJob:
        return self.update(job, status=TranscriptionJobStatus.RUNNING, started_at=datetime.now(timezone.utc))

    def mark_succeeded(self, job: TranscriptionJob, *, transcript_uri: Optional[str]) -> TranscriptionJob:
        return self.update(
            job,
            status=TranscriptionJobStatus.SUCCEEDED,
            finished_at=datetime.now(timezone.utc),
            transcript_uri=transcript_uri,
        )

    def mark_failed(self, job: TranscriptionJob, *, error: str) -> TranscriptionJob:
        return self.update(
            job,
            status=TranscriptionJobStatus.FAILED,
            finished_at=datetime.now(timezone.utc),
            error=error,
        )

