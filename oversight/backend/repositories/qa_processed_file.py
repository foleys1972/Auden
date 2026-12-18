from __future__ import annotations

from typing import Optional

from sqlalchemy import select
from sqlalchemy.orm import Session

from backend.models.qa_processed_file import QAProcessedFile


class QAProcessedFileRepository:
    def __init__(self, session: Session) -> None:
        self.session = session

    def find_by_signature(self, *, monitoring_job_id, source_path: str, file_size: int, mtime: int) -> Optional[QAProcessedFile]:
        stmt = select(QAProcessedFile).where(
            QAProcessedFile.monitoring_job_id == monitoring_job_id,
            QAProcessedFile.source_path == source_path,
            QAProcessedFile.file_size == file_size,
            QAProcessedFile.mtime == mtime,
        )
        res = self.session.execute(stmt)
        return res.scalars().first()

    def create(
        self,
        *,
        monitoring_job_id,
        source_path: str,
        file_size: int,
        mtime: int,
        rag_status: str,
        priority: str,
    ) -> QAProcessedFile:
        item = QAProcessedFile(
            monitoring_job_id=monitoring_job_id,
            source_path=source_path,
            file_size=file_size,
            mtime=mtime,
            rag_status=rag_status,
            priority=priority,
        )
        self.session.add(item)
        self.session.flush()
        return item
