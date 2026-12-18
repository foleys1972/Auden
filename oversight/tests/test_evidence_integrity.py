"""Stored evidence cannot be replaced, released from hold, or aged out by the wrong people or paths."""
from __future__ import annotations

import os
import time
from datetime import datetime, timedelta, timezone
from pathlib import Path
from types import SimpleNamespace
from uuid import uuid4

import pytest

from backend.models.alert import Alert
from backend.models.case import Case
from backend.models.qa_monitoring_job import QAMonitoringJob
from backend.models.qa_report import QAReport
from backend.models.recording import Recording
from backend.services.audio_assurance_analyzer import AudioAssuranceAnalyzer
from backend.services.audio_converter import AudioConverter
from backend.services.qa_monitor_service import QAMonitorService
from backend.utils.paths import get_uploads_dir


def _recording(db, *, storage_uri: str, legal_hold: bool = False) -> Recording:
    rec = Recording(
        original_filename="call.wav", storage_uri=storage_uri, source_format="wav",
        uploaded_at=datetime.now(timezone.utc), legal_hold=legal_hold,
    )
    db.add(rec)
    db.commit()
    return rec


# --- assurance uploads -----------------------------------------------------------

@pytest.fixture()
def analysis_stops_after_save(monkeypatch):
    """Skip ffmpeg and analysis: the upload is saved, then analysis reports a failure."""
    monkeypatch.setattr(AudioAssuranceAnalyzer, "ensure_wav", lambda self, path, out: path)

    def fail(self, path):
        raise RuntimeError("analysis skipped in test")

    monkeypatch.setattr(AudioAssuranceAnalyzer, "analyze_wav", fail)


def test_assurance_upload_cannot_replace_a_stored_recording(sign_in_as, analysis_stops_after_save):
    uploads = get_uploads_dir()
    uploads.mkdir(parents=True, exist_ok=True)
    stored = uploads / f"{uuid4().hex}.wav"
    stored.write_bytes(b"original evidence")

    reviewer = sign_in_as("reviewer")
    res = reviewer.post("/assurance/analyze", files={"file": (stored.name, b"forged bytes", "audio/wav")})

    assert res.status_code == 500  # analysis was stubbed to fail after the save
    assert stored.read_bytes() == b"original evidence"
    saved = list((uploads / "assurance").glob("*.wav"))
    assert any(p.read_bytes() == b"forged bytes" for p in saved)
    assert all(p.name != stored.name for p in saved)


def test_assurance_upload_refuses_non_audio_types(sign_in_as, analysis_stops_after_save):
    reviewer = sign_in_as("reviewer")
    res = reviewer.post("/assurance/analyze", files={"file": ("list.m3u8", b"#EXTM3U\n", "audio/x-mpegurl")})
    assert res.status_code == 400


def test_converting_a_wav_already_in_place_keeps_it(tmp_path):
    source = tmp_path / "call.wav"
    source.write_bytes(b"RIFF....WAVE")
    result = AudioConverter(manager=None).ensure_wav(source, tmp_path)
    assert result == source
    assert source.read_bytes() == b"RIFF....WAVE"


# --- legal hold ---------------------------------------------------------------------

def _held_case(client) -> str:
    case_id = client.post("/cases", json={"title": "Held for litigation"}).json()["id"]
    assert client.patch(f"/cases/{case_id}", json={"legal_hold": True}).json()["legal_hold"] is True
    return case_id


def test_reviewer_can_place_but_not_release_a_case_hold(client, sign_in_as):
    reviewer = sign_in_as("reviewer")
    case_id = reviewer.post("/cases", json={"title": "Reviewer case"}).json()["id"]
    assert reviewer.patch(f"/cases/{case_id}", json={"legal_hold": True}).status_code == 200

    refused = reviewer.patch(f"/cases/{case_id}", json={"legal_hold": False})
    assert refused.status_code == 403
    assert client.get(f"/cases/{case_id}").json()["legal_hold"] is True

    # Other edits on a held case still work for the reviewer.
    assert reviewer.patch(f"/cases/{case_id}", json={"description": "notes"}).status_code == 200


def test_supervisor_can_release_a_case_hold(client, sign_in_as):
    case_id = _held_case(client)
    released = sign_in_as("supervisor").patch(f"/cases/{case_id}", json={"legal_hold": False})
    assert released.status_code == 200
    assert released.json()["legal_hold"] is False


def test_reviewer_cannot_release_a_recording_hold(sign_in_as, db):
    rec = _recording(db, storage_uri="uploads/held.wav", legal_hold=True)
    reviewer = sign_in_as("reviewer")
    assert reviewer.post(f"/calls/{rec.id}/legal-hold", json={"legal_hold": False}).status_code == 403
    assert sign_in_as("supervisor").post(f"/calls/{rec.id}/legal-hold", json={"legal_hold": False}).status_code == 200


def test_alert_cannot_be_moved_off_a_held_case(client, sign_in_as, db):
    case_id = _held_case(client)
    alert = Alert(alert_type="llm_flag", severity="red", source_type="test", source_id="hold-move", acknowledged=False, case_id=case_id)
    db.add(alert)
    db.commit()

    reviewer = sign_in_as("reviewer")
    assert reviewer.post(f"/alerts/{alert.id}/assign-case", json={"mode": "new", "title": "Elsewhere"}).status_code == 423
    other = client.post("/cases", json={"title": "Other case"}).json()["id"]
    assert reviewer.post(f"/alerts/{alert.id}/assign-case", json={"mode": "existing", "case_id": other}).status_code == 423
    # Re-assigning to the same held case is not a move.
    assert reviewer.post(f"/alerts/{alert.id}/assign-case", json={"mode": "existing", "case_id": case_id}).status_code == 200


# --- retention -------------------------------------------------------------------------

def _age(path: Path, days: int) -> None:
    old = time.time() - days * 86400
    os.utime(path, (old, old))


def _report(db, job_id, path: Path, *, days_ago: int) -> QAReport:
    report = QAReport(
        monitoring_job_id=job_id, filename=path.name, source_uri=str(path), assurance_pass=True,
        rag_status="green", priority="low", report={},
        created_at=datetime.now(timezone.utc) - timedelta(days=days_ago),
    )
    db.add(report)
    db.commit()
    return report


@pytest.fixture()
def retention_job(tmp_path, db):
    folders = {name: tmp_path / name for name in ("watch", "red", "amber", "green")}
    for folder in folders.values():
        folder.mkdir()
    job = QAMonitoringJob(
        name="retention test", monitor_path=str(folders["watch"]), red_folder=str(folders["red"]),
        amber_folder=str(folders["amber"]), green_folder=str(folders["green"]), retention_days=3, active=False,
    )
    db.add(job)
    db.commit()
    return job, folders["green"]


def _run_retention(db, job) -> None:
    service = QAMonitorService.__new__(QAMonitorService)
    service._retention_last = {}
    service._run_retention_cleanup(db, job, force=True)


def test_retention_deletes_a_call_ingested_long_ago(db, retention_job):
    job, green = retention_job
    audio = green / "expired.wav"
    audio.write_bytes(b"x")
    (green / "expired.xml").write_text("<call/>")
    _report(db, job.id, audio, days_ago=10)

    _run_retention(db, job)
    assert not audio.exists()
    assert not (green / "expired.xml").exists()


def test_retention_counts_from_ingest_not_the_source_timestamp(db, retention_job):
    job, green = retention_job
    audio = green / "backfilled.wav"
    audio.write_bytes(b"x")
    _age(audio, 30)  # a recording made a month ago, ingested today
    _report(db, job.id, audio, days_ago=0)

    _run_retention(db, job)
    assert audio.exists()


def test_retention_keeps_a_recording_on_legal_hold(db, retention_job):
    job, green = retention_job
    audio = green / "held-recording.wav"
    audio.write_bytes(b"x")
    (green / "held-recording.txt").write_text("transcript")
    _report(db, job.id, audio, days_ago=10)
    _recording(db, storage_uri=str(audio), legal_hold=True)

    _run_retention(db, job)
    assert audio.exists()
    assert (green / "held-recording.txt").exists()


def test_retention_keeps_a_call_whose_alert_is_on_a_held_case(db, retention_job):
    job, green = retention_job
    audio = green / "held-alert.wav"
    audio.write_bytes(b"x")
    report = _report(db, job.id, audio, days_ago=10)
    case = Case(title="Held", status="open", legal_hold=True)
    db.add(case)
    db.commit()
    db.add(Alert(alert_type="qa_fail", severity="red", source_type="qa_report", source_id=str(report.id),
                 acknowledged=False, case_id=str(case.id)))
    db.commit()

    _run_retention(db, job)
    assert audio.exists()


def test_retention_deletes_nothing_when_holds_cannot_be_read(db, retention_job, monkeypatch):
    job, green = retention_job
    audio = green / "unknown.wav"
    audio.write_bytes(b"x")
    _report(db, job.id, audio, days_ago=10)

    import backend.services.qa_monitor_service as monitor

    def broken(session, job):
        raise RuntimeError("database unavailable")

    monkeypatch.setattr(monitor, "_retention_facts", broken)
    _run_retention(db, job)
    assert audio.exists()


def test_retention_runs_at_most_once_per_interval(db, retention_job):
    job, green = retention_job
    service = QAMonitorService.__new__(QAMonitorService)
    service._retention_last = {}
    service._run_retention_cleanup(db, job)

    audio = green / "late.wav"
    audio.write_bytes(b"x")
    _report(db, job.id, audio, days_ago=10)
    service._run_retention_cleanup(db, job)  # inside the interval: skipped
    assert audio.exists()
