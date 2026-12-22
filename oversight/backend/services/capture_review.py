"""Review Auden Capture transcripts with the configured model.

The audio stays in the Capture archive. Review stores the risk, the summary,
and an alert when the call needs attention.
"""
from __future__ import annotations

import asyncio
import logging
import threading
import time
from datetime import datetime, timedelta, timezone
from typing import Any
from urllib.parse import quote

from sqlalchemy import select

from backend.db.session import get_sessionmaker
from backend.models.alert import Alert
from backend.models.capture_review import CaptureReview
from backend.repositories.alert import AlertRepository
from backend.services import capture_link
from backend.services.llm.llm_service import LLMService
from backend.services.llm.prompts import build_quick_review_prompt
from backend.services.llm.providers import LLMRequest, try_parse_json

logger = logging.getLogger(__name__)
_today_cache: dict[str, Any] = {"at": 0.0, "rows": []}
_today_lock = threading.Lock()
_scan_after_id = 0
_scan_calls: list[dict[str, Any]] = []

_started = False
_RISK = {"low": 0, "medium": 1, "high": 2, "critical": 3}
_RISK_NAME = {0: "low", 1: "medium", 2: "high", 3: "critical"}


def start() -> None:
    global _started
    if _started:
        return
    _started = True
    threading.Thread(target=_loop, name="capture-review", daemon=True).start()


def review_for(recording_id: int) -> dict[str, Any] | None:
    SessionLocal = get_sessionmaker()
    with SessionLocal() as db:
        row = db.query(CaptureReview).filter(CaptureReview.capture_recording_id == recording_id).one_or_none()
        return _review_dict(row) if row else None


def reviews_for(recording_ids: list[int]) -> dict[int, dict[str, Any]]:
    """This server's review of each of these Capture recordings that has one, in one query per 500 ids."""
    out: dict[int, dict[str, Any]] = {}
    ids = sorted({int(i) for i in recording_ids})
    SessionLocal = get_sessionmaker()
    with SessionLocal() as db:
        for i in range(0, len(ids), 500):
            chunk = ids[i:i + 500]
            for row in db.query(CaptureReview).filter(CaptureReview.capture_recording_id.in_(chunk)).all():
                out[int(row.capture_recording_id)] = _review_dict(row)
    return out


def overview() -> dict[str, Any]:
    link = capture_link.status()
    calls: list[dict[str, Any]] = []
    capture_error = None
    if link.get("connected"):
        try:
            calls = _today()
        except Exception as err:
            capture_error = str(err)

    ids = [int(c["id"]) for c in calls if c.get("id") is not None]
    SessionLocal = get_sessionmaker()
    with SessionLocal() as db:
        rows = []
        if ids:
            rows = db.query(CaptureReview).filter(CaptureReview.capture_recording_id.in_(ids)).all()
        open_alerts = list(
            db.execute(
                select(Alert)
                .where(Alert.source_type.in_(("capture_recording", "capture_review_error")), Alert.acknowledged.is_(False))
                .order_by(Alert.created_at.desc())
                .limit(50)
            ).scalars()
        )
        reviewed = sum(1 for row in rows if row.status == "reviewed")
        failed = sum(1 for row in rows if row.status == "error")
        with_transcript = sum(1 for call in calls if str(call.get("transcript") or "").strip() or int(call.get("message_count") or 0) > 0)
        errors = []
        if not link.get("connected"):
            errors.append({
                "id": None,
                "title": "Auden Capture",
                "message": link.get("message") or "Auden Capture is not connected",
                "at": None,
            })
        if capture_error:
            errors.append({"id": None, "title": "Auden Capture", "message": capture_error, "at": None})
        for row in rows:
            if row.status != "error":
                continue
            errors.append({
                "id": row.capture_recording_id,
                "title": row.title or "Call",
                "message": row.error or "The review failed",
                "at": _iso(row.updated_at),
            })
        alert_count = len(open_alerts)
        alert_rows = [
            {
                "id": str(alert.id),
                "severity": alert.severity,
                "title": alert.filename or "Call",
                "summary": alert.notes,
                "capture_id": alert.source_id,
                "kind": alert.source_type,
                "at": _iso(alert.created_at),
            }
            for alert in open_alerts[:8]
        ]

    return {
        "connected": bool(link.get("connected")),
        "message": link.get("message"),
        "calls_today": len(calls),
        "reviewed_today": reviewed,
        "pending": max(0, with_transcript - reviewed - failed),
        "alerts": alert_rows,
        "alert_count": alert_count,
        "errors": errors[:8],
        "error_count": len(errors),
    }


def _loop() -> None:
    # Give the Capture join a moment before the first transcript is read.
    threading.Event().wait(8)
    while True:
        wait = 15
        try:
            if capture_link.status().get("connected") and _review_next():
                wait = 0
        except Exception:
            logger.exception("Capture review pass failed")
            wait = 20
        threading.Event().wait(wait)


def _review_next() -> bool:
    global _scan_after_id, _scan_calls
    if not _scan_calls:
        body = capture_link.capture_get(f"/api/ingest/review/recordings?limit=200&afterId={_scan_after_id}")
        if not isinstance(body, dict) or body.get("scanAfterId") != _scan_after_id or not isinstance(body.get("recordings"), list):
            raise RuntimeError("Auden Capture does not support the review backfill cursor; update Capture")
        _scan_calls = body["recordings"]
        if not _scan_calls:
            _scan_after_id = 0
            return False
        cursor = _scan_after_id
        for call in _scan_calls:
            raw_id = call.get("id") if isinstance(call, dict) else None
            if isinstance(raw_id, bool) or not str(raw_id or "").isdigit() or int(raw_id) <= cursor:
                _scan_calls = []
                raise RuntimeError("Auden Capture returned an invalid review recording cursor")
            cursor = int(raw_id)
    calls = _scan_calls
    SessionLocal = get_sessionmaker()
    with SessionLocal() as db:
        ids = [int(c["id"]) for c in calls if c.get("id") is not None]
        rows = db.query(CaptureReview).filter(CaptureReview.capture_recording_id.in_(ids)).all() if ids else []
        known = {row.capture_recording_id: row for row in rows}
        chosen = None
        while _scan_calls:
            call = _scan_calls.pop(0)
            _scan_after_id = int(call["id"])
            if not str(call.get("transcript") or "").strip() and int(call.get("message_count") or 0) <= 0:
                continue
            row = known.get(int(call["id"]))
            if row is None or (row.status == "error" and _stale(row.updated_at)):
                chosen = call
                break
        if chosen is None:
            return True
        recording_id = int(chosen["id"])

    try:
        detail = capture_link.capture_get(f"/api/ingest/review/recordings/{recording_id}")
    except Exception as err:
        _save(recording_id, chosen, status="error", error=str(err)[:500])
        return True
    if not isinstance(detail, dict):
        _save(recording_id, chosen, status="error", error="Auden Capture did not return this call")
        return True
    source = detail
    if detail.get("messagesTruncated"):
        _save(recording_id, source, status="error", error="Chat exceeds Capture's review message limit; review it manually")
        return True
    text = _transcript_text(detail)
    if not text:
        _save(recording_id, source, status="error", error="The call has no reviewable transcript or chat text")
        return True

    try:
        result = _analyze(text)
    except Exception as err:
        message = str(err) or err.__class__.__name__
        logger.info("Review of Capture call %s failed: %s", recording_id, message)
        _save(recording_id, source, status="error", error=message[:500])
        return True

    parsed = result.get("parsed") if isinstance(result, dict) else None
    risk, summary = _overall(parsed)
    if not risk and not summary:
        _save(recording_id, source, status="error", error="The model did not return a review")
        return True
    _save(recording_id, source, status="reviewed", risk=risk, summary=summary)
    logger.info("Reviewed Capture call %s (%s)", recording_id, risk or "unrated")
    return True


def _analyze(text: str) -> dict[str, Any]:
    """Review every transcript chunk; a failed chunk makes the whole review fail."""
    chunks = _transcript_chunks(text)
    if not chunks:
        raise ValueError("The call has no reviewable transcript or chat text")

    rank = 0
    has_risk = False
    summaries = []
    provider_name = model = None
    for index, chunk in enumerate(chunks, 1):
        result = _analyze_chunk(chunk)
        provider_name = result["provider"]
        model = result["model"]
        parsed = result.get("parsed")
        risk, summary = _overall(parsed)
        if not risk and not summary:
            raise ValueError(f"The model did not return a review for transcript part {index} of {len(chunks)}")
        rank = max(rank, _RISK.get(risk or "", 0))
        has_risk = has_risk or risk is not None
        if summary:
            summaries.append(summary.strip())
    return {
        "provider": provider_name,
        "model": model,
        "parsed": {
            "overall_risk": _RISK_NAME[rank] if has_risk else None,
            "summary": " ".join(summaries)[:4000] or None,
        },
    }


def _analyze_chunk(text: str) -> dict[str, Any]:
    """Read the model settings, then call it without holding the database open."""
    SessionLocal = get_sessionmaker()
    with SessionLocal() as db:
        provider_name, model, provider = LLMService()._provider_from_settings(db)
    raw = asyncio.run(provider.generate(LLMRequest(
        prompt=build_quick_review_prompt(transcript_text=text),
        model=model,
        temperature=0.0,
        max_tokens=120,
    )))
    return {"provider": provider_name, "model": model, "raw": raw, "parsed": try_parse_json(raw)}


def _transcript_chunks(text: str, max_chars: int = 1800) -> list[str]:
    """Split without dropping text, preferring a nearby word or line boundary."""
    text = str(text or "")
    if max_chars < 1:
        raise ValueError("max_chars must be positive")
    chunks = []
    start = 0
    while start < len(text):
        end = min(start + max_chars, len(text))
        if end < len(text):
            boundary = max(text.rfind("\n", start + max_chars // 2, end), text.rfind(" ", start + max_chars // 2, end))
            if boundary >= start:
                end = boundary + 1
        chunks.append(text[start:end])
        start = end
    return chunks


def _save(recording_id: int, source: dict, *, status: str, risk: str | None = None, summary: str | None = None, error: str | None = None) -> None:
    title = _title(source)
    party = source.get("counterparty") or source.get("remote_party")
    now = datetime.now(timezone.utc)
    SessionLocal = get_sessionmaker()
    with SessionLocal() as db:
        row = db.query(CaptureReview).filter(CaptureReview.capture_recording_id == recording_id).one_or_none()
        if row is None:
            row = CaptureReview(capture_recording_id=recording_id)
            db.add(row)
        row.title = title
        row.party = str(party)[:255] if party else None
        row.media_type = source.get("media_type")
        row.call_start = str(source.get("start_time") or "")[:64] or None
        row.status = status
        row.overall_risk = risk
        row.summary = summary
        row.error = error
        row.updated_at = now
        if status == "reviewed" and risk in {"medium", "high", "critical"}:
            severity = "red" if risk in {"high", "critical"} else "amber"
            alerts = AlertRepository(db)
            if alerts.find_by_source(source_type="capture_recording", source_id=str(recording_id)) is None:
                alerts.create(
                    alert_type="llm_flag",
                    severity=severity,
                    job_type="Surveillance",
                    filename=title,
                    source_type="capture_recording",
                    source_id=str(recording_id),
                    notes=(summary or "")[:500] or None,
                )
        errors = AlertRepository(db)
        error_alert = errors.find_by_source(source_type="capture_review_error", source_id=str(recording_id))
        if status == "error":
            if error_alert is None:
                errors.create(
                    alert_type="review_error",
                    severity="amber",
                    job_type="Surveillance",
                    filename=title,
                    source_type="capture_review_error",
                    source_id=str(recording_id),
                    notes=(error or "The call review failed")[:500],
                )
            else:
                error_alert.notes = (error or "The call review failed")[:500]
                if error_alert.acknowledged:
                    errors.unacknowledge(error_alert)
        elif status == "reviewed" and error_alert is not None and not error_alert.acknowledged:
            errors.acknowledge(error_alert, acknowledged_by="capture-review", notes="Review completed successfully")
        db.commit()


def _today() -> list[dict[str, Any]]:
    now = time.monotonic()
    with _today_lock:
        if _today_cache["rows"] and now - float(_today_cache["at"]) < 60:
            return list(_today_cache["rows"])
    start = datetime.now().astimezone().replace(hour=0, minute=0, second=0, microsecond=0)
    rows = []
    for page in range(50):
        offset = page * 200
        body = capture_link.capture_get(
            f"/api/ingest/review/recordings?limit=200&offset={offset}&from={quote(start.isoformat())}"
        )
        if not isinstance(body, dict) or not isinstance(body.get("recordings"), list):
            raise RuntimeError("Auden Capture returned an invalid review recording page")
        page_rows = [row for row in body["recordings"] if isinstance(row, dict)]
        rows.extend(page_rows)
        if not body.get("hasMore", len(page_rows) == 200) or not page_rows:
            break
    else:
        logger.warning("Capture review listing reached the 10,000-call page limit")
    with _today_lock:
        _today_cache["at"] = time.monotonic()
        _today_cache["rows"] = rows
    return rows


def _transcript_text(detail: dict) -> str:
    lines = []
    for line in detail.get("transcript") or []:
        if not isinstance(line, dict):
            continue
        text = str(line.get("text") or "").strip()
        if not text:
            continue
        speaker = str(line.get("speaker") or "").strip()
        lines.append(f"{speaker}: {text}" if speaker else text)
    if lines:
        return "\n".join(lines)
    messages = []
    for message in detail.get("messages") or []:
        if isinstance(message, dict) and str(message.get("body") or "").strip():
            who = str(message.get("sender_name") or "").strip()
            body = str(message["body"]).strip()
            messages.append(f"{who}: {body}" if who else body)
    return "\n".join(messages)


def _title(source: dict) -> str:
    if source.get("media_type") == "chat":
        return str(source.get("subject") or "Chat")[:255]
    return str(source.get("trader_name") or source.get("local_party") or "Call")[:255]


def _overall(parsed: Any) -> tuple[str | None, str | None]:
    if not isinstance(parsed, dict):
        return None, None
    rank = _RISK.get(str(parsed.get("overall_risk") or "").strip().lower(), 0)
    issues = parsed.get("issues")
    if isinstance(issues, list):
        for item in issues:
            if isinstance(item, dict):
                rank = max(rank, _RISK.get(str(item.get("risk_level") or "").strip().lower(), 0))
    summary = parsed.get("summary")
    risk = _RISK_NAME[rank] if rank or parsed.get("overall_risk") else None
    return risk, summary if isinstance(summary, str) else None


def _stale(updated_at: datetime | None) -> bool:
    if updated_at is None:
        return True
    if updated_at.tzinfo is None:
        updated_at = updated_at.replace(tzinfo=timezone.utc)
    return updated_at < datetime.now(timezone.utc) - timedelta(minutes=2)


def _iso(value: Any) -> str | None:
    if value is None:
        return None
    return value.isoformat() if hasattr(value, "isoformat") else str(value)


def _review_dict(row: CaptureReview) -> dict[str, Any]:
    return {
        "status": row.status,
        "overall_risk": row.overall_risk,
        "summary": row.summary,
        "error": row.error,
    }
