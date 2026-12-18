"""
FastAPI dependencies for database, services and access control
"""
from typing import Callable, Generator

from fastapi import Depends, HTTPException, WebSocketException, status
from sqlalchemy.orm import Session
from starlette.requests import HTTPConnection

from backend.db.session import get_db_session
from backend.models.user import User
from backend.services import auth
from backend.services.ffmpeg_manager import FFmpegManager

# Global FFmpeg manager instance
_ffmpeg_manager: FFmpegManager | None = None


def get_db() -> Generator[Session, None, None]:
    """FastAPI dependency for database session."""
    yield from get_db_session()


def get_ffmpeg_manager() -> FFmpegManager:
    """Get or create FFmpeg manager instance."""
    global _ffmpeg_manager
    if _ffmpeg_manager is None:
        _ffmpeg_manager = FFmpegManager()
    return _ffmpeg_manager


def _refuse(conn: HTTPConnection, status_code: int, detail: str) -> Exception:
    # An HTTP error raised on a WebSocket is never sent, and the socket is left
    # hanging. A WebSocket is refused by closing it (1008: policy violation).
    if conn.scope.get("type") == "websocket":
        return WebSocketException(code=status.WS_1008_POLICY_VIOLATION, reason=detail)
    return HTTPException(status_code=status_code, detail=detail)


def get_current_user(conn: HTTPConnection, db: Session = Depends(get_db)) -> User:
    """The signed-in user, from the session cookie. Works for HTTP and WebSocket routes."""
    user = auth.user_for_token(db, conn.cookies.get(auth.SESSION_COOKIE))
    if user is None:
        raise _refuse(conn, status.HTTP_401_UNAUTHORIZED, "Sign in to continue")
    # The audit middleware reads these once the request has been handled.
    conn.state.user_id = str(user.id)
    conn.state.username = user.username
    return user


def guard(area: str) -> Callable[..., User]:
    """Require the permission that a request to this area needs.

    Put on a whole router where it is included, so a new endpoint is closed
    unless someone decides otherwise. `area` is review, config, audit or users.
    """

    def check(conn: HTTPConnection, user: User = Depends(get_current_user)) -> User:
        needed = auth.required_permission(area, conn.scope.get("method", "GET"), conn.url.path)
        if needed not in auth.permissions_for(user):
            raise _refuse(conn, status.HTTP_403_FORBIDDEN, "Your role does not allow this")
        return user

    return check
