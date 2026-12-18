from __future__ import annotations

import time
from typing import Callable

from starlette.middleware.base import BaseHTTPMiddleware
from starlette.requests import Request
from starlette.responses import Response

from backend.db.session import get_sessionmaker
from backend.repositories.audit_log import AuditLogRepository


class AuditMiddleware(BaseHTTPMiddleware):
    def __init__(self, app, *, exclude_prefixes: list[str] | None = None) -> None:
        super().__init__(app)
        self._exclude_prefixes = exclude_prefixes or ["/health", "/status"]
        self._session_factory = get_sessionmaker()

    async def dispatch(self, request: Request, call_next: Callable[[Request], Response]) -> Response:
        path = request.url.path
        if any(path.startswith(p) for p in self._exclude_prefixes):
            return await call_next(request)

        start = time.time()
        error_text = None
        status_code = 500
        try:
            response = await call_next(request)
            status_code = response.status_code
            return response
        except Exception as exc:
            error_text = str(exc)
            raise
        finally:
            duration_ms = int((time.time() - start) * 1000)
            try:
                session = self._session_factory()
                try:
                    AuditLogRepository(session).create(
                        method=request.method,
                        path=path,
                        status_code=status_code,
                        # Set by get_current_user, or by sign-in, while the request ran.
                        user_id=getattr(request.state, "user_id", None),
                        username=getattr(request.state, "username", None),
                        client_host=request.client.host if request.client else None,
                        user_agent=request.headers.get("user-agent"),
                        query_params=dict(request.query_params),
                        duration_ms=duration_ms,
                        error=error_text,
                    )
                    session.commit()
                finally:
                    session.close()
            except Exception:
                # Never break request path due to audit logging
                pass
