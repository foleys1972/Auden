"""Accounts, passwords, sessions and what each role may do."""
from __future__ import annotations

import base64
import hashlib
import hmac
import secrets
from datetime import datetime, timedelta, timezone
from typing import Optional

from sqlalchemy import func, select
from sqlalchemy.orm import Session

from backend.config import settings
from backend.models.user import User, UserSession

SESSION_COOKIE = "auden_review_session"

ROLES = ("admin", "supervisor", "reviewer", "auditor")

# review.*  calls, transcripts, alerts, cases, reports
# playback  listen to audio
# download  take a copy away: audio reports, transcripts, CSV
# review.purge  delete alerts or purge calls
# review.release_hold  take a case or recording off legal hold (anyone with review.write may place one)
# config.*  lexicons, settings, monitored users, folders, monitoring jobs
# audit.read  the audit trail and live logs
# users.manage  accounts and roles
_ALL = {
    "review.read", "review.write", "review.purge", "review.release_hold", "playback", "download",
    "config.read", "config.write", "audit.read", "users.manage",
}
ROLE_PERMISSIONS: dict[str, frozenset[str]] = {
    "admin": frozenset(_ALL),
    "supervisor": frozenset({
        "review.read", "review.write", "review.release_hold", "playback", "download", "config.read", "audit.read",
    }),
    "reviewer": frozenset({"review.read", "review.write", "playback", "config.read"}),
    "auditor": frozenset({"review.read", "playback", "config.read", "audit.read"}),
}


class AuthError(Exception):
    """Sign-in or account change refused. The message is safe to show."""


def permissions_for(user: User) -> frozenset[str]:
    return ROLE_PERMISSIONS.get(user.role, frozenset())


HOLD_RELEASE_REFUSED = "Only a supervisor or administrator can take a record off legal hold"


def required_permission(area: str, method: str, path: str) -> str:
    """The permission a request needs, from the area its router belongs to."""
    method = method.upper()
    if area == "review":
        if "purge" in path or (method == "DELETE" and path.startswith("/alerts")):
            return "review.purge"
        if path.endswith("/audio"):
            return "playback"
        if path.endswith(("/download", ".csv", ".txt")):
            return "download"
        if path == "/capture/console":
            return "config.write"
    if area == "users":
        return "users.manage"
    if area == "audit":
        return "audit.read"
    return f"{area}.read" if method in {"GET", "HEAD", "OPTIONS"} else f"{area}.write"


# --- passwords -------------------------------------------------------------

_SCRYPT_N, _SCRYPT_R, _SCRYPT_P = 2**15, 8, 1


def _b64(raw: bytes) -> str:
    return base64.b64encode(raw).decode("ascii")


def hash_password(password: str) -> str:
    salt = secrets.token_bytes(16)
    digest = hashlib.scrypt(
        password.encode("utf-8"), salt=salt, n=_SCRYPT_N, r=_SCRYPT_R, p=_SCRYPT_P, dklen=32, maxmem=2**27
    )
    return f"scrypt${_SCRYPT_N}${_SCRYPT_R}${_SCRYPT_P}${_b64(salt)}${_b64(digest)}"


def verify_password(password: str, stored: Optional[str]) -> bool:
    try:
        scheme, n, r, p, salt, digest = (stored or "").split("$")
        if scheme != "scrypt":
            return False
        expected = base64.b64decode(digest)
        actual = hashlib.scrypt(
            password.encode("utf-8"), salt=base64.b64decode(salt), n=int(n), r=int(r), p=int(p),
            dklen=len(expected), maxmem=2**27,
        )
        return hmac.compare_digest(actual, expected)
    except Exception:
        return False


def check_password_rules(password: str) -> None:
    if len(password or "") < settings.PASSWORD_MIN_LENGTH:
        raise AuthError(f"The password must be at least {settings.PASSWORD_MIN_LENGTH} characters")


# --- accounts --------------------------------------------------------------

def _now() -> datetime:
    return datetime.now(timezone.utc)


def _aware(value: Optional[datetime]) -> Optional[datetime]:
    """SQLite returns naive datetimes; they were stored as UTC."""
    if value is not None and value.tzinfo is None:
        return value.replace(tzinfo=timezone.utc)
    return value


def normalise_username(username: str) -> str:
    return (username or "").strip().lower()


def user_count(db: Session) -> int:
    return int(db.execute(select(func.count()).select_from(User)).scalar() or 0)


def find_user(db: Session, username: str) -> Optional[User]:
    return db.execute(select(User).where(User.username == normalise_username(username))).scalars().first()


def create_user(
    db: Session, *, username: str, password: Optional[str], role: str,
    display_name: Optional[str] = None, email: Optional[str] = None, auth_source: str = "local",
) -> User:
    name = normalise_username(username)
    if not name:
        raise AuthError("A username is required")
    if role not in ROLES:
        raise AuthError(f"The role must be one of: {', '.join(ROLES)}")
    if find_user(db, name) is not None:
        raise AuthError("That username is already in use")
    password_hash = None
    if auth_source == "local":
        check_password_rules(password or "")
        password_hash = hash_password(password or "")
    user = User(
        username=name, display_name=(display_name or "").strip() or None, email=(email or "").strip() or None,
        role=role, auth_source=auth_source, password_hash=password_hash, active=True, failed_logins=0,
    )
    db.add(user)
    db.flush()
    return user


def active_admin_count(db: Session, *, excluding: Optional[User] = None) -> int:
    stmt = select(func.count()).select_from(User).where(User.role == "admin", User.active.is_(True))
    if excluding is not None:
        stmt = stmt.where(User.id != excluding.id)
    return int(db.execute(stmt).scalar() or 0)


def authenticate(db: Session, username: str, password: str) -> User:
    """Check a username and password. Counts failures and locks the account after too many."""
    refused = AuthError("The username or password is not right")
    user = find_user(db, username)
    if user is None or user.auth_source != "local":
        hash_password(password or "")  # spend the same time as a real check
        raise refused
    locked_until = _aware(user.locked_until)
    if locked_until is not None and locked_until > _now():
        raise AuthError("This account is locked after too many failed attempts. Try again later")
    if not user.active or not verify_password(password or "", user.password_hash):
        if user.active:
            user.failed_logins = int(user.failed_logins or 0) + 1
            if user.failed_logins >= settings.LOGIN_MAX_FAILURES:
                user.locked_until = _now() + timedelta(minutes=settings.LOGIN_LOCK_MINUTES)
                user.failed_logins = 0
        db.flush()
        raise refused
    user.failed_logins = 0
    user.locked_until = None
    user.last_login_at = _now()
    db.flush()
    return user


# --- sessions --------------------------------------------------------------

def _token_hash(token: str) -> str:
    return hashlib.sha256(token.encode("utf-8")).hexdigest()


def start_session(db: Session, user: User, *, client_host: Optional[str], user_agent: Optional[str]) -> str:
    """Create a session and return the cookie value. Only its hash is kept."""
    token = secrets.token_urlsafe(32)
    now = _now()
    db.add(UserSession(
        user_id=user.id, token_hash=_token_hash(token), last_seen_at=now,
        expires_at=now + timedelta(hours=settings.SESSION_HOURS),
        client_host=(client_host or None), user_agent=(user_agent or "")[:512] or None,
    ))
    db.flush()
    return token


def user_for_token(db: Session, token: Optional[str]) -> Optional[User]:
    """The signed-in user for a cookie value, or None when the session is not good."""
    if not token:
        return None
    session = db.execute(select(UserSession).where(UserSession.token_hash == _token_hash(token))).scalars().first()
    if session is None or session.revoked_at is not None:
        return None
    now = _now()
    if _aware(session.expires_at) <= now:
        return None
    last_seen = _aware(session.last_seen_at)
    if last_seen + timedelta(minutes=settings.SESSION_IDLE_MINUTES) <= now:
        return None
    user = db.get(User, session.user_id)
    if user is None or not user.active:
        return None
    if now - last_seen > timedelta(minutes=1):
        session.last_seen_at = now
        db.commit()
    return user


def end_session(db: Session, token: Optional[str]) -> None:
    if not token:
        return
    session = db.execute(select(UserSession).where(UserSession.token_hash == _token_hash(token))).scalars().first()
    if session is not None and session.revoked_at is None:
        session.revoked_at = _now()
        db.flush()


def end_all_sessions(db: Session, user: User) -> None:
    """Sign a user out everywhere: on deactivation, or when their password changes."""
    now = _now()
    for session in db.execute(
        select(UserSession).where(UserSession.user_id == user.id, UserSession.revoked_at.is_(None))
    ).scalars():
        session.revoked_at = now
    db.flush()
