from __future__ import annotations

from typing import Optional

from fastapi import APIRouter, Depends, HTTPException, Query, status
from pydantic import BaseModel
from sqlalchemy import delete, insert, select
from sqlalchemy.orm import Session

from backend.dependencies import get_current_user, get_db
from backend.models.user import User
from backend.models.case_annotation import CaseAnnotation
from backend.models.case_recording import case_recordings
from backend.models.recording import Recording
from backend.repositories.case import CaseRepository
from backend.services import auth


router = APIRouter(prefix="/cases", tags=["cases"])


class CaseCreate(BaseModel):
    title: str
    description: Optional[str] = None


class CaseUpdate(BaseModel):
    title: Optional[str] = None
    description: Optional[str] = None
    status: Optional[str] = None
    legal_hold: Optional[bool] = None


class CaseResponse(BaseModel):
    id: str
    title: str
    description: Optional[str] = None
    status: str
    legal_hold: bool
    created_at: str
    updated_at: str


class CaseRecordingResponse(BaseModel):
    id: str
    original_filename: str
    storage_uri: str
    uploaded_at: str


class CaseAnnotationCreate(BaseModel):
    body: str
    created_by: Optional[str] = None


class CaseAnnotationResponse(BaseModel):
    id: str
    case_id: str
    body: str
    created_by: Optional[str] = None
    created_at: str


class CaseDetailResponse(CaseResponse):
    recordings: list[CaseRecordingResponse]
    annotations: list[CaseAnnotationResponse]


def _to_case_response(r) -> CaseResponse:
    return CaseResponse(
        id=str(r.id),
        title=r.title,
        description=r.description,
        status=r.status,
        legal_hold=bool(r.legal_hold),
        created_at=r.created_at.isoformat() if r.created_at else "",
        updated_at=r.updated_at.isoformat() if r.updated_at else "",
    )


def _load_recording(db: Session, recording_id: str) -> Recording | None:
    stmt = select(Recording).where(Recording.id == recording_id)
    return db.execute(stmt).scalars().first()


@router.get("", response_model=list[CaseResponse])
def list_cases(offset: int = 0, limit: int = Query(200, ge=1, le=500), db: Session = Depends(get_db)):
    repo = CaseRepository(db)
    rows = repo.list(offset=offset, limit=limit)
    return [_to_case_response(r) for r in rows]


@router.post("", response_model=CaseResponse, status_code=status.HTTP_201_CREATED)
def create_case(body: CaseCreate, db: Session = Depends(get_db), user: User = Depends(get_current_user)):
    if not body.title.strip():
        raise HTTPException(status_code=400, detail="title is required")
    repo = CaseRepository(db)
    item = repo.create(title=body.title.strip(), description=(body.description or None), created_by=user.username)
    db.commit()
    return _to_case_response(item)


@router.get("/{case_id}", response_model=CaseDetailResponse)
def get_case(case_id: str, db: Session = Depends(get_db)):
    repo = CaseRepository(db)
    c = repo.get(case_id)
    if c is None:
        raise HTTPException(status_code=404, detail="Case not found")

    rec_stmt = (
        select(Recording)
        .join(case_recordings, case_recordings.c.recording_id == Recording.id)
        .where(case_recordings.c.case_id == case_id)
        .order_by(Recording.uploaded_at.desc())
    )
    recs = list(db.execute(rec_stmt).scalars().all())

    ann_stmt = select(CaseAnnotation).where(CaseAnnotation.case_id == case_id).order_by(CaseAnnotation.created_at.desc())
    anns = list(db.execute(ann_stmt).scalars().all())

    base = _to_case_response(c)
    return CaseDetailResponse(
        **base.model_dump(),
        recordings=[
            CaseRecordingResponse(
                id=str(r.id),
                original_filename=r.original_filename,
                storage_uri=r.storage_uri,
                uploaded_at=r.uploaded_at.isoformat() if r.uploaded_at else "",
            )
            for r in recs
        ],
        annotations=[
            CaseAnnotationResponse(
                id=str(a.id),
                case_id=str(a.case_id),
                body=a.body,
                created_by=a.created_by,
                created_at=a.created_at.isoformat() if a.created_at else "",
            )
            for a in anns
        ],
    )


@router.post("/{case_id}/recordings/{recording_id}")
def add_recording_to_case(case_id: str, recording_id: str, db: Session = Depends(get_db)):
    repo = CaseRepository(db)
    c = repo.get(case_id)
    if c is None:
        raise HTTPException(status_code=404, detail="Case not found")
    r = _load_recording(db, recording_id)
    if r is None:
        raise HTTPException(status_code=404, detail="Recording not found")

    exists_stmt = select(case_recordings.c.case_id).where(
        case_recordings.c.case_id == case_id,
        case_recordings.c.recording_id == recording_id,
    )
    exists = db.execute(exists_stmt).first() is not None
    if not exists:
        db.execute(insert(case_recordings).values(case_id=case_id, recording_id=recording_id))
        db.commit()
    return {"linked": 1}


@router.delete("/{case_id}/recordings/{recording_id}")
def remove_recording_from_case(case_id: str, recording_id: str, db: Session = Depends(get_db)):
    repo = CaseRepository(db)
    c = repo.get(case_id)
    if c is None:
        raise HTTPException(status_code=404, detail="Case not found")

    if bool(getattr(c, "legal_hold", False)):
        raise HTTPException(status_code=423, detail="Cannot unlink recording: case is on legal hold")

    stmt = delete(case_recordings).where(
        case_recordings.c.case_id == case_id,
        case_recordings.c.recording_id == recording_id,
    )
    res = db.execute(stmt)
    db.commit()
    return {"unlinked": int(getattr(res, "rowcount", 0) or 0)}


@router.patch("/{case_id}", response_model=CaseResponse)
def update_case(
    case_id: str, body: CaseUpdate,
    db: Session = Depends(get_db), user: User = Depends(get_current_user),
):
    repo = CaseRepository(db)
    c = repo.get(case_id)
    if c is None:
        raise HTTPException(status_code=404, detail="Case not found")

    # Placing a hold needs only review.write; lifting one needs review.release_hold.
    releasing = body.legal_hold is False and bool(c.legal_hold)
    if releasing and "review.release_hold" not in auth.permissions_for(user):
        raise HTTPException(status_code=403, detail=auth.HOLD_RELEASE_REFUSED)

    if body.title is not None:
        t = str(body.title).strip()
        if not t:
            raise HTTPException(status_code=400, detail="title cannot be empty")
        c.title = t

    if body.description is not None:
        d = str(body.description).strip()
        c.description = d or None

    if body.status is not None:
        st = str(body.status).strip()
        if not st:
            raise HTTPException(status_code=400, detail="status cannot be empty")
        c.status = st

    if body.legal_hold is not None:
        c.legal_hold = bool(body.legal_hold)

    db.commit()
    return _to_case_response(c)


@router.get("/{case_id}/annotations", response_model=list[CaseAnnotationResponse])
def list_case_annotations(case_id: str, db: Session = Depends(get_db)):
    repo = CaseRepository(db)
    c = repo.get(case_id)
    if c is None:
        raise HTTPException(status_code=404, detail="Case not found")
    stmt = select(CaseAnnotation).where(CaseAnnotation.case_id == case_id).order_by(CaseAnnotation.created_at.desc())
    rows = list(db.execute(stmt).scalars().all())
    return [
        CaseAnnotationResponse(
            id=str(a.id),
            case_id=str(a.case_id),
            body=a.body,
            created_by=a.created_by,
            created_at=a.created_at.isoformat() if a.created_at else "",
        )
        for a in rows
    ]


@router.post("/{case_id}/annotations", response_model=CaseAnnotationResponse, status_code=status.HTTP_201_CREATED)
def create_case_annotation(
    case_id: str, body: CaseAnnotationCreate,
    db: Session = Depends(get_db), user: User = Depends(get_current_user),
):
    repo = CaseRepository(db)
    c = repo.get(case_id)
    if c is None:
        raise HTTPException(status_code=404, detail="Case not found")
    text = (body.body or "").strip()
    if not text:
        raise HTTPException(status_code=400, detail="body is required")
    # The author is the signed-in user, never a name sent by the browser.
    a = CaseAnnotation(case_id=case_id, body=text, created_by=user.username)
    db.add(a)
    db.commit()
    return CaseAnnotationResponse(
        id=str(a.id),
        case_id=str(a.case_id),
        body=a.body,
        created_by=a.created_by,
        created_at=a.created_at.isoformat() if a.created_at else "",
    )
