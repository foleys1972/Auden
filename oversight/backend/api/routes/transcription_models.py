"""Settings → Transcription: the local and cloud models, the default, and the fallbacks in order.

  GET  /transcription-models              the list, each model's readiness, the provider catalogue, Capture's policy
  PUT  /transcription-models              save the list (checked: known providers, required fields, default exists)
  POST /transcription-models/{id}/try     transcribe an uploaded file with one model (to compare models)
"""
from __future__ import annotations

import asyncio
import shutil
import tempfile
import time
from pathlib import Path
from typing import Any

from fastapi import APIRouter, Depends, File, HTTPException, UploadFile
from pydantic import BaseModel
from sqlalchemy.orm import Session

from backend.dependencies import get_db
from backend.services import capture_transcription
from backend.services.transcription import models

router = APIRouter(prefix="/transcription-models", tags=["transcription"])

TRY_MAX_BYTES = 50 * 1024 * 1024


class ModelsBody(BaseModel):
    models: list[dict[str, Any]]
    default: str | None = None
    fallbacks: list[str] = []


def _view(cfg: dict[str, Any]) -> dict[str, Any]:
    work = capture_transcription.status()
    cloud = bool(work.get("policy", {}).get("cloud"))
    return {
        **cfg,
        "status": {m["id"]: {"problem": models.check(m), "location": models.location(m)} for m in cfg["models"]},
        "order": [m["id"] for m in models.chain(cfg, cloud)],
        "catalog": {k: {kk: vv for kk, vv in v.items() if kk != "package"} for k, v in models.CATALOG.items()},
        "capture": {"cloudAllowed": cloud, "engine": work.get("engine"), "error": work.get("error"),
                    "done": work.get("done", 0), "failed": work.get("failed", 0), "active": work.get("active", 0),
                    "byModel": work.get("byModel", {})},
    }


@router.get("")
def get_models(db: Session = Depends(get_db)) -> dict[str, Any]:
    return _view(models.load(db))


@router.put("")
def put_models(body: ModelsBody, db: Session = Depends(get_db)) -> dict[str, Any]:
    try:
        cfg = models.save(db, body.model_dump())
    except ValueError as err:
        raise HTTPException(status_code=400, detail=str(err))
    return _view(cfg)


@router.post("/{model_id}/try")
async def try_model(model_id: str, file: UploadFile = File(...), db: Session = Depends(get_db)) -> dict[str, Any]:
    """The administrator's own test file, with one model. A cloud model sends this file to that provider."""
    cfg = models.load(db)
    model = next((m for m in cfg["models"] if m["id"] == model_id), None)
    if not model:
        raise HTTPException(status_code=404, detail="No such model (save the list first)")
    problem = models.check(model)
    if problem:
        raise HTTPException(status_code=400, detail=f"{model['name']}: {problem}")
    work = Path(tempfile.mkdtemp(prefix="try-model-"))
    try:
        dest = work / "sample.wav"
        size = 0
        with dest.open("wb") as out:
            while chunk := await file.read(1024 * 1024):
                size += len(chunk)
                if size > TRY_MAX_BYTES:
                    raise HTTPException(status_code=413, detail="Use a file under 50 MB")
                out.write(chunk)
        if not dest.read_bytes()[:4] == b"RIFF":
            raise HTTPException(status_code=400, detail="Use a WAV file (16-bit PCM), as Capture sends")
        t0 = time.monotonic()

        def run():
            engine = models.engine(model)
            return asyncio.run(engine.transcribe(str(dest), language=model.get("language") or None, diarize=False))

        try:
            result = await asyncio.to_thread(run)
        except Exception as err:
            raise HTTPException(status_code=400, detail=f"{model['name']}: {err}")
        took = time.monotonic() - t0
        from backend.services.transcription.audio import duration_s
        return {
            "model": models.info(model),
            "seconds": round(took, 1),
            "audioSeconds": round(duration_s(dest), 1),
            "text": result.text,
            "confidence": result.overall_confidence,
            "segments": [{"start": s.start, "end": s.end, "text": s.text, "confidence": s.confidence} for s in result.segments[:500]],
        }
    finally:
        shutil.rmtree(work, ignore_errors=True)
