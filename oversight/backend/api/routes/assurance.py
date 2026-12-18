from __future__ import annotations

from pathlib import Path
from datetime import date
from uuid import UUID, uuid4

from fastapi import Query

from fastapi import APIRouter, Depends, File, HTTPException, UploadFile, status
from fastapi.responses import FileResponse, JSONResponse
from sqlalchemy import String, cast, func, select
from sqlalchemy.orm import Session

from backend.config import get_settings
from backend.dependencies import get_db, get_ffmpeg_manager
from backend.services.audio_assurance_analyzer import AudioAssuranceAnalyzer
from backend.services.app_settings_service import get_app_setting
from backend.services.ffmpeg_manager import FFmpegManager
from backend.services.qa_rules import evaluate_rag_and_reasons, load_qa_thresholds
from backend.utils.paths import get_uploads_dir, resolve_path
from backend.models.alert import Alert
from backend.models.qa_report import QAReport
from backend.repositories.qa_report import QAReportRepository
from backend.repositories.qa_monitoring_job import QAMonitoringJobRepository


router = APIRouter(prefix="/assurance", tags=["assurance"])


def _load_thresholds(db: Session) -> dict:
    return {
        "min_speech_percent": float(get_app_setting(db, "assurance.min_speech_percent", 5.0)),
        "max_clipped": int(get_app_setting(db, "assurance.max_clipped", 0)),
        "max_dc_offset_db": float(get_app_setting(db, "assurance.max_dc_offset_db", -60.0)),
        "max_noise_floor_dbfs": float(get_app_setting(db, "assurance.max_noise_floor_dbfs", -40.0)),
        "min_snr_db": float(get_app_setting(db, "assurance.min_snr_db", 20.0)),
        "min_sti": float(get_app_setting(db, "assurance.min_sti", 0.60)),
        "max_tamper": float(get_app_setting(db, "assurance.max_tamper", 0.05)),
    }


def _evaluate_pass(report: dict, thresholds: dict) -> bool:
    metrics = report.get("global") if "global" in report else report

    speech_pct = float(metrics.get("speech_percentage", 0.0) or 0.0)
    clipped = int(metrics.get("clipped_samples", 0) or 0)
    dc_db = float(metrics.get("dc_offset_dB", -120.0) or -120.0)
    noise_db = float(metrics.get("noise_floor_dBFS", -120.0) or -120.0)
    snr_db = float(metrics.get("snr_dB", 0.0) or 0.0)
    sti = float(metrics.get("sti_intelligibility", 0.0) or 0.0)
    tamper = float(metrics.get("tamper_score", 0.0) or 0.0)

    if speech_pct < thresholds["min_speech_percent"]:
        return False
    if clipped > thresholds["max_clipped"]:
        return False
    if dc_db > thresholds["max_dc_offset_db"]:
        return False
    if noise_db > thresholds["max_noise_floor_dbfs"]:
        return False
    if snr_db < thresholds["min_snr_db"]:
        return False
    if sti < thresholds["min_sti"]:
        return False
    if tamper > thresholds["max_tamper"]:
        return False

    return True


def _evaluate_rag_and_reasons(report: dict, thresholds: dict) -> tuple[str, str, list[str]]:
    metrics = report.get("global") if "global" in report else report
    reasons: list[str] = []

    speech_pct = float(metrics.get("speech_percentage", 0.0) or 0.0)
    clipped = int(metrics.get("clipped_samples", 0) or 0)
    dc_db = float(metrics.get("dc_offset_dB", -120.0) or -120.0)
    noise_db = float(metrics.get("noise_floor_dBFS", -120.0) or -120.0)
    snr_db = float(metrics.get("snr_dB", 0.0) or 0.0)
    sti = float(metrics.get("sti_intelligibility", 0.0) or 0.0)
    tamper = float(metrics.get("tamper_score", 0.0) or 0.0)

    # Hard failures (RED)
    if speech_pct < thresholds["min_speech_percent"]:
        reasons.append("low_speech")
    if snr_db < thresholds["min_snr_db"]:
        reasons.append("low_snr")
    if sti < thresholds["min_sti"]:
        reasons.append("low_sti")
    if tamper > thresholds["max_tamper"]:
        reasons.append("tamper_suspected")

    red_reasons = {"low_speech", "low_snr", "low_sti", "tamper_suspected"}
    if any(r in red_reasons for r in reasons):
        return "red", "high", reasons

    # Soft failures (AMBER)
    if clipped > thresholds["max_clipped"]:
        reasons.append("clipping")
    if dc_db > thresholds["max_dc_offset_db"]:
        reasons.append("dc_offset")
    if noise_db > thresholds["max_noise_floor_dbfs"]:
        reasons.append("high_noise_floor")

    if reasons:
        return "amber", "medium", reasons

    return "green", "low", []


@router.get("/reports")
def list_qa_reports(
    day: date = Query(..., description="UTC day to filter on (YYYY-MM-DD)"),
    rag: str | None = Query(None, description="red|amber|green"),
    priority: str | None = Query(None, description="high|medium|low"),
    offset: int = 0,
    limit: int = 100,
    db: Session = Depends(get_db),
):
    repo = QAReportRepository(db)
    jobs_repo = QAMonitoringJobRepository(db)
    items = repo.list_for_day(day=day, rag=rag, priority=priority, offset=offset, limit=limit)

    job_name_cache: dict[str, str] = {}
    def job_name_for(job_id) -> str | None:
        if not job_id:
            return None
        key = str(job_id)
        if key in job_name_cache:
            return job_name_cache[key]
        job = jobs_repo.get(job_id)
        name = job.name if job else None
        if name:
            job_name_cache[key] = name
        return name

    return {
        "items": [
            {
                "id": str(item.id),
                "filename": item.filename,
                "source_uri": item.source_uri,
                "monitoring_job_id": str(item.monitoring_job_id) if getattr(item, "monitoring_job_id", None) else None,
                "monitoring_job_name": job_name_for(getattr(item, "monitoring_job_id", None)),
                "assurance_pass": item.assurance_pass,
                "rag_status": item.rag_status,
                "priority": item.priority,
                "fail_reasons": item.fail_reasons or [],
                "created_at": item.created_at.isoformat() if item.created_at else None,
                "report": item.report,
            }
            for item in items
        ]
    }


@router.get("/reports/{report_id}")
def get_qa_report(
    report_id: UUID,
    db: Session = Depends(get_db),
):
    repo = QAReportRepository(db)
    item = repo.get_by_id(report_id)
    if item is None:
        # Some DB backends/configs store UUID primary keys as text; do a best-effort fallback.
        rid = str(report_id).strip().lower()
        try:
            item = (
                db.execute(
                    select(QAReport).where(func.lower(cast(QAReport.id, String)) == rid)
                )
                .scalars()
                .first()
            )
        except Exception:
            item = None
    if item is None:
        raise HTTPException(status_code=404, detail="QA report not found")

    return {
        "id": str(item.id),
        "filename": item.filename,
        "source_uri": item.source_uri,
        "monitoring_job_id": str(item.monitoring_job_id) if getattr(item, "monitoring_job_id", None) else None,
        "assurance_pass": item.assurance_pass,
        "rag_status": item.rag_status,
        "priority": item.priority,
        "fail_reasons": item.fail_reasons or [],
        "created_at": item.created_at.isoformat() if item.created_at else None,
        "report": item.report,
    }


@router.get("/reports/{report_id}/download")
def download_qa_report(
    report_id: UUID,
    db: Session = Depends(get_db),
):
    repo = QAReportRepository(db)
    item = repo.get_by_id(report_id)
    if item is None:
        raise HTTPException(status_code=404, detail="QA report not found")

    filename = f"qa_report_{item.id}.json"
    payload = {
        "id": str(item.id),
        "filename": item.filename,
        "source_uri": item.source_uri,
        "monitoring_job_id": str(item.monitoring_job_id) if getattr(item, "monitoring_job_id", None) else None,
        "assurance_pass": item.assurance_pass,
        "rag_status": item.rag_status,
        "priority": item.priority,
        "fail_reasons": item.fail_reasons or [],
        "created_at": item.created_at.isoformat() if item.created_at else None,
        "report": item.report,
    }
    return JSONResponse(
        content=payload,
        headers={"Content-Disposition": f"attachment; filename={filename}"},
    )


@router.get("/reports/{report_id}/audio")
def get_qa_report_audio(report_id: UUID, db: Session = Depends(get_db)):
    repo = QAReportRepository(db)
    item = repo.get_by_id(report_id)
    if item is None:
        rid = str(report_id).strip().lower()
        try:
            item = (
                db.execute(select(QAReport).where(func.lower(cast(QAReport.id, String)) == rid))
                .scalars()
                .first()
            )
        except Exception:
            item = None
    if item is None:
        raise HTTPException(status_code=404, detail="QA report not found")
    if not getattr(item, "source_uri", None):
        raise HTTPException(status_code=404, detail="Audio not available")

    try:
        audio_path = resolve_path(str(item.source_uri))
    except FileNotFoundError:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Audio file not found on storage")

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

    filename = getattr(item, "filename", None) or audio_path.name
    return FileResponse(path=str(audio_path), media_type=media_type, filename=filename)


@router.post("/reports/{report_id}/recompute")
def recompute_qa_report(
    report_id: UUID,
    db: Session = Depends(get_db),
    ffmpeg_manager: FFmpegManager = Depends(get_ffmpeg_manager),
):
    repo = QAReportRepository(db)
    item = repo.get_by_id(report_id)
    if item is None:
        rid = str(report_id).strip().lower()
        try:
            item = (
                db.execute(select(QAReport).where(func.lower(cast(QAReport.id, String)) == rid))
                .scalars()
                .first()
            )
        except Exception:
            item = None
    if item is None:
        raise HTTPException(status_code=404, detail="QA report not found")
    if not getattr(item, "source_uri", None):
        raise HTTPException(status_code=404, detail="Audio not available")

    try:
        audio_path = resolve_path(str(item.source_uri))
    except FileNotFoundError:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Audio file not found on storage")

    analyzer = AudioAssuranceAnalyzer(ffmpeg_manager)
    settings = get_settings()
    analysis_dir = Path(settings.PROCESSED_DIR) / "qa_recompute" / str(report_id)
    analysis_dir.mkdir(parents=True, exist_ok=True)
    wav_path = audio_path
    report = {}
    try:
        wav_path = analyzer.ensure_wav(audio_path, analysis_dir)
        report, _sr = analyzer.analyze_wav(wav_path)
    except Exception as exc:
        raise HTTPException(status_code=500, detail=f"Assurance analysis failed: {exc}")

    thresholds = load_qa_thresholds(db)
    rag_status, priority, fail_reasons = evaluate_rag_and_reasons(report, thresholds)

    item.report = report.get("global") if "global" in report else report
    item.rag_status = rag_status
    item.priority = priority
    item.fail_reasons = fail_reasons
    item.assurance_pass = bool(rag_status == "green")

    alerts = list(
        db.execute(
            select(Alert).where(
                Alert.source_id == str(item.id),
                Alert.source_type.isnot(None),
                Alert.source_type.like("qa_report%"),
            )
        ).scalars().all()
    )
    for a in alerts:
        a.severity = rag_status
        jt = str(getattr(a, "job_type", "") or "").strip().upper()
        st = str(getattr(a, "source_type", "") or "").strip()
        if jt == "QA" or st == "qa_report":
            a.alert_type = "qa_pass" if rag_status == "green" else "qa_fail"
        else:
            # Keep Surveillance/Risk alert semantics stable (do not convert these into qa_pass/qa_fail).
            if str(getattr(a, "alert_type", "") or "").strip() in {"qa_pass", "qa_fail", ""}:
                a.alert_type = "audio_assurance"
        a.notes = ", ".join(fail_reasons or []) or None
        a.filename = item.filename
        a.source_uri = item.source_uri

    db.commit()

    return {
        "id": str(item.id),
        "filename": item.filename,
        "source_uri": item.source_uri,
        "monitoring_job_id": str(item.monitoring_job_id) if getattr(item, "monitoring_job_id", None) else None,
        "assurance_pass": item.assurance_pass,
        "rag_status": item.rag_status,
        "priority": item.priority,
        "fail_reasons": item.fail_reasons or [],
        "created_at": item.created_at.isoformat() if item.created_at else None,
        "report": item.report,
    }


@router.get("/daily-summary")
def qa_daily_summary(
    day: date = Query(..., description="UTC day to summarize (YYYY-MM-DD)"),
    db: Session = Depends(get_db),
):
    repo = QAReportRepository(db)
    return repo.daily_summary(day=day)


@router.post("/analyze", status_code=status.HTTP_200_OK)
def analyze_audio_assurance(
    file: UploadFile = File(...),
    db: Session = Depends(get_db),
    ffmpeg_manager: FFmpegManager = Depends(get_ffmpeg_manager),
):
    # Assurance uploads live in their own folder under a server-chosen name. The
    # client's filename is kept only as the report's display name, so an upload can
    # never land on, or replace, a stored call recording in the uploads folder.
    uploads_dir = get_uploads_dir() / "assurance"
    uploads_dir.mkdir(parents=True, exist_ok=True)

    safe_name = Path(file.filename or "audio.wav").name
    extension = Path(safe_name).suffix.lower()
    supported = [ext.lower() for ext in get_settings().SUPPORTED_AUDIO_FORMATS]
    if extension not in supported:
        raise HTTPException(
            status_code=400,
            detail=f"Unsupported file format. Supported: {', '.join(supported)}",
        )
    target_path = uploads_dir / f"{uuid4().hex}{extension}"

    try:
        # "xb" refuses to open a file that already exists.
        with target_path.open("xb") as handle:
            handle.write(file.file.read())
    except Exception as exc:
        raise HTTPException(status_code=500, detail=f"Failed to save upload: {exc}")

    analyzer = AudioAssuranceAnalyzer(ffmpeg_manager)
    wav_path = target_path
    try:
        wav_path = analyzer.ensure_wav(target_path, uploads_dir)
        report, _sr = analyzer.analyze_wav(wav_path)
    except Exception as exc:
        raise HTTPException(status_code=500, detail=f"Assurance analysis failed: {exc}")

    thresholds = _load_thresholds(db)
    assurance_pass = _evaluate_pass(report, thresholds)

    rag_status, priority, fail_reasons = _evaluate_rag_and_reasons(report, thresholds)

    repo = QAReportRepository(db)
    repo.create(
        filename=safe_name,
        source_uri=str(wav_path),
        assurance_pass=bool(assurance_pass),
        rag_status=rag_status,
        priority=priority,
        fail_reasons=fail_reasons,
        report=report.get("global") if "global" in report else report,
    )
    db.commit()

    base = {
        "filename": safe_name,
        "assurance_pass": bool(assurance_pass),
        "rag_status": rag_status,
        "priority": priority,
        "fail_reasons": fail_reasons,
    }

    if "global" in report:
        base.update({
            "global": report.get("global"),
            "left": report.get("left"),
            "right": report.get("right"),
        })
    else:
        base.update(report)

    return base
