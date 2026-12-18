from __future__ import annotations

from sqlalchemy import Boolean, Column, DateTime, ForeignKey, Integer, String

from backend.db.base import Base
from backend.models.base import GUID, TimestampMixin, UUIDPrimaryKeyMixin


class User(Base, UUIDPrimaryKeyMixin, TimestampMixin):
    """Someone who signs in to Auden Oversight. Not a monitored user."""

    __tablename__ = "users"

    username = Column(String(255), nullable=False, unique=True, index=True)  # stored lower case
    display_name = Column(String(255), nullable=True)
    email = Column(String(255), nullable=True)

    role = Column(String(32), nullable=False)  # admin | supervisor | reviewer | auditor
    auth_source = Column(String(16), nullable=False, default="local")  # local | oidc
    password_hash = Column(String(512), nullable=True)  # null for single sign-on accounts

    active = Column(Boolean, nullable=False, default=True)
    failed_logins = Column(Integer, nullable=False, default=0)
    locked_until = Column(DateTime(timezone=True), nullable=True)
    last_login_at = Column(DateTime(timezone=True), nullable=True)


class UserSession(Base, UUIDPrimaryKeyMixin, TimestampMixin):
    """A signed-in browser. Only a hash of the cookie value is stored."""

    __tablename__ = "user_sessions"

    user_id = Column(GUID(), ForeignKey("users.id", ondelete="CASCADE"), nullable=False, index=True)
    token_hash = Column(String(64), nullable=False, unique=True, index=True)
    expires_at = Column(DateTime(timezone=True), nullable=False)
    last_seen_at = Column(DateTime(timezone=True), nullable=False)
    revoked_at = Column(DateTime(timezone=True), nullable=True)
    client_host = Column(String(255), nullable=True)
    user_agent = Column(String(512), nullable=True)
