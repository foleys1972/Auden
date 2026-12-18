from __future__ import annotations

from sqlalchemy import Boolean, Column, ForeignKey, Integer, JSON, String

from backend.db.base import Base
from backend.models.base import GUID, TimestampMixin, UUIDPrimaryKeyMixin


class QAMonitoringJob(Base, UUIDPrimaryKeyMixin, TimestampMixin):
    __tablename__ = "qa_monitoring_jobs"

    name = Column(String(255), nullable=False)
    job_type = Column(String(32), nullable=False, default="QA")
    folder_id = Column(GUID(), ForeignKey("folders.id", ondelete="SET NULL"), nullable=True, index=True)
    monitor_path = Column(String(1000), nullable=False)

    red_folder = Column(String(1000), nullable=False)
    amber_folder = Column(String(1000), nullable=False)
    green_folder = Column(String(1000), nullable=False)

    retention_days = Column(Integer, default=3, nullable=False)
    active = Column(Boolean, default=False, nullable=False)
    description = Column(String(1000), nullable=True)

    # Per-job configuration payload (stored as JSON)
    # Example keys:
    # - apply_qa: bool
    # - apply_lexicon: bool
    # - apply_llm: bool
    # - lexicon_ids: list[str]
    # - review_context_ids: list[str]
    config = Column(JSON, nullable=True)
