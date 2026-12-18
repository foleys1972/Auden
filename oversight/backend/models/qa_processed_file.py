from __future__ import annotations

from sqlalchemy import Column, ForeignKey, Integer, String

from backend.db.base import Base
from backend.models.base import GUID, TimestampMixin, UUIDPrimaryKeyMixin


class QAProcessedFile(Base, UUIDPrimaryKeyMixin, TimestampMixin):
    __tablename__ = "qa_processed_files"

    monitoring_job_id = Column(GUID(), ForeignKey("qa_monitoring_jobs.id", ondelete="CASCADE"), nullable=False, index=True)

    source_path = Column(String(1500), nullable=False, index=True)
    file_size = Column(Integer, nullable=False)
    mtime = Column(Integer, nullable=False)

    rag_status = Column(String(16), nullable=False, index=True)
    priority = Column(String(16), nullable=False, index=True)
