from __future__ import annotations

from typing import Optional
from uuid import UUID

from sqlalchemy import select
from sqlalchemy.orm import Session

from backend.models.qa_monitoring_job import QAMonitoringJob


class QAMonitoringJobRepository:
    def __init__(self, session: Session) -> None:
        self.session = session

    def get(self, job_id) -> Optional[QAMonitoringJob]:
        jid = job_id
        try:
            if isinstance(job_id, str):
                jid = UUID(job_id)
        except Exception:
            jid = job_id

        stmt = select(QAMonitoringJob).where(QAMonitoringJob.id == jid)
        res = self.session.execute(stmt)
        return res.scalars().first()

    def list_all(self) -> list[QAMonitoringJob]:
        stmt = select(QAMonitoringJob).order_by(QAMonitoringJob.created_at.desc())
        res = self.session.execute(stmt)
        return list(res.scalars().all())

    def create(
        self,
        *,
        name: str,
        job_type: str,
        folder_id: str | None = None,
        monitor_path: str,
        red_folder: str,
        amber_folder: str,
        green_folder: str,
        retention_days: int,
        active: bool,
        description: str | None,
    ) -> QAMonitoringJob:
        job = QAMonitoringJob(
            name=name,
            job_type=job_type,
            folder_id=folder_id,
            monitor_path=monitor_path,
            red_folder=red_folder,
            amber_folder=amber_folder,
            green_folder=green_folder,
            retention_days=retention_days,
            active=active,
            description=description,
        )
        self.session.add(job)
        self.session.flush()
        return job
