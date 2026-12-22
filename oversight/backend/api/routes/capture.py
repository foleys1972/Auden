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


@router.get("/people")
def capture_people(q: str = ""):
    """People (traders) in Auden Capture matching a name, login, extension, phone number or e-mail."""
    if len(q.strip()) < 2:
        return {"people": []}
    try:
        return capture_link.capture_get(f"/api/ingest/review/people?q={quote(q.strip())}")
    except Exception as err:
        raise HTTPException(status_code=502, detail=str(err)) from err


DAY_PAGE = 200
DAY_MAX = 2000


@router.get("/person-day")
def capture_person_day(
    traderId: int | None = Query(None, ge=1),
    user: str = "",
    start: str = Query(..., alias="from"),
    to: str = Query(...),
):
    """
    Every call, chat and meeting of one person in a period (normally one day in the viewer's time zone), oldest
    first, with this server's review of each and a summary. A person is a Capture trader (traderId) or, for someone
    not mapped to one, a name or number matched as text (user).
    """
    if not traderId and len(user.strip()) < 2:
        raise HTTPException(status_code=400, detail="Choose a person")
    base = f"/api/ingest/review/recordings?limit={DAY_PAGE}&from={quote(start)}&to={quote(to)}"
    base += f"&traderId={traderId}" if traderId else f"&user={quote(user.strip())}"
    items: list[dict] = []
    truncated = False
    offset = 0
    try:
        while True:
            page = capture_link.capture_get(f"{base}&offset={offset}")
            rows = (page or {}).get("recordings") or []
            items.extend(rows)
            if not (page or {}).get("hasMore") or not rows:
                break
            offset = (page or {}).get("nextOffset") or offset + len(rows)
            if len(items) >= DAY_MAX:
                truncated = True
                break
    except Exception as err:
        raise HTTPException(status_code=502, detail=str(err)) from err
    items = items[:DAY_MAX]
    items.sort(key=lambda r: (r.get("start_time") or "", r.get("id") or 0))
    reviews = capture_review.reviews_for([int(item["id"]) for item in items])
    for item in items:
        item["review"] = reviews.get(int(item["id"]))
    return {"interactions": items, "truncated": truncated, "summary": _day_summary(items)}


def _day_summary(items: list[dict]) -> dict:
    voice = [r for r in items if r.get("media_type") in ("voice", "video")]
    chats = [r for r in items if r.get("media_type") == "chat"]
    others: dict[str, int] = {}
    for r in items:
        name = (r.get("counterparty") or r.get("remote_party") or "").strip()
        if r.get("media_type") != "chat" and name:
            others[name] = others.get(name, 0) + 1
    risky = [r for r in items if (r.get("review") or {}).get("overall_risk") in ("high", "critical", "medium")]
    return {
        "total": len(items),
        "calls": len([r for r in items if r.get("media_type") == "voice"]),
        "meetings": len([r for r in items if r.get("media_type") == "video"]),
        "chats": len(chats),
        "messages": sum(int(r.get("message_count") or 0) for r in chats),
        "talkMs": sum(int(r.get("duration_ms") or 0) for r in voice),
        "first": items[0].get("start_time") if items else None,
        "last": max((r.get("end_time") or r.get("start_time") or "") for r in items) if items else None,
        "counterparties": len(others),
        "topCounterparties": [{"name": k, "count": v} for k, v in sorted(others.items(), key=lambda kv: (-kv[1], kv[0]))[:5]],
        "transcribed": len([r for r in voice if r.get("transcript")]),
        "flagged": len(risky),
    }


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
