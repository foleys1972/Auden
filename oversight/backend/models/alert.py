from __future__ import annotations

from sqlalchemy import Boolean, Column, DateTime, ForeignKey, String, Text

from backend.db.base import Base
from backend.models.base import GUID, TimestampMixin, UUIDPrimaryKeyMixin


class Alert(Base, UUIDPrimaryKeyMixin, TimestampMixin):
    __tablename__ = "alerts"

    alert_type = Column(String(64), nullable=False, index=True)  # qa_fail | lexicon_hit | llm_flag
    severity = Column(String(16), nullable=False, index=True)  # red | amber | green | high | medium | low

    monitoring_job_id = Column(String(36), nullable=True, index=True)
    monitoring_job_name = Column(String(255), nullable=True)
    job_type = Column(String(32), nullable=True, index=True)  # QA | Surveillance | Risk

    filename = Column(String(512), nullable=True)
    source_uri = Column(String(1024), nullable=True)

    source_type = Column(String(64), nullable=True, index=True)  # qa_report
    source_id = Column(String(36), nullable=True, index=True)  # UUID as string

    acknowledged = Column(Boolean, nullable=False, default=False, index=True)
    acknowledged_at = Column(DateTime(timezone=True), nullable=True)
    acknowledged_by = Column(String(255), nullable=True)
    notes = Column(Text, nullable=True)

    case_id = Column(String(36), ForeignKey("cases.id"), nullable=True, index=True)
