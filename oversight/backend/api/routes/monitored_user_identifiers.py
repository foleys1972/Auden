from __future__ import annotations

from typing import List, Optional
from uuid import UUID

from fastapi import APIRouter, Depends, HTTPException, Response, status
from pydantic import BaseModel, Field
from sqlalchemy.orm import Session

from backend.dependencies import get_db
from backend.models.monitored_user_identifier import MonitoredUserIdentifier
from backend.repositories.monitored_user_identifier import MonitoredUserIdentifierRepository


router = APIRouter(prefix="/monitored-user-identifiers", tags=["monitored-user-identifiers"])


class IdentifierPayload(BaseModel):
    id: str
    monitored_user_id: str
    technology_id: str
    external_user_id: str
    created_at: str
    updated_at: str


class IdentifierCreateRequest(BaseModel):
    monitored_user_id: str
    technology_id: str
    external_user_id: str = Field(..., min_length=1)


class IdentifierUpdateRequest(BaseModel):
    external_user_id: Optional[str] = Field(None, min_length=1)


@router.get("", response_model=List[IdentifierPayload])
def list_identifiers(monitored_user_id: Optional[str] = None, db: Session = Depends(get_db)) -> List[IdentifierPayload]:
    repo = MonitoredUserIdentifierRepository(db)
    if monitored_user_id:
        rows = repo.list_for_user(monitored_user_id)
    else:
        rows = repo.list_all()
    return [_to_payload(r) for r in rows]


@router.post("", response_model=IdentifierPayload, status_code=status.HTTP_201_CREATED)
def create_identifier(payload: IdentifierCreateRequest, db: Session = Depends(get_db)) -> IdentifierPayload:
    repo = MonitoredUserIdentifierRepository(db)
    item = repo.create(
        monitored_user_id=payload.monitored_user_id,
        technology_id=payload.technology_id,
        external_user_id=payload.external_user_id.strip(),
    )
    db.commit()
    return _to_payload(item)


@router.patch("/{identifier_id}", response_model=IdentifierPayload)
def update_identifier(identifier_id: UUID, payload: IdentifierUpdateRequest, db: Session = Depends(get_db)) -> IdentifierPayload:
    repo = MonitoredUserIdentifierRepository(db)
    item = repo.get(identifier_id)
    if not item:
        raise HTTPException(status_code=404, detail="Identifier not found")

    updates = {}
    if payload.external_user_id is not None:
        updates["external_user_id"] = payload.external_user_id.strip()

    if updates:
        repo.update(item, **updates)
        db.commit()
        db.refresh(item)

    return _to_payload(item)


@router.delete("/{identifier_id}", status_code=status.HTTP_204_NO_CONTENT, response_class=Response)
def delete_identifier(identifier_id: UUID, db: Session = Depends(get_db)) -> Response:
    repo = MonitoredUserIdentifierRepository(db)
    item = repo.get(identifier_id)
    if not item:
        raise HTTPException(status_code=404, detail="Identifier not found")
    repo.delete(item)
    db.commit()
    return Response(status_code=status.HTTP_204_NO_CONTENT)


def _to_payload(item: MonitoredUserIdentifier) -> IdentifierPayload:
    return IdentifierPayload(
        id=str(item.id),
        monitored_user_id=str(item.monitored_user_id),
        technology_id=str(item.technology_id),
        external_user_id=item.external_user_id,
        created_at=item.created_at.isoformat() if item.created_at else "",
        updated_at=item.updated_at.isoformat() if item.updated_at else "",
    )
