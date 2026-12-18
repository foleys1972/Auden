from __future__ import annotations

from pathlib import Path
from typing import Optional
from uuid import UUID

from fastapi import APIRouter, Depends, HTTPException, status
from pydantic import BaseModel
from sqlalchemy import String, delete, func, select
from sqlalchemy.sql import cast
from sqlalchemy.orm import Session

from backend.db.session import get_sessionmaker
from backend.dependencies import get_db, get_ffmpeg_manager
from backend.models.alert import Alert
from backend.models.qa_processed_file import QAProcessedFile
from backend.models.qa_report import QAReport
from backend.repositories.qa_monitoring_job import QAMonitoringJobRepository
from backend.services.ffmpeg_manager import FFmpegManager
from backend.services.qa_monitor_service import QAMonitorService


router = APIRouter(prefix="/qa-monitoring", tags=["qa-monitoring"])


_monitor_service: Optional[QAMonitorService] = None


def get_monitor_service(ffmpeg_manager: FFmpegManager = Depends(get_ffmpeg_manager)) -> QAMonitorService:
    global _monitor_service
    if _monitor_service is None:
        session_factory = get_sessionmaker()
        _monitor_service = QAMonitorService(session_factory, ffmpeg_manager)
    return _monitor_service


class QAMonitoringJobCreate(BaseModel):
    name: str
    job_type: str = "QA"  # QA | Surveillance | Risk | Transcription
    folder_id: Optional[str] = None
    monitor_path: str
    red_folder: str
    amber_folder: str
    green_folder: str
    retention_days: int = 3
    active: bool = False
    description: Optional[str] = None
    config: Optional[dict] = None


class QAMonitoringJobUpdate(BaseModel):
    name: Optional[str] = None
    job_type: Optional[str] = None
    folder_id: Optional[str] = None
    monitor_path: Optional[str] = None
    red_folder: Optional[str] = None
    amber_folder: Optional[str] = None
    green_folder: Optional[str] = None
    retention_days: Optional[int] = None
    active: Optional[bool] = None
    description: Optional[str] = None
    config: Optional[dict] = None


class QAMonitoringJobResponse(BaseModel):
    id: str
    name: str
    job_type: str
    folder_id: Optional[str] = None
    monitor_path: str
    red_folder: str
    amber_folder: str
    green_folder: str
    retention_days: int
    active: bool
    description: Optional[str] = None
    config: Optional[dict] = None
    created_at: str
    updated_at: str


class QAMonitoringJobResetRequest(BaseModel):
    clear_reports: bool = True
    clear_alerts: bool = True
    clear_processed_signatures: bool = False


class QAMonitoringJobResetResponse(BaseModel):
    deleted_reports: int
    deleted_alerts: int
    deleted_processed_signatures: int


class QAMonitoringJobDataDebugResponse(BaseModel):
    job_id: str
    qa_reports_count: int
    processed_signatures_count: int
    recent_reports: list[dict]
    recent_signatures: list[dict]
    recent_global_reports: list[dict]


def _normalise_job_type(value: str) -> str:
    v = (value or "").strip()
    upper = v.upper()
    if upper in {"QA", "SURVEILLANCE", "RISK", "TRANSCRIPTION"}:
        if upper == "QA":
            return "QA"
        elif upper == "SURVEILLANCE":
            return "Surveillance"
        elif upper == "RISK":
            return "Risk"
        else:
            return "Transcription"
    raise HTTPException(status_code=400, detail="job_type must be QA, Surveillance, Risk, or Transcription")


@router.get("", response_model=list[QAMonitoringJobResponse])
def list_jobs(db: Session = Depends(get_db)):
    repo = QAMonitoringJobRepository(db)
    jobs = repo.list_all()
    return [
        QAMonitoringJobResponse(
            id=str(j.id),
            name=j.name,
            job_type=getattr(j, "job_type", "QA") or "QA",
            folder_id=str(getattr(j, "folder_id", None)) if getattr(j, "folder_id", None) else None,
            monitor_path=j.monitor_path,
            red_folder=j.red_folder,
            amber_folder=j.amber_folder,
            green_folder=j.green_folder,
            retention_days=j.retention_days,
            active=j.active,
            description=j.description,
            config=getattr(j, "config", None),
            created_at=j.created_at.isoformat() if j.created_at else "",
            updated_at=j.updated_at.isoformat() if j.updated_at else "",
        )
        for j in jobs
    ]


@router.post("", response_model=QAMonitoringJobResponse, status_code=status.HTTP_201_CREATED)
def create_job(body: QAMonitoringJobCreate, db: Session = Depends(get_db)):
    monitor_path = Path(body.monitor_path)
    if not monitor_path.exists() or not monitor_path.is_dir():
        raise HTTPException(status_code=400, detail=f"Monitor path does not exist: {body.monitor_path}")

    for folder in (body.red_folder, body.amber_folder, body.green_folder):
        Path(folder).mkdir(parents=True, exist_ok=True)

    repo = QAMonitoringJobRepository(db)
    job = repo.create(
        name=body.name,
        job_type=_normalise_job_type(body.job_type),
        folder_id=body.folder_id,
        monitor_path=str(monitor_path.resolve()),
        red_folder=str(Path(body.red_folder).resolve()),
        amber_folder=str(Path(body.amber_folder).resolve()),
        green_folder=str(Path(body.green_folder).resolve()),
        retention_days=body.retention_days,
        active=body.active,
        description=body.description,
    )
    job.config = body.config
    db.commit()

    return QAMonitoringJobResponse(
        id=str(job.id),
        name=job.name,
        job_type=getattr(job, "job_type", "QA") or "QA",
        folder_id=str(getattr(job, "folder_id", None)) if getattr(job, "folder_id", None) else None,
        monitor_path=job.monitor_path,
        red_folder=job.red_folder,
        amber_folder=job.amber_folder,
        green_folder=job.green_folder,
        retention_days=job.retention_days,
        active=job.active,
        description=job.description,
        config=getattr(job, "config", None),
        created_at=job.created_at.isoformat() if job.created_at else "",
        updated_at=job.updated_at.isoformat() if job.updated_at else "",
    )


@router.post("/{job_id}/reset", response_model=QAMonitoringJobResetResponse)
def reset_job_data(
    job_id: UUID,
    body: QAMonitoringJobResetRequest,
    db: Session = Depends(get_db),
    monitor_service: QAMonitorService = Depends(get_monitor_service),
):
    repo = QAMonitoringJobRepository(db)
    job = repo.get(job_id)
    if job is None:
        raise HTTPException(status_code=404, detail="Job not found")

    # Stop the job while we mutate related rows.
    was_active = bool(getattr(job, "active", False))
    try:
        monitor_service.stop(job.id)
    except Exception:
        pass

    deleted_reports = 0
    deleted_alerts = 0
    deleted_sigs = 0

    if bool(body.clear_alerts):
        # Alerts store monitoring_job_id as a string.
        stmt = delete(Alert).where(Alert.monitoring_job_id == str(job_id))
        res = db.execute(stmt)
        deleted_alerts = int(getattr(res, "rowcount", 0) or 0)

    if bool(body.clear_reports):
        job_id_str = str(job_id)
        stmt = delete(QAReport).where(
            (QAReport.monitoring_job_id == job_id)
            | (QAReport.monitoring_job_id == job_id_str)
            | (func.lower(cast(QAReport.monitoring_job_id, String)) == job_id_str.lower())
        )
        res = db.execute(stmt)
        deleted_reports = int(getattr(res, "rowcount", 0) or 0)

    if bool(body.clear_processed_signatures):
        stmt = delete(QAProcessedFile).where(QAProcessedFile.monitoring_job_id == job_id)
        res = db.execute(stmt)
        deleted_sigs = int(getattr(res, "rowcount", 0) or 0)

    db.commit()

    # Restart if it was active before.
    if was_active:
        try:
            monitor_service.start(job.id)
        except Exception:
            pass

    return QAMonitoringJobResetResponse(
        deleted_reports=deleted_reports,
        deleted_alerts=deleted_alerts,
        deleted_processed_signatures=deleted_sigs,
    )


@router.get("/{job_id}/data-debug", response_model=QAMonitoringJobDataDebugResponse)
def job_data_debug(job_id: UUID, limit: int = 20, db: Session = Depends(get_db)):
    repo = QAMonitoringJobRepository(db)
    job = repo.get(job_id)
    if job is None:
        raise HTTPException(status_code=404, detail="Job not found")

    qa_reports_count = 0
    try:
        qa_reports_count = int(
            db.execute(select(func.count()).select_from(QAReport).where(QAReport.monitoring_job_id == job.id)).scalar() or 0
        )
    except Exception:
        qa_reports_count = 0

    processed_signatures_count = 0
    try:
        processed_signatures_count = int(
            db.execute(
                select(func.count()).select_from(QAProcessedFile).where(QAProcessedFile.monitoring_job_id == job.id)
            ).scalar()
            or 0
        )
    except Exception:
        processed_signatures_count = 0

    recent_reports_rows = (
        db.execute(
            select(QAReport)
            .where((QAReport.monitoring_job_id == job.id) | (QAReport.monitoring_job_id == str(job.id)))
            .order_by(QAReport.created_at.desc())
            .limit(limit)
        )
        .scalars()
        .all()
    )
    recent_reports = [
        {
            "id": str(r.id),
            "created_at": r.created_at.isoformat() if getattr(r, "created_at", None) else None,
            "filename": getattr(r, "filename", None),
            "source_uri": getattr(r, "source_uri", None),
            "rag_status": getattr(r, "rag_status", None),
            "monitoring_job_id": str(getattr(r, "monitoring_job_id", "") or "") or None,
        }
        for r in recent_reports_rows
    ]

    recent_sig_rows = (
        db.execute(
            select(QAProcessedFile)
            .where(QAProcessedFile.monitoring_job_id == job.id)
            .order_by(QAProcessedFile.created_at.desc())
            .limit(limit)
        )
        .scalars()
        .all()
    )
    recent_signatures = [
        {
            "id": str(s.id),
            "created_at": s.created_at.isoformat() if getattr(s, "created_at", None) else None,
            "source_path": getattr(s, "source_path", None),
            "file_size": getattr(s, "file_size", None),
            "mtime": getattr(s, "mtime", None),
            "rag_status": getattr(s, "rag_status", None),
        }
        for s in recent_sig_rows
    ]

    recent_global_rows = (
        db.execute(select(QAReport).order_by(QAReport.created_at.desc()).limit(limit)).scalars().all()
    )
    recent_global_reports = [
        {
            "id": str(r.id),
            "created_at": r.created_at.isoformat() if getattr(r, "created_at", None) else None,
            "filename": getattr(r, "filename", None),
            "source_uri": getattr(r, "source_uri", None),
            "rag_status": getattr(r, "rag_status", None),
            "monitoring_job_id": str(getattr(r, "monitoring_job_id", "") or "") or None,
        }
        for r in recent_global_rows
    ]

    return QAMonitoringJobDataDebugResponse(
        job_id=str(job.id),
        qa_reports_count=qa_reports_count,
        processed_signatures_count=processed_signatures_count,
        recent_reports=recent_reports,
        recent_signatures=recent_signatures,
        recent_global_reports=recent_global_reports,
    )


@router.patch("/{job_id}", response_model=QAMonitoringJobResponse)
def update_job(job_id: UUID, body: QAMonitoringJobUpdate, db: Session = Depends(get_db)):
    repo = QAMonitoringJobRepository(db)
    job = repo.get(job_id)
    if job is None:
        raise HTTPException(status_code=404, detail="Job not found")

    if body.monitor_path is not None:
        monitor_path = Path(body.monitor_path)
        if not monitor_path.exists() or not monitor_path.is_dir():
            raise HTTPException(status_code=400, detail=f"Monitor path does not exist: {body.monitor_path}")
        job.monitor_path = str(monitor_path.resolve())

    if body.name is not None:
        job.name = body.name

    if body.job_type is not None:
        job.job_type = _normalise_job_type(body.job_type)

    if body.folder_id is not None:
        job.folder_id = body.folder_id or None

    if body.red_folder is not None:
        job.red_folder = str(Path(body.red_folder).resolve())
        Path(job.red_folder).mkdir(parents=True, exist_ok=True)
    if body.amber_folder is not None:
        job.amber_folder = str(Path(body.amber_folder).resolve())
        Path(job.amber_folder).mkdir(parents=True, exist_ok=True)
    if body.green_folder is not None:
        job.green_folder = str(Path(body.green_folder).resolve())
        Path(job.green_folder).mkdir(parents=True, exist_ok=True)

    if body.retention_days is not None:
        job.retention_days = int(body.retention_days)

    if body.active is not None:
        job.active = bool(body.active)

    if body.description is not None:
        job.description = body.description

    if body.config is not None:
        job.config = body.config

    db.commit()
    db.refresh(job)

    return QAMonitoringJobResponse(
        id=str(job.id),
        name=job.name,
        job_type=getattr(job, "job_type", "QA") or "QA",
        folder_id=str(getattr(job, "folder_id", None)) if getattr(job, "folder_id", None) else None,
        monitor_path=job.monitor_path,
        red_folder=job.red_folder,
        amber_folder=job.amber_folder,
        green_folder=job.green_folder,
        retention_days=job.retention_days,
        active=job.active,
        description=job.description,
        config=getattr(job, "config", None),
        created_at=job.created_at.isoformat() if job.created_at else "",
        updated_at=job.updated_at.isoformat() if job.updated_at else "",
    )


@router.delete("/{job_id}", status_code=status.HTTP_204_NO_CONTENT)
def delete_job(job_id: UUID, db: Session = Depends(get_db), monitor_service: QAMonitorService = Depends(get_monitor_service)):
    repo = QAMonitoringJobRepository(db)
    job = repo.get(job_id)
    if job is None:
        raise HTTPException(status_code=404, detail="Job not found")

    # Ensure stopped
    try:
        monitor_service.stop(job.id)
    except Exception:
        pass

    db.delete(job)
    db.commit()
    return None


@router.post("/{job_id}/start", response_model=QAMonitoringJobResponse)
def start_job(
    job_id: UUID,
    db: Session = Depends(get_db),
    monitor_service: QAMonitorService = Depends(get_monitor_service),
):
    repo = QAMonitoringJobRepository(db)
    job = repo.get(job_id)
    if job is None:
        raise HTTPException(status_code=404, detail="Job not found")

    job.active = True
    db.commit()

    monitor_service.start(job.id)

    return QAMonitoringJobResponse(
        id=str(job.id),
        name=job.name,
        job_type=getattr(job, "job_type", "QA") or "QA",
        folder_id=str(getattr(job, "folder_id", None)) if getattr(job, "folder_id", None) else None,
        monitor_path=job.monitor_path,
        red_folder=job.red_folder,
        amber_folder=job.amber_folder,
        green_folder=job.green_folder,
        retention_days=job.retention_days,
        active=job.active,
        description=job.description,
        config=getattr(job, "config", None),
        created_at=job.created_at.isoformat() if job.created_at else "",
        updated_at=job.updated_at.isoformat() if job.updated_at else "",
    )


@router.post("/{job_id}/stop", response_model=QAMonitoringJobResponse)
def stop_job(
    job_id: UUID,
    db: Session = Depends(get_db),
    monitor_service: QAMonitorService = Depends(get_monitor_service),
):
    repo = QAMonitoringJobRepository(db)
    job = repo.get(job_id)
    if job is None:
        raise HTTPException(status_code=404, detail="Job not found")

    job.active = False
    db.commit()

    monitor_service.stop(job.id)

    return QAMonitoringJobResponse(
        id=str(job.id),
        name=job.name,
        job_type=getattr(job, "job_type", "QA") or "QA",
        folder_id=str(getattr(job, "folder_id", None)) if getattr(job, "folder_id", None) else None,
        monitor_path=job.monitor_path,
        red_folder=job.red_folder,
        amber_folder=job.amber_folder,
        green_folder=job.green_folder,
        retention_days=job.retention_days,
        active=job.active,
        description=job.description,
        config=getattr(job, "config", None),
        created_at=job.created_at.isoformat() if job.created_at else "",
        updated_at=job.updated_at.isoformat() if job.updated_at else "",
    )


@router.get("/status")
def status(monitor_service: QAMonitorService = Depends(get_monitor_service)):
    return {"running_job_ids": monitor_service.running_job_ids()}
