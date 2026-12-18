from __future__ import annotations

from typing import Any, Dict, Optional

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel
from sqlalchemy.orm import Session

from backend.dependencies import get_db
from backend.repositories.app_setting import AppSettingRepository


router = APIRouter(prefix="/settings", tags=["settings"])


class SettingItem(BaseModel):
    key: str
    value: Optional[Any] = None


class SettingsResponse(BaseModel):
    settings: list[SettingItem]


class SettingsUpsertRequest(BaseModel):
    settings: Dict[str, Any]


@router.get("", response_model=SettingsResponse)
def get_settings(db: Session = Depends(get_db)) -> SettingsResponse:
    repo = AppSettingRepository(db)
    items = [SettingItem(key=s.key, value=s.value) for s in repo.list_all()]
    return SettingsResponse(settings=items)


@router.put("", response_model=SettingsResponse)
def put_settings(body: SettingsUpsertRequest, db: Session = Depends(get_db)) -> SettingsResponse:
    if not body.settings:
        raise HTTPException(status_code=400, detail="No settings provided")

    repo = AppSettingRepository(db)
    for key, value in body.settings.items():
        if not isinstance(key, str) or not key.strip():
            raise HTTPException(status_code=400, detail="Invalid setting key")
        repo.upsert(key.strip(), value)

    db.commit()
    items = [SettingItem(key=s.key, value=s.value) for s in repo.list_all()]
    return SettingsResponse(settings=items)
