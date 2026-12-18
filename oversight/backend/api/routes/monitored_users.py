from __future__ import annotations

from datetime import datetime, timezone
from typing import List, Optional
from uuid import UUID

from fastapi import APIRouter, Depends, HTTPException, status
from pydantic import BaseModel, Field
from sqlalchemy.orm import Session

from backend.dependencies import get_db
from backend.models.monitored_user import MonitoredUser
from backend.repositories.monitored_user import MonitoredUserRepository


router = APIRouter(prefix="/monitored-users", tags=["monitored-users"])


class MonitoredUserPayload(BaseModel):
    id: str
    display_name: str
    company_user_id: Optional[str] = None
    email: Optional[str] = None
    ad_user_principal_name: Optional[str] = None
    ad_sam_account_name: Optional[str] = None

    site_id: Optional[str] = None
    organisation_id: Optional[str] = None
    folder_id: Optional[str] = None

    active: bool
    end_dated_at: Optional[str] = None
    created_at: str
    updated_at: str


class MonitoredUserCreateRequest(BaseModel):
    display_name: str = Field(..., min_length=1)
    company_user_id: Optional[str] = None
    email: Optional[str] = None
    ad_user_principal_name: Optional[str] = None
    ad_sam_account_name: Optional[str] = None

    site_id: Optional[str] = None
    organisation_id: Optional[str] = None
    folder_id: Optional[str] = None

    active: bool = True


class MonitoredUserUpdateRequest(BaseModel):
    display_name: Optional[str] = Field(None, min_length=1)
    company_user_id: Optional[str] = None
    email: Optional[str] = None
    ad_user_principal_name: Optional[str] = None
    ad_sam_account_name: Optional[str] = None

    site_id: Optional[str] = None
    organisation_id: Optional[str] = None
    folder_id: Optional[str] = None

    active: Optional[bool] = None


class ADGroupMember(BaseModel):
    display_name: str = Field(..., min_length=1)
    user_principal_name: Optional[str] = None
    sam_account_name: Optional[str] = None
    email: Optional[str] = None


class ADGroupSyncRequest(BaseModel):
    # Location assignment for synced users
    site_id: Optional[str] = None
    organisation_id: Optional[str] = None
    folder_id: Optional[str] = None

    members: List[ADGroupMember]


@router.get("", response_model=List[MonitoredUserPayload])
def list_users(
    include_inactive: bool = True,
    organisation_id: Optional[str] = None,
    db: Session = Depends(get_db),
) -> List[MonitoredUserPayload]:
    repo = MonitoredUserRepository(db)
    rows = repo.list_all(include_inactive=include_inactive, organisation_id=organisation_id)
    return [_to_payload(u) for u in rows]


@router.post("", response_model=MonitoredUserPayload, status_code=status.HTTP_201_CREATED)
def create_user(payload: MonitoredUserCreateRequest, db: Session = Depends(get_db)) -> MonitoredUserPayload:
    repo = MonitoredUserRepository(db)
    user = repo.create(
        display_name=payload.display_name.strip(),
        company_user_id=payload.company_user_id.strip() if payload.company_user_id else None,
        email=payload.email.strip() if payload.email else None,
        ad_user_principal_name=payload.ad_user_principal_name.strip() if payload.ad_user_principal_name else None,
        ad_sam_account_name=payload.ad_sam_account_name.strip() if payload.ad_sam_account_name else None,
        site_id=payload.site_id,
        organisation_id=payload.organisation_id,
        folder_id=payload.folder_id,
        active=bool(payload.active),
        end_dated_at=None,
    )
    db.commit()
    return _to_payload(user)


@router.patch("/{user_id}", response_model=MonitoredUserPayload)
def update_user(user_id: UUID, payload: MonitoredUserUpdateRequest, db: Session = Depends(get_db)) -> MonitoredUserPayload:
    repo = MonitoredUserRepository(db)
    user = repo.get(user_id)
    if not user:
        raise HTTPException(status_code=404, detail="User not found")

    updates = {}
    if payload.display_name is not None:
        updates["display_name"] = payload.display_name.strip()
    if payload.company_user_id is not None:
        updates["company_user_id"] = payload.company_user_id.strip() if payload.company_user_id else None
    if payload.email is not None:
        updates["email"] = payload.email.strip() if payload.email else None
    if payload.ad_user_principal_name is not None:
        updates["ad_user_principal_name"] = payload.ad_user_principal_name.strip() if payload.ad_user_principal_name else None
    if payload.ad_sam_account_name is not None:
        updates["ad_sam_account_name"] = payload.ad_sam_account_name.strip() if payload.ad_sam_account_name else None

    if payload.site_id is not None:
        updates["site_id"] = payload.site_id
    if payload.organisation_id is not None:
        updates["organisation_id"] = payload.organisation_id
    if payload.folder_id is not None:
        updates["folder_id"] = payload.folder_id

    if payload.active is not None:
        updates["active"] = bool(payload.active)
        updates["end_dated_at"] = None if payload.active else datetime.now(timezone.utc)

    if updates:
        repo.update(user, **updates)
        db.commit()
        db.refresh(user)

    return _to_payload(user)


@router.post("/sync/ad-group", status_code=status.HTTP_200_OK)
def sync_ad_group(payload: ADGroupSyncRequest, db: Session = Depends(get_db)):
    # NOTE: This endpoint accepts the group's membership list (from an external AD query/export).
    # It will create/refresh users in the list and end-date users who were previously active for the
    # same location but are no longer present.

    repo = MonitoredUserRepository(db)

    members = payload.members or []
    seen_keys: set[str] = set()
    touched_ids: set[str] = set()

    for m in members:
        upn = (m.user_principal_name or "").strip() or None
        sam = (m.sam_account_name or "").strip() or None
        if not upn and not sam:
            continue

        key = (upn or "") + "|" + (sam or "")
        seen_keys.add(key)

        existing = repo.find_by_ad_identity(upn=upn, sam=sam)
        if existing is None:
            existing = repo.create(
                display_name=m.display_name.strip(),
                email=(m.email or "").strip() or None,
                ad_user_principal_name=upn,
                ad_sam_account_name=sam,
                site_id=payload.site_id,
                organisation_id=payload.organisation_id,
                folder_id=payload.folder_id,
                active=True,
                end_dated_at=None,
            )
        else:
            # Update and ensure active
            existing.display_name = m.display_name.strip() or existing.display_name
            if m.email is not None:
                existing.email = (m.email or "").strip() or None
            existing.site_id = payload.site_id
            existing.organisation_id = payload.organisation_id
            existing.folder_id = payload.folder_id
            if not bool(existing.active):
                existing.active = True
                existing.end_dated_at = None
            db.flush()

        touched_ids.add(str(existing.id))

    # End-date users for this location that are currently active but not in incoming list.
    stmt = repo.session.query(MonitoredUser)
    if payload.folder_id:
        stmt = stmt.filter(MonitoredUser.folder_id == payload.folder_id)
    elif payload.organisation_id:
        stmt = stmt.filter(MonitoredUser.organisation_id == payload.organisation_id)
    elif payload.site_id:
        stmt = stmt.filter(MonitoredUser.site_id == payload.site_id)

    active_rows = stmt.filter(MonitoredUser.active == True).all()  # noqa: E712
    for u in active_rows:
        upn = (u.ad_user_principal_name or "").strip() or ""
        sam = (u.ad_sam_account_name or "").strip() or ""
        if not upn and not sam:
            continue
        key = upn + "|" + sam
        if key not in seen_keys and str(u.id) not in touched_ids:
            u.active = False
            u.end_dated_at = datetime.now(timezone.utc)

    db.commit()
    return {"ok": True, "members": len(members)}


def _to_payload(u: MonitoredUser) -> MonitoredUserPayload:
    return MonitoredUserPayload(
        id=str(u.id),
        display_name=u.display_name,
        company_user_id=getattr(u, "company_user_id", None),
        email=u.email,
        ad_user_principal_name=u.ad_user_principal_name,
        ad_sam_account_name=u.ad_sam_account_name,
        site_id=u.site_id,
        organisation_id=u.organisation_id,
        folder_id=u.folder_id,
        active=bool(u.active),
        end_dated_at=u.end_dated_at.isoformat() if u.end_dated_at else None,
        created_at=u.created_at.isoformat() if u.created_at else "",
        updated_at=u.updated_at.isoformat() if u.updated_at else "",
    )
