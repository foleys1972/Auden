from __future__ import annotations

from typing import Optional

from fastapi import APIRouter, Depends, Query
from pydantic import BaseModel
from sqlalchemy.orm import Session

from backend.dependencies import get_db
from backend.repositories.audit_log import AuditLogRepository


router = APIRouter(prefix="/audit", tags=["audit"])


class AuditLogPayload(BaseModel):
    id: str
    method: str
    path: str
    status_code: int
    username: Optional[str] = None
    client_host: Optional[str] = None
    user_agent: Optional[str] = None
    query_params: Optional[dict] = None
    duration_ms: Optional[int] = None
    error: Optional[str] = None
    created_at: str


class AuditListResponse(BaseModel):
    items: list[AuditLogPayload]


@router.get("", response_model=AuditListResponse)
def list_audit_logs(
    q: Optional[str] = Query(None, description="Search text"),
    method: Optional[str] = Query(None, description="HTTP method"),
    status_code: Optional[int] = Query(None, description="Status code"),
    path_prefix: Optional[str] = Query(None, description="Path prefix"),
    offset: int = 0,
    limit: int = Query(200, ge=1, le=500),
    db: Session = Depends(get_db),
) -> AuditListResponse:
    repo = AuditLogRepository(db)
    rows = repo.list(q=q, method=method, status_code=status_code, path_prefix=path_prefix, offset=offset, limit=limit)
    return AuditListResponse(
        items=[
            AuditLogPayload(
                id=str(r.id),
                method=r.method,
                path=r.path,
                status_code=r.status_code,
                username=r.username,
                client_host=r.client_host,
                user_agent=r.user_agent,
                query_params=r.query_params,
                duration_ms=r.duration_ms,
                error=r.error,
                created_at=r.created_at.isoformat() if r.created_at else "",
            )
            for r in rows
        ]
    )
