"""
WhisperX transcriber with word-level timestamps and speaker diarization support.
"""
from __future__ import annotations

from functools import lru_cache
from pathlib import Path
from typing import Optional

import torch

try:
    import whisperx
    WHISPERX_AVAILABLE = True
except ImportError:
    WHISPERX_AVAILABLE = False


class WhisperXTranscriber:
    """
    WhisperX transcriber with word-level timestamps and forced alignment.
    
    Provides:
    - Word-level timestamps (via forced alignment)
    - Speaker diarization (via pyannote.audio integration)
    - Better accuracy than standard Whisper
    """

    def __init__(
        self,
        model_size: str = "large-v3",
        device: Optional[str] = None,
        compute_type: str = "float16",
        hf_token: Optional[str] = None,
    ) -> None:
        """
        Initialize WhisperX transcriber.
        
        Args:
            model_size: Model size (tiny, base, small, medium, large, large-v2, large-v3)
            device: Device to use (cuda/cpu), auto-detected if None
            compute_type: Compute type (float16, int8, int8_float16)
            hf_token: Hugging Face token for speaker diarization models
        """
        if not WHISPERX_AVAILABLE:
            raise ImportError(
                "WhisperX is not installed. Install with: pip install whisperx"
            )
        
        self.model_size = model_size
        # Auto-detect device, but prefer CPU if CUDA driver might be incompatible
        if device:
            self.device = device
        else:
            # Check if CUDA is available AND working
            if torch.cuda.is_available():
                try:
                    # Test if CUDA actually works
                    torch.zeros(1).cuda()
                    self.device = "cuda"
                except Exception:
                    print("[WhisperX] CUDA available but not working, falling back to CPU")
                    self.device = "cpu"
            else:
                self.device = "cpu"
        self.compute_type = compute_type if self.device == "cuda" else "float32"
        self.hf_token = hf_token
        
        # Load model (cached)
        self._model = self._load_model(model_size, self.device, self.compute_type)
        
        # Diarization model (loaded on demand)
        self._diarize_model = None

    @staticmethod
    @lru_cache(maxsize=2)
    def _load_model(model_size: str, device: str, compute_type: str):
        """Load WhisperX model with caching."""
        return whisperx.load_model(
            model_size,
            device=device,
            compute_type=compute_type,
        )

    def transcribe(
        self,
        audio_path: Path,
        *,
        language: Optional[str] = None,
        translate: bool = False,
        align_output: bool = True,
        diarize: bool = False,
    ) -> dict:
        """
        Transcribe audio file with word-level timestamps.
        
        Args:
            audio_path: Path to audio file
            language: Language code (auto-detect if None)
            translate: Whether to translate to English
            align_output: Whether to perform forced alignment for word-level timestamps
            diarize: Whether to perform speaker diarization (requires hf_token)
        
        Returns:
            Dictionary with transcription results:
            {
                "text": str,
                "language": str,
                "segments": [
                    {
                        "start": float,
                        "end": float,
                        "text": str,
                        "words": [
                            {
                                "word": str,
                                "start": float,
                                "end": float,
                                "score": float
                            }
                        ],
                        "speaker": str (if diarize=True)
                    }
                ]
            }
        """
        if isinstance(audio_path, str):
            audio_path = Path(audio_path)
        
        audio_path_resolved = audio_path.resolve()
        
        if not audio_path_resolved.exists():
            raise FileNotFoundError(f"Audio file not found: {audio_path_resolved}")
        
        if not audio_path_resolved.is_file():
            raise ValueError(f"Path is not a file: {audio_path_resolved}")
        
        file_size = audio_path_resolved.stat().st_size
        if file_size == 0:
            raise ValueError(f"Audio file is empty: {audio_path_resolved}")
        
        audio_path_str = str(audio_path_resolved)
        print(f"[WHISPERX] Transcribing: {audio_path_str}")
        print(f"[WHISPERX] Device: {self.device}, Model: {self.model_size}")
        
        try:
            # Step 1: Load audio
            audio = whisperx.load_audio(audio_path_str)
            
            # Step 2: Transcribe
            result = self._model.transcribe(
                audio,
                language=language,
                task="translate" if translate else "transcribe",
                batch_size=16,
            )
            
            # Step 3: Align for word-level timestamps
            if align_output:
                model_a, metadata = whisperx.load_align_model(
                    language_code=result["language"],
                    device=self.device
                )
                result = whisperx.align(
                    result["segments"],
                    model_a,
                    metadata,
                    audio,
                    self.device,
                    return_char_alignments=False
                )
            
            # Step 4: Speaker diarization (if requested)
            if diarize and self.hf_token:
                diarize_model = whisperx.DiarizationPipeline(
                    use_auth_token=self.hf_token,
                    device=self.device
                )
                diarize_segments = diarize_model(audio_path_str)
                result = whisperx.assign_word_speakers(diarize_segments, result)
            
            print(f"[WHISPERX] Transcription successful")
            print(f"[WHISPERX] Language: {result.get('language', 'unknown')}")
            print(f"[WHISPERX] Segments: {len(result.get('segments', []))}")
            
            return result
            
        except FileNotFoundError as e:
            raise
        except PermissionError as e:
            raise PermissionError(f"Permission denied accessing audio file: {audio_path_resolved}") from e
        except Exception as e:
            import traceback
            print(f"[WHISPERX] Full exception traceback:")
            traceback.print_exc()
            raise ValueError(f"Failed to transcribe audio: {str(e)} (path: {audio_path_str})") from e

