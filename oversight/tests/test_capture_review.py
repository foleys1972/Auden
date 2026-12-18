"""Reviewing Auden Capture calls: the prompt, reading the answer, raising the alert."""
from __future__ import annotations

import pytest
from sqlalchemy import select

from backend.models.alert import Alert
from backend.models.capture_review import CaptureReview
from backend.services import capture_review
from backend.services.llm.prompts import build_quick_review_prompt


def test_quick_prompt_carries_the_transcript_and_the_answer_shape():
    prompt = build_quick_review_prompt(transcript_text="AGENT: keep this between us")
    assert "AGENT: keep this between us" in prompt
    assert "overall_risk" in prompt
    assert "summary" in prompt


def test_overall_reads_risk_and_summary():
    assert capture_review._overall({"overall_risk": "High", "summary": "x"}) == ("high", "x")


def test_overall_takes_the_worst_issue():
    parsed = {"overall_risk": "low", "summary": "x", "issues": [{"risk_level": "critical"}]}
    assert capture_review._overall(parsed) == ("critical", "x")


def test_overall_rejects_an_answer_that_is_not_an_object():
    assert capture_review._overall("not json") == (None, None)
    assert capture_review._overall(None) == (None, None)


def _alerts_for(db, recording_id: int) -> list[Alert]:
    db.expire_all()
    return list(
        db.execute(
            select(Alert).where(Alert.source_type == "capture_recording", Alert.source_id == str(recording_id))
        ).scalars()
    )


def test_high_risk_review_raises_one_red_alert(db):
    source = {"trader_name": "A Trader", "media_type": "audio", "start_time": "2026-11-15T09:00:00Z"}
    capture_review._save(9001, source, status="reviewed", risk="high", summary="Asked to move to a private phone")
    capture_review._save(9001, source, status="reviewed", risk="high", summary="Asked to move to a private phone")

    alerts = _alerts_for(db, 9001)
    assert len(alerts) == 1
    assert alerts[0].severity == "red"
    assert alerts[0].job_type == "Surveillance"
    assert alerts[0].acknowledged is False

    assert capture_review.review_for(9001)["overall_risk"] == "high"


def test_medium_risk_review_raises_an_amber_alert(db):
    capture_review._save(9002, {"trader_name": "B"}, status="reviewed", risk="medium", summary="Vague guarantee")
    assert [a.severity for a in _alerts_for(db, 9002)] == ["amber"]


def test_low_risk_review_raises_no_alert(db):
    capture_review._save(9003, {"trader_name": "C"}, status="reviewed", risk="low", summary="Routine")
    assert _alerts_for(db, 9003) == []
    row = db.execute(select(CaptureReview).where(CaptureReview.capture_recording_id == 9003)).scalars().one()
    assert row.status == "reviewed"


def test_failed_review_creates_one_open_operations_alert(db):
    capture_review._save(9004, {"subject": "Desk chat", "media_type": "chat"}, status="error", error="model timed out")
    capture_review._save(9004, {"subject": "Desk chat", "media_type": "chat"}, status="error", error="model timed out")
    alerts = list(db.execute(select(Alert).where(
        Alert.source_type == "capture_review_error", Alert.source_id == "9004",
    )).scalars())
    assert len(alerts) == 1
    assert alerts[0].severity == "amber"
    assert alerts[0].acknowledged is False
    review = capture_review.review_for(9004)
    assert review["status"] == "error"
    assert review["error"] == "model timed out"


def test_successful_retry_acknowledges_the_review_failure(db):
    source = {"subject": "Desk chat", "media_type": "chat"}
    capture_review._save(9005, source, status="error", error="model timed out")
    capture_review._save(9005, source, status="reviewed", risk="low", summary="Routine")
    alerts = list(db.execute(select(Alert).where(
        Alert.source_type == "capture_review_error", Alert.source_id == "9005",
    )).scalars())
    assert len(alerts) == 1
    assert alerts[0].acknowledged is True


def test_transcript_chunks_cover_all_text_without_exceeding_limit():
    text = "line " * 1200
    chunks = capture_review._transcript_chunks(text, max_chars=1800)
    assert "".join(chunks) == text
    assert all(0 < len(chunk) <= 1800 for chunk in chunks)


def test_transcript_chunker_rejects_nonpositive_limit():
    with pytest.raises(ValueError):
        capture_review._transcript_chunks("text", max_chars=0)


def test_backfill_scans_beyond_first_page_and_reads_full_detail(db, monkeypatch):
    monkeypatch.setattr(capture_review, "_scan_after_id", 0)
    monkeypatch.setattr(capture_review, "_scan_calls", [])
    received = []
    long_text = "start " + ("middle " * 800) + "end"

    def get(path):
        if "afterId=0" in path:
            return {"scanAfterId": 0, "recordings": [{"id": str(i)} for i in range(1, 201)]}
        if "afterId=200" in path:
            return {"scanAfterId": 200, "recordings": [{"id": "201", "transcript": "preview"}]}
        if path.endswith("/201"):
            return {"id": 201, "transcript": [{"speaker": "Trader", "text": long_text}]}
        raise AssertionError(path)

    def analyze(text):
        received.append(text)
        return {"parsed": {"overall_risk": "low", "summary": "Reviewed"}}

    monkeypatch.setattr(capture_review.capture_link, "capture_get", get)
    monkeypatch.setattr(capture_review, "_analyze", analyze)
    assert capture_review._review_next() is True
    assert capture_review._review_next() is True
    assert received == [f"Trader: {long_text}"]
    assert capture_review.review_for(201)["status"] == "reviewed"


def test_backfill_rejects_an_old_capture_feed(monkeypatch):
    monkeypatch.setattr(capture_review, "_scan_after_id", 0)
    monkeypatch.setattr(capture_review, "_scan_calls", [])
    monkeypatch.setattr(capture_review.capture_link, "capture_get", lambda path: {"recordings": []})
    with pytest.raises(RuntimeError, match="update Capture"):
        capture_review._review_next()


def test_analyze_checks_every_chunk_and_keeps_worst_risk(monkeypatch):
    seen = []

    def analyze_chunk(text):
        seen.append(text)
        return {"provider": "test", "model": "test", "parsed": {
            "overall_risk": "high" if "risky" in text else "low",
            "summary": "checked",
        }}

    monkeypatch.setattr(capture_review, "_analyze_chunk", analyze_chunk)
    text = "a" * 1800 + "risky" + "b" * 1800
    result = capture_review._analyze(text)
    assert "".join(seen) == text
    assert result["parsed"]["overall_risk"] == "high"
