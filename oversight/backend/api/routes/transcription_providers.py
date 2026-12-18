"""
API endpoints for transcription provider management.
"""
from fastapi import APIRouter, HTTPException
from pydantic import BaseModel

from backend.config import settings
from backend.services.transcription.provider_manager import ProviderManager


router = APIRouter(prefix="/transcription-providers", tags=["transcription"])


class ProviderInfo(BaseModel):
    """Information about a transcription provider."""
    name: str
    display_name: str
    available: bool
    configured: bool
    is_selected: bool


class ProviderListResponse(BaseModel):
    """Response with list of providers."""
    providers: list[ProviderInfo]
    current_provider: str
    low_confidence_threshold: float


class ProviderSelection(BaseModel):
    """Request to select a provider."""
    provider: str


@router.get("/", response_model=ProviderListResponse)
async def get_providers():
    """Get list of available transcription providers."""
    providers_status = ProviderManager.list_providers()
    current = settings.TRANSCRIPTION_PROVIDER

    providers = [
        ProviderInfo(
            name=name,
            display_name=info["display_name"],
            available=info["available"],
            configured=info["configured"],
            is_selected=(name == current),
        )
        for name, info in providers_status.items()
    ]

    return ProviderListResponse(
        providers=providers,
        current_provider=current,
        low_confidence_threshold=settings.LOW_CONFIDENCE_THRESHOLD,
    )


@router.post("/select")
async def select_provider(selection: ProviderSelection):
    """Select a transcription provider."""
    try:
        provider = ProviderManager.get_provider(selection.provider)
        # In a real app, you'd save this to DB settings
        # For now, just validate it works
        return {
            "status": "success",
            "provider": provider.get_name(),
            "message": f"Selected {provider.get_name()} for transcription",
        }
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))


@router.get("/current")
async def get_current_provider():
    """Get currently selected provider info."""
    current = settings.TRANSCRIPTION_PROVIDER
    try:
        provider = ProviderManager.get_provider(current)
        return {
            "name": current,
            "display_name": provider.get_name(),
            "configured": provider.validate_config(),
        }
    except (ValueError, ImportError) as e:
        # ImportError: the provider's package is not installed on this machine.
        raise HTTPException(status_code=400, detail=str(e))
