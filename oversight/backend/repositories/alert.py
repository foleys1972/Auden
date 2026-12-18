from __future__ import annotations

from datetime import datetime, timezone
from typing import Optional

from sqlalchemy import desc, func, select
from sqlalchemy.orm import Session

from backend.models.alert import Alert


class AlertRepository:
    def __init__(self, session: Session) -> None:
        self.session = session

    def create(
        self,
        *,
        alert_type: str,
        severity: str,
        monitoring_job_id: Optional[str] = None,
        monitoring_job_name: Optional[str] = None,
        job_type: Optional[str] = None,
        filename: Optional[str] = None,
        source_uri: Optional[str] = None,
        source_type: Optional[str] = None,
        source_id: Optional[str] = None,
        notes: Optional[str] = None,
    ) -> Alert:
        item = Alert(
            alert_type=alert_type,
            severity=severity,
            monitoring_job_id=monitoring_job_id,
            monitoring_job_name=monitoring_job_name,
            job_type=job_type,
            filename=filename,
            source_uri=source_uri,
            source_type=source_type,
            source_id=source_id,
            notes=notes,
            acknowledged=False,
        )
        self.session.add(item)
        self.session.flush()
        return item

    def get(self, alert_id: str) -> Optional[Alert]:
        stmt = select(Alert).where(Alert.id == alert_id)
        return self.session.execute(stmt).scalars().first()

    def find_by_source(self, *, source_type: str, source_id: str) -> Optional[Alert]:
        stmt = select(Alert).where(Alert.source_type == source_type, Alert.source_id == source_id)
        return self.session.execute(stmt).scalars().first()

    def list(
        self,
        *,
        q: Optional[str] = None,
        acknowledged: Optional[bool] = None,
        severity: Optional[str] = None,
        job_type: Optional[str] = None,
        monitoring_job_id: Optional[str] = None,
        case_id: Optional[str] = None,
        offset: int = 0,
        limit: int = 200,
    ) -> list[Alert]:
        stmt = select(Alert)

        if acknowledged is not None:
            stmt = stmt.where(Alert.acknowledged == bool(acknowledged))
        if severity:
            stmt = stmt.where(Alert.severity == severity)
        if job_type:
            jt = str(job_type).strip()
            if jt:
                stmt = stmt.where(func.upper(Alert.job_type) == jt.upper())
        if monitoring_job_id:
            stmt = stmt.where(Alert.monitoring_job_id == monitoring_job_id)
        if case_id:
            stmt = stmt.where(Alert.case_id == case_id)
        if q:
            needle = f"%{q}%"
            stmt = stmt.where((Alert.filename.like(needle)) | (Alert.source_uri.like(needle)) | (Alert.notes.like(needle)))

        stmt = stmt.order_by(desc(Alert.created_at)).offset(offset).limit(limit)
        return list(self.session.execute(stmt).scalars().all())

    def acknowledge(self, alert: Alert, *, acknowledged_by: Optional[str] = None, notes: Optional[str] = None) -> Alert:
        alert.acknowledged = True
        alert.acknowledged_at = datetime.now(timezone.utc)
        alert.acknowledged_by = acknowledged_by
        if notes is not None:
            alert.notes = notes
        self.session.flush()
        return alert

    def unacknowledge(self, alert: Alert) -> Alert:
        alert.acknowledged = False
        alert.acknowledged_at = None
        alert.acknowledged_by = None
        self.session.flush()
        return alert

    def assign_case(self, alert: Alert, *, case_id: Optional[str]) -> Alert:
        alert.case_id = case_id
        self.session.flush()
        return alert
