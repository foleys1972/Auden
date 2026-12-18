from __future__ import annotations

import os
from pathlib import Path

import httpx
from fastapi import APIRouter, Depends
from pydantic import BaseModel
from sqlalchemy import func, select
from sqlalchemy.orm import Session

from backend.dependencies import get_db
from backend.models.recording import Recording
from backend.repositories.qa_monitoring_job import QAMonitoringJobRepository


router = APIRouter(prefix="/status", tags=["status"])


class DatabaseStatus(BaseModel):
    ok: bool
    detail: str | None = None
    database_url: str | None = None
    recordings_count: int | None = None


class FolderStatus(BaseModel):
    job_id: str
    name: str
    job_type: str
    monitor_path: str
    monitor_path_ok: bool
    processed_root: str
    processed_ok: bool
    red_folder: str
    red_ok: bool
    amber_folder: str
    amber_ok: bool
    green_folder: str
    green_ok: bool


class LLMStatus(BaseModel):
    provider: str
    mode: str  # local|cloud
    ready: bool
    detail: str | None = None


class SystemStatusResponse(BaseModel):
    api_ok: bool
    database: DatabaseStatus
    folders: list[FolderStatus]
    llm: LLMStatus


def _path_ok(p: Path) -> bool:
    try:
        return p.exists() and p.is_dir()
    except Exception:
        return False


@router.get("", response_model=SystemStatusResponse)
async def system_status(db: Session = Depends(get_db)) -> SystemStatusResponse:
    # DB check
    db_ok = True
    db_detail = None
    db_url = None
    recordings_count: int | None = None
    try:
        from sqlalchemy import text

        db.execute(text("SELECT 1"))

        try:
            bind = db.get_bind()
            if bind is not None:
                db_url = str(getattr(bind, "url", ""))
        except Exception:
            db_url = None

        try:
            recordings_count = int(db.execute(select(func.count(Recording.id))).scalar_one())
        except Exception:
            recordings_count = None
    except Exception as exc:
        db_ok = False
        db_detail = str(exc)

    # Folder checks
    jobs_repo = QAMonitoringJobRepository(db)
    jobs = jobs_repo.list_all()

    folder_statuses: list[FolderStatus] = []
    for j in jobs:
        monitor_path = Path(j.monitor_path)
        processed_root = monitor_path / "processed"
        red = Path(j.red_folder)
        amber = Path(j.amber_folder)
        green = Path(j.green_folder)

        folder_statuses.append(
            FolderStatus(
                job_id=str(j.id),
                name=j.name,
                job_type=getattr(j, "job_type", "QA") or "QA",
                monitor_path=str(monitor_path),
                monitor_path_ok=_path_ok(monitor_path),
                processed_root=str(processed_root),
                processed_ok=_path_ok(processed_root),
                red_folder=str(red),
                red_ok=_path_ok(red),
                amber_folder=str(amber),
                amber_ok=_path_ok(amber),
                green_folder=str(green),
                green_ok=_path_ok(green),
            )
        )

    # LLM readiness
    provider = os.getenv("LLM_PROVIDER") or None
    provider_setting = None
    try:
        # use DB settings if present
        from backend.services.app_settings_service import get_app_setting_str

        provider_setting = get_app_setting_str(db, "llm.provider", "ollama")
    except Exception:
        provider_setting = "ollama"

    provider = provider_setting or "ollama"
    mode = "local" if provider == "ollama" else "cloud"

    ready = True
    detail = None

    if provider == "ollama":
        base_url = None
        try:
            from backend.services.app_settings_service import get_app_setting_str

            base_url = get_app_setting_str(db, "llm.ollama.base_url", os.getenv("OLLAMA_BASE_URL", "http://localhost:11434"))
        except Exception:
            base_url = os.getenv("OLLAMA_BASE_URL", "http://localhost:11434")

        model = "llama3.2:3b"
        try:
            from backend.services.app_settings_service import get_app_setting_str

            model = get_app_setting_str(db, "llm.model", model)
        except Exception:
            pass
        try:
            async with httpx.AsyncClient(timeout=3) as client:
                r = await client.get(f"{base_url.rstrip('/')}/api/tags")
                if r.status_code >= 400:
                    ready = False
                    detail = f"Ollama responded {r.status_code}"
                else:
                    installed = [str(m.get("name") or "") for m in (r.json().get("models") or []) if m.get("name")]
                    wanted = model.strip()
                    have = any(name == wanted or (":" not in wanted and name.split(":")[0] == wanted) for name in installed)
                    if not have:
                        ready = False
                        listed = ", ".join(installed) if installed else "none"
                        detail = f"Ollama is running, but {wanted} is not installed. Installed: {listed}."
                    else:
                        detail = wanted
        except Exception as exc:
            ready = False
            detail = f"Ollama not reachable: {exc}"

    elif provider == "openai":
        ready = bool(os.getenv("OPENAI_API_KEY"))
        if not ready:
            detail = "OPENAI_API_KEY not set"
    elif provider == "gemini":
        ready = bool(os.getenv("GOOGLE_API_KEY"))
        if not ready:
            detail = "GOOGLE_API_KEY not set"
    elif provider == "mistral":
        ready = bool(os.getenv("MISTRAL_API_KEY"))
        if not ready:
            detail = "MISTRAL_API_KEY not set"
    else:
        ready = False
        detail = f"Unknown provider: {provider}"

    return SystemStatusResponse(
        api_ok=True,
        database=DatabaseStatus(ok=db_ok, detail=db_detail, database_url=db_url, recordings_count=recordings_count),
        folders=folder_statuses,
        llm=LLMStatus(provider=provider, mode=mode, ready=ready, detail=detail),
    )
