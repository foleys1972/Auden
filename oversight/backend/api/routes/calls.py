"""
API routes for call upload and processing
"""
from __future__ import annotations

from datetime import datetime, timezone
import os
from pathlib import Path
from typing import List, Optional
from uuid import UUID, uuid4

from fastapi import APIRouter, Depends, File, Form, HTTPException, UploadFile, status, Query
from fastapi.responses import FileResponse
from pydantic import BaseModel
from sqlalchemy.orm import Session
from sqlalchemy import String, and_, delete, func, or_, select
from sqlalchemy.sql import cast

from backend.dependencies import get_current_user, get_db, get_ffmpeg_manager
from backend.models.user import User
from backend.services import auth
from backend.models.lexicon import Lexicon
from backend.models.recording import Recording
from backend.repositories import (
    ConversionJobRepository,
    LexiconRepository,
    RecordingRepository,
    TranscriptRepository,
    TranscriptionJobRepository,
)
from backend.repositories.call_tag import CallTagRepository
from backend.repositories.llm_call_summary import LLMCallSummaryRepository
from backend.repositories.alert import AlertRepository
from backend.services.audio_converter import AudioConverter
from backend.services.ffmpeg_manager import FFmpegManager
from backend.services.transcription.transcription_pipeline import (
    RecordingTranscriptionResult,
    TranscriptionPipeline,
)
from backend.utils.paths import get_uploads_dir, get_storage_uri, resolve_path
from backend.services.app_settings_service import get_app_setting_bool, get_app_setting_int
from backend.repositories.qa_monitoring_job import QAMonitoringJobRepository
from backend.repositories.qa_processed_file import QAProcessedFileRepository
from backend.models.alert import Alert
from backend.models.qa_report import QAReport
from backend.models.qa_monitoring_job import QAMonitoringJob
from backend.models.case import Case
from backend.models.case_recording import case_recordings

router = APIRouter(prefix="/calls", tags=["calls"])


def _recording_has_legal_hold(db: Session, *, recording_id: UUID) -> bool:
    rec = db.get(Recording, recording_id)
    if rec is not None and bool(getattr(rec, "legal_hold", False)):
        return True
    stmt = (
        select(Case.id)
        .join(case_recordings, case_recordings.c.case_id == Case.id)
        .where(case_recordings.c.recording_id == str(recording_id), Case.legal_hold == True)
        .limit(1)
    )
    return db.execute(stmt).first() is not None


class SegmentResponse(BaseModel):
    id: UUID
    start: float
    end: float
    text: str
    confidence: Optional[float]
    speaker_label: Optional[str] = None


class LexiconHitResponse(BaseModel):
    id: UUID
    lexicon_id: UUID
    recording_id: UUID
    transcript_segment_id: Optional[UUID]
    matched_text: str
    excerpt: Optional[str]
    start: Optional[float]
    end: Optional[float]
    confidence: Optional[float]
    lexicon_name: str
    category: Optional[str]
    severity: Optional[str]


class RiskAnalysisResponse(BaseModel):
    overall_risk_score: float
    risk_level: str
    total_risks: int
    high_severity_count: int
    medium_severity_count: int
    low_severity_count: int
    events: List[dict]


class CallTranscriptionResponse(BaseModel):
    recording_id: UUID
    original_filename: str
    transcript_text: str
    language: Optional[str]
    duration_seconds: Optional[int]
    segments: List[SegmentResponse]
    lexicon_hits: List[LexiconHitResponse]
    risk_analysis: Optional[RiskAnalysisResponse] = None
    llm_overall_risk: Optional[str] = None
    overall_risk_level: Optional[str] = None
    tags: List[str] = []


def _risk_rank(v: Optional[str]) -> int:
    vv = (v or "").strip().lower()
    if vv in {"critical", "red"}:
        return 3
    if vv in {"high"}:
        return 2
    if vv in {"medium", "amber", "warning"}:
        return 1
    return 0


def _risk_from_rank(rank: int) -> str:
    if rank >= 3:
        return "critical"
    if rank == 2:
        return "high"
    if rank == 1:
        return "medium"
    return "low"


def _max_lexicon_risk_level(lexicon_hits: List[LexiconHitResponse]) -> str:
    max_rank = 0
    for h in lexicon_hits or []:
        try:
            max_rank = max(max_rank, _risk_rank(getattr(h, "severity", None)))
        except Exception:
            continue
    return _risk_from_rank(max_rank)


def _is_path_under(*, child: Path, parent: Path) -> bool:
    try:
        c = child.resolve()
        p = parent.resolve()
    except Exception:
        c = child
        p = parent

    try:
        c_str = os.path.normcase(os.path.normpath(str(c)))
        p_str = os.path.normcase(os.path.normpath(str(p)))
        common = os.path.commonpath([c_str, p_str])
        return common == p_str
    except Exception:
        return False


def _parse_uuid_or_404(value: str) -> UUID:
    try:
        return UUID(str(value))
    except Exception:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="Invalid UUID")


class SetLegalHoldRequest(BaseModel):
    legal_hold: bool


@router.post("/{recording_id}/legal-hold")
async def set_recording_legal_hold(
    recording_id: str, body: SetLegalHoldRequest,
    db: Session = Depends(get_db), user: User = Depends(get_current_user),
):
    recording_uuid = _parse_uuid_or_404(recording_id)
    recording_repo = RecordingRepository(db)
    rec = recording_repo.get(recording_uuid)
    if not rec:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Recording not found")
    # Placing a hold needs only review.write; lifting one needs review.release_hold.
    if not body.legal_hold and bool(rec.legal_hold) and "review.release_hold" not in auth.permissions_for(user):
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail=auth.HOLD_RELEASE_REFUSED)
    rec.legal_hold = bool(body.legal_hold)
    db.commit()
    return {"recording_id": str(rec.id), "legal_hold": bool(rec.legal_hold)}


class CallListItem(BaseModel):
    recording_id: UUID
    original_filename: str
    uploaded_at: datetime
    status: str
    duration_seconds: Optional[int] = None
    transcript_available: bool = False
    call_id: Optional[str] = None


class SurveillanceCallListItem(BaseModel):
    recording_id: UUID
    original_filename: str
    uploaded_at: datetime
    status: str
    duration_seconds: Optional[int] = None
    transcript_available: bool = False
    call_id: Optional[str] = None
    rag: str = "green"  # red | amber | green
    monitoring_job_id: Optional[str] = None
    monitoring_job_name: Optional[str] = None
    source_uri: Optional[str] = None


class CallSearchItem(BaseModel):
    recording_id: UUID
    original_filename: str
    uploaded_at: datetime
    call_id: Optional[str] = None
    excerpt: str


class RegisterCallRequest(BaseModel):
    storage_uri: str
    original_filename: Optional[str] = None
    uploaded_at: Optional[datetime] = None
    source_format: Optional[str] = None
    mime_type: Optional[str] = None
    duration_seconds: Optional[int] = None
    call_id: Optional[str] = None
    user_id: Optional[str] = None
    location_id: Optional[str] = None
    extra: Optional[dict] = None


class SurveillanceSummaryResponse(BaseModel):
    processed_calls: int
    pending_calls: int


class RegenerateSurveillanceResponse(BaseModel):
    recording_id: str


class PurgeSurveillanceCallsRequest(BaseModel):
    monitoring_job_id: Optional[str] = None
    monitoring_job_name: Optional[str] = None
    filenames: Optional[list[str]] = None
    filename_contains: Optional[list[str]] = None
    uploaded_before: Optional[datetime] = None
    job_type: Optional[str] = None


class PurgeSurveillanceCallsResponse(BaseModel):
    deleted_reports: int
    deleted_alerts: int


@router.get("/surveillance-calls", response_model=list[SurveillanceCallListItem])
async def list_surveillance_calls(
    limit: int = Query(200, ge=1, le=500),
    include_qa: bool = Query(False, description="Include QA-typed monitoring jobs (for folders that are both QA and Surveillance)"),
    db: Session = Depends(get_db),
):
    """List calls that fall within an active Surveillance monitored folder."""

    jobs = []
    for j in QAMonitoringJobRepository(db).list_all():
        if not bool(getattr(j, "active", False)):
            continue
        jt = str(getattr(j, "job_type", "") or "").strip().upper()
        if jt == "SURVEILLANCE" or (include_qa and jt == "QA"):
            jobs.append(j)
    job_ids = [getattr(j, "id", None) for j in jobs if getattr(j, "id", None) is not None]
    job_by_id = {str(getattr(j, "id")): j for j in jobs if getattr(j, "id", None) is not None}

    if not job_ids:
        return []

    job_id_strs = [str(jid) for jid in job_ids]
    job_id_strs_lower = [s.lower() for s in job_id_strs]
    stmt = (
        select(QAReport)
        .where(
            (QAReport.monitoring_job_id.in_(job_ids))
            | (QAReport.monitoring_job_id.in_(job_id_strs))
            | (func.lower(cast(QAReport.monitoring_job_id, String)).in_(job_id_strs_lower))
        )
        .order_by(QAReport.created_at.desc())
        .limit(limit)
    )
    reps = db.execute(stmt).scalars().all()

    out: list[SurveillanceCallListItem] = []
    for rep in reps:
        rag = str(getattr(rep, "rag_status", "green") or "green").strip().lower() or "green"
        if rag not in {"red", "amber", "green"}:
            rag = "green"

        job = job_by_id.get(str(getattr(rep, "monitoring_job_id", "") or ""))

        out.append(
            SurveillanceCallListItem(
                recording_id=rep.id,
                original_filename=rep.filename,
                uploaded_at=rep.created_at,
                status="ready",
                duration_seconds=None,
                transcript_available=False,
                call_id=None,
                rag=rag,
                monitoring_job_id=str(getattr(rep, "monitoring_job_id", "") or "") or None,
                monitoring_job_name=(str(getattr(job, "name", "")) if job is not None else None),
                source_uri=getattr(rep, "source_uri", None),
            )
        )

    return out


@router.post("/surveillance-calls/purge", response_model=PurgeSurveillanceCallsResponse)
async def purge_surveillance_calls(body: PurgeSurveillanceCallsRequest, db: Session = Depends(get_db)):
    mjid = (body.monitoring_job_id or "").strip() or None
    mjname = (body.monitoring_job_name or "").strip() or None
    filenames = [str(f).strip() for f in (body.filenames or []) if str(f).strip()]
    contains = [str(f).strip() for f in (body.filename_contains or []) if str(f).strip()]
    uploaded_before = body.uploaded_before

    if not mjid and not mjname and not filenames and not contains and not uploaded_before:
        raise HTTPException(
            status_code=400,
            detail="Provide at least one filter: monitoring_job_id, monitoring_job_name, filenames, filename_contains, or uploaded_before",
        )

    job_type = (body.job_type or "").strip() or None

    job_ids: list[str] = []
    if mjid:
        job_ids = [mjid]
    elif mjname:
        jobs = QAMonitoringJobRepository(db).list_all()
        candidates: list[QAMonitoringJob] = []
        for j in jobs:
            nm = str(getattr(j, "name", "") or "").strip()
            if not nm:
                continue
            if nm.lower() != mjname.lower():
                continue
            if job_type:
                jt = str(getattr(j, "job_type", "") or "").strip()
                if jt.lower() != job_type.lower():
                    continue
            candidates.append(j)
        job_ids = [str(getattr(j, "id")) for j in candidates if getattr(j, "id", None) is not None]

    stmt = select(cast(QAReport.id, String))
    if job_ids:
        job_ids_lower = [s.lower() for s in job_ids]
        stmt = stmt.where(
            (QAReport.monitoring_job_id.in_(job_ids))
            | (func.lower(cast(QAReport.monitoring_job_id, String)).in_(job_ids_lower))
        )

    if filenames:
        stmt = stmt.where(QAReport.filename.in_(filenames))

    if contains:
        parts = []
        for p in contains:
            # Escape wildcard characters to keep matching predictable
            pat = p.replace("%", "\\%").replace("_", "\\_")
            parts.append(QAReport.filename.ilike(f"%{pat}%", escape="\\"))
        if parts:
            stmt = stmt.where(or_(*parts))

    if uploaded_before:
        stmt = stmt.where(QAReport.created_at < uploaded_before)

    report_ids = [str(rid) for (rid,) in db.execute(stmt).all() if rid is not None]
    if not report_ids:
        return PurgeSurveillanceCallsResponse(deleted_reports=0, deleted_alerts=0)

    locked_stmt = (
        select(Alert.id)
        .join(Case, Case.id == Alert.case_id)
        .where(Alert.source_id.in_(report_ids), Alert.source_type.like("qa_report%"), Case.legal_hold == True)
        .limit(1)
    )
    if db.execute(locked_stmt).first() is not None:
        raise HTTPException(status_code=423, detail="Cannot purge: one or more matching alerts are attached to a legal-hold case")

    # Delete alerts tied to those QAReports (covers qa_report and qa_report:Surveillance)
    alert_stmt = delete(Alert).where(Alert.source_id.in_(report_ids), Alert.source_type.like("qa_report%"))
    deleted_alerts = int(db.execute(alert_stmt).rowcount or 0)

    rep_stmt = delete(QAReport).where(cast(QAReport.id, String).in_(report_ids))
    deleted_reports = int(db.execute(rep_stmt).rowcount or 0)

    db.commit()
    return PurgeSurveillanceCallsResponse(deleted_reports=deleted_reports, deleted_alerts=deleted_alerts)


@router.get("/surveillance-summary", response_model=SurveillanceSummaryResponse)
async def get_surveillance_summary(
    include_qa: bool = Query(False, description="Include QA-typed monitoring jobs (for folders that are both QA and Surveillance)"),
    db: Session = Depends(get_db),
):
    jobs: list[QAMonitoringJob] = []
    for j in QAMonitoringJobRepository(db).list_all():
        if not bool(getattr(j, "active", False)):
            continue
        jt = str(getattr(j, "job_type", "") or "").strip().upper()
        if jt == "SURVEILLANCE" or (include_qa and jt == "QA"):
            jobs.append(j)

    job_ids = [getattr(j, "id", None) for j in jobs if getattr(j, "id", None) is not None]
    if not job_ids:
        return SurveillanceSummaryResponse(processed_calls=0, pending_calls=0)

    proc_repo = QAProcessedFileRepository(db)
    processed_calls = 0
    try:
        processed_calls = int(
            db.execute(
                select(func.count())
                .select_from(QAReport)
                .where(
                    (QAReport.monitoring_job_id.in_(job_ids))
                    | (QAReport.monitoring_job_id.in_([str(jid) for jid in job_ids]))
                    | (func.lower(cast(QAReport.monitoring_job_id, String)).in_([str(jid).lower() for jid in job_ids]))
                )
            ).scalar()
            or 0
        )
    except Exception:
        processed_calls = 0

    # Best-effort pending count: scan monitored folders for audio candidates and subtract those
    # already recorded in qa_processed_files (by signature).
    pending_calls = 0
    exts = {".wav", ".mp3", ".m4a", ".flac", ".ogg", ".aac"}
    for j in jobs:
        try:
            mp = Path(str(getattr(j, "monitor_path", "") or ""))
            if not mp.exists() or not mp.is_dir():
                continue
            cfg = getattr(j, "config", None) or {}
            recursive = bool(cfg.get("recursive", True))
            candidates = mp.rglob("*") if recursive else mp.iterdir()
            for fp in candidates:
                try:
                    if not fp.is_file():
                        continue
                except Exception:
                    continue
                if fp.name.startswith("."):
                    continue
                try:
                    rel_parts = {p.lower() for p in fp.relative_to(mp).parts}
                    if {"processed", "pass", "fail"} & rel_parts:
                        continue
                except Exception:
                    pass
                if fp.suffix.lower() not in exts:
                    continue
                try:
                    st = fp.stat()
                except Exception:
                    continue
                try:
                    sig = proc_repo.find_by_signature(
                        monitoring_job_id=j.id,
                        source_path=str(fp),
                        file_size=int(st.st_size),
                        mtime=int(st.st_mtime),
                    )
                except Exception:
                    sig = None
                if sig is None:
                    pending_calls += 1
        except Exception:
            continue

    return SurveillanceSummaryResponse(processed_calls=int(processed_calls), pending_calls=int(pending_calls))


@router.get("/surveillance-summary-debug")
async def get_surveillance_summary_debug(
    include_qa: bool = Query(False, description="Include QA-typed monitoring jobs (for folders that are both QA and Surveillance)"),
    sample_limit: int = Query(10, ge=0, le=50),
    db: Session = Depends(get_db),
):
    jobs: list[QAMonitoringJob] = []
    for j in QAMonitoringJobRepository(db).list_all():
        if not bool(getattr(j, "active", False)):
            continue
        jt = str(getattr(j, "job_type", "") or "").strip().upper()
        if jt == "SURVEILLANCE" or (include_qa and jt == "QA"):
            jobs.append(j)

    proc_repo = QAProcessedFileRepository(db)
    exts = {".wav", ".mp3", ".m4a", ".flac", ".ogg", ".aac"}

    out = {
        "jobs": [],
        "exts": sorted(list(exts)),
        "note": "pending_calls excludes any file under processed/, pass/, fail/.",
    }

    for j in jobs:
        job_info = {
            "id": str(getattr(j, "id", "")),
            "name": str(getattr(j, "name", "")),
            "job_type": str(getattr(j, "job_type", "")),
            "monitor_path": str(getattr(j, "monitor_path", "")),
            "active": bool(getattr(j, "active", False)),
            "candidates_seen": 0,
            "pending_seen": 0,
            "all_files_seen": 0,
            "dirs_seen": 0,
            "skipped_processed": 0,
            "skipped_ext": 0,
            "errors": [],
            "sample_any_files": [],
            "sample_dirs": [],
            "sample_candidates": [],
            "sample_pending": [],
        }

        try:
            mp = Path(str(getattr(j, "monitor_path", "") or ""))
            if not mp.exists() or not mp.is_dir():
                job_info["errors"].append("monitor_path missing or not a directory")
                out["jobs"].append(job_info)
                continue

            cfg = getattr(j, "config", None) or {}
            recursive = bool(cfg.get("recursive", True))
            candidates = mp.rglob("*") if recursive else mp.iterdir()

            for fp in candidates:
                try:
                    if fp.is_dir():
                        job_info["dirs_seen"] += 1
                        if sample_limit and len(job_info["sample_dirs"]) < sample_limit:
                            job_info["sample_dirs"].append(str(fp))
                        continue
                    if not fp.is_file():
                        continue
                except Exception:
                    continue
                if fp.name.startswith("."):
                    continue

                job_info["all_files_seen"] += 1
                if sample_limit and len(job_info["sample_any_files"]) < sample_limit:
                    job_info["sample_any_files"].append({"path": str(fp), "ext": fp.suffix.lower()})

                ext = fp.suffix.lower()
                if ext not in exts:
                    job_info["skipped_ext"] += 1
                    continue

                # Skip internal folders
                try:
                    rel_parts = {p.lower() for p in fp.relative_to(mp).parts}
                    if {"processed", "pass", "fail"} & rel_parts:
                        job_info["skipped_processed"] += 1
                        continue
                except Exception:
                    pass

                job_info["candidates_seen"] += 1
                if sample_limit and len(job_info["sample_candidates"]) < sample_limit:
                    job_info["sample_candidates"].append(str(fp))

                try:
                    st = fp.stat()
                    sig = proc_repo.find_by_signature(
                        monitoring_job_id=j.id,
                        source_path=str(fp),
                        file_size=int(st.st_size),
                        mtime=int(st.st_mtime),
                    )
                except Exception as e:
                    job_info["errors"].append(f"signature check failed: {e}")
                    sig = None

                if sig is None:
                    job_info["pending_seen"] += 1
                    if sample_limit and len(job_info["sample_pending"]) < sample_limit:
                        job_info["sample_pending"].append(str(fp))

        except Exception as e:
            job_info["errors"].append(f"scan failed: {e}")

        out["jobs"].append(job_info)

    return out


@router.get("/surveillance-calls/{report_id}/audio")
async def get_surveillance_call_audio(report_id: UUID, db: Session = Depends(get_db)):
    rep = db.get(QAReport, report_id)
    if rep is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Report not found")
    if not getattr(rep, "source_uri", None):
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Audio not available")

    try:
        audio_path = resolve_path(str(rep.source_uri))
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

    filename = getattr(rep, "filename", None) or audio_path.name
    return FileResponse(path=str(audio_path), media_type=media_type, filename=filename)


@router.post("/surveillance-calls/{report_id}/regenerate", response_model=RegenerateSurveillanceResponse)
async def regenerate_surveillance_review(
    report_id: UUID,
    db: Session = Depends(get_db),
    ffmpeg_manager: FFmpegManager = Depends(get_ffmpeg_manager),
    user: User = Depends(get_current_user),
):
    """Re-run the Surveillance pipeline (transcription + lexicon + LLM) for a monitored-folder call.

    The Surveillance dashboard currently lists monitored calls using QAReport ids; this endpoint accepts that id.
    """

    rep = db.get(QAReport, report_id)
    if rep is None:
        # Fallback for UUID stored as text
        rid = str(report_id).strip().lower()
        try:
            rep = (
                db.execute(select(QAReport).where(func.lower(cast(QAReport.id, String)) == rid))
                .scalars()
                .first()
            )
        except Exception:
            rep = None
    if rep is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Report not found")
    if not getattr(rep, "source_uri", None):
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Audio not available")

    try:
        audio_path = resolve_path(str(rep.source_uri))
    except FileNotFoundError:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Audio file not found on storage")

    storage_uri = get_storage_uri(audio_path)
    recording = db.execute(select(Recording).where(Recording.storage_uri == storage_uri)).scalars().first()
    if recording is None:
        recording_repo = RecordingRepository(db)
        recording = recording_repo.create_recording(
            project_id=None,
            uploader_id=str(user.id),
            original_filename=getattr(rep, "filename", None) or audio_path.name,
            storage_uri=storage_uri,
            source_format=(audio_path.suffix.lower().lstrip(".") or "wav"),
            mime_type=None,
            uploaded_at=datetime.now(timezone.utc),
            extra={"qa_report_id": str(rep.id), "monitoring_job_id": str(getattr(rep, "monitoring_job_id", "") or "")},
        )
    else:
        # Ensure linkage is present
        if isinstance(getattr(recording, "extra", None), dict):
            recording.extra = {
                **(recording.extra or {}),
                "qa_report_id": str(rep.id),
                "monitoring_job_id": str(getattr(rep, "monitoring_job_id", "") or ""),
            }

    if _recording_has_legal_hold(db, recording_id=recording.id):
        raise HTTPException(status_code=423, detail="Recording is on legal hold")

    job = None
    try:
        job = QAMonitoringJobRepository(db).get(str(getattr(rep, "monitoring_job_id", "") or ""))
    except Exception:
        job = None
    cfg = getattr(job, "config", None) or {}

    apply_lexicon = bool(cfg.get("apply_lexicon", False))
    apply_llm = bool(cfg.get("apply_llm", False))
    model_size = str(cfg.get("model_size", "base") or "base")
    language = cfg.get("language")
    translate = bool(cfg.get("translate", False))

    conversion_repo = ConversionJobRepository(db)
    conversion_job = conversion_repo.create_job(recording_id=recording.id)

    transcription_repo = TranscriptionJobRepository(db)
    transcription_job = transcription_repo.create_job(
        recording_id=recording.id,
        conversion_job_id=conversion_job.id,
        model_size=model_size,
        language=language,
        translate=translate,
    )

    lexicons: list[Lexicon] = []
    if apply_lexicon:
        try:
            lexicon_ids = cfg.get("lexicon_ids")
            if isinstance(lexicon_ids, list) and lexicon_ids:
                ids = [UUID(str(x).strip()) for x in lexicon_ids if str(x).strip()]
                lexicons = list(LexiconRepository(db).get_many(ids))
        except Exception:
            lexicons = []

    pipeline = TranscriptionPipeline(ffmpeg_manager)
    _ = pipeline.run(
        session=db,
        recording_id=recording.id,
        conversion_job_id=conversion_job.id,
        transcription_job_id=transcription_job.id,
        model_size=model_size,
        language=language,
        translate=translate,
        lexicons=lexicons,
    )

    if apply_llm:
        try:
            from backend.api.routes.llm import analyze_recording_transcript

            await analyze_recording_transcript(recording.id, db=db)
        except Exception as exc:
            raise HTTPException(status_code=status.HTTP_500_INTERNAL_SERVER_ERROR, detail=f"LLM review failed: {exc}")

    # Ensure there is a single Surveillance alert linked to the recording.
    # Older monitor versions created qa_report:Surveillance alerts; regeneration creates a recording-backed
    # pipeline, so we migrate/cleanup to avoid duplicates.
    try:
        alert_repo = AlertRepository(db)

        existing_rec = alert_repo.find_by_source(source_type="recording_monitor", source_id=str(recording.id))
        legacy = list(
            db.execute(
                select(Alert).where(
                    Alert.source_type == "qa_report:Surveillance",
                    Alert.source_id == str(rep.id),
                )
            ).scalars().all()
        )

        if existing_rec is None and legacy:
            # Migrate the oldest legacy alert in-place (preserves id/ack/case), delete any extras.
            legacy_sorted = sorted(legacy, key=lambda a: getattr(a, "created_at", None) or datetime.min)
            keep = legacy_sorted[0]
            keep.source_type = "recording_monitor"
            keep.source_id = str(recording.id)
            keep.alert_type = "monitored_call"
            keep.job_type = "Surveillance"
            keep.severity = str(getattr(rep, "rag_status", "green") or "green")
            keep.monitoring_job_id = str(getattr(rep, "monitoring_job_id", "") or "") or None
            keep.monitoring_job_name = (str(getattr(job, "name", "")) if job is not None else None)
            keep.filename = getattr(rep, "filename", None) or audio_path.name
            keep.source_uri = str(getattr(rep, "source_uri", None) or "") or None

            for extra in legacy_sorted[1:]:
                db.delete(extra)

        elif existing_rec is None:
            # No legacy alert and no recording alert - create it.
            existing_rec = alert_repo.create(
                alert_type="monitored_call",
                severity=str(getattr(rep, "rag_status", "green") or "green"),
                monitoring_job_id=str(getattr(rep, "monitoring_job_id", "") or "") or None,
                monitoring_job_name=(str(getattr(job, "name", "")) if job is not None else None),
                job_type="Surveillance",
                filename=getattr(rep, "filename", None) or audio_path.name,
                source_uri=str(getattr(rep, "source_uri", None) or "") or None,
                source_type="recording_monitor",
                source_id=str(recording.id),
            )

        else:
            # A recording-backed alert already exists: optionally merge ack/case from any legacy alert then delete legacy.
            if legacy:
                legacy_sorted = sorted(legacy, key=lambda a: getattr(a, "created_at", None) or datetime.min)
                keep_legacy = legacy_sorted[0]

                if not bool(getattr(existing_rec, "acknowledged", False)) and bool(getattr(keep_legacy, "acknowledged", False)):
                    existing_rec.acknowledged = True
                    existing_rec.acknowledged_at = getattr(keep_legacy, "acknowledged_at", None)
                    existing_rec.acknowledged_by = getattr(keep_legacy, "acknowledged_by", None)
                    existing_rec.notes = getattr(keep_legacy, "notes", None) or getattr(existing_rec, "notes", None)

                if not getattr(existing_rec, "case_id", None) and getattr(keep_legacy, "case_id", None):
                    existing_rec.case_id = getattr(keep_legacy, "case_id", None)

                for old in legacy_sorted:
                    db.delete(old)

            # Always keep recording-backed alert current.
            existing_rec.severity = str(getattr(rep, "rag_status", "green") or "green")
            existing_rec.monitoring_job_id = str(getattr(rep, "monitoring_job_id", "") or "") or None
            existing_rec.monitoring_job_name = (str(getattr(job, "name", "")) if job is not None else None)
            existing_rec.filename = getattr(rep, "filename", None) or audio_path.name
            existing_rec.source_uri = str(getattr(rep, "source_uri", None) or "") or None

    except Exception:
        pass

    db.commit()
    return RegenerateSurveillanceResponse(recording_id=str(recording.id))


@router.post("/upload", response_model=CallTranscriptionResponse, status_code=status.HTTP_201_CREATED)
async def upload_and_transcribe_call(
    file: UploadFile = File(...),
    model_size: str = Form("base"),
    language: Optional[str] = Form(None),
    translate: bool = Form(False),
    lexicon_ids: Optional[str] = Form(None),  # Comma-separated UUIDs
    db: Session = Depends(get_db),
    ffmpeg_manager: FFmpegManager = Depends(get_ffmpeg_manager),
    user: User = Depends(get_current_user),
):
    """
    Upload an audio file and transcribe it with compliance analysis.
    
    - **file**: Audio file (WAV, MP3, M4A, FLAC, etc.)
    - **model_size**: Whisper model size (tiny, base, small, medium, large)
    - **language**: Language code (optional, auto-detect if not provided)
    - **translate**: Whether to translate to English
    - **lexicon_ids**: Comma-separated lexicon IDs for compliance keyword matching
    """
    # Validate file extension
    file_ext = Path(file.filename).suffix.lower()
    from backend.config import settings
    if file_ext not in settings.SUPPORTED_AUDIO_FORMATS:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=f"Unsupported file format. Supported: {', '.join(settings.SUPPORTED_AUDIO_FORMATS)}"
        )
    
    # Apply global transcription settings
    if language is None:
        try:
            if get_app_setting_bool(db, "transcription.force_english", False):
                language = "en"
        except Exception:
            pass

    # Save uploaded file
    uploads_dir = get_uploads_dir()
    uploads_dir.mkdir(parents=True, exist_ok=True)
    
    # Generate unique filename
    file_id = uuid4()
    stored_filename = f"{file_id}{file_ext}"
    stored_path = uploads_dir / stored_filename
    
    try:
        # Write file
        with open(stored_path, "wb") as f:
            content = await file.read()
            f.write(content)
        
        # Get file size and mime type
        file_size = stored_path.stat().st_size
        mime_type = file.content_type
        
        # Create recording
        recording_repo = RecordingRepository(db)
        recording = recording_repo.create_recording(
            project_id=None,
            uploader_id=str(user.id),
            original_filename=file.filename,
            storage_uri=get_storage_uri(stored_path),
            source_format=file_ext[1:],  # Remove leading dot
            mime_type=mime_type,
            uploaded_at=datetime.now(timezone.utc),
        )
        
        # Create conversion job
        conversion_repo = ConversionJobRepository(db)
        conversion_job = conversion_repo.create_job(recording_id=recording.id)
        
        # Create transcription job
        transcription_repo = TranscriptionJobRepository(db)
        transcription_job = transcription_repo.create_job(
            recording_id=recording.id,
            conversion_job_id=conversion_job.id,
            model_size=model_size,
            language=language,
            translate=translate,
        )
        
        # Get lexicons if provided
        lexicons: List[Lexicon] = []
        if lexicon_ids:
            lexicon_repo = LexiconRepository(db)
            lexicon_id_list = [UUID(id.strip()) for id in lexicon_ids.split(",")]
            lexicons = list(lexicon_repo.get_many(lexicon_id_list))
        
        # Run transcription pipeline
        pipeline = TranscriptionPipeline(ffmpeg_manager)
        result: RecordingTranscriptionResult = pipeline.run(
            session=db,
            recording_id=recording.id,
            conversion_job_id=conversion_job.id,
            transcription_job_id=transcription_job.id,
            model_size=model_size,
            language=language,
            translate=translate,
            lexicons=lexicons,
        )
        
        # Convert to response format
        # Write transcript file next to the original recording (same name, .txt)
        try:
            from backend.utils.paths import resolve_path
            source_path = resolve_path(recording.storage_uri)
            transcript_path = source_path.with_suffix(".txt")
            transcript_path.write_text(result.transcript_text or "", encoding="utf-8")
        except Exception as ex:
            # Non-fatal; transcript is still stored in DB.
            print(f"[TRANSCRIPT_FILE] Failed to write transcript .txt: {ex}")

        return CallTranscriptionResponse(
            recording_id=result.recording_id,
            original_filename=result.original_filename,
            transcript_text=result.transcript_text,
            language=result.language,
            duration_seconds=result.duration_seconds,
            segments=[
                SegmentResponse(
                    id=seg.id,
                    start=seg.start,
                    end=seg.end,
                    text=seg.text,
                    confidence=seg.confidence,
                )
                for seg in result.segments
            ],
            lexicon_hits=[
                LexiconHitResponse(
                    id=hit.id,
                    lexicon_id=hit.lexicon_id,
                    recording_id=hit.recording_id,
                    transcript_segment_id=hit.transcript_segment_id,
                    matched_text=hit.matched_text,
                    excerpt=hit.excerpt,
                    start=hit.start,
                    end=hit.end,
                    confidence=hit.confidence,
                    lexicon_name=hit.lexicon_name,
                    category=hit.category,
                    severity=hit.severity,
                )
                for hit in result.lexicon_hits
            ],
            risk_analysis=RiskAnalysisResponse(
                overall_risk_score=result.risk_analysis.overall_risk_score,
                risk_level=result.risk_analysis.risk_level,
                total_risks=result.risk_analysis.total_risks,
                high_severity_count=result.risk_analysis.high_severity_count,
                medium_severity_count=result.risk_analysis.medium_severity_count,
                low_severity_count=result.risk_analysis.low_severity_count,
                events=result.risk_analysis.events,
            ) if result.risk_analysis else None,
            llm_overall_risk=None,
            overall_risk_level=None,
        )
        
    except Exception as e:
        # Clean up file on error
        if stored_path.exists():
            stored_path.unlink()
        import traceback
        error_detail = str(e)
        error_traceback = traceback.format_exc()
        print(f"[UPLOAD ERROR] {error_detail}")
        print(f"[UPLOAD ERROR] Traceback:\n{error_traceback}")
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail=f"Failed to process call: {error_detail}"
        )


@router.get("/{recording_id}", response_model=CallTranscriptionResponse)
async def get_call(
    recording_id: str,
    db: Session = Depends(get_db),
):
    """Get call transcription and analysis results by recording ID."""
    recording_uuid = _parse_uuid_or_404(recording_id)
    from backend.repositories import (
        RecordingRepository,
        TranscriptRepository,
        TranscriptSegmentRepository,
        LexiconHitRepository,
    )
    
    recording_repo = RecordingRepository(db)
    recording = recording_repo.get(recording_uuid)
    
    if not recording:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail=f"Recording {recording_id} not found"
        )
    
    # Get transcript
    transcript_repo = TranscriptRepository(db)
    transcript = transcript_repo.get_latest_for_recording(recording_uuid)
    
    if not transcript:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail=f"Transcript not found for recording {recording_id}"
        )
    
    # Get segments
    segment_repo = TranscriptSegmentRepository(db)
    segments = segment_repo.list(filters={"transcript_id": transcript.id})
    
    # Get lexicon hits
    hit_repo = LexiconHitRepository(db)
    hits = list(hit_repo.list_for_recording(recording_uuid))
    tags = [t.tag for t in CallTagRepository(db).list_for_recording(recording_uuid)]
    
    # Get risk analysis (would need to be stored or recomputed)
    # For now, return basic structure
    from backend.services.compliance.risk_analyzer import RiskAnalyzer
    risk_analyzer = RiskAnalyzer()
    risk_analysis_data = risk_analyzer.analyze_transcript(transcript.text, transcript.language)

    llm_latest = LLMCallSummaryRepository(db).get_latest_for_recording(recording_uuid)
    llm_overall_risk = llm_latest.overall_risk if llm_latest else None

    # Compute overall risk as the maximum of lexicon, keyword, and LLM.
    # Lexicon severity comes from stored hit rows.
    lexicon_hit_responses = [
        LexiconHitResponse(
            id=hit.id,
            lexicon_id=hit.lexicon_id,
            recording_id=hit.recording_id,
            transcript_segment_id=hit.transcript_segment_id,
            matched_text=hit.matched_text,
            excerpt=hit.excerpt,
            start=hit.start,
            end=hit.end,
            confidence=hit.confidence,
            lexicon_name=hit.lexicon.phrase if hit.lexicon else "Unknown",
            category=hit.lexicon.category if hit.lexicon else None,
            severity=hit.lexicon.severity if hit.lexicon else None,
        )
        for hit in hits
    ]
    lexicon_risk_level = _max_lexicon_risk_level(lexicon_hit_responses)
    keyword_risk_level = str(risk_analysis_data.get("risk_level") or "low")

    overall_rank = max(
        _risk_rank(lexicon_risk_level),
        _risk_rank(keyword_risk_level),
        _risk_rank(llm_overall_risk),
    )
    overall_risk_level = _risk_from_rank(overall_rank)
    
    return CallTranscriptionResponse(
        recording_id=recording.id,
        original_filename=recording.original_filename,
        transcript_text=transcript.text,
        language=transcript.language,
        duration_seconds=recording.duration_seconds,
        tags=tags,
        segments=[
            SegmentResponse(
                id=seg.id,
                start=seg.start,
                end=seg.end,
                text=seg.text,
                confidence=seg.confidence,
                speaker_label=seg.speaker_label,
            )
            for seg in segments
        ],
        lexicon_hits=lexicon_hit_responses,
        risk_analysis=RiskAnalysisResponse(
            overall_risk_score=risk_analysis_data["overall_risk_score"],
            risk_level=risk_analysis_data["risk_level"],
            total_risks=risk_analysis_data["total_risks"],
            high_severity_count=risk_analysis_data["high_severity_count"],
            medium_severity_count=risk_analysis_data["medium_severity_count"],
            low_severity_count=risk_analysis_data["low_severity_count"],
            events=risk_analysis_data["events"],
        ),
        llm_overall_risk=llm_overall_risk,
        overall_risk_level=overall_risk_level,
    )


@router.get("/{recording_id}/tags", response_model=list[str])
async def list_call_tags(
    recording_id: str,
    db: Session = Depends(get_db),
):
    recording_uuid = _parse_uuid_or_404(recording_id)
    return [t.tag for t in CallTagRepository(db).list_for_recording(recording_uuid)]


@router.get("", response_model=list[CallListItem])
async def list_calls(
    limit: int | None = Query(None, ge=1, le=500),
    db: Session = Depends(get_db),
):
    """List recent calls/recordings (used by the dashboard)."""
    if limit is None:
        limit = get_app_setting_int(db, "dashboard.calls_limit", 50)
        if limit < 1:
            limit = 50
        if limit > 500:
            limit = 500
    recording_repo = RecordingRepository(db)
    transcript_repo = TranscriptRepository(db)

    recs = recording_repo.list_recent(limit=limit)
    items: list[CallListItem] = []
    for r in recs:
        t = transcript_repo.get_latest_for_recording(r.id)
        call_id = None
        try:
            call_id = (r.extra or {}).get("callId") or (r.extra or {}).get("call_id")
        except Exception:
            call_id = None

        items.append(
            CallListItem(
                recording_id=r.id,
                original_filename=r.original_filename,
                uploaded_at=r.uploaded_at,
                status=r.status,
                duration_seconds=r.duration_seconds,
                transcript_available=t is not None,
                call_id=call_id,
            )
        )

    return items


@router.get("/search", response_model=list[CallSearchItem])
async def search_calls(
    q: str = Query(..., min_length=2),
    limit: int = Query(50, ge=1, le=200),
    db: Session = Depends(get_db),
):
    """Search transcript text (simple ILIKE search; upgrade to full-text later)."""
    from sqlalchemy import select
    from backend.models.transcript import Transcript
    from backend.models.recording import Recording

    stmt = (
        select(Recording, Transcript)
        .join(Transcript, Transcript.recording_id == Recording.id)
        .where(Transcript.text.ilike(f"%{q}%"))
        .order_by(Recording.uploaded_at.desc())
        .limit(limit)
    )
    rows = db.execute(stmt).all()

    results: list[CallSearchItem] = []
    for rec, tr in rows:
        text = tr.text or ""
        idx = text.lower().find(q.lower())
        start = max(0, idx - 60) if idx >= 0 else 0
        end = min(len(text), (idx + len(q) + 60)) if idx >= 0 else min(len(text), 120)
        excerpt = text[start:end].strip()

        call_id = None
        try:
            call_id = (rec.extra or {}).get("callId") or (rec.extra or {}).get("call_id")
        except Exception:
            call_id = None

        results.append(
            CallSearchItem(
                recording_id=rec.id,
                original_filename=rec.original_filename,
                uploaded_at=rec.uploaded_at,
                call_id=call_id,
                excerpt=excerpt,
            )
        )

    return results


@router.get("/{recording_id}/audio")
async def get_call_audio(
    recording_id: str,
    db: Session = Depends(get_db),
):
    """Stream the original audio file for playback in the reporting UI."""
    recording_uuid = _parse_uuid_or_404(recording_id)
    recording_repo = RecordingRepository(db)
    recording = recording_repo.get(recording_uuid)
    if not recording:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Recording not found")

    from backend.utils.paths import resolve_path
    try:
        audio_path = resolve_path(recording.storage_uri)
    except FileNotFoundError:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Audio file not found on storage")

    media_type = recording.mime_type or "application/octet-stream"
    return FileResponse(path=str(audio_path), media_type=media_type, filename=recording.original_filename)


@router.get("/{recording_id}/transcript.txt")
async def get_call_transcript_file(
    recording_id: str,
    db: Session = Depends(get_db),
):
    """Download transcript as a .txt file (same base name as the audio recording)."""
    recording_uuid = _parse_uuid_or_404(recording_id)
    recording_repo = RecordingRepository(db)
    transcript_repo = TranscriptRepository(db)

    recording = recording_repo.get(recording_uuid)
    if not recording:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Recording not found")

    transcript = transcript_repo.get_latest_for_recording(recording_uuid)
    if not transcript:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Transcript not found")

    from backend.utils.paths import resolve_path
    source_path = resolve_path(recording.storage_uri)
    transcript_path = source_path.with_suffix(".txt")

    try:
        transcript_path.write_text(transcript.text or "", encoding="utf-8")
    except Exception:
        # If we can't write to storage, fall back to serving a temp response file.
        # This will still satisfy download behavior in the UI.
        pass

    if transcript_path.exists():
        return FileResponse(path=str(transcript_path), media_type="text/plain", filename=transcript_path.name)

    # Fallback: serve transcript text as attachment without writing to disk.
    from fastapi.responses import Response
    filename = f"{source_path.stem}.txt"
    return Response(
        content=(transcript.text or "").encode("utf-8"),
        media_type="text/plain",
        headers={"Content-Disposition": f'attachment; filename="{filename}"'},
    )


@router.post("/register", response_model=CallTranscriptionResponse, status_code=status.HTTP_201_CREATED)
async def register_and_transcribe_call(
    body: RegisterCallRequest,
    model_size: str = Form("base"),
    language: Optional[str] = Form(None),
    translate: bool = Form(False),
    lexicon_ids: Optional[str] = Form(None),
    db: Session = Depends(get_db),
    ffmpeg_manager: FFmpegManager = Depends(get_ffmpeg_manager),
    user: User = Depends(get_current_user),
):
    """
    Register an existing recording by storage path (no upload) and run transcription.

    Use this when Intercom already wrote the recording to shared storage and you want Auden Oversight
    to monitor/transcribe it and write `<same-name>.txt` next to the audio file.
    """
    # Validate the file exists (and infer defaults)
    from backend.utils.paths import resolve_path
    try:
        source_path = resolve_path(body.storage_uri)
    except FileNotFoundError as e:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=str(e))

    if not source_path.is_file():
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="storage_uri is not a file")

    original_filename = body.original_filename or source_path.name
    file_ext = source_path.suffix.lower()
    source_format = body.source_format or (file_ext[1:] if file_ext.startswith(".") else file_ext)

    # Create recording + jobs
    recording_repo = RecordingRepository(db)
    recording = recording_repo.create_recording(
        project_id=None,
        uploader_id=str(user.id),
        original_filename=original_filename,
        storage_uri=body.storage_uri,
        source_format=source_format or "wav",
        mime_type=body.mime_type,
        uploaded_at=body.uploaded_at or datetime.now(timezone.utc),
        duration_seconds=body.duration_seconds,
        extra={
            **(body.extra or {}),
            **({} if not body.call_id else {"callId": body.call_id}),
            **({} if not body.user_id else {"userId": body.user_id}),
            **({} if not body.location_id else {"locationId": body.location_id}),
        },
    )

    conversion_repo = ConversionJobRepository(db)
    conversion_job = conversion_repo.create_job(recording_id=recording.id)

    transcription_repo = TranscriptionJobRepository(db)
    transcription_job = transcription_repo.create_job(
        recording_id=recording.id,
        conversion_job_id=conversion_job.id,
        model_size=model_size,
        language=language,
        translate=translate,
    )

    # Lexicons optional
    lexicons: List[Lexicon] = []
    if lexicon_ids:
        lexicon_repo = LexiconRepository(db)
        lexicon_id_list = [UUID(id.strip()) for id in lexicon_ids.split(",")]
        lexicons = list(lexicon_repo.get_many(lexicon_id_list))

    pipeline = TranscriptionPipeline(ffmpeg_manager)
    result: RecordingTranscriptionResult = pipeline.run(
        session=db,
        recording_id=recording.id,
        conversion_job_id=conversion_job.id,
        transcription_job_id=transcription_job.id,
        model_size=model_size,
        language=language,
        translate=translate,
        lexicons=lexicons,
    )

    # Write transcript file next to audio (same base name)
    try:
        transcript_path = source_path.with_suffix(".txt")
        transcript_path.write_text(result.transcript_text or "", encoding="utf-8")
    except Exception as ex:
        print(f"[TRANSCRIPT_FILE] Failed to write transcript .txt: {ex}")

    return CallTranscriptionResponse(
        recording_id=result.recording_id,
        original_filename=result.original_filename,
        transcript_text=result.transcript_text,
        language=result.language,
        duration_seconds=result.duration_seconds,
        segments=[
            SegmentResponse(
                id=seg.id,
                start=seg.start,
                end=seg.end,
                text=seg.text,
                confidence=seg.confidence,
            )
            for seg in result.segments
        ],
        lexicon_hits=[
            LexiconHitResponse(
                id=hit.id,
                lexicon_id=hit.lexicon_id,
                recording_id=hit.recording_id,
                transcript_segment_id=hit.transcript_segment_id,
                matched_text=hit.matched_text,
                excerpt=hit.excerpt,
                start=hit.start,
                end=hit.end,
                confidence=hit.confidence,
                lexicon_name=hit.lexicon_name,
                category=hit.category,
                severity=hit.severity,
            )
            for hit in result.lexicon_hits
        ],
        risk_analysis=RiskAnalysisResponse(
            overall_risk_score=result.risk_analysis.overall_risk_score,
            risk_level=result.risk_analysis.risk_level,
            total_risks=result.risk_analysis.total_risks,
            high_severity_count=result.risk_analysis.high_severity_count,
            medium_severity_count=result.risk_analysis.medium_severity_count,
            low_severity_count=result.risk_analysis.low_severity_count,
            events=result.risk_analysis.events,
        ) if result.risk_analysis else None,
    )

