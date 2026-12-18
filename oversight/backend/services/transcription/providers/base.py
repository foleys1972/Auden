"""
Abstract base class for transcription providers.
"""
from abc import ABC, abstractmethod
from dataclasses import dataclass
from typing import List, Optional


@dataclass
class WordResult:
    """A single word with timing and confidence."""
    word: str
    start: float
    end: float
    confidence: float


@dataclass
class SegmentResult:
    """A segment (sentence/phrase) with speaker and words."""
    text: str
    start: float
    end: float
    speaker_label: Optional[str] = None
    confidence: Optional[float] = None
    words: Optional[List[WordResult]] = None


@dataclass
class TranscriptionResult:
    """Complete transcription result from a provider."""
    text: str
    language: Optional[str]
    segments: List[SegmentResult]
    overall_confidence: Optional[float] = None


class TranscriptionProvider(ABC):
    """Abstract base class for transcription providers."""

    @abstractmethod
    async def transcribe(
        self,
        audio_path: str,
        language: Optional[str] = None,
        diarize: bool = True,
    ) -> TranscriptionResult:
        """
        Transcribe audio file.

        Args:
            audio_path: Path to audio file
            language: Language code (e.g., 'en', 'en-US')
            diarize: Whether to perform speaker diarization

        Returns:
            TranscriptionResult with text, segments, and confidence scores
        """
        pass

    @abstractmethod
    def get_name(self) -> str:
        """Return provider name."""
        pass

    @abstractmethod
    def validate_config(self) -> bool:
        """Validate that provider is configured correctly."""
        pass
