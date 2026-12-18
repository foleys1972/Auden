from __future__ import annotations

from typing import Optional

from sqlalchemy import desc, select
from sqlalchemy.orm import Session

from backend.models.audit_log import AuditLog


class AuditLogRepository:
    def __init__(self, session: Session) -> None:
        self.session = session

    def create(
        self,
        *,
        method: str,
        path: str,
        status_code: int,
        user_id: Optional[str] = None,
        username: Optional[str] = None,
        client_host: Optional[str] = None,
        user_agent: Optional[str] = None,
        query_params: Optional[dict] = None,
        duration_ms: Optional[int] = None,
        error: Optional[str] = None,
    ) -> AuditLog:
        item = AuditLog(
            method=method,
            path=path,
            status_code=status_code,
            user_id=user_id,
            username=username,
            client_host=client_host,
            user_agent=user_agent,
            query_params=query_params,
            duration_ms=duration_ms,
            error=error,
        )
        self.session.add(item)
        self.session.flush()
        return item

    def list(
        self,
        *,
        q: Optional[str] = None,
        method: Optional[str] = None,
        status_code: Optional[int] = None,
        path_prefix: Optional[str] = None,
        offset: int = 0,
        limit: int = 200,
    ) -> list[AuditLog]:
        stmt = select(AuditLog)

        if method:
            stmt = stmt.where(AuditLog.method == method.upper())
        if status_code is not None:
            stmt = stmt.where(AuditLog.status_code == int(status_code))
        if path_prefix:
            stmt = stmt.where(AuditLog.path.like(f"{path_prefix}%"))
        if q:
            # lightweight search
            needle = f"%{q}%"
            stmt = stmt.where(
                (AuditLog.path.like(needle))
                | (AuditLog.username.like(needle))
                | (AuditLog.user_agent.like(needle))
                | (AuditLog.client_host.like(needle))
                | (AuditLog.error.like(needle))
            )

        stmt = stmt.order_by(desc(AuditLog.created_at)).offset(offset).limit(limit)
        return list(self.session.execute(stmt).scalars().all())
