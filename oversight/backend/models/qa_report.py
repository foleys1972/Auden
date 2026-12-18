from __future__ import annotations

from sqlalchemy import Boolean, Column, ForeignKey, JSON, String
from sqlalchemy.orm import relationship

from backend.db.base import Base
from backend.models.base import GUID, TimestampMixin, UUIDPrimaryKeyMixin


class QAReport(Base, UUIDPrimaryKeyMixin, TimestampMixin):
    __tablename__ = "qa_reports"

    monitoring_job_id = Column(GUID(), ForeignKey("qa_monitoring_jobs.id", ondelete="SET NULL"), nullable=True, index=True)

    filename = Column(String(512), nullable=False, index=True)
    source_uri = Column(String(2048), nullable=True)

    assurance_pass = Column(Boolean, nullable=False, default=False)
    rag_status = Column(String(16), nullable=False, index=True)  # red|amber|green
    priority = Column(String(16), nullable=False, index=True)  # high|medium|low

    fail_reasons = Column(JSON, nullable=True)
    report = Column(JSON, nullable=False)

    monitoring_job = relationship("QAMonitoringJob", lazy="joined")
