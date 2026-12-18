"""Transcription jobs from Auden Capture.

When Capture's Settings → Archiving & speech → Transcription is "Auden Oversight", Capture archives each call
straight away (so it can be searched) and keeps each side's audio until a transcription server posts the lines.
Oversight is that server: it claims a call, downloads each side, transcribes it and posts the lines back with the
model that produced them. Capture then adds them to the archive, its search and its exports, and Oversight's own
review reads them from there.

Models (backend/services/transcription/models.py, Settings → Transcription): the default model is tried first, then
each fallback in order, when a model cannot load or fails on the call. Cloud models are only used while Capture
allows them (policy.cloud in its heartbeat and jobs replies; off until Capture says otherwise).

Capture's protocol (bearer token from the join):
  GET  /api/ingest/transcriber/jobs?limit=N[&reclaim=1]  -> {jobs: [{id, streams: [{label, role, file}]}], pace, policy}
  GET  /api/ingest/transcriber/jobs/{id}/audio/{file}     -> one side, WAV
  POST /api/ingest/transcriber/jobs/{id}                  <- {segments: [...], engine: {...}} or {error}

Capture comes first: while calls are being recorded on this machine (pace.recordings > 0) no new call is started.
Calls are only claimed when a model is ready, so a missing engine does not use up Capture's retry limit.
"""
from __future__ import annotations

import asyncio
import logging
import shutil
import tempfile
import threading
from pathlib import Path
from typing import Any
from urllib.parse import quote

from backend.config import settings
from backend.services import capture_link
from backend.services.transcription import models

logger = logging.getLogger(__name__)

# One speaker per side: TX is the recorded person, RX the other party. A mono mix is split by diarization.
SPEAKER = {"local": "Local", "remote": "Remote", "mixed": "Mixed"}

_lock = threading.Lock()
_stop = threading.Event()
_thread: threading.Thread | None = None
_state: dict[str, Any] = {"active": 0, "engine": None, "error": None, "done": 0, "failed": 0,
                          "pace": {"recordings": 0}, "policy": {"cloud": False}, "byModel": {}}
_reclaimed = False


def status() -> dict[str, Any]:
    with _lock:
        return dict(_state)


def _set(**kwargs: Any) -> None:
    with _lock:
        _state.update(kwargs)


def _bump(key: str) -> None:
    with _lock:
        _state[key] = int(_state.get(key) or 0) + 1


def set_pace(pace: Any) -> None:
    """Capture's hint from a heartbeat or a jobs reply: how many calls are being recorded on this machine."""
    if isinstance(pace, dict):
        _set(pace={"recordings": int(pace.get("recordings") or 0)})


def set_policy(policy: Any) -> None:
    """Capture's policy from a heartbeat or a jobs reply: may call audio go to a cloud model."""
    if isinstance(policy, dict):
        _set(policy={"cloud": policy.get("cloud") is True})


def _cloud_allowed() -> bool:
    return bool(status()["policy"].get("cloud"))


def _ready(cfg: dict) -> list[dict]:
    """The models to try, in order; records them (or why there are none) for Capture's Health page."""
    order = models.chain(cfg, _cloud_allowed())
    if order:
        _set(engine=models.describe(order), error=None)
    else:
        message = models.blocked(cfg, _cloud_allowed())
        if status().get("error") != message:  # once, not every check
            logger.error("%s Capture calls wait until one is.", message)
        _set(engine=None, error=message)
    return order


def segments_for(side: dict, result) -> list[dict]:
    """Provider segments for one side, as Capture's transcript lines."""
    role = str(side.get("role") or "mixed")
    label = str(side.get("label") or "")
    out = []
    for seg in getattr(result, "segments", None) or []:
        text = str(getattr(seg, "text", "") or "").strip()
        if not text:
            continue
        start_ms = max(0, round(float(getattr(seg, "start", 0) or 0) * 1000))
        end_ms = max(start_ms, round(float(getattr(seg, "end", 0) or 0) * 1000))
        speaker = SPEAKER.get(role, "Mixed")
        if role == "mixed" and getattr(seg, "speaker_label", None):
            speaker = str(seg.speaker_label)
        confidence = getattr(seg, "confidence", None)
        out.append({
            "streamLabel": label,
            "speaker": speaker,
            "startMs": start_ms,
            "endMs": end_ms,
            "text": text,
            "confidence": float(confidence) if confidence is not None else None,
        })
    return out


def _transcribe_with(model: dict, job: dict, sides: list[tuple[dict, Path]]) -> list[dict]:
    engine = models.engine(model)
    language = model.get("language") or settings.CAPTURE_TRANSCRIBE_LANGUAGE or None
    lines: list[dict] = []
    for side, local in sides:
        result = asyncio.run(engine.transcribe(str(local), language=language, diarize=str(side.get("role")) == "mixed"))
        lines.extend(segments_for(side, result))
    lines.sort(key=lambda t: (t["startMs"], t["streamLabel"]))
    return lines


def _transcribe_job(job: dict, cfg: dict) -> None:
    job_id = int(job["id"])
    work = Path(tempfile.mkdtemp(prefix=f"capture-job-{job_id}-"))
    try:
        sides = []
        for side in job.get("streams") or []:
            name = str(side.get("file") or "")
            local = work / Path(name).name
            capture_link.capture_download(f"/api/ingest/transcriber/jobs/{job_id}/audio/{quote(name)}", str(local))
            sides.append((side, local))
        tried = []
        for model in models.chain(cfg, _cloud_allowed()):  # the policy as it is now, from the jobs reply
            try:
                lines = _transcribe_with(model, job, sides)
            except Exception as err:
                logger.warning("Capture call %s: %s failed (%s); trying the next model", job_id, model["name"], err)
                tried.append(f"{model['name']}: {str(err)[:150]}")
                continue
            capture_link.capture_post(f"/api/ingest/transcriber/jobs/{job_id}", {"segments": lines, "engine": models.info(model)})
            _bump("done")
            with _lock:
                _state["byModel"][model["name"]] = int(_state["byModel"].get(model["name"]) or 0) + 1
            logger.info("Capture call %s transcribed by %s: %s lines", job_id, model["name"], len(lines))
            return
        raise RuntimeError("; ".join(tried) or models.blocked(cfg, _cloud_allowed()))
    except Exception as err:
        logger.exception("Capture call %s could not be transcribed", job_id)
        _bump("failed")
        try:
            capture_link.capture_post(f"/api/ingest/transcriber/jobs/{job_id}", {"error": str(err)[:500]})
        except Exception:
            logger.exception("Could not tell Capture that call %s failed", job_id)
    finally:
        shutil.rmtree(work, ignore_errors=True)
        with _lock:
            _state["active"] = max(0, _state["active"] - 1)


def _tick() -> None:
    global _reclaimed
    if not settings.CAPTURE_TRANSCRIBE or not capture_link.connected():
        return
    cfg = models.load()
    if not _ready(cfg):
        return
    s = status()
    free = max(0, int(settings.CAPTURE_TRANSCRIBE_PARALLEL or 1) - s["active"])
    if free == 0 or s["pace"].get("recordings", 0) > 0:
        return  # busy, or calls are being recorded on this machine: capture comes first
    query = f"/api/ingest/transcriber/jobs?limit={free}" + ("" if _reclaimed else "&reclaim=1")
    body = capture_link.capture_get(query) or {}
    _reclaimed = True
    set_pace(body.get("pace"))
    set_policy(body.get("policy"))
    for job in body.get("jobs") or []:
        with _lock:
            _state["active"] += 1
        threading.Thread(target=_transcribe_job, args=(job, cfg), name=f"capture-job-{job.get('id')}", daemon=True).start()


def _loop() -> None:
    while not _stop.is_set():
        try:
            _tick()
        except Exception as err:
            logger.warning("Capture transcription check failed: %s", err)
            _set(error=str(err)[:300])
        _stop.wait(5 if status()["active"] else 15)


def start() -> None:
    global _thread
    if not settings.CAPTURE_TRANSCRIBE:
        return
    if _thread and _thread.is_alive():
        return
    _stop.clear()
    _thread = threading.Thread(target=_loop, name="capture-transcription", daemon=True)
    _thread.start()


def stop() -> None:
    _stop.set()
