from __future__ import annotations

import os
from uuid import UUID

import httpx
from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel
from sqlalchemy.orm import Session

from backend.dependencies import get_db
from backend.repositories.alert import AlertRepository
from backend.repositories.call_tag import CallTagRepository
from backend.repositories.recording import RecordingRepository
from backend.repositories.transcript import TranscriptRepository
from backend.repositories.llm_call_summary import LLMCallSummaryRepository
from backend.services.llm.llm_service import LLMService
from backend.services.llm.providers import LLMError


router = APIRouter(prefix="/llm", tags=["llm"])


class LLMAnalyzeResponse(BaseModel):
    provider: str
    model: str
    raw: str
    parsed: dict | None


class LLMCredentialsStatus(BaseModel):
    openai: bool
    gemini: bool
    mistral: bool


def _risk_rank(v: str) -> int:
    vv = (v or "").strip().lower()
    if vv == "critical":
        return 3
    if vv == "high":
        return 2
    if vv == "medium":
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


def _normalize_overall_risk(*, parsed: dict) -> str | None:
    """Force overall_risk >= max(issues[].risk_level).

    This prevents inconsistent UI states like overall=low while an issue is critical.
    """

    overall_raw = parsed.get("overall_risk")
    overall_norm = str(overall_raw).strip().lower() if overall_raw is not None else ""
    max_rank = _risk_rank(overall_norm)

    issues = parsed.get("issues")
    if isinstance(issues, list):
        for it in issues:
            if not isinstance(it, dict):
                continue
            issue_risk = it.get("risk_level")
            issue_norm = str(issue_risk).strip().lower() if issue_risk is not None else ""
            max_rank = max(max_rank, _risk_rank(issue_norm))

    if max_rank == 0 and not overall_norm:
        return None
    return _risk_from_rank(max_rank)


@router.post("/analyze/{recording_id}", response_model=LLMAnalyzeResponse)
async def analyze_recording_transcript(recording_id: UUID, db: Session = Depends(get_db)):
    transcript_repo = TranscriptRepository(db)

    transcript = transcript_repo.get_latest_for_recording(recording_id)
    if transcript is None:
        raise HTTPException(status_code=404, detail="Transcript not found for recording")

    svc = LLMService()
    try:
        result = await svc.analyze_transcript(db=db, transcript_text=transcript.text)
    except LLMError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except httpx.TimeoutException as exc:
        raise HTTPException(
            status_code=504,
            detail="LLM provider request timed out. Try again, reduce transcript length, or use a faster/smaller model.",
        ) from exc
    except httpx.ConnectError as exc:
        raise HTTPException(
            status_code=503,
            detail="LLM provider is unreachable (connection error). Check Ollama is running and llm.ollama.base_url is correct.",
        ) from exc
    except httpx.HTTPError as exc:
        msg = str(exc) or exc.__class__.__name__
        raise HTTPException(status_code=502, detail=f"LLM provider request failed: {msg}") from exc
    except Exception as exc:
        raise HTTPException(status_code=500, detail=f"LLM analysis failed: {exc}") from exc

    try:
        parsed = result.get("parsed")
        overall_risk = None
        summary = None
        tags: list[str] = []
        if isinstance(parsed, dict):
            normalized_overall = _normalize_overall_risk(parsed=parsed)
            if normalized_overall is not None:
                parsed["overall_risk"] = normalized_overall
            overall_risk = parsed.get("overall_risk")
            summary = parsed.get("summary")
            try:
                issues = parsed.get("issues")
                if isinstance(issues, list):
                    for it in issues:
                        if not isinstance(it, dict):
                            continue
                        cat = it.get("category")
                        if isinstance(cat, str) and cat.strip():
                            tags.append(cat.strip())
            except Exception:
                pass

            try:
                ctx = parsed.get("regulatory_context")
                if isinstance(ctx, list):
                    for v in ctx:
                        if isinstance(v, str) and v.strip():
                            tags.append(v.strip())
            except Exception:
                pass

        if overall_risk:
            tags.append(f"risk:{str(overall_risk).strip().lower()}")

        repo = LLMCallSummaryRepository(db)
        repo.create_summary(
            recording_id=recording_id,
            provider=str(result.get("provider") or ""),
            model=str(result.get("model") or ""),
            overall_risk=str(overall_risk) if overall_risk is not None else None,
            summary=str(summary) if summary is not None else None,
            raw=str(result.get("raw") or ""),
        )

        # Persist tags for search + reporting.
        CallTagRepository(db).replace_for_recording(recording_id=recording_id, tags=tags, source="llm")

        # Optional alerting: create an LLM flag for high/critical risk.
        risk_norm = str(overall_risk).strip().lower() if overall_risk is not None else ""
        if risk_norm in {"high", "critical"}:
            alert_repo = AlertRepository(db)
            existing = alert_repo.find_by_source(source_type="recording_llm", source_id=str(recording_id))
            if existing is None:
                rec = RecordingRepository(db).get(recording_id)
                filename = rec.original_filename if rec else None
                severity = "red" if risk_norm in {"critical", "high"} else risk_norm
                alert_repo.create(
                    alert_type="llm_flag",
                    severity=severity,
                    job_type="Surveillance",
                    filename=filename,
                    source_type="recording_llm",
                    source_id=str(recording_id),
                    notes=(str(summary)[:500] if summary else None),
                )

        db.commit()
    except Exception:
        # Non-fatal; report still returns to the client.
        pass

    return LLMAnalyzeResponse(
        provider=str(result.get("provider")),
        model=str(result.get("model")),
        raw=str(result.get("raw")),
        parsed=result.get("parsed"),
    )


@router.get("/latest/{recording_id}", response_model=LLMAnalyzeResponse)
async def get_latest_recording_analysis(recording_id: UUID, db: Session = Depends(get_db)):
    repo = LLMCallSummaryRepository(db)
    latest = repo.get_latest_for_recording(recording_id)
    if latest is None:
        raise HTTPException(status_code=404, detail="No stored LLM analysis found for recording")

    parsed = None
    if latest.summary is not None or latest.overall_risk is not None:
        parsed = {
            "summary": latest.summary,
            "overall_risk": latest.overall_risk,
            "issues": [],
            "regulatory_context": [],
            "follow_up_questions": [],
        }

    return LLMAnalyzeResponse(
        provider=latest.provider,
        model=latest.model,
        raw=latest.raw or "",
        parsed=parsed,
    )


@router.get("/credentials-status", response_model=LLMCredentialsStatus)
def credentials_status() -> LLMCredentialsStatus:
    return LLMCredentialsStatus(
        openai=bool(os.getenv("OPENAI_API_KEY")),
        gemini=bool(os.getenv("GOOGLE_API_KEY")),
        mistral=bool(os.getenv("MISTRAL_API_KEY")),
    )
