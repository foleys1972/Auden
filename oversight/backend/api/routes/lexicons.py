from __future__ import annotations

from typing import List, Optional
from uuid import UUID

from fastapi import APIRouter, Depends, HTTPException, Response, status
from pydantic import BaseModel, Field
from sqlalchemy.orm import Session

from backend.dependencies import get_db
from backend.repositories.lexicon import LexiconRepository


router = APIRouter(prefix="/lexicons", tags=["lexicons"])


class LexiconPayload(BaseModel):
    id: UUID
    name: str
    phrase: str
    category: Optional[str]
    severity: Optional[str]
    description: Optional[str]


class LexiconCreateRequest(BaseModel):
    name: str = Field(..., min_length=1)
    phrase: str = Field(..., min_length=1)
    category: Optional[str] = None
    severity: Optional[str] = Field(None, pattern=r"^(?i)(low|medium|high|info)$")
    description: Optional[str] = None


class LexiconUpdateRequest(BaseModel):
    name: Optional[str] = Field(None, min_length=1)
    phrase: Optional[str] = Field(None, min_length=1)
    category: Optional[str] = None
    severity: Optional[str] = Field(None, pattern=r"^(?i)(low|medium|high|info)$")
    description: Optional[str] = None


DEFAULT_LEXICONS = [
    {
        "name": "Insider Trading",
        "phrase": "insider trading",
        "category": "Conduct",
        "severity": "high",
        "description": "Mentions of insider trading or material non-public information",
    },
    {
        "name": "Front Running",
        "phrase": "front running",
        "category": "Conduct",
        "severity": "medium",
        "description": "Potential front running references",
    },
    {
        "name": "MNPI Reference",
        "phrase": "mnpi",
        "category": "Compliance",
        "severity": "high",
        "description": "Mentions of material non-public information",
    },
]


@router.get("", response_model=List[LexiconPayload])
def list_lexicons(query: Optional[str] = None, db: Session = Depends(get_db)) -> List[LexiconPayload]:
    repository = LexiconRepository(db)
    lexicons = _ensure_seed(repository, db)

    if query:
        lowered = query.lower()
        lexicons = [
            lexicon
            for lexicon in lexicons
            if lowered in (lexicon.name or "").lower() or lowered in (lexicon.phrase or "").lower()
        ]

    return [
        LexiconPayload(
            id=lexicon.id,
            name=lexicon.name,
            phrase=lexicon.phrase,
            category=lexicon.category,
            severity=lexicon.severity,
            description=lexicon.description,
        )
        for lexicon in lexicons
    ]


@router.post("", response_model=LexiconPayload, status_code=status.HTTP_201_CREATED)
def create_lexicon(payload: LexiconCreateRequest, db: Session = Depends(get_db)) -> LexiconPayload:
    repository = LexiconRepository(db)
    lexicon = repository.create_lexicon(
        name=payload.name.strip(),
        phrase=payload.phrase.strip(),
        category=payload.category.strip() if payload.category else None,
        severity=_normalise_severity(payload.severity),
        description=payload.description.strip() if payload.description else None,
    )
    db.commit()
    return _to_payload(lexicon)


@router.patch("/{lexicon_id}", response_model=LexiconPayload)
def update_lexicon(lexicon_id: UUID, payload: LexiconUpdateRequest, db: Session = Depends(get_db)) -> LexiconPayload:
    repository = LexiconRepository(db)
    lexicon = repository.get(lexicon_id)
    if not lexicon:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Lexicon not found")

    updates = {}
    if payload.name is not None:
        updates["name"] = payload.name.strip()
    if payload.phrase is not None:
        updates["phrase"] = payload.phrase.strip()
    if payload.category is not None:
        updates["category"] = payload.category.strip() or None
    if payload.severity is not None:
        updates["severity"] = _normalise_severity(payload.severity)
    if payload.description is not None:
        updates["description"] = payload.description.strip() or None

    if updates:
        repository.update_lexicon(lexicon, **updates)
        db.commit()
        db.refresh(lexicon)

    return _to_payload(lexicon)


@router.delete("/{lexicon_id}", status_code=status.HTTP_204_NO_CONTENT, response_class=Response)
def delete_lexicon(lexicon_id: UUID, db: Session = Depends(get_db)) -> Response:
    repository = LexiconRepository(db)
    lexicon = repository.get(lexicon_id)
    if not lexicon:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Lexicon not found")
    repository.delete_lexicon(lexicon)
    db.commit()
    return Response(status_code=status.HTTP_204_NO_CONTENT)


def _ensure_seed(repository: LexiconRepository, db: Session):
    lexicons = repository.list_all()
    if lexicons:
        return lexicons

    for payload in DEFAULT_LEXICONS:
        repository.create(**payload)
    db.commit()
    return repository.list_all()


def _normalise_severity(severity: Optional[str]) -> Optional[str]:
    if not severity:
        return None
    lowered = severity.lower()
    if lowered in {"low", "medium", "high", "info"}:
        return lowered
    raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="Invalid severity value")


def _to_payload(lexicon) -> LexiconPayload:
    return LexiconPayload(
        id=lexicon.id,
        name=lexicon.name,
        phrase=lexicon.phrase,
        category=lexicon.category,
        severity=lexicon.severity,
        description=lexicon.description,
    )
