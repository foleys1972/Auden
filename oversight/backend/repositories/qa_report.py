from __future__ import annotations

from datetime import date, datetime, time, timezone
from typing import Optional
from uuid import UUID

from sqlalchemy import func, select
from sqlalchemy.orm import Session

from backend.models.qa_report import QAReport


class QAReportRepository:
    def __init__(self, session: Session) -> None:
        self.session = session

    def get_by_id(self, report_id: UUID) -> Optional[QAReport]:
        return self.session.get(QAReport, report_id)

    def create(
        self,
        *,
        monitoring_job_id: Optional[str] = None,
        filename: str,
        source_uri: Optional[str],
        assurance_pass: bool,
        rag_status: str,
        priority: str,
        fail_reasons: Optional[list[str]],
        report: dict,
    ) -> QAReport:
        item = QAReport(
            monitoring_job_id=monitoring_job_id,
            filename=filename,
            source_uri=source_uri,
            assurance_pass=assurance_pass,
            rag_status=rag_status,
            priority=priority,
            fail_reasons=fail_reasons,
            report=report,
        )
        self.session.add(item)
        self.session.flush()
        return item

    def list_for_day(
        self,
        *,
        day: date,
        rag: Optional[str] = None,
        priority: Optional[str] = None,
        offset: int = 0,
        limit: int = 100,
    ) -> list[QAReport]:
        start = datetime.combine(day, time.min, tzinfo=timezone.utc)
        end = datetime.combine(day, time.max, tzinfo=timezone.utc)

        stmt = select(QAReport).where(QAReport.created_at >= start, QAReport.created_at <= end)
        if rag:
            stmt = stmt.where(QAReport.rag_status == rag)
        if priority:
            stmt = stmt.where(QAReport.priority == priority)

        stmt = stmt.order_by(QAReport.created_at.desc()).offset(offset).limit(limit)
        res = self.session.execute(stmt)
        return list(res.scalars().all())

    def daily_summary(self, *, day: date) -> dict:
        start = datetime.combine(day, time.min, tzinfo=timezone.utc)
        end = datetime.combine(day, time.max, tzinfo=timezone.utc)

        stmt = (
            select(QAReport.rag_status, func.count(QAReport.id))
            .where(QAReport.created_at >= start, QAReport.created_at <= end)
            .group_by(QAReport.rag_status)
        )
        res = self.session.execute(stmt).all()
        counts = {row[0]: int(row[1]) for row in res}

        total = int(sum(counts.values()))
        return {
            "date": day.isoformat(),
            "total": total,
            "red": counts.get("red", 0),
            "amber": counts.get("amber", 0),
            "green": counts.get("green", 0),
        }
