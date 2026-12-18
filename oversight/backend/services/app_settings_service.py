from __future__ import annotations

from typing import Any, Optional, TypeVar

from sqlalchemy.orm import Session

from backend.repositories.app_setting import AppSettingRepository


T = TypeVar("T")


def get_app_setting(session: Session, key: str, default: T) -> T:
    repo = AppSettingRepository(session)
    setting = repo.get(key)
    if setting is None:
        return default

    value: Any = setting.value
    if value is None:
        return default

    return value  # type: ignore[return-value]


def get_app_setting_str(session: Session, key: str, default: str) -> str:
    value = get_app_setting(session, key, default)
    return value if isinstance(value, str) else default


def get_app_setting_bool(session: Session, key: str, default: bool) -> bool:
    value = get_app_setting(session, key, default)
    if isinstance(value, bool):
        return value
    if isinstance(value, str):
        lowered = value.strip().lower()
        if lowered in {"true", "1", "yes", "y", "on"}:
            return True
        if lowered in {"false", "0", "no", "n", "off"}:
            return False
    if isinstance(value, (int, float)):
        return bool(value)
    return default


def get_app_setting_int(session: Session, key: str, default: int) -> int:
    value = get_app_setting(session, key, default)
    if isinstance(value, bool):
        return int(value)
    if isinstance(value, int):
        return value
    if isinstance(value, float):
        try:
            return int(value)
        except Exception:
            return default
    if isinstance(value, str):
        try:
            return int(value.strip())
        except Exception:
            return default
    return default


def upsert_app_setting(session: Session, key: str, value: Any) -> None:
    repo = AppSettingRepository(session)
    repo.upsert(key, value)
