"""Auden Oversight reading Auden Capture: calls, chats, transcripts and audio."""
from __future__ import annotations

from urllib.parse import quote

from fastapi import APIRouter, HTTPException, Query
from fastapi.responses import Response
from pydantic import BaseModel

from backend.services import capture_link
from backend.services import capture_review


router = APIRouter(prefix="/capture", tags=["capture"])


class ConsoleBody(BaseModel):
    url: str


class PreserveBody(BaseModel):
    recordingIds: list[int]
    caseRef: str
    name: str = ""


@router.get("/status")
def capture_status():
    return capture_link.status()


@router.put("/console")
def set_console(body: ConsoleBody):
    try:
        return capture_link.configure(body.url)
    except Exception as err:
        raise HTTPException(status_code=400, detail=str(err)) from err


@router.get("/overview")
def capture_overview():
    return capture_review.overview()


@router.get("/recordings")
def capture_recordings(
    q: str = "",
    user: str = "",
    line: str = "",
    cli: str = "",
    dialled: str = "",
    mediaType: str = "",
    start: str = Query("", alias="from"),
    to: str = "",
    limit: int = 50,
    offset: int = Query(0, ge=0, le=100000),
):
    try:
        query = f"/api/ingest/review/recordings?limit={max(1, min(limit, 200))}&offset={offset}"
        for key, value in (
            ("q", q), ("user", user), ("line", line), ("cli", cli), ("dialled", dialled),
            ("from", start), ("to", to), ("mediaType", mediaType),
        ):
            if value:
                query += f"&{key}={quote(value)}"
        return capture_link.capture_get(query)
    except Exception as err:
        raise HTTPException(status_code=502, detail=str(err)) from err


@router.get("/preserved")
def capture_preserved(ids: str = ""):
    try:
        return capture_link.capture_get(f"/api/ingest/review/preserved?ids={quote(ids)}")
    except Exception as err:
        raise HTTPException(status_code=502, detail=str(err)) from err


@router.post("/preserve")
def capture_preserve(body: PreserveBody):
    try:
        return capture_link.capture_post("/api/ingest/review/preserve", {
            "recordingIds": body.recordingIds,
            "caseRef": body.caseRef,
            "name": body.name,
        })
    except Exception as err:
        raise HTTPException(status_code=502, detail=str(err)) from err


@router.get("/recordings/{recording_id}")
def capture_recording(recording_id: int):
    try:
        body = capture_link.capture_get(f"/api/ingest/review/recordings/{recording_id}")
        if isinstance(body, dict):
            body["review"] = capture_review.review_for(recording_id)
        return body
    except Exception as err:
        raise HTTPException(status_code=502, detail=str(err)) from err


@router.get("/recordings/{recording_id}/audio")
def capture_audio(recording_id: int):
    try:
        body = capture_link.capture_get(f"/api/ingest/review/recordings/{recording_id}/audio")
    except Exception as err:
        raise HTTPException(status_code=502, detail=str(err)) from err
    if not isinstance(body, (bytes, bytearray)):
        raise HTTPException(status_code=502, detail="Auden Capture did not return audio")
    return Response(content=bytes(body), media_type="audio/wav")
