from __future__ import annotations

from typing import Optional
from uuid import UUID

from backend.models.file_artifact import FileArtifact
from backend.repositories.base import BaseRepository


class FileArtifactRepository(BaseRepository[FileArtifact]):
    model = FileArtifact

    def create_artifact(
        self,
        *,
        kind: str,
        storage_uri: str,
        recording_id: Optional[UUID] = None,
        transcript_id: Optional[UUID] = None,
        mime_type: Optional[str] = None,
    ) -> FileArtifact:
        return self.create(
            kind=kind,
            storage_uri=storage_uri,
            recording_id=recording_id,
            transcript_id=transcript_id,
            mime_type=mime_type,
        )

