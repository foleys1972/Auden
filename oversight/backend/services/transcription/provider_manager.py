"""
Provider manager for selecting and managing transcription providers.
"""
import os
from typing import Optional

from backend.services.transcription.providers.base import TranscriptionProvider
from backend.services.transcription.providers.whisperx import WhisperXProvider
from backend.services.transcription.providers.google_chirp import GoogleChirpProvider
from backend.services.transcription.providers.claude import ClaudeProvider


class ProviderManager:
    """Manager for transcription providers."""

    PROVIDERS = {
        "whisperx": WhisperXProvider,
        "google_chirp": GoogleChirpProvider,
        "claude": ClaudeProvider,
    }

    @classmethod
    def get_provider(cls, provider_name: str) -> TranscriptionProvider:
        """
        Get a transcription provider by name.

        Args:
            provider_name: Provider name ('google_chirp', 'claude')

        Returns:
            TranscriptionProvider instance

        Raises:
            ValueError: If provider is not found or not configured
        """
        if provider_name not in cls.PROVIDERS:
            available = ", ".join(cls.PROVIDERS.keys())
            raise ValueError(
                f"Unknown provider '{provider_name}'. Available: {available}"
            )

        provider_class = cls.PROVIDERS[provider_name]
        provider = provider_class()

        if not provider.validate_config():
            raise ValueError(
                f"Provider '{provider_name}' is not properly configured. "
                f"Please check API credentials and environment variables."
            )

        return provider

    @classmethod
    def get_default_provider(cls) -> TranscriptionProvider:
        """
        Get the default provider based on environment configuration.

        Order of precedence:
        1. TRANSCRIPTION_PROVIDER env var
        2. First available provider with valid config
        3. Falls back to claude if available

        Returns:
            TranscriptionProvider instance

        Raises:
            ValueError: If no providers are available
        """
        # Check environment variable
        provider_name = os.getenv("TRANSCRIPTION_PROVIDER", "claude")

        try:
            return cls.get_provider(provider_name)
        except ValueError:
            # Try to find first available provider
            for name in cls.PROVIDERS.keys():
                try:
                    return cls.get_provider(name)
                except ValueError:
                    continue

            # No providers available
            raise ValueError(
                "No transcription providers are available. "
                "Please configure Google Chirp or Claude credentials."
            )

    @classmethod
    def list_providers(cls) -> dict:
        """
        List all available providers and their configuration status.

        Returns:
            Dict with provider info: {'provider_name': {'available': bool, 'configured': bool}}
        """
        result = {}
        for name, provider_class in cls.PROVIDERS.items():
            try:
                provider = provider_class()
                result[name] = {
                    "available": True,
                    "configured": provider.validate_config(),
                    "display_name": provider.get_name(),
                }
            except Exception as e:
                result[name] = {
                    "available": False,
                    "configured": False,
                    "display_name": name,
                }
        return result
