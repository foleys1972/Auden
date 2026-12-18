"""Accounts that sign in to Auden Oversight. Administrators only."""
from __future__ import annotations

from typing import Optional
from uuid import UUID

from fastapi import APIRouter, Depends, HTTPException, status
from pydantic import BaseModel
from sqlalchemy import select
from sqlalchemy.orm import Session

from backend.dependencies import get_current_user, get_db
from backend.models.user import User
from backend.services import auth

router = APIRouter(prefix="/users", tags=["users"])


class UserPayload(BaseModel):
    id: str
    username: str
    display_name: Optional[str] = None
    email: Optional[str] = None
    role: str
    auth_source: str
    active: bool
    locked: bool
    last_login_at: Optional[str] = None
    created_at: str


class UserCreate(BaseModel):
    username: str
    password: str
    role: str
    display_name: Optional[str] = None
    email: Optional[str] = None


class UserUpdate(BaseModel):
    display_name: Optional[str] = None
    email: Optional[str] = None
    role: Optional[str] = None
    active: Optional[bool] = None
    password: Optional[str] = None  # an administrator setting a new password
    unlock: Optional[bool] = None


def _payload(user: User) -> UserPayload:
    return UserPayload(
        id=str(user.id), username=user.username, display_name=user.display_name, email=user.email,
        role=user.role, auth_source=user.auth_source, active=bool(user.active),
        locked=user.locked_until is not None,
        last_login_at=user.last_login_at.isoformat() if user.last_login_at else None,
        created_at=user.created_at.isoformat() if user.created_at else "",
    )


@router.get("/roles")
def list_roles():
    return [{"role": role, "permissions": sorted(auth.ROLE_PERMISSIONS[role])} for role in auth.ROLES]


@router.get("", response_model=list[UserPayload])
def list_users(db: Session = Depends(get_db)):
    return [_payload(u) for u in db.execute(select(User).order_by(User.username)).scalars()]


@router.post("", response_model=UserPayload, status_code=status.HTTP_201_CREATED)
def create_user(body: UserCreate, db: Session = Depends(get_db)):
    try:
        user = auth.create_user(
            db, username=body.username, password=body.password, role=body.role,
            display_name=body.display_name, email=body.email,
        )
    except auth.AuthError as err:
        raise HTTPException(status_code=400, detail=str(err)) from err
    db.commit()
    return _payload(user)


@router.patch("/{user_id}", response_model=UserPayload)
def update_user(
    user_id: str, body: UserUpdate,
    db: Session = Depends(get_db), acting: User = Depends(get_current_user),
):
    """Change a role, deactivate, unlock or set a password. Accounts are never deleted,
    so the audit trail keeps pointing at a real account."""
    try:
        key = UUID(user_id)
    except ValueError:
        raise HTTPException(status_code=404, detail="Account not found")
    user = db.get(User, key)
    if user is None:
        raise HTTPException(status_code=404, detail="Account not found")

    losing_admin = user.role == "admin" and user.active and (
        (body.role is not None and body.role != "admin") or body.active is False
    )
    if losing_admin and auth.active_admin_count(db, excluding=user) == 0:
        raise HTTPException(status_code=400, detail="There must be at least one active administrator")

    if body.role is not None:
        if body.role not in auth.ROLES:
            raise HTTPException(status_code=400, detail=f"The role must be one of: {', '.join(auth.ROLES)}")
        user.role = body.role
    if body.display_name is not None:
        user.display_name = body.display_name.strip() or None
    if body.email is not None:
        user.email = body.email.strip() or None
    if body.unlock:
        user.locked_until = None
        user.failed_logins = 0
    if body.password is not None:
        if user.auth_source != "local":
            raise HTTPException(status_code=400, detail="This account signs in through single sign-on")
        try:
            auth.check_password_rules(body.password)
        except auth.AuthError as err:
            raise HTTPException(status_code=400, detail=str(err)) from err
        user.password_hash = auth.hash_password(body.password)
        if user.id != acting.id:
            auth.end_all_sessions(db, user)
    if body.active is not None:
        user.active = bool(body.active)
        if not user.active:
            auth.end_all_sessions(db, user)
    db.commit()
    return _payload(user)
