from __future__ import annotations

import json
from typing import Optional
from uuid import UUID

from fastapi import APIRouter, Depends, HTTPException, Query, status
from fastapi.responses import FileResponse
from pydantic import BaseModel
from sqlalchemy import func, select
from sqlalchemy.orm import Session

from backend.dependencies import get_current_user, get_db
from backend.models.user import User
from backend.repositories.alert import AlertRepository
from backend.repositories.case import CaseRepository
from backend.models.alert import Alert
from backend.models.case import Case
from backend.models.qa_report import QAReport
from backend.services import capture_link
from backend.utils.paths import resolve_path


router = APIRouter(prefix="/alerts", tags=["alerts"])


def _keep_capture_call(alert, case) -> None:
    """A Capture call in a case stays in the archive. A failure here leaves the case link; the case page can retry."""
    if getattr(alert, "source_type", None) != "capture_recording":
        return
    raw = str(getattr(alert, "source_id", "") or "").strip()
    if not raw.isdigit():
        return
    try:
        capture_link.capture_post("/api/ingest/review/preserve", {
            "recordingIds": [int(raw)],
            "caseRef": f"review:{case.id}",
            "name": str(getattr(case, "title", "") or "Auden Oversight case"),
        })
    except Exception:
        return


class AlertResponse(BaseModel):
    id: str
    alert_type: str
    severity: str
    job_type: Optional[str] = None
    monitoring_job_id: Optional[str] = None
    monitoring_job_name: Optional[str] = None
    filename: Optional[str] = None
    source_uri: Optional[str] = None
    source_type: Optional[str] = None
    source_id: Optional[str] = None
    acknowledged: bool
    acknowledged_at: Optional[str] = None
    acknowledged_by: Optional[str] = None
    notes: Optional[str] = None
    case_id: Optional[str] = None
    created_at: str

    # Optional QA metrics (present when the alert is backed by a qa_report)
    speech_percentage: Optional[float] = None
    snr_dB: Optional[float] = None
    sti_intelligibility: Optional[float] = None
    system_quality_rating: Optional[str] = None

    # Optional agent verification fields (captured on acknowledge)
    speech_verified: Optional[str] = None  # speech | no_speech | not_sure
    quality_rating: Optional[str] = None  # good | fair | poor


class AlertAcknowledgeRequest(BaseModel):
    acknowledged_by: Optional[str] = None
    notes: Optional[str] = None
    speech_verified: Optional[str] = None
    quality_rating: Optional[str] = None


class AlertAssignCaseRequest(BaseModel):
    mode: str  # new | existing
    case_id: Optional[str] = None
    title: Optional[str] = None
    description: Optional[str] = None


class AlertPurgeBySourceRequest(BaseModel):
    source_type: str
    source_id: str
    job_type: Optional[str] = None


def _to_response(r, *, qa_metrics: Optional[dict] = None) -> AlertResponse:
    metrics = qa_metrics or {}

    speech_verified = None
    quality_rating = None
    try:
        if getattr(r, "notes", None):
            payload = json.loads(str(r.notes))
            if isinstance(payload, dict):
                speech_verified = payload.get("speech_verified")
                quality_rating = payload.get("quality_rating")
    except Exception:
        speech_verified = None
        quality_rating = None

    return AlertResponse(
        id=str(r.id),
        alert_type=r.alert_type,
        severity=r.severity,
        job_type=r.job_type,
        monitoring_job_id=r.monitoring_job_id,
        monitoring_job_name=r.monitoring_job_name,
        filename=r.filename,
        source_uri=r.source_uri,
        source_type=r.source_type,
        source_id=r.source_id,
        acknowledged=bool(r.acknowledged),
        acknowledged_at=r.acknowledged_at.isoformat() if r.acknowledged_at else None,
        acknowledged_by=r.acknowledged_by,
        notes=r.notes,
        case_id=r.case_id,
        created_at=r.created_at.isoformat() if r.created_at else "",
        speech_percentage=metrics.get("speech_percentage"),
        snr_dB=metrics.get("snr_dB"),
        sti_intelligibility=metrics.get("sti_intelligibility"),
        system_quality_rating=metrics.get("quality_rating"),
        speech_verified=speech_verified,
        quality_rating=quality_rating,
    )


@router.get("", response_model=list[AlertResponse])
def list_alerts(
    q: Optional[str] = None,
    acknowledged: Optional[bool] = None,
    severity: Optional[str] = None,
    job_type: Optional[str] = None,
    monitoring_job_id: Optional[str] = None,
    case_id: Optional[str] = None,
    offset: int = 0,
    limit: int = Query(200, ge=1, le=500),
    db: Session = Depends(get_db),
):
    repo = AlertRepository(db)
    rows = repo.list(
        q=q,
        acknowledged=acknowledged,
        severity=severity,
        job_type=job_type,
        monitoring_job_id=monitoring_job_id,
        case_id=case_id,
        offset=offset,
        limit=limit,
    )

    if (job_type or "").strip().lower() == "surveillance":
        rows = [r for r in rows if str(getattr(r, "alert_type", "") or "").strip().lower() != "audio_assurance"]

    qa_ids: list[UUID] = []
    for r in rows:
        if getattr(r, "source_type", None) != "qa_report":
            continue
        sid = getattr(r, "source_id", None)
        if not sid:
            continue
        try:
            qa_ids.append(UUID(str(sid)))
        except Exception:
            continue

    qa_metrics_by_id: dict[str, dict] = {}
    if qa_ids:
        q_rows = db.execute(select(QAReport.id, QAReport.report).where(QAReport.id.in_(qa_ids))).all()
        for rid, report in q_rows:
            metrics = report.get("global") if isinstance(report, dict) and "global" in report else report
            if not isinstance(metrics, dict):
                continue
            qa_metrics_by_id[str(rid)] = {
                "speech_percentage": (metrics.get("speech_percentage") if metrics.get("speech_percentage") is not None else None),
                "snr_dB": (metrics.get("snr_dB") if metrics.get("snr_dB") is not None else None),
                "sti_intelligibility": (
                    metrics.get("sti_intelligibility") if metrics.get("sti_intelligibility") is not None else None
                ),
                "quality_rating": (metrics.get("quality_rating") if metrics.get("quality_rating") is not None else None),
            }

    out: list[AlertResponse] = []
    for r in rows:
        m = None
        if getattr(r, "source_type", None) == "qa_report" and getattr(r, "source_id", None):
            m = qa_metrics_by_id.get(str(getattr(r, "source_id")))
        out.append(_to_response(r, qa_metrics=m))
    return out


@router.post("/{alert_id}/acknowledge", response_model=AlertResponse)
def acknowledge_alert(
    alert_id: str, body: AlertAcknowledgeRequest,
    db: Session = Depends(get_db), user: User = Depends(get_current_user),
):
    repo = AlertRepository(db)
    alert = repo.get(alert_id)
    if alert is None:
        raise HTTPException(status_code=404, detail="Alert not found")

    sv = (body.speech_verified or "").strip().lower() or None
    qr = (body.quality_rating or "").strip().lower() or None
    if sv in {"speech", "no_speech", "not_sure"}:
        # Update severity so the pill reflects the human-verified outcome.
        alert.severity = "green" if sv == "speech" else "red" if sv == "no_speech" else "amber"

    merged_notes: Optional[str] = body.notes
    if sv or qr:
        payload = {"speech_verified": sv, "quality_rating": qr}
        if body.notes:
            payload["notes"] = body.notes
        merged_notes = json.dumps(payload)

    # Who acknowledged it is the signed-in user, never a name sent by the browser.
    repo.acknowledge(alert, acknowledged_by=user.username, notes=merged_notes)
    db.commit()
    return _to_response(alert)


@router.get("/{alert_id}/audio")
def get_alert_audio(alert_id: str, db: Session = Depends(get_db)):
    repo = AlertRepository(db)
    alert = repo.get(alert_id)
    if alert is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Alert not found")
    if not getattr(alert, "source_uri", None):
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Audio not available for this alert")

    try:
        audio_path = resolve_path(str(alert.source_uri))
    except FileNotFoundError:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Audio file not found on storage")

    # Best-effort media type
    ext = audio_path.suffix.lower()
    media_type = "application/octet-stream"
    if ext == ".wav":
        media_type = "audio/wav"
    elif ext == ".mp3":
        media_type = "audio/mpeg"
    elif ext == ".m4a":
        media_type = "audio/mp4"
    elif ext == ".ogg":
        media_type = "audio/ogg"
    elif ext == ".flac":
        media_type = "audio/flac"

    filename = alert.filename or audio_path.name
    return FileResponse(path=str(audio_path), media_type=media_type, filename=filename)


@router.post("/{alert_id}/unacknowledge", response_model=AlertResponse)
def unacknowledge_alert(alert_id: str, db: Session = Depends(get_db)):
    repo = AlertRepository(db)
    alert = repo.get(alert_id)
    if alert is None:
        raise HTTPException(status_code=404, detail="Alert not found")
    repo.unacknowledge(alert)
    db.commit()
    return _to_response(alert)


@router.post("/{alert_id}/assign-case", response_model=AlertResponse)
def assign_case(
    alert_id: str, body: AlertAssignCaseRequest,
    db: Session = Depends(get_db), user: User = Depends(get_current_user),
):
    alert_repo = AlertRepository(db)
    case_repo = CaseRepository(db)

    alert = alert_repo.get(alert_id)
    if alert is None:
        raise HTTPException(status_code=404, detail="Alert not found")

    mode = (body.mode or "").strip().lower()
    if mode not in {"new", "existing"}:
        raise HTTPException(status_code=400, detail="mode must be 'new' or 'existing'")

    # An alert on a held case stays with that case, as it does for delete and purge.
    current_case_id = str(alert.case_id) if getattr(alert, "case_id", None) else None
    if current_case_id and current_case_id != str(body.case_id or ""):
        current = case_repo.get(current_case_id)
        if current is not None and bool(getattr(current, "legal_hold", False)):
            raise HTTPException(status_code=423, detail="Cannot move alert: its case is on legal hold")

    if mode == "existing":
        if not body.case_id:
            raise HTTPException(status_code=400, detail="case_id is required for existing mode")
        case = case_repo.get(body.case_id)
        if case is None:
            raise HTTPException(status_code=404, detail="Case not found")
        alert_repo.assign_case(alert, case_id=str(case.id))
        db.commit()
        _keep_capture_call(alert, case)
        return _to_response(alert)

    # new case
    title = (body.title or "").strip() or f"Alert: {alert.filename or alert.alert_type}"
    case = case_repo.create(title=title, description=(body.description or None), created_by=user.username)
    alert_repo.assign_case(alert, case_id=str(case.id))
    db.commit()
    _keep_capture_call(alert, case)
    return _to_response(alert)


@router.delete("/{alert_id}")
def delete_alert(alert_id: str, db: Session = Depends(get_db)):
    repo = AlertRepository(db)
    alert = repo.get(alert_id)
    if alert is None:
        raise HTTPException(status_code=404, detail="Alert not found")

    if getattr(alert, "case_id", None):
        c = db.execute(select(Case).where(Case.id == str(alert.case_id))).scalars().first()
        if c is not None and bool(getattr(c, "legal_hold", False)):
            raise HTTPException(status_code=423, detail="Cannot delete alert: attached case is on legal hold")

    db.delete(alert)
    db.commit()
    return {"deleted": 1}


@router.post("/purge-by-source")
def purge_alerts_by_source(body: AlertPurgeBySourceRequest, db: Session = Depends(get_db)):
    st = (body.source_type or "").strip()
    sid = (body.source_id or "").strip()
    if not st or not sid:
        raise HTTPException(status_code=400, detail="source_type and source_id are required")

    stmt = select(Alert).where(Alert.source_type == st, Alert.source_id == sid)
    if body.job_type:
        jt = str(body.job_type).strip()
        if jt:
            stmt = stmt.where(func.upper(Alert.job_type) == jt.upper())

    rows = list(db.execute(stmt).scalars().all())

    case_ids = [str(getattr(r, "case_id", "") or "").strip() for r in rows if getattr(r, "case_id", None)]
    if case_ids:
        locked = (
            db.execute(select(Case.id).where(Case.id.in_(case_ids), Case.legal_hold == True).limit(1)).first() is not None
        )
        if locked:
            raise HTTPException(status_code=423, detail="Cannot purge alerts: one or more alerts are attached to a legal-hold case")

    for r in rows:
        db.delete(r)
    db.commit()
    return {"deleted": len(rows)}
