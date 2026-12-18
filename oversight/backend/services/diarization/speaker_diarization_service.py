"""
Speaker diarization service for identifying and tracking speakers in audio calls.
Uses pyannote.audio for state-of-the-art speaker diarization.
"""

from __future__ import annotations

from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple
import warnings

try:
    from pyannote.audio import Pipeline
    from pyannote.core import Annotation, Segment
    PYANNOTE_AVAILABLE = True
except ImportError:
    PYANNOTE_AVAILABLE = False
    Pipeline = None
    Annotation = None
    Segment = None


class SpeakerDiarizationService:
    """Service for identifying speakers in audio calls using pyannote.audio."""
    
    def __init__(self, hf_token: Optional[str] = None):
        """
        Initialize the speaker diarization service.
        
        Args:
            hf_token: Hugging Face token for accessing pyannote models
                     Get from: https://huggingface.co/settings/tokens
        """
        self.hf_token = hf_token
        self._pipeline: Optional[Pipeline] = None
        
        if PYANNOTE_AVAILABLE and hf_token:
            try:
                # PyTorch 2.6 changed torch.load default to weights_only=True which can
                # reject pickled OmegaConf objects inside some pyannote checkpoints.
                # For trusted HuggingFace models, allowlist the required OmegaConf globals
                # only for the duration of this load.
                import torch
                try:
                    from omegaconf.listconfig import ListConfig  # type: ignore

                    serialization = getattr(torch, "serialization", None)
                    safe_globals = getattr(serialization, "safe_globals", None) if serialization else None
                    add_safe_globals = getattr(serialization, "add_safe_globals", None) if serialization else None

                    if safe_globals is not None:
                        with safe_globals([ListConfig]):
                            self._pipeline = Pipeline.from_pretrained(
                                "pyannote/speaker-diarization-3.1",
                                use_auth_token=hf_token,
                            )
                    else:
                        if add_safe_globals is not None:
                            add_safe_globals([ListConfig])
                        self._pipeline = Pipeline.from_pretrained(
                            "pyannote/speaker-diarization-3.1",
                            use_auth_token=hf_token,
                        )
                except Exception:
                    # If OmegaConf isn't installed (or allowlisting fails), fall back to
                    # normal loading; pyannote will error with a clear message if needed.
                    self._pipeline = Pipeline.from_pretrained(
                        "pyannote/speaker-diarization-3.1",
                        use_auth_token=hf_token,
                    )
                # Move to GPU if available
                if torch.cuda.is_available():
                    self._pipeline = self._pipeline.to(torch.device("cuda"))
                print("[DIARIZATION] pyannote.audio pipeline loaded successfully")
            except Exception as e:
                print(f"[DIARIZATION] Warning: Failed to load pyannote pipeline: {e}")
                self._pipeline = None
        elif not PYANNOTE_AVAILABLE:
            print("[DIARIZATION] Warning: pyannote.audio not available. Install with: pip install pyannote.audio")
        elif not hf_token:
            print("[DIARIZATION] Warning: Hugging Face token not provided. Diarization will not work.")
    
    def identify_speakers(self, audio_file_path: Path | str) -> List[Dict[str, Any]]:
        """
        Identify speakers in an audio file using pyannote.audio.
        
        Args:
            audio_file_path: Path to audio file
            
        Returns:
            List of speaker segments:
            [
                {
                    "speaker_label": "SPEAKER_00",
                    "start_time": 0.0,
                    "end_time": 5.2,
                    "duration": 5.2
                },
                ...
            ]
        """
        if isinstance(audio_file_path, str):
            audio_file_path = Path(audio_file_path)
        
        if not audio_file_path.exists():
            raise FileNotFoundError(f"Audio file not found: {audio_file_path}")
        
        if not self._pipeline:
            # Return empty list if pipeline not available
            print("[DIARIZATION] Pipeline not available, returning empty diarization")
            return []
        
        try:
            # Run diarization
            print(f"[DIARIZATION] Processing: {audio_file_path}")
            diarization: Annotation = self._pipeline(str(audio_file_path))
            
            # Convert to list format
            segments = []
            for segment, _, speaker in diarization.itertracks(yield_label=True):
                segments.append({
                    "speaker_label": speaker,
                    "start_time": float(segment.start),
                    "end_time": float(segment.end),
                    "duration": float(segment.duration),
                })
            
            print(f"[DIARIZATION] Found {len(segments)} speaker segments")
            return segments
            
        except Exception as e:
            print(f"[DIARIZATION] Error during diarization: {e}")
            import traceback
            traceback.print_exc()
            return []
    
    def assign_transcript_to_speakers(
        self,
        transcript_segments: List[Dict[str, Any]],
        diarization: List[Dict[str, Any]]
    ) -> Dict[str, List[Dict[str, Any]]]:
        """
        Assign transcript segments to identified speakers.
        
        Args:
            transcript_segments: List of transcript segments with timestamps
            diarization: Speaker diarization results
            
        Returns:
            Dictionary mapping speaker labels to their transcript segments
        """
        speaker_transcripts = {}
        
        if not diarization:
            # No diarization available, assign all to "Unknown Speaker"
            speaker_transcripts["Unknown Speaker"] = transcript_segments
            return speaker_transcripts
        
        # Assign segments to speakers based on timestamps
        for segment in transcript_segments:
            seg_start = segment.get("start", 0.0)
            seg_end = segment.get("end", seg_start + 1.0)
            
            # Find which speaker was talking during this segment
            assigned_speaker = None
            max_overlap = 0.0
            
            for speaker_seg in diarization:
                spk_start = speaker_seg.get("start_time", 0.0)
                spk_end = speaker_seg.get("end_time", spk_start + 1.0)
                spk_label = speaker_seg.get("speaker_label", "Unknown Speaker")
                
                # Calculate overlap
                overlap_start = max(seg_start, spk_start)
                overlap_end = min(seg_end, spk_end)
                overlap = max(0.0, overlap_end - overlap_start)
                
                if overlap > max_overlap:
                    max_overlap = overlap
                    assigned_speaker = spk_label
            
            if assigned_speaker:
                if assigned_speaker not in speaker_transcripts:
                    speaker_transcripts[assigned_speaker] = []
                speaker_transcripts[assigned_speaker].append(segment)
        
        return speaker_transcripts


class BehavioralAnalyzer:
    """Analyzes behavioral patterns for speakers."""
    
    def track_speaker_patterns(self, speaker_id: str) -> Dict[str, Any]:
        """
        Track and analyze patterns for a specific speaker.
        
        Returns behavioral metrics including:
        - Call frequency patterns
        - Risk score trends
        - Lexicon hit patterns
        - Anomaly detection
        """
        # TODO: Implement behavioral analysis
        return {
            "call_frequency": {},
            "risk_trends": {},
            "lexicon_patterns": {},
            "anomalies": []
        }
    
    def detect_anomalies(self, speaker_id: str) -> List[Dict[str, Any]]:
        """Detect behavioral anomalies for a speaker."""
        # TODO: Implement anomaly detection
        return []
