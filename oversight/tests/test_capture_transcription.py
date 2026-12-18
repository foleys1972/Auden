"""Transcription jobs from Auden Capture: claiming, transcribing each side, posting the lines with the model that made
them, falling back to the next model, keeping cloud models off unless Capture allows them, giving way to capture."""
from __future__ import annotations

import time
from types import SimpleNamespace

import pytest

from backend.services import capture_transcription as ct
from backend.services.transcription import models


# the provider dataclasses' package imports the engines (PyTorch), so these stand in for them here
def SegmentResult(text, start, end, speaker_label=None, confidence=None):
    return SimpleNamespace(text=text, start=start, end=end, speaker_label=speaker_label, confidence=confidence)


def TranscriptionResult(text, language, segments):
    return SimpleNamespace(text=text, language=language, segments=segments)


class FakeEngine:
    def __init__(self, fail: bool = False):
        self.calls = []
        self.fail = fail

    async def transcribe(self, audio_path, language=None, diarize=True):
        self.calls.append((audio_path, language, diarize))
        if self.fail:
            raise RuntimeError("engine crashed")
        return TranscriptionResult(text="", language="en", segments=[
            SegmentResult(text=" hello ", start=1.25, end=2.5, speaker_label="SPEAKER_01", confidence=0.9),
            SegmentResult(text="   ", start=3, end=4),
        ])


LOCAL = {"id": "local-a", "name": "Local A", "provider": "whisper_cpp", "enabled": True, "language": "en",
         "options": {"binary": "x", "model_path": "y"}}
LOCAL_B = {**LOCAL, "id": "local-b", "name": "Local B"}
CLOUD = {"id": "cloud", "name": "Cloud", "provider": "deepgram", "enabled": True, "language": "en-GB", "options": {"model": "nova-3"}}


@pytest.fixture
def capture(monkeypatch):
    """A fake Capture with one waiting call (a TX and an RX side), and models that are all ready."""
    posted, downloads, asked = [], [], []
    jobs = [{"id": 7, "streams": [{"label": "1", "role": "local", "file": "stream-1.wav"},
                                  {"label": "2", "role": "remote", "file": "stream-2.wav"}]}]
    reply = {"pace": {"recordings": 0}}

    def get(path):
        asked.append(path)
        return {"jobs": jobs[:] if not asked[:-1] else [], **reply}

    def download(path, dest, timeout=600):
        downloads.append(path)
        open(dest, "wb").write(b"RIFF")
        return 4

    engines: dict[str, FakeEngine] = {}
    cfg = {"models": [LOCAL, LOCAL_B, CLOUD], "default": "local-a", "fallbacks": []}

    monkeypatch.setattr(ct.capture_link, "connected", lambda: True)
    monkeypatch.setattr(ct.capture_link, "capture_get", get)
    monkeypatch.setattr(ct.capture_link, "capture_download", download)
    monkeypatch.setattr(ct.capture_link, "capture_post", lambda path, body: posted.append((path, body)))
    monkeypatch.setattr(ct.settings, "CAPTURE_TRANSCRIBE", True)
    monkeypatch.setattr(ct.settings, "CAPTURE_TRANSCRIBE_PARALLEL", 1)
    monkeypatch.setattr(ct, "_reclaimed", False)
    monkeypatch.setattr(models, "load", lambda session=None: cfg)
    monkeypatch.setattr(models, "check", lambda m: None)
    monkeypatch.setattr(models, "engine", lambda m: engines.setdefault(m["id"], FakeEngine()))
    ct._state.update(active=0, done=0, failed=0, pace={"recordings": 0}, policy={"cloud": False}, error=None, engine=None, byModel={})
    return SimpleNamespace(posted=posted, downloads=downloads, asked=asked, engines=engines, cfg=cfg, reply=reply)


def _wait_idle():
    for _ in range(300):
        if ct.status()["active"] == 0:
            return
        time.sleep(0.01)
    raise AssertionError("job did not finish")


def test_segments_name_the_side_and_skip_empty_text():
    result = TranscriptionResult(text="", language="en", segments=[
        SegmentResult(text="hi", start=0.5, end=1.0, speaker_label="SPEAKER_00"),
        SegmentResult(text=" ", start=1, end=2),
    ])
    lines = ct.segments_for({"label": "2", "role": "remote"}, result)
    assert lines == [{"streamLabel": "2", "speaker": "Remote", "startMs": 500, "endMs": 1000, "text": "hi", "confidence": None}]
    # a mono mix keeps the diarized speaker
    assert ct.segments_for({"label": "1", "role": "mixed"}, result)[0]["speaker"] == "SPEAKER_00"


def test_a_job_is_transcribed_side_by_side_and_posted_with_its_model(capture):
    ct._tick()
    _wait_idle()
    assert capture.asked[0].endswith("limit=1&reclaim=1"), "the first ask after start reclaims calls this server held"
    assert capture.downloads == ["/api/ingest/transcriber/jobs/7/audio/stream-1.wav", "/api/ingest/transcriber/jobs/7/audio/stream-2.wav"]
    engine = capture.engines["local-a"]
    assert [c[2] for c in engine.calls] == [False, False], "a single side is one speaker: no diarization"
    assert [c[1] for c in engine.calls] == ["en", "en"], "the model's own language"
    path, body = capture.posted[0]
    assert path == "/api/ingest/transcriber/jobs/7"
    assert [(t["streamLabel"], t["speaker"], t["startMs"], t["text"]) for t in body["segments"]] == [("1", "Local", 1250, "hello"), ("2", "Remote", 1250, "hello")]
    assert body["engine"] == {"id": "local-a", "name": "Local A", "provider": "whisper_cpp", "model": "y", "location": "local"}
    assert ct.status()["done"] == 1 and ct.status()["byModel"] == {"Local A": 1}


def test_the_next_model_takes_over_when_one_fails(capture):
    capture.cfg["fallbacks"] = ["local-b"]
    capture.engines["local-a"] = FakeEngine(fail=True)
    ct._tick()
    _wait_idle()
    path, body = capture.posted[0]
    assert body["engine"]["id"] == "local-b"
    assert len(body["segments"]) == 2
    assert capture.downloads == ["/api/ingest/transcriber/jobs/7/audio/stream-1.wav", "/api/ingest/transcriber/jobs/7/audio/stream-2.wav"], "each side is downloaded once"


def test_when_every_model_fails_capture_is_told_why(capture):
    capture.engines["local-a"] = FakeEngine(fail=True)
    ct._tick()
    _wait_idle()
    assert capture.posted == [("/api/ingest/transcriber/jobs/7", {"error": "Local A: engine crashed"})]
    assert ct.status()["failed"] == 1


def test_cloud_models_are_skipped_until_capture_allows_them(capture):
    capture.cfg.update(default="cloud", fallbacks=["local-a"])
    ct._tick()
    _wait_idle()
    assert capture.posted[0][1]["engine"]["id"] == "local-a", "Capture has not allowed cloud models"
    assert "cloud" not in capture.engines


def test_cloud_models_are_used_when_capture_allows_them(capture):
    capture.cfg.update(default="cloud", fallbacks=["local-a"])
    capture.reply["policy"] = {"cloud": True}
    ct.set_policy({"cloud": True})
    ct._tick()
    _wait_idle()
    assert capture.posted[0][1]["engine"] == {"id": "cloud", "name": "Cloud", "provider": "deepgram", "model": "nova-3", "location": "cloud"}


def test_a_policy_change_in_the_jobs_reply_applies_to_those_calls(capture):
    capture.cfg.update(default="cloud", fallbacks=["local-a"])
    ct.set_policy({"cloud": True})
    capture.reply["policy"] = {"cloud": False}  # Capture turned it off since the last heartbeat
    ct._tick()
    _wait_idle()
    assert capture.posted[0][1]["engine"]["id"] == "local-a"


def test_no_call_is_claimed_while_this_machine_is_recording(capture):
    ct.set_pace({"recordings": 3})
    ct._tick()
    assert capture.asked == [], "capture comes first"


def test_no_call_is_claimed_when_no_model_is_ready(capture, monkeypatch):
    monkeypatch.setattr(models, "check", lambda m: "not installed (pip install whisperx)")
    ct._tick()
    assert capture.asked == [], "a missing engine must not use up Capture's retry limit"
    assert "Local A: not installed" in (ct.status()["error"] or "")
    assert ct.status()["engine"] is None


def test_no_call_is_claimed_when_only_cloud_models_exist_and_capture_forbids_them(capture):
    capture.cfg.update(default="cloud", fallbacks=[])
    ct._tick()
    assert capture.asked == []
    assert "cloud models are not allowed by Auden Capture" in ct.status()["error"]
