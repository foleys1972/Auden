from __future__ import annotations

from typing import List, Optional
from uuid import UUID

from fastapi import APIRouter, Depends, HTTPException, status
from pydantic import BaseModel, Field
from sqlalchemy.orm import Session

from backend.dependencies import get_db
from backend.repositories.category_setting import CategorySettingRepository


router = APIRouter(prefix="/category-settings", tags=["category-settings"])


class CategorySettingPayload(BaseModel):
    id: str
    category_name: str
    result_on_match: str
    description: Optional[str]
    active: bool
    created_at: str
    updated_at: str


class CategorySettingCreateRequest(BaseModel):
    category_name: str = Field(..., min_length=1)
    result_on_match: str = Field(..., pattern=r"^(PASS|FAIL)$")
    description: Optional[str] = None
    active: bool = True


class CategorySettingUpdateRequest(BaseModel):
    category_name: Optional[str] = Field(None, min_length=1)
    result_on_match: Optional[str] = Field(None, pattern=r"^(PASS|FAIL)$")
    description: Optional[str] = None
    active: Optional[bool] = None


@router.get("", response_model=List[CategorySettingPayload])
def list_category_settings(active_only: bool = False, db: Session = Depends(get_db)):
    repo = CategorySettingRepository(db)
    categories = repo.list_active() if active_only else repo.list_all()

    return [
        CategorySettingPayload(
            id=str(cat.id),
            category_name=cat.category_name,
            result_on_match=cat.result_on_match,
            description=cat.description,
            active=cat.active,
            created_at=cat.created_at.isoformat() if cat.created_at else "",
            updated_at=cat.updated_at.isoformat() if cat.updated_at else "",
        )
        for cat in categories
    ]


@router.post("", response_model=CategorySettingPayload, status_code=status.HTTP_201_CREATED)
def create_category_setting(payload: CategorySettingCreateRequest, db: Session = Depends(get_db)):
    repo = CategorySettingRepository(db)

    existing = repo.find_by_category_name(payload.category_name.strip())
    if existing:
        raise HTTPException(status_code=400, detail=f"Category '{payload.category_name}' already exists")

    category = repo.create(
        category_name=payload.category_name.strip(),
        result_on_match=payload.result_on_match.upper(),
        description=payload.description.strip() if payload.description else None,
        active=payload.active,
    )
    db.commit()

    return CategorySettingPayload(
        id=str(category.id),
        category_name=category.category_name,
        result_on_match=category.result_on_match,
        description=category.description,
        active=category.active,
        created_at=category.created_at.isoformat() if category.created_at else "",
        updated_at=category.updated_at.isoformat() if category.updated_at else "",
    )


@router.patch("/{category_id}", response_model=CategorySettingPayload)
def update_category_setting(category_id: UUID, payload: CategorySettingUpdateRequest, db: Session = Depends(get_db)):
    repo = CategorySettingRepository(db)
    category = repo.get(category_id)
    if not category:
        raise HTTPException(status_code=404, detail="Category setting not found")

    if payload.category_name and payload.category_name.strip() != category.category_name:
        existing = repo.find_by_category_name(payload.category_name.strip())
        if existing:
            raise HTTPException(status_code=400, detail=f"Category '{payload.category_name}' already exists")

    updates = {}
    if payload.category_name is not None:
        updates["category_name"] = payload.category_name.strip()
    if payload.result_on_match is not None:
        updates["result_on_match"] = payload.result_on_match.upper()
    if payload.description is not None:
        updates["description"] = payload.description.strip() if payload.description else None
    if payload.active is not None:
        updates["active"] = payload.active

    if updates:
        repo.update(category, **updates)
        db.commit()
        db.refresh(category)

    return CategorySettingPayload(
        id=str(category.id),
        category_name=category.category_name,
        result_on_match=category.result_on_match,
        description=category.description,
        active=category.active,
        created_at=category.created_at.isoformat() if category.created_at else "",
        updated_at=category.updated_at.isoformat() if category.updated_at else "",
    )


@router.delete("/{category_id}", status_code=status.HTTP_204_NO_CONTENT)
def delete_category_setting(category_id: UUID, db: Session = Depends(get_db)):
    repo = CategorySettingRepository(db)
    category = repo.get(category_id)
    if not category:
        raise HTTPException(status_code=404, detail="Category setting not found")

    repo.delete_by_id(category_id)
    db.commit()
    return None
