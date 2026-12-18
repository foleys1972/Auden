"""
WhisperX transcription provider with word-level timestamps and speaker diarization.
"""
from typing import List, Optional

from backend.services.transcription.providers.base import (
    TranscriptionProvider,
    TranscriptionResult,
    SegmentResult,
    WordResult,
)

try:
    from backend.services.transcription.whisperx_transcriber import WhisperXTranscriber
    WHISPERX_AVAILABLE = True
except ImportError:
    WHISPERX_AVAILABLE = False


class WhisperXProvider(TranscriptionProvider):
    """WhisperX transcription provider with word-level accuracy and speaker diarization."""

    def __init__(self, model_size: str = "large-v3", device: Optional[str] = None):
        """
        Initialize WhisperX provider.

        Args:
            model_size: Model size (tiny, base, small, medium, large, large-v3)
            device: Device to use (cuda/cpu), auto-detected if None
        """
        if not WHISPERX_AVAILABLE:
            raise ImportError(
                "WhisperX is not installed. "
                "Install with: pip install whisperx"
            )

        self.model_size = model_size
        self.device = device
        self.transcriber = WhisperXTranscriber(
            model_size=model_size,
            device=device,
        )

    def get_name(self) -> str:
        """Return provider name."""
        return "WhisperX (Local)"

    def validate_config(self) -> bool:
        """WhisperX is always available if installed."""
        return WHISPERX_AVAILABLE

    async def transcribe(
        self,
        audio_path: str,
        language: Optional[str] = None,
        diarize: bool = True,
    ) -> TranscriptionResult:
        """
        Transcribe audio using WhisperX.

        Args:
            audio_path: Path to audio file
            language: Language code (e.g., 'en-US')
            diarize: Whether to perform speaker diarization

        Returns:
            TranscriptionResult with word-level confidence and speaker labels
        """
        # Transcribe audio
        result = self.transcriber.transcribe(
            audio_path,
            language=language,
            diarize=diarize,
        )

        # Convert to TranscriptionResult format
        segments = []
        full_text = ""
        confidence_sum = 0.0
        word_count = 0

        for segment in result.get("segments", []):
            # Extract words with confidence
            words = []
            segment_confidence_sum = 0.0
            segment_word_count = 0

            if "words" in segment and segment["words"]:
                for word_data in segment["words"]:
                    word_obj = WordResult(
                        word=word_data.get("word", ""),
                        start=word_data.get("start", 0.0),
                        end=word_data.get("end", 0.0),
                        confidence=word_data.get("confidence", 0.9),
                    )
                    words.append(word_obj)
                    segment_confidence_sum += word_data.get("confidence", 0.9)
                    segment_word_count += 1
                    confidence_sum += word_data.get("confidence", 0.9)
                    word_count += 1

            # Get speaker label if available
            speaker_label = segment.get("speaker", None)

            # Calculate segment confidence
            segment_confidence = (
                (segment_confidence_sum / segment_word_count)
                if segment_word_count > 0
                else 0.9
            )

            segment_text = segment.get("text", "").strip()
            full_text += segment_text + " "

            segment_obj = SegmentResult(
                text=segment_text,
                start=segment.get("start", 0.0),
                end=segment.get("end", 0.0),
                speaker_label=speaker_label,
                confidence=segment_confidence,
                words=words if words else None,
            )
            segments.append(segment_obj)

        overall_confidence = (confidence_sum / word_count) if word_count > 0 else 0.9

        return TranscriptionResult(
            text=full_text.strip(),
            language=language or "en",
            segments=segments,
            overall_confidence=overall_confidence,
        )
