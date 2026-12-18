from __future__ import annotations

from typing import List, Optional
from uuid import UUID

from fastapi import APIRouter, Depends, HTTPException, Response, status
from pydantic import BaseModel, Field
from sqlalchemy.orm import Session

from backend.dependencies import get_db
from backend.repositories.technology import TechnologyRepository


router = APIRouter(prefix="/technologies", tags=["technologies"])


class TechnologyPayload(BaseModel):
    id: str
    name: str
    description: Optional[str] = None
    active: bool
    criteria: Optional[dict] = None
    created_at: str
    updated_at: str


class TechnologyCreateRequest(BaseModel):
    name: str = Field(..., min_length=1)
    description: Optional[str] = None
    active: bool = True
    criteria: Optional[dict] = None


class TechnologyUpdateRequest(BaseModel):
    name: Optional[str] = Field(None, min_length=1)
    description: Optional[str] = None
    active: Optional[bool] = None
    criteria: Optional[dict] = None


@router.get("", response_model=List[TechnologyPayload])
def list_technologies(active_only: bool = False, db: Session = Depends(get_db)) -> List[TechnologyPayload]:
    repo = TechnologyRepository(db)
    rows = repo.list_all()
    if active_only:
        rows = [t for t in rows if bool(t.active)]
    return [_to_payload(t) for t in rows]


@router.post("", response_model=TechnologyPayload, status_code=status.HTTP_201_CREATED)
def create_technology(payload: TechnologyCreateRequest, db: Session = Depends(get_db)) -> TechnologyPayload:
    repo = TechnologyRepository(db)
    name = payload.name.strip()
    if repo.find_by_name(name):
        raise HTTPException(status_code=400, detail=f"Technology already exists: {name}")

    t = repo.create(
        name=name,
        description=payload.description.strip() if payload.description else None,
        active=bool(payload.active),
        criteria=payload.criteria,
    )
    db.commit()
    return _to_payload(t)


@router.patch("/{technology_id}", response_model=TechnologyPayload)
def update_technology(technology_id: UUID, payload: TechnologyUpdateRequest, db: Session = Depends(get_db)) -> TechnologyPayload:
    repo = TechnologyRepository(db)
    t = repo.get(technology_id)
    if not t:
        raise HTTPException(status_code=404, detail="Technology not found")

    updates = {}
    if payload.name is not None:
        updates["name"] = payload.name.strip()
    if payload.description is not None:
        updates["description"] = payload.description.strip() if payload.description else None
    if payload.active is not None:
        updates["active"] = bool(payload.active)
    if payload.criteria is not None:
        updates["criteria"] = payload.criteria

    if updates:
        repo.update(t, **updates)
        db.commit()
        db.refresh(t)

    return _to_payload(t)


@router.delete("/{technology_id}", status_code=status.HTTP_204_NO_CONTENT, response_class=Response)
def delete_technology(technology_id: UUID, db: Session = Depends(get_db)) -> Response:
    repo = TechnologyRepository(db)
    t = repo.get(technology_id)
    if not t:
        raise HTTPException(status_code=404, detail="Technology not found")
    repo.delete(t)
    db.commit()
    return Response(status_code=status.HTTP_204_NO_CONTENT)


def _to_payload(t) -> TechnologyPayload:
    return TechnologyPayload(
        id=str(t.id),
        name=t.name,
        description=t.description,
        active=bool(t.active),
        criteria=getattr(t, "criteria", None),
        created_at=t.created_at.isoformat() if t.created_at else "",
        updated_at=t.updated_at.isoformat() if t.updated_at else "",
    )
