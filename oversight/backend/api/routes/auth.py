"""Signing in and out, and the first administrator."""
from __future__ import annotations

from typing import Optional

from fastapi import APIRouter, Depends, HTTPException, Request, Response, status
from pydantic import BaseModel
from sqlalchemy.orm import Session

from backend.config import settings
from backend.dependencies import get_current_user, get_db
from backend.models.user import User
from backend.services import auth

router = APIRouter(prefix="/auth", tags=["auth"])


class Credentials(BaseModel):
    username: str
    password: str


class SetupRequest(Credentials):
    display_name: Optional[str] = None


class PasswordChange(BaseModel):
    current_password: str
    new_password: str


class Me(BaseModel):
    id: str
    username: str
    display_name: Optional[str] = None
    role: str
    permissions: list[str]


def _me(user: User) -> Me:
    return Me(
        id=str(user.id), username=user.username, display_name=user.display_name, role=user.role,
        permissions=sorted(auth.permissions_for(user)),
    )


def _sign_in(request: Request, response: Response, db: Session, user: User) -> None:
    token = auth.start_session(
        db, user,
        client_host=request.client.host if request.client else None,
        user_agent=request.headers.get("user-agent"),
    )
    db.commit()
    response.set_cookie(
        auth.SESSION_COOKIE, token,
        max_age=settings.SESSION_HOURS * 3600, httponly=True, samesite="lax",
        secure=settings.SESSION_COOKIE_SECURE if settings.SESSION_COOKIE_SECURE is not None else request.url.scheme == "https",
        path="/",
    )
    request.state.user_id = str(user.id)
    request.state.username = user.username


@router.get("/status")
def auth_status(db: Session = Depends(get_db)):
    """Whether the first administrator still has to be created. Open to anyone."""
    return {"setup_required": auth.user_count(db) == 0, "password_min_length": settings.PASSWORD_MIN_LENGTH}


@router.post("/setup", response_model=Me, status_code=status.HTTP_201_CREATED)
def setup(body: SetupRequest, request: Request, response: Response, db: Session = Depends(get_db)):
    """Create the first administrator. Refused once any account exists."""
    if auth.user_count(db) > 0:
        raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail="Auden Oversight is already set up")
    try:
        user = auth.create_user(
            db, username=body.username, password=body.password, role="admin", display_name=body.display_name
        )
    except auth.AuthError as err:
        raise HTTPException(status_code=400, detail=str(err)) from err
    _sign_in(request, response, db, user)
    return _me(user)


@router.post("/login", response_model=Me)
def login(body: Credentials, request: Request, response: Response, db: Session = Depends(get_db)):
    try:
        user = auth.authenticate(db, body.username, body.password)
    except auth.AuthError as err:
        db.commit()  # keep the failure count
        request.state.username = auth.normalise_username(body.username)[:255] or None
        raise HTTPException(status_code=status.HTTP_401_UNAUTHORIZED, detail=str(err)) from err
    _sign_in(request, response, db, user)
    return _me(user)


@router.post("/logout")
def logout(request: Request, response: Response, db: Session = Depends(get_db)):
    auth.end_session(db, request.cookies.get(auth.SESSION_COOKIE))
    db.commit()
    response.delete_cookie(auth.SESSION_COOKIE, path="/")
    return {"signed_out": True}


@router.get("/me", response_model=Me)
def me(user: User = Depends(get_current_user)):
    return _me(user)


@router.post("/password")
def change_password(
    body: PasswordChange, request: Request, response: Response,
    user: User = Depends(get_current_user), db: Session = Depends(get_db),
):
    """Change your own password. Every other session of yours is signed out."""
    if user.auth_source != "local":
        raise HTTPException(status_code=400, detail="This account signs in through single sign-on")
    if not auth.verify_password(body.current_password, user.password_hash):
        raise HTTPException(status_code=400, detail="The current password is not right")
    try:
        auth.check_password_rules(body.new_password)
    except auth.AuthError as err:
        raise HTTPException(status_code=400, detail=str(err)) from err
    user.password_hash = auth.hash_password(body.new_password)
    auth.end_all_sessions(db, user)
    _sign_in(request, response, db, user)
    return {"changed": True}
