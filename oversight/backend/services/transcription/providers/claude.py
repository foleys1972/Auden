"""
Anthropic Claude 3.5 Sonnet transcription provider with audio support.
"""
import base64
import json
import os
from typing import List, Optional

from backend.services.transcription.providers.base import (
    TranscriptionProvider,
    TranscriptionResult,
    SegmentResult,
    WordResult,
)

try:
    import anthropic
    CLAUDE_AVAILABLE = True
except ImportError:
    CLAUDE_AVAILABLE = False


class ClaudeProvider(TranscriptionProvider):
    """Anthropic Claude 3.5 Sonnet transcription provider."""

    def __init__(self, api_key: Optional[str] = None):
        """
        Initialize Claude provider.

        Args:
            api_key: Anthropic API key. If None, uses ANTHROPIC_API_KEY env var.
        """
        if not CLAUDE_AVAILABLE:
            raise ImportError(
                "anthropic is not installed. "
                "Install with: pip install anthropic"
            )

        self.api_key = api_key or os.getenv("ANTHROPIC_API_KEY")
        self.client = anthropic.Anthropic(api_key=self.api_key)

    def get_name(self) -> str:
        """Return provider name."""
        return "Claude 3.5 Sonnet"

    def validate_config(self) -> bool:
        """Validate Anthropic API key is available."""
        return bool(os.getenv("ANTHROPIC_API_KEY"))

    async def transcribe(
        self,
        audio_path: str,
        language: Optional[str] = None,
        diarize: bool = True,
    ) -> TranscriptionResult:
        """
        Transcribe audio using Claude 3.5 Sonnet.

        Args:
            audio_path: Path to audio file
            language: Language code (e.g., 'en-US')
            diarize: Whether to perform speaker diarization

        Returns:
            TranscriptionResult with confidence scores and speaker labels
        """
        # Read and encode audio
        with open(audio_path, "rb") as audio_file:
            audio_data = audio_file.read()
        audio_base64 = base64.standard_b64encode(audio_data).decode("utf-8")

        # Determine media type from filename
        filename = audio_path.lower()
        if filename.endswith(".mp3"):
            media_type = "audio/mpeg"
        elif filename.endswith(".wav"):
            media_type = "audio/wav"
        elif filename.endswith(".m4a"):
            media_type = "audio/mp4"
        elif filename.endswith(".flac"):
            media_type = "audio/flac"
        else:
            media_type = "audio/wav"  # default

        # Build prompt for transcription
        diarization_prompt = (
            "\n\nAlso, identify different speakers in the conversation and label them "
            "(e.g., Speaker 1, Speaker 2, etc.). For each speaker change, indicate it clearly."
        ) if diarize else ""

        prompt = f"""Transcribe this audio file completely and accurately.
{diarization_prompt}

Provide the output as a JSON object with this structure:
{{
  "full_text": "complete transcription",
  "segments": [
    {{
      "text": "segment text",
      "start": 0.0,
      "end": 5.0,
      "speaker_label": "Speaker 1 or null",
      "confidence": 0.95
    }}
  ],
  "language": "en",
  "overall_confidence": 0.92
}}

Confidence should be on a scale of 0-1 (0 = no confidence, 1 = perfect confidence).
For multi-speaker content, indicate speaker changes clearly.
"""

        # Call Claude API
        response = self.client.messages.create(
            model="claude-3-5-sonnet-20241022",
            max_tokens=4096,
            messages=[
                {
                    "role": "user",
                    "content": [
                        {
                            "type": "image",
                            "source": {
                                "type": "base64",
                                "media_type": media_type,
                                "data": audio_base64,
                            },
                        },
                        {
                            "type": "text",
                            "text": prompt,
                        },
                    ],
                }
            ],
        )

        # Parse response
        try:
            response_text = response.content[0].text
            # Extract JSON from response
            json_start = response_text.find("{")
            json_end = response_text.rfind("}") + 1
            if json_start >= 0 and json_end > json_start:
                json_str = response_text[json_start:json_end]
                data = json.loads(json_str)
            else:
                # Fallback: Claude didn't return JSON
                data = {
                    "full_text": response_text,
                    "segments": [],
                    "language": language or "en",
                    "overall_confidence": 0.8,
                }
        except (json.JSONDecodeError, IndexError):
            # Fallback if parsing fails
            data = {
                "full_text": response.content[0].text,
                "segments": [],
                "language": language or "en",
                "overall_confidence": 0.8,
            }

        # Convert to TranscriptionResult
        segments = []
        for seg_data in data.get("segments", []):
            words = []  # Claude doesn't provide word-level timing
            segment = SegmentResult(
                text=seg_data.get("text", ""),
                start=seg_data.get("start", 0.0),
                end=seg_data.get("end", 0.0),
                speaker_label=seg_data.get("speaker_label"),
                confidence=seg_data.get("confidence", 0.9),
                words=words if words else None,
            )
            segments.append(segment)

        return TranscriptionResult(
            text=data.get("full_text", ""),
            language=data.get("language", language or "en"),
            segments=segments,
            overall_confidence=data.get("overall_confidence", 0.85),
        )
