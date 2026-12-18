from __future__ import annotations

from functools import lru_cache
from pathlib import Path
from typing import Optional

import torch


class WhisperTranscriber:
    """Thin wrapper around OpenAI Whisper to allow reuse of loaded models."""

    def __init__(self, model_size: str = "base") -> None:
        self.model_size = model_size
        self.device = "cuda" if torch.cuda.is_available() else "cpu"
        self._model = self._load_model(model_size)

    @staticmethod
    @lru_cache(maxsize=4)
    def _load_model(model_size: str):
        try:
            import whisper  # type: ignore
        except ModuleNotFoundError as exc:
            raise ModuleNotFoundError(
                "Missing dependency: 'openai-whisper' (module name: 'whisper'). "
                "Install it in your active venv with: pip install openai-whisper"
            ) from exc
        device = "cuda" if torch.cuda.is_available() else "cpu"
        return whisper.load_model(model_size, device=device)

    def transcribe(
        self,
        audio_path: Path,
        *,
        language: Optional[str] = None,
        translate: bool = False,
    ) -> dict:
        # Ensure we have a Path object
        if isinstance(audio_path, str):
            audio_path = Path(audio_path)
        
        # Resolve to absolute path and validate
        audio_path_resolved = audio_path.resolve()
        
        # Validate file exists before attempting transcription
        if not audio_path_resolved.exists():
            raise FileNotFoundError(f"Audio file not found: {audio_path_resolved}")
        
        # Check file is readable
        if not audio_path_resolved.is_file():
            raise ValueError(f"Path is not a file: {audio_path_resolved}")
        
        # Get file size to ensure it's not empty
        file_size = audio_path_resolved.stat().st_size
        if file_size == 0:
            raise ValueError(f"Audio file is empty: {audio_path_resolved}")
        
        # Convert to absolute path string for Whisper
        # Use native path format (Windows backslashes) as Whisper should handle it
        audio_path_str = str(audio_path_resolved)
        print(f"[WHISPER] Transcribing: {audio_path_str}")
        print(f"[WHISPER] File exists: {audio_path_resolved.exists()}")
        print(f"[WHISPER] File size: {file_size} bytes")
        print(f"[WHISPER] Is file: {audio_path_resolved.is_file()}")
        print(f"[WHISPER] Path as string: {audio_path_str}")
        
        options = {"fp16": torch.cuda.is_available(), "task": "translate" if translate else "transcribe"}
        if language:
            options["language"] = language
        
        try:
            # Try to open the file first to ensure it's accessible
            with open(audio_path_resolved, 'rb') as f:
                # Just check we can read it
                f.read(1)
                f.seek(0)
            
            # Also try with forward slashes in case Whisper prefers that
            audio_path_forward = audio_path_str.replace('\\', '/')
            
            # Try with native path first
            try:
                print(f"[WHISPER] Attempting transcription with path: {audio_path_str}")
                result = self._model.transcribe(audio_path_str, **options)
                print(f"[WHISPER] Transcription successful")
                return result
            except FileNotFoundError as e:
                # If that fails, try with forward slashes
                print(f"[WHISPER] Native path failed, trying with forward slashes: {audio_path_forward}")
                print(f"[WHISPER] Original error: {e}")
                try:
                    result = self._model.transcribe(audio_path_forward, **options)
                    print(f"[WHISPER] Transcription successful with forward slashes")
                    return result
                except Exception as e2:
                    print(f"[WHISPER] Forward slash path also failed: {e2}")
                    raise FileNotFoundError(f"Audio file not found with both path formats. Original: {audio_path_str}, Forward: {audio_path_forward}") from e2
        except FileNotFoundError as e:
            # Re-raise FileNotFoundError as-is
            raise
        except PermissionError as e:
            raise PermissionError(f"Permission denied accessing audio file: {audio_path_resolved}") from e
        except Exception as e:
            # Log the full exception for debugging
            import traceback
            print(f"[WHISPER] Full exception traceback:")
            traceback.print_exc()
            raise ValueError(f"Failed to load audio: {str(e)} (path: {audio_path_str})") from e

