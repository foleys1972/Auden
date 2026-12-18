"""Transcription providers for multi-service support.

The engines are imported on first use, not with the package: importing WhisperX loads PyTorch, and a machine
without it (or with a broken install) must still be able to use the other models.
"""
from importlib import import_module

from backend.services.transcription.providers.base import (
    TranscriptionProvider,
    TranscriptionResult,
    SegmentResult,
    WordResult,
)

_LAZY = {
    "WhisperXProvider": "whisperx",
    "GoogleChirpProvider": "google_chirp",
    "ClaudeProvider": "claude",
}


def __getattr__(name: str):
    module = _LAZY.get(name)
    if module is None:
        raise AttributeError(name)
    return getattr(import_module(f"{__name__}.{module}"), name)


__all__ = [
    "TranscriptionProvider",
    "TranscriptionResult",
    "SegmentResult",
    "WordResult",
    "WhisperXProvider",
    "GoogleChirpProvider",
    "ClaudeProvider",
]
