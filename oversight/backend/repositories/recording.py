from __future__ import annotations

from datetime import datetime, timezone
from typing import Any, Optional
from uuid import UUID

from sqlalchemy import select
from sqlalchemy.orm import selectinload

from backend.models.recording import Recording, RecordingStatus
from backend.repositories.base import BaseRepository


class RecordingRepository(BaseRepository[Recording]):
    model = Recording

    def create_recording(
        self,
        *,
        project_id: Optional[UUID],
        uploader_id: Optional[UUID],
        original_filename: str,
        storage_uri: str,
        source_format: str,
        mime_type: Optional[str] = None,
        status: str = RecordingStatus.PENDING,
        uploaded_at: Optional[datetime] = None,
        duration_seconds: Optional[int] = None,
        extra: Optional[dict[str, Any]] = None,
    ) -> Recording:
        timestamp = uploaded_at or datetime.now(timezone.utc)
        recording = Recording(
            project_id=project_id,
            uploader_id=uploader_id,
            original_filename=original_filename,
            storage_uri=storage_uri,
            source_format=source_format,
            mime_type=mime_type,
            status=status,
            uploaded_at=timestamp,
            duration_seconds=duration_seconds,
            extra=extra,
        )
        self.session.add(recording)
        self.session.flush()
        return recording

    def update_status(
        self,
        recording: Recording,
        *,
        status: str,
        duration_seconds: Optional[int] = None,
        extra: Optional[dict[str, Any]] = None,
    ) -> Recording:
        # Refresh the object to ensure we have the latest state
        try:
            self.session.refresh(recording)
        except Exception:
            # If refresh fails, try to merge the object
            recording = self.session.merge(recording)
        
        recording.status = status
        if duration_seconds is not None:
            recording.duration_seconds = duration_seconds
        if extra is not None:
            recording.extra = {**(recording.extra or {}), **extra}
        
        try:
            self.session.flush()
        except Exception as e:
            # If flush fails, try to merge and update again
            recording = self.session.merge(recording)
            recording.status = status
            if duration_seconds is not None:
                recording.duration_seconds = duration_seconds
            if extra is not None:
                recording.extra = {**(recording.extra or {}), **extra}
            self.session.flush()
        
        return recording

    def list_recent(self, *, limit: int = 20) -> list[Recording]:
        statement = (
            select(Recording)
            .options(
                selectinload(Recording.conversion_jobs),
                selectinload(Recording.transcription_jobs),
            )
            .order_by(Recording.created_at.desc())
            .limit(limit)
        )
        return list(self.session.execute(statement).scalars().all())

