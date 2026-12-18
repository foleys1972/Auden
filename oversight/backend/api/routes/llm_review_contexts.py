from __future__ import annotations

from typing import List, Optional
from uuid import UUID

from fastapi import APIRouter, Depends, HTTPException, Response, status
from pydantic import BaseModel, Field
from sqlalchemy.orm import Session

from backend.dependencies import get_db
from backend.repositories.llm_review_context import LLMReviewContextRepository


router = APIRouter(prefix="/llm-review-contexts", tags=["llm-review-contexts"])


class LLMReviewContextPayload(BaseModel):
    id: str
    name: str
    description: Optional[str]
    prompt_template: str
    active: bool
    created_at: str
    updated_at: str


class LLMReviewContextCreateRequest(BaseModel):
    name: str = Field(..., min_length=1)
    prompt_template: str = Field(..., min_length=1)
    description: Optional[str] = None
    active: bool = True


class LLMReviewContextUpdateRequest(BaseModel):
    name: Optional[str] = Field(None, min_length=1)
    prompt_template: Optional[str] = Field(None, min_length=1)
    description: Optional[str] = None
    active: Optional[bool] = None


DEFAULT_CONTEXTS = [
    {
        "name": "Voice Surveillance",
        "description": "General voice surveillance review for conduct/compliance risks.",
        "prompt_template": (
            "You are a voice surveillance compliance analyst. Review the transcript and return JSON with keys: "
            "risk_level (low|medium|high|critical), summary, flags (array of {type,label,confidence,details})."
        ),
        "active": True,
    },
    {
        "name": "T\u0026C Read Check",
        "description": "Check whether the agent read the terms and conditions.",
        "prompt_template": (
            "You are a compliance analyst. Determine if the agent read terms and conditions. "
            "Return JSON with keys: read_terms (true|false|unknown), evidence (string), flags (array)."
        ),
        "active": True,
    },
]


@router.get("", response_model=List[LLMReviewContextPayload])
def list_contexts(active_only: bool = False, db: Session = Depends(get_db)) -> List[LLMReviewContextPayload]:
    repo = LLMReviewContextRepository(db)
    _ensure_seed(repo, db)
    contexts = repo.list_active() if active_only else repo.list_all()
    return [_to_payload(c) for c in contexts]


@router.post("", response_model=LLMReviewContextPayload, status_code=status.HTTP_201_CREATED)
def create_context(payload: LLMReviewContextCreateRequest, db: Session = Depends(get_db)) -> LLMReviewContextPayload:
    repo = LLMReviewContextRepository(db)
    existing = repo.find_by_name(payload.name.strip())
    if existing:
        raise HTTPException(status_code=400, detail=f"Context already exists: {payload.name}")

    ctx = repo.create(
        name=payload.name.strip(),
        description=payload.description.strip() if payload.description else None,
        prompt_template=payload.prompt_template,
        active=payload.active,
    )
    db.commit()
    return _to_payload(ctx)


@router.patch("/{context_id}", response_model=LLMReviewContextPayload)
def update_context(context_id: UUID, payload: LLMReviewContextUpdateRequest, db: Session = Depends(get_db)) -> LLMReviewContextPayload:
    repo = LLMReviewContextRepository(db)
    ctx = repo.get(context_id)
    if not ctx:
        raise HTTPException(status_code=404, detail="Context not found")

    if payload.name is not None and payload.name.strip() != ctx.name:
        existing = repo.find_by_name(payload.name.strip())
        if existing:
            raise HTTPException(status_code=400, detail=f"Context already exists: {payload.name}")

    updates = {}
    if payload.name is not None:
        updates["name"] = payload.name.strip()
    if payload.description is not None:
        updates["description"] = payload.description.strip() if payload.description else None
    if payload.prompt_template is not None:
        updates["prompt_template"] = payload.prompt_template
    if payload.active is not None:
        updates["active"] = payload.active

    if updates:
        repo.update(ctx, **updates)
        db.commit()
        db.refresh(ctx)

    return _to_payload(ctx)


@router.delete("/{context_id}", status_code=status.HTTP_204_NO_CONTENT, response_class=Response)
def delete_context(context_id: UUID, db: Session = Depends(get_db)) -> Response:
    repo = LLMReviewContextRepository(db)
    ctx = repo.get(context_id)
    if not ctx:
        raise HTTPException(status_code=404, detail="Context not found")
    repo.delete(ctx)
    db.commit()
    return Response(status_code=status.HTTP_204_NO_CONTENT)


def _ensure_seed(repo: LLMReviewContextRepository, db: Session) -> None:
    existing = repo.list_all()
    if existing:
        return
    for payload in DEFAULT_CONTEXTS:
        repo.create(**payload)
    db.commit()


def _to_payload(ctx) -> LLMReviewContextPayload:
    return LLMReviewContextPayload(
        id=str(ctx.id),
        name=ctx.name,
        description=ctx.description,
        prompt_template=ctx.prompt_template,
        active=bool(ctx.active),
        created_at=ctx.created_at.isoformat() if ctx.created_at else "",
        updated_at=ctx.updated_at.isoformat() if ctx.updated_at else "",
    )
