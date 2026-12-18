from __future__ import annotations

import csv
import io
from typing import Optional
from uuid import UUID

from fastapi import APIRouter, Depends, Query
from fastapi.responses import StreamingResponse
from pydantic import BaseModel
from sqlalchemy import case, func, select
from sqlalchemy.orm import Session

from backend.dependencies import get_db
from backend.models.lexicon import Lexicon
from backend.models.lexicon_hit import LexiconHit
from backend.models.recording import Recording
from backend.models.transcript import Transcript
from backend.repositories.llm_call_summary import LLMCallSummaryRepository
from backend.services.compliance.risk_analyzer import RiskAnalyzer


router = APIRouter(prefix="/reports", tags=["reports"])


class ReportCallRow(BaseModel):
    recording_id: UUID
    original_filename: str
    uploaded_at: str
    status: str
    lexicon_rag: str
    llm_rag: str
    overall_rag: str
    lexicon_hit_count: int
    keyword_risk: str
    keyword_rag: str
    llm_overall_risk: Optional[str] = None
    llm_summary: Optional[str] = None


def _apply_rag_filter(rows: list[ReportCallRow], *, overall_rag: Optional[str]) -> list[ReportCallRow]:
    v = (overall_rag or "").strip().lower()
    if not v:
        return rows
    if v not in {"red", "amber", "green"}:
        return rows
    return [r for r in rows if str(getattr(r, "overall_rag", "")).strip().lower() == v]


def _rag_rank(rag: str) -> int:
    v = (rag or "").lower()
    if v == "red":
        return 3
    if v == "amber":
        return 2
    if v == "green":
        return 1
    return 0


def _rag_from_llm_risk(risk: Optional[str]) -> str:
    v = (risk or "").strip().lower()
    if v in {"critical", "high"}:
        return "red"
    if v == "medium":
        return "amber"
    if v == "low":
        return "green"

    return "green"


def _rag_from_keyword_risk(risk: Optional[str]) -> str:
    v = (risk or "").strip().lower()
    if v in {"critical", "high"}:
        return "red"
    if v == "medium":
        return "amber"
    return "green"


def _lexicon_rag_from_severity(severity: Optional[str]) -> str:
    v = (severity or "").strip().lower()
    if v in {"critical", "high", "red"}:
        return "red"
    if v in {"medium", "amber", "warning"}:
        return "amber"
    if v in {"low", "green", "info"}:
        return "green"
    return "green"


@router.get("/calls", response_model=list[ReportCallRow])
def list_report_calls(
    limit: int = Query(200, ge=1, le=1000),
    status: Optional[str] = Query(None, description="Filter by recording status"),
    filename_contains: Optional[str] = Query(None, description="Case-insensitive filename substring"),
    uploaded_after: Optional[str] = Query(None, description="ISO datetime lower bound"),
    uploaded_before: Optional[str] = Query(None, description="ISO datetime upper bound"),
    overall_rag: Optional[str] = Query(None, description="red|amber|green"),
    db: Session = Depends(get_db),
):
    severity_rank = case(
        (func.lower(func.coalesce(Lexicon.severity, "")) == "critical", 3),
        (func.lower(func.coalesce(Lexicon.severity, "")) == "high", 3),
        (func.lower(func.coalesce(Lexicon.severity, "")) == "red", 3),
        (func.lower(func.coalesce(Lexicon.severity, "")) == "medium", 2),
        (func.lower(func.coalesce(Lexicon.severity, "")) == "amber", 2),
        (func.lower(func.coalesce(Lexicon.severity, "")) == "warning", 2),
        (func.lower(func.coalesce(Lexicon.severity, "")) == "low", 1),
        (func.lower(func.coalesce(Lexicon.severity, "")) == "green", 1),
        (func.lower(func.coalesce(Lexicon.severity, "")) == "info", 1),
        else_=0,
    )

    stmt = (
        select(
            Recording.id,
            Recording.original_filename,
            Recording.uploaded_at,
            Recording.status,
            func.count(LexiconHit.id).label("hit_count"),
            func.max(severity_rank).label("max_severity_rank"),
            Transcript.text,
            Transcript.language,
        )
        .select_from(Recording)
        .join(LexiconHit, LexiconHit.recording_id == Recording.id, isouter=True)
        .join(Lexicon, Lexicon.id == LexiconHit.lexicon_id, isouter=True)
        .join(Transcript, Transcript.recording_id == Recording.id, isouter=True)
        .group_by(Recording.id)
        .order_by(Recording.uploaded_at.desc())
    )

    if status:
        st = str(status).strip()
        if st:
            stmt = stmt.where(func.lower(func.coalesce(Recording.status, "")) == st.lower())

    if filename_contains:
        q = str(filename_contains).strip()
        if q:
            # Escape wildcard characters to keep matching predictable
            pat = q.replace("%", "\\%").replace("_", "\\_")
            stmt = stmt.where(Recording.original_filename.ilike(f"%{pat}%", escape="\\"))

    def _parse_dt(v: Optional[str]):
        if not v:
            return None
        try:
            from datetime import datetime

            return datetime.fromisoformat(str(v).replace("Z", "+00:00"))
        except Exception:
            return None

    dt_after = _parse_dt(uploaded_after)
    if dt_after is not None:
        stmt = stmt.where(Recording.uploaded_at >= dt_after)

    dt_before = _parse_dt(uploaded_before)
    if dt_before is not None:
        stmt = stmt.where(Recording.uploaded_at <= dt_before)

    stmt = stmt.limit(limit)

    rows = db.execute(stmt).all()

    llm_repo = LLMCallSummaryRepository(db)

    risk_analyzer = RiskAnalyzer()

    out: list[ReportCallRow] = []
    for rec_id, filename, uploaded_at, status, hit_count, max_severity_rank, transcript_text, transcript_language in rows:
        lex_rag = "green"
        if hit_count and hit_count > 0:
            r = int(max_severity_rank or 0)
            if r >= 3:
                lex_rag = "red"
            elif r == 2:
                lex_rag = "amber"
            else:
                lex_rag = "green"

        llm_latest = llm_repo.get_latest_for_recording(rec_id)
        llm_risk = llm_latest.overall_risk if llm_latest else None
        llm_rag = _rag_from_llm_risk(llm_risk)

        keyword_risk = "low"
        try:
            tr_text = str(transcript_text or "")
            if tr_text.strip():
                kw = risk_analyzer.analyze_transcript(tr_text, transcript_language)
                keyword_risk = str(kw.get("risk_level") or "low")
        except Exception:
            keyword_risk = "low"
        keyword_rag = _rag_from_keyword_risk(keyword_risk)

        overall = "green"
        # Overall report risk is the maximum of all available signals:
        # lexicons, keyword risk, and LLM summary.
        overall = lex_rag
        if _rag_rank(keyword_rag) > _rag_rank(overall):
            overall = keyword_rag
        if _rag_rank(llm_rag) > _rag_rank(overall):
            overall = llm_rag

        out.append(
            ReportCallRow(
                recording_id=rec_id,
                original_filename=filename,
                uploaded_at=uploaded_at.isoformat() if uploaded_at else "",
                status=status,
                lexicon_rag=lex_rag,
                llm_rag=llm_rag,
                overall_rag=overall,
                lexicon_hit_count=int(hit_count or 0),
                keyword_risk=keyword_risk,
                keyword_rag=keyword_rag,
                llm_overall_risk=llm_risk,
                llm_summary=llm_latest.summary if llm_latest else None,
            )
        )

    out = _apply_rag_filter(out, overall_rag=overall_rag)
    return out


@router.get("/calls.csv")
def export_report_calls_csv(
    limit: int = Query(1000, ge=1, le=50000),
    status: Optional[str] = Query(None),
    filename_contains: Optional[str] = Query(None),
    uploaded_after: Optional[str] = Query(None),
    uploaded_before: Optional[str] = Query(None),
    overall_rag: Optional[str] = Query(None),
    db: Session = Depends(get_db),
):
    rows = list_report_calls(
        limit=limit,
        status=status,
        filename_contains=filename_contains,
        uploaded_after=uploaded_after,
        uploaded_before=uploaded_before,
        overall_rag=overall_rag,
        db=db,
    )

    buf = io.StringIO()
    w = csv.writer(buf)
    w.writerow(
        [
            "recording_id",
            "original_filename",
            "uploaded_at",
            "status",
            "overall_rag",
            "lexicon_rag",
            "lexicon_hit_count",
            "keyword_risk",
            "keyword_rag",
            "llm_overall_risk",
            "llm_rag",
            "llm_summary",
        ]
    )
    for r in rows:
        w.writerow(
            [
                str(r.recording_id),
                r.original_filename,
                r.uploaded_at,
                r.status,
                r.overall_rag,
                r.lexicon_rag,
                r.lexicon_hit_count,
                r.keyword_risk,
                r.keyword_rag,
                r.llm_overall_risk or "",
                r.llm_rag,
                (r.llm_summary or "").replace("\r", " ").replace("\n", " "),
            ]
        )

    buf.seek(0)
    return StreamingResponse(
        iter([buf.getvalue()]),
        media_type="text/csv",
        headers={"Content-Disposition": "attachment; filename=reports_calls.csv"},
    )
