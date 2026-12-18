"""
Google Cloud Speech-to-Text with Chirp-2 model provider.
"""
import os
from typing import List, Optional

from backend.services.transcription.providers.base import (
    TranscriptionProvider,
    TranscriptionResult,
    SegmentResult,
    WordResult,
)

try:
    from google.cloud import speech_v1
    GOOGLE_AVAILABLE = True
except ImportError:
    GOOGLE_AVAILABLE = False


class GoogleChirpProvider(TranscriptionProvider):
    """Google Cloud Speech-to-Text provider using Chirp-2 model."""

    def __init__(self, credentials_path: Optional[str] = None):
        """
        Initialize Google Chirp provider.

        Args:
            credentials_path: Path to Google Cloud credentials JSON file.
                            If None, uses GOOGLE_APPLICATION_CREDENTIALS env var.
        """
        if not GOOGLE_AVAILABLE:
            raise ImportError(
                "google-cloud-speech is not installed. "
                "Install with: pip install google-cloud-speech"
            )

        self.credentials_path = credentials_path or os.getenv("GOOGLE_APPLICATION_CREDENTIALS")
        if self.credentials_path:
            os.environ["GOOGLE_APPLICATION_CREDENTIALS"] = self.credentials_path

        self.client = speech_v1.SpeechClient()

    def get_name(self) -> str:
        """Return provider name."""
        return "Google Chirp"

    def validate_config(self) -> bool:
        """Validate Google Cloud credentials are available."""
        creds_path = os.getenv("GOOGLE_APPLICATION_CREDENTIALS")
        if not creds_path or not os.path.exists(creds_path):
            return False
        return True

    async def transcribe(
        self,
        audio_path: str,
        language: Optional[str] = None,
        diarize: bool = True,
    ) -> TranscriptionResult:
        """
        Transcribe audio using Google Chirp-2 model.

        Args:
            audio_path: Path to audio file
            language: Language code (e.g., 'en-US')
            diarize: Whether to perform speaker diarization

        Returns:
            TranscriptionResult with word-level confidence and speaker labels
        """
        # Read audio file
        with open(audio_path, "rb") as audio_file:
            content = audio_file.read()

        # Build recognition audio
        audio = speech_v1.RecognitionAudio(content=content)

        # Build recognition config
        config = speech_v1.RecognitionConfig(
            encoding=speech_v1.RecognitionConfig.AudioEncoding.LINEAR16,
            sample_rate_hertz=16000,
            language_code=language or "en-US",
            model="chirp-2",
            use_enhanced=True,
            enable_automatic_punctuation=True,
            enable_word_time_offsets=True,  # For word-level confidence
            enable_word_confidence=True,
            diarization_config=speech_v1.SpeakerDiarizationConfig(
                enable_speaker_diarization=diarize,
                min_speaker_count=1,
                max_speaker_count=10,
            ) if diarize else None,
        )

        # Perform speech recognition
        response = self.client.recognize(config=config, audio=audio)

        # Parse results
        segments = []
        full_text = ""
        confidence_sum = 0.0
        word_count = 0

        for result in response.results:
            if not result.alternatives:
                continue

            alternative = result.alternatives[0]
            full_text += alternative.transcript + " "

            # Extract word-level information
            words = []
            for word_info in alternative.words:
                word_obj = WordResult(
                    word=word_info.word,
                    start=word_info.start_time.total_seconds(),
                    end=word_info.end_time.total_seconds(),
                    confidence=word_info.confidence,
                )
                words.append(word_obj)
                confidence_sum += word_info.confidence
                word_count += 1

            # Get speaker label if diarization is enabled
            speaker_label = None
            if diarize and hasattr(alternative, "speaker_tag"):
                speaker_label = f"Speaker {alternative.speaker_tag}"

            # Create segment
            if words:
                segment = SegmentResult(
                    text=alternative.transcript,
                    start=words[0].start,
                    end=words[-1].end,
                    speaker_label=speaker_label,
                    confidence=sum(w.confidence for w in words) / len(words),
                    words=words,
                )
                segments.append(segment)

        overall_confidence = (confidence_sum / word_count) if word_count > 0 else 0.0

        return TranscriptionResult(
            text=full_text.strip(),
            language=language or "en-US",
            segments=segments,
            overall_confidence=overall_confidence,
        )
