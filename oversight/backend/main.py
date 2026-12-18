"""
FastAPI main application entry point
"""
import logging
import os
from fastapi import FastAPI, Depends
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse
from fastapi.responses import FileResponse
from backend.ui_static import ExportedUI
from pathlib import Path
from sqlalchemy.orm import Session

from backend.db.session import get_engine, get_db_session
from backend.db.migrate import upgrade_database
from backend.config import settings
from backend.api.routes import calls as calls_router
from backend.api.routes import settings as settings_router
from backend.api.routes import assurance as assurance_router
from backend.api.routes import qa_monitoring as qa_monitoring_router
from backend.api.routes import llm as llm_router
from backend.api.routes import lexicons as lexicons_router
from backend.api.routes import category_settings as category_settings_router
from backend.api.routes import llm_review_contexts as llm_review_contexts_router
from backend.api.routes import status as status_router
from backend.api.routes import audit as audit_router
from backend.api.routes import alerts as alerts_router
from backend.api.routes import cases as cases_router
from backend.api.routes import reports as reports_router
from backend.api.routes import governance as governance_router
from backend.api.routes import technologies as technologies_router
from backend.api.routes import monitored_users as monitored_users_router
from backend.api.routes import monitored_user_identifiers as monitored_user_identifiers_router
from backend.api.routes import transcription_providers as transcription_providers_router
from backend.api.routes import transcription_models as transcription_models_router
from backend.api.routes import logs as logs_router
from backend.api.routes import transcripts as transcripts_router
from backend.api.routes import capture as capture_router
from backend.api.routes import auth as auth_router
from backend.api.routes import users as users_router
from backend.dependencies import guard
from backend.middleware.audit_middleware import AuditMiddleware
from backend.db.session import get_sessionmaker
from backend.repositories.app_setting import AppSettingRepository
from backend.dependencies import get_ffmpeg_manager
from backend.repositories.qa_monitoring_job import QAMonitoringJobRepository
from backend.api.routes.qa_monitoring import get_monitor_service

logger = logging.getLogger(__name__)

app = FastAPI(
    title="Auden Oversight",
    description="Search, replay and read voice and text communications",
    version="1.0.0"
)


def _resolve_ui_dir() -> Path | None:
    # Priority:
    # - VDO_UI_DIR (explicit, used by Electron packaged app)
    # - frontend/out (repo default for `output: export` builds)
    try:
        v = (os.environ.get("VDO_UI_DIR") or "").strip()
    except Exception:
        v = ""

    candidates: list[Path] = []
    if v:
        candidates.append(Path(v))

    try:
        repo_root = Path(__file__).resolve().parent.parent
        candidates.append(repo_root / "frontend" / "out")
    except Exception:
        pass

    for p in candidates:
        try:
            if p.exists() and p.is_dir():
                if (p / "index.html").exists():
                    return p
        except Exception:
            continue
    return None

app.add_middleware(AuditMiddleware)

# Routers. Every router except sign-in is included with a guard, so an endpoint
# is closed to anyone who is not signed in with the right role. The guard picks
# the permission from the area, the method and the path: see
# backend.services.auth.required_permission. /health stays open for monitoring.
app.include_router(auth_router.router)

_review = [Depends(guard("review"))]
_config = [Depends(guard("config"))]
_audit = [Depends(guard("audit"))]

for _router in (
    calls_router, assurance_router, llm_router, alerts_router, cases_router,
    reports_router, transcripts_router, capture_router, status_router,
):
    app.include_router(_router.router, dependencies=_review)

for _router in (
    settings_router, qa_monitoring_router, lexicons_router, category_settings_router,
    llm_review_contexts_router, governance_router, technologies_router, monitored_users_router,
    monitored_user_identifiers_router, transcription_providers_router, transcription_models_router,
):
    app.include_router(_router.router, dependencies=_config)

for _router in (audit_router, logs_router):
    app.include_router(_router.router, dependencies=_audit)

app.include_router(users_router.router, dependencies=[Depends(guard("users"))])

# CORS middleware
app.add_middleware(
    CORSMiddleware,
    allow_origins=[origin.strip() for origin in settings.CORS_ORIGINS.split(",") if origin.strip()],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)


@app.on_event("startup")
async def startup_event():
    """Initialize database on startup - creates all tables automatically."""
    # Setup logging
    try:
        from backend.api.routes.logs import setup_logging
        setup_logging()
    except Exception as e:
        print(f"Warning: Could not setup logging: {e}")

    try:
        import torch

        try:
            import builtins
            import typing
            from omegaconf.dictconfig import DictConfig  # type: ignore
            from omegaconf.listconfig import ListConfig  # type: ignore
            from omegaconf.base import ContainerMetadata  # type: ignore

            serialization = getattr(torch, "serialization", None)
            add_safe_globals = getattr(serialization, "add_safe_globals", None) if serialization else None

            if add_safe_globals is not None:
                add_safe_globals([
                    ListConfig,
                    DictConfig,
                    ContainerMetadata,
                    typing.Any,
                    builtins.list,
                    builtins.dict,
                    builtins.tuple,
                    builtins.set,
                ])
                print("✅ Registered torch safe globals for OmegaConf + typing.Any + builtins containers")
            else:
                print("⚠️ torch.serialization.add_safe_globals not available; WhisperX/Pyannote may fail under weights_only")
        except Exception:
            print("⚠️ Failed to register torch safe globals for OmegaConf; WhisperX/Pyannote may fail under weights_only")
    except Exception:
        pass

    # Build or upgrade the schema from the migrations in alembic/versions.
    # A failure here stops the application: it must not run on a half-built schema.
    revision = upgrade_database(get_engine())
    logger.info("Database schema is at %s", revision)

    # If we have a built UI (desktop packaging), mount it.
    # Mounting last means API routes still take precedence.
    try:
        ui_dir = _resolve_ui_dir()
        if ui_dir is not None:
            app.mount("/", ExportedUI(directory=str(ui_dir)), name="ui")
    except Exception:
        logger.exception("The built UI was not mounted")

    SessionLocal = get_sessionmaker()
    with SessionLocal() as db:
        repo = AppSettingRepository(db)
        defaults = {
            "llm.provider": "ollama",
            "llm.model": "llama3.2:3b",
            "llm.ollama.base_url": "http://localhost:11434",
        }
        did_change = False
        for key, value in defaults.items():
            if repo.get(key) is None:
                repo.upsert(key, value)
                did_change = True
        if did_change:
            db.commit()

        # Auto-start monitoring threads for any jobs marked active in the DB.
        try:
            ffmpeg_manager = get_ffmpeg_manager()
            monitor_service = get_monitor_service(ffmpeg_manager=ffmpeg_manager)
            jobs = QAMonitoringJobRepository(db).list_all()
            for j in jobs:
                try:
                    if getattr(j, "active", False):
                        monitor_service.start(j.id)
                except Exception:
                    logger.exception("Monitoring job %s did not start", getattr(j, "id", "?"))
        except Exception:
            logger.exception("Monitoring jobs did not start")

    try:
        from backend.services.capture_link import start as start_capture_link
        start_capture_link()
    except Exception:
        logger.exception("The Auden Capture link did not start")

    try:
        from backend.services.capture_transcription import start as start_capture_transcription
        start_capture_transcription()
    except Exception:
        logger.exception("Auden Capture transcription did not start")

    try:
        from backend.services.capture_review import start as start_capture_review
        start_capture_review()
    except Exception:
        logger.exception("The Auden Capture review did not start")


@app.get("/")
async def root():
    ui_dir = _resolve_ui_dir()
    if ui_dir is not None:
        try:
            return FileResponse(path=str(ui_dir / "index.html"), media_type="text/html")
        except Exception:
            pass
    return {"message": "Auden Oversight"}


@app.get("/health")
async def health_check(db: Session = Depends(get_db_session)):
    """Health check endpoint with database connectivity test."""
    try:
        # Simple query to test database connection
        from sqlalchemy import text
        db.execute(text("SELECT 1"))
        return {
            "status": "healthy",
            "database": "connected",
            "app_name": settings.APP_NAME
        }
    except Exception as e:
        return {
            "status": "degraded",
            "database": "disconnected",
            "error": str(e)
        }


# TODO: Add API routes for:
# - Call upload
# - Call processing status
# - Call search and retrieval
# - Compliance flags
# - Analytics dashboard data

