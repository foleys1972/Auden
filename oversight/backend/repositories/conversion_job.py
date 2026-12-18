from __future__ import annotations

from datetime import datetime, timezone
from uuid import UUID

from backend.models.conversion_job import ConversionJob, ConversionJobStatus
from backend.repositories.base import BaseRepository


class ConversionJobRepository(BaseRepository[ConversionJob]):
    model = ConversionJob

    def create_job(self, *, recording_id: UUID) -> ConversionJob:
        return self.create(recording_id=recording_id)

    def mark_started(self, job: ConversionJob) -> ConversionJob:
        return self.update(job, status=ConversionJobStatus.RUNNING, started_at=datetime.now(timezone.utc))

    def mark_succeeded(self, job: ConversionJob, *, output_uri: str) -> ConversionJob:
        return self.update(
            job,
            status=ConversionJobStatus.SUCCEEDED,
            finished_at=datetime.now(timezone.utc),
            output_uri=output_uri,
        )

    def mark_failed(self, job: ConversionJob, *, error: str) -> ConversionJob:
        return self.update(
            job,
            status=ConversionJobStatus.FAILED,
            finished_at=datetime.now(timezone.utc),
            error=error,
        )

