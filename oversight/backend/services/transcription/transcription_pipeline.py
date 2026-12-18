from __future__ import annotations

import math
import sys
from dataclasses import dataclass
from pathlib import Path
from typing import Iterable, List, Optional, Sequence
from uuid import UUID

from sqlalchemy.orm import Session

from backend.models.lexicon import Lexicon
from backend.models.recording import Recording, RecordingStatus
from backend.repositories import (
    ConversionJobRepository,
    FileArtifactRepository,
    LexiconHitRepository,
    RecordingRepository,
    TranscriptRepository,
    TranscriptSegmentRepository,
    TranscriptionJobRepository,
)
from backend.services.audio_converter import AudioConversionError, AudioConverter
from backend.services.ffmpeg_manager import FFmpegManager
from backend.services.compliance.risk_analyzer import RiskAnalyzer
from backend.services.transcription.transcriber import WhisperTranscriber
from backend.services.transcription.whisperx_transcriber import WhisperXTranscriber
from backend.services.diarization.speaker_diarization_service import SpeakerDiarizationService
from backend.services.audio_channel_utils import get_audio_channels, split_stereo_to_mono
from backend.services.app_settings_service import get_app_setting_str


@dataclass
class SegmentResult:
    id: UUID
    start: float
    end: float
    text: str
    confidence: Optional[float]


@dataclass
class LexiconHitResult:
    id: UUID
    lexicon_id: UUID
    recording_id: UUID
    transcript_segment_id: Optional[UUID]
    matched_text: str
    excerpt: Optional[str]
    start: Optional[float]
    end: Optional[float]
    confidence: Optional[float]
    lexicon_name: str
    category: Optional[str]
    severity: Optional[str]


@dataclass
class RiskAnalysisResult:
    overall_risk_score: float
    risk_level: str
    total_risks: int
    high_severity_count: int
    medium_severity_count: int
    low_severity_count: int
    events: List[dict]


@dataclass
class RecordingTranscriptionResult:
    recording_id: UUID
    original_filename: str
    transcript_text: str
    language: Optional[str]
    duration_seconds: Optional[int]
    segments: List[SegmentResult]
    lexicon_hits: List[LexiconHitResult]
    risk_analysis: Optional[RiskAnalysisResult] = None


class TranscriptionPipeline:
    """Synchronous transcription pipeline used by the HTTP layer."""

    def __init__(self, ffmpeg_manager: FFmpegManager) -> None:
        self.ffmpeg_manager = ffmpeg_manager

    def run(
        self,
        session: Session,
        *,
        recording_id: UUID,
        conversion_job_id: UUID,
        transcription_job_id: UUID,
        model_size: str,
        language: Optional[str],
        translate: bool,
        lexicons: Sequence[Lexicon],
    ) -> RecordingTranscriptionResult:
        recording_repo = RecordingRepository(session)
        conversion_repo = ConversionJobRepository(session)
        transcription_repo = TranscriptionJobRepository(session)
        transcript_repo = TranscriptRepository(session)
        segment_repo = TranscriptSegmentRepository(session)
        artifact_repo = FileArtifactRepository(session)
        hit_repo = LexiconHitRepository(session)

        recording = recording_repo.get(recording_id)
        conversion_job = conversion_repo.get(conversion_job_id)
        transcription_job = transcription_repo.get(transcription_job_id)

        if not recording or not conversion_job or not transcription_job:
            raise RuntimeError("Transcription pipeline initialisation failed due to missing database entities")

        # Use utility function for consistent path resolution
        from backend.utils.paths import get_processed_dir, resolve_path, get_storage_uri
        
        processed_root = get_processed_dir()
        processed_root.mkdir(parents=True, exist_ok=True)

        # Ensure FFmpeg is available before starting conversion/transcription
        try:
            # This will download FFmpeg if needed
            _ = self.ffmpeg_manager.ffmpeg_path
            _ = self.ffmpeg_manager.ffprobe_path
            print(f"[TRANSCRIPTION] FFmpeg available: {self.ffmpeg_manager.ffmpeg_path}")
        except Exception as e:
            print(f"[TRANSCRIPTION] Warning: FFmpeg not available: {e}")
            # Continue anyway - Whisper might work without FFmpeg for WAV files
        
        converter = AudioConverter(self.ffmpeg_manager)
        
        from backend.config import get_settings
        settings = get_settings()

        engine = (get_app_setting_str(session, "transcription.engine", "whisper") or "whisper").strip().lower()
        use_whisperx = engine in {"whisperx", "whisper-x"}

        transcriber = (
            WhisperXTranscriber(
                model_size=model_size,
                device=settings.WHISPER_DEVICE,
                hf_token=settings.PYANNOTE_AUTH_TOKEN,
            )
            if use_whisperx
            else WhisperTranscriber(model_size=model_size)
        )

        diarization_service = SpeakerDiarizationService(hf_token=settings.PYANNOTE_AUTH_TOKEN) if use_whisperx else None

        # ------------------------------------------------------------------
        # Update initial states
        # ------------------------------------------------------------------
        recording_repo.update_status(recording, status=RecordingStatus.PROCESSING)
        conversion_repo.mark_started(conversion_job)
        transcription_repo.mark_started(transcription_job)
        session.flush()

        wav_path: Optional[Path] = None
        try:
            # Resolve source_path using utility function
            source_path = resolve_path(recording.storage_uri)
            
            # Final check - if still doesn't exist, raise error with helpful message
            if not source_path.exists():
                from ..utils.paths import get_base_dir, get_uploads_dir
                base_dir = get_base_dir()
                uploads_dir = get_uploads_dir()
                
                # List available files for debugging
                available_files = []
                if uploads_dir.exists():
                    try:
                        for file in uploads_dir.rglob("*"):
                            if file.is_file():
                                available_files.append(str(file.relative_to(base_dir)))
                    except Exception as e:
                        print(f"[TRANSCRIPTION] Error listing files: {e}")
                
                error_msg = (
                    f"Audio file not found: {recording.storage_uri}\n"
                    f"Tried: {source_path}\n"
                    f"Base directory: {base_dir}\n"
                    f"Uploads directory: {uploads_dir}\n"
                )
                if available_files:
                    error_msg += f"Available files in uploads: {', '.join(available_files[:10])}\n"
                error_msg += "Please ensure the file exists or re-upload it."
                
                raise FileNotFoundError(error_msg)
            
            wav_path = converter.ensure_wav(source_path, processed_root)
            
            # Validate WAV file exists and is accessible
            if not wav_path.exists():
                raise FileNotFoundError(f"WAV file was not created: {wav_path}")
            
            # Store the actual resolved path to ensure we can find it later
            wav_path_resolved = wav_path.resolve()
            
            print(f"[TRANSCRIPTION] WAV file created: {wav_path}")
            print(f"[TRANSCRIPTION] WAV file resolved path: {wav_path_resolved}")
            print(f"[TRANSCRIPTION] WAV file exists: {wav_path.exists()}")
            print(f"[TRANSCRIPTION] WAV file size: {wav_path.stat().st_size} bytes")
            
            # Store output path using utility function for consistency
            # Use the resolved path to ensure it's stored correctly
            conversion_repo.mark_succeeded(conversion_job, output_uri=get_storage_uri(wav_path_resolved))
            artifact_repo.create_artifact(
                kind="normalized_wav",
                storage_uri=get_storage_uri(wav_path),
                recording_id=recording.id,
                mime_type="audio/wav",
            )
            session.flush()
        except AudioConversionError as exc:
            self._mark_failed(
                session,
                recording_repo,
                conversion_repo,
                transcription_repo,
                recording,
                conversion_job,
                transcription_job,
                error=str(exc),
                fail_conversion=True,
            )
            raise

        try:
            # Ensure wav_path is a Path object and resolve it
            if isinstance(wav_path, str):
                wav_path = Path(wav_path)
            
            # Re-resolve the path to ensure it's correct
            wav_path = wav_path.resolve() if wav_path.exists() else wav_path
            
            # Validate WAV file before transcription - re-resolve path in case it changed
            if not wav_path or not wav_path.exists():
                # Try to find the file by name in processed directory
                from backend.utils.paths import get_processed_dir, resolve_path
                processed_dir = get_processed_dir()
                filename = wav_path.name if wav_path else None
                
                if filename and processed_dir.exists():
                    # Search for the file by exact filename
                    for found_file in processed_dir.rglob(filename):
                        if found_file.is_file() and found_file.name == filename:
                            print(f"[TRANSCRIPTION] Found WAV file at different location: {found_file}")
                            wav_path = found_file.resolve()
                            break
                
                # If still not found, try resolving the stored path
                if not wav_path.exists():
                    # Get the stored path from conversion job
                    stored_uri = conversion_job.output_uri
                    if stored_uri:
                        print(f"[TRANSCRIPTION] Trying to resolve stored URI: {stored_uri}")
                        try:
                            resolved = resolve_path(stored_uri)
                            if resolved.exists():
                                print(f"[TRANSCRIPTION] Found WAV via stored URI: {resolved}")
                                wav_path = resolved
                        except Exception as e:
                            print(f"[TRANSCRIPTION] Could not resolve stored URI: {e}")
                
                # Final check
                if not wav_path or not wav_path.exists():
                    # List all files in processed directory for debugging
                    if processed_dir.exists():
                        print(f"[TRANSCRIPTION] Files in processed directory:")
                        try:
                            for f in list(processed_dir.rglob("*.wav"))[:10]:
                                print(f"  - {f}")
                        except Exception as e:
                            print(f"[TRANSCRIPTION] Error listing files: {e}")
                    raise FileNotFoundError(f"WAV file not found for transcription: {wav_path}")
            
            print(f"[TRANSCRIPTION] Starting transcription of: {wav_path}")
            print(f"[TRANSCRIPTION] WAV file absolute path: {wav_path.resolve()}")
            print(f"[TRANSCRIPTION] WAV file exists: {wav_path.exists()}")

            channels = get_audio_channels(self.ffmpeg_manager, wav_path)
            diarization_segments = []
            stereo_mode = channels >= 2

            if stereo_mode:
                print(f"[TRANSCRIPTION] Detected {channels} audio channels; using channel-based speaker labeling")
                channel0_label = get_app_setting_str(session, "diarization.stereo.channel0_label", "AGENT")
                channel1_label = get_app_setting_str(session, "diarization.stereo.channel1_label", "CLIENT")
                ch0_path, ch1_path = split_stereo_to_mono(
                    self.ffmpeg_manager,
                    wav_path,
                    output_dir=processed_root,
                )

                if use_whisperx:
                    ch0_result = transcriber.transcribe(
                        ch0_path,
                        language=language,
                        translate=translate,
                        align_output=True,
                        diarize=False,
                    )
                    ch1_result = transcriber.transcribe(
                        ch1_path,
                        language=language,
                        translate=translate,
                        align_output=True,
                        diarize=False,
                    )
                else:
                    ch0_result = transcriber.transcribe(
                        ch0_path,
                        language=language,
                        translate=translate,
                    )
                    ch1_result = transcriber.transcribe(
                        ch1_path,
                        language=language,
                        translate=translate,
                    )

                result = {
                    "language": ch0_result.get("language") or ch1_result.get("language"),
                    "segments": [],
                    "text": "",
                }

                merged_segments: list[dict] = []
                for seg in ch0_result.get("segments", []) or []:
                    merged_segments.append({**seg, "speaker": channel0_label})
                for seg in ch1_result.get("segments", []) or []:
                    merged_segments.append({**seg, "speaker": channel1_label})

                merged_segments.sort(key=lambda s: float(s.get("start", 0.0) or 0.0))
                result["segments"] = merged_segments
                result["text"] = " ".join([(s.get("text") or "").strip() for s in merged_segments if (s.get("text") or "").strip()])
            else:
                if diarization_service is not None and settings.PYANNOTE_AUTH_TOKEN:
                    try:
                        print(f"[TRANSCRIPTION] Running speaker diarization...")
                        diarization_segments = diarization_service.identify_speakers(wav_path)
                        print(f"[TRANSCRIPTION] Diarization found {len(diarization_segments)} speaker segments")
                    except Exception as e:
                        print(f"[TRANSCRIPTION] Warning: Diarization failed: {e}, continuing without it")

                if use_whisperx:
                    result = transcriber.transcribe(
                        wav_path,
                        language=language,
                        translate=translate,
                        align_output=True,
                        diarize=False,
                    )
                else:
                    result = transcriber.transcribe(
                        wav_path,
                        language=language,
                        translate=translate,
                    )
        except Exception as exc:  # noqa: BLE001
            error_msg = f"Failed to load audio: {str(exc)}"
            print(f"[TRANSCRIPTION] Transcription error: {error_msg}")
            print(f"[TRANSCRIPTION] WAV path was: {wav_path}")
            if wav_path:
                print(f"[TRANSCRIPTION] WAV exists: {wav_path.exists()}")
                if wav_path.exists():
                    print(f"[TRANSCRIPTION] WAV size: {wav_path.stat().st_size} bytes")
            self._mark_failed(
                session,
                recording_repo,
                conversion_repo,
                transcription_repo,
                recording,
                conversion_job,
                transcription_job,
                error=error_msg,
            )
            raise ValueError(error_msg) from exc

        text = result.get("text", "") or ""
        detected_language = result.get("language")

        # Assign speakers to segments if diarization was performed
        speaker_map = {}
        if diarization_segments:
            for diar_seg in diarization_segments:
                seg_start = diar_seg["start_time"]
                seg_end = diar_seg["end_time"]
                speaker = diar_seg["speaker_label"]
                # Map time ranges to speakers
                for t in range(int(seg_start), int(seg_end) + 1):
                    speaker_map[t] = speaker

        segments_payload: List[dict] = []
        for segment in result.get("segments", []) or []:
            seg_start = float(segment.get("start", 0.0) or 0.0)
            seg_end = float(segment.get("end", 0.0) or 0.0)
            
            # Determine speaker label
            speaker_label = None
            if segment.get("speaker"):  # From WhisperX diarization
                speaker_label = segment.get("speaker")
            elif diarization_segments:  # From pyannote diarization
                # Find speaker for this segment's midpoint
                midpoint = int((seg_start + seg_end) / 2)
                speaker_label = speaker_map.get(midpoint)
            
            # Extract word-level timestamps if available (WhisperX format)
            words_data = segment.get("words", [])
            # Normalize word data format
            if words_data:
                normalized_words = []
                for word in words_data:
                    if isinstance(word, dict):
                        normalized_words.append({
                            "word": word.get("word", ""),
                            "start": float(word.get("start", 0.0)),
                            "end": float(word.get("end", 0.0)),
                            "score": float(word.get("score", 0.0)) if word.get("score") is not None else None,
                        })
                words_data = normalized_words if normalized_words else None
            
            segments_payload.append(
                {
                    "start": seg_start,
                    "end": seg_end,
                    "speaker_label": speaker_label,
                    "text": segment.get("text", "") or "",
                    "confidence": segment.get("avg_logprob") or segment.get("confidence"),
                    "words": words_data,  # Word-level timestamps from WhisperX
                }
            )

        transcript = transcript_repo.create_transcript(
            recording_id=recording.id,
            transcription_job_id=transcription_job.id,
            text=text,
            language=detected_language,
        )
        segment_models = segment_repo.create_segments(transcript.id, segments_payload)
        transcription_repo.mark_succeeded(transcription_job, transcript_uri=None)

        duration_seconds: Optional[int] = None
        if segment_models:
            duration_seconds = int(
                math.ceil(
                    max(
                        (segment.end or 0.0) for segment in segment_models
                    )
                )
            )

        # Store transcript_id in extra (will be merged with compliance analysis later)
        recording_extra = {"transcript_id": str(transcript.id)}

        # ------------------------------------------------------------------
        # Lexicon analysis
        # ------------------------------------------------------------------
        hits: List[LexiconHitResult] = []
        if lexicons and segment_models:
            lowered_lexicons = [(lexicon, lexicon.phrase.lower()) for lexicon in lexicons]
            for segment in segment_models:
                segment_text = segment.text or ""
                segment_lower = segment_text.lower()
                for lexicon, lowered_phrase in lowered_lexicons:
                    if lowered_phrase and lowered_phrase in segment_lower:
                        hit = hit_repo.create_hit(
                            lexicon_id=lexicon.id,
                            recording_id=recording.id,
                            transcript_segment_id=segment.id,
                            matched_text=lexicon.phrase,
                            excerpt=segment_text,
                            start=segment.start,
                            end=segment.end,
                            confidence=segment.confidence,
                        )
                        hits.append(
                            LexiconHitResult(
                                id=hit.id,
                                lexicon_id=lexicon.id,
                                recording_id=recording.id,
                                transcript_segment_id=segment.id,
                                matched_text=lexicon.phrase,
                                excerpt=segment_text,
                                start=segment.start,
                                end=segment.end,
                                confidence=segment.confidence,
                                lexicon_name=lexicon.name,
                                category=lexicon.category,
                                severity=lexicon.severity,
                            )
                        )
        session.flush()

        segment_results = [
            SegmentResult(
                id=segment.id,
                start=segment.start,
                end=segment.end,
                text=segment.text,
                confidence=segment.confidence,
            )
            for segment in segment_models
        ]

        # ------------------------------------------------------------------
        # Comprehensive Compliance Analysis
        # ------------------------------------------------------------------
        from backend.services.compliance.compliance_analyzer import ComplianceAnalyzer
        
        compliance_analyzer = ComplianceAnalyzer()
        compliance_analysis = compliance_analyzer.analyze_call(
            wav_path,
            transcript_text=text,
            transcript_segments=segments_payload,
            diarization_segments=diarization_segments,
            language=detected_language,
        )
        
        # Extract risk analysis from comprehensive analysis
        risk_analysis_data = compliance_analysis.get("risk", {})
        risk_analysis = RiskAnalysisResult(
            overall_risk_score=risk_analysis_data.get("overall_risk_score", 0.0),
            risk_level=risk_analysis_data.get("risk_level", "low"),
            total_risks=risk_analysis_data.get("total_risks", 0),
            high_severity_count=risk_analysis_data.get("high_severity_count", 0),
            medium_severity_count=risk_analysis_data.get("medium_severity_count", 0),
            low_severity_count=risk_analysis_data.get("low_severity_count", 0),
            events=risk_analysis_data.get("events", []),
        )
        
        # Store comprehensive analysis in recording extra field
        recording_repo.update_status(
            recording,
            status=RecordingStatus.READY,
            duration_seconds=duration_seconds,
            extra={
                "transcript_id": str(transcript.id),
                "compliance_analysis": {
                    "prosody": compliance_analysis.get("prosody", {}),
                    "emotion": compliance_analysis.get("emotion", {}),
                    "overlap": compliance_analysis.get("overlap", {}),
                    "deepfake": compliance_analysis.get("deepfake", {}),
                    "compliance_flags": compliance_analysis.get("compliance_flags", []),
                    "overall_risk_score": compliance_analysis.get("overall_risk_score", 0.0),
                    "recommendations": compliance_analysis.get("recommendations", []),
                }
            },
        )

        # ------------------------------------------------------------------
        # Housekeeping: Clean up audio files after successful transcription
        # Note: Source files are now cleaned up by retention cleanup task
        # after the configured retention period (default 24 hours)
        # ------------------------------------------------------------------
        # Only clean up WAV files if explicitly enabled (usually kept for playback)
        from backend.config import get_settings
        settings = get_settings()
        if settings.CLEANUP_WAV_FILES:
            self._cleanup_wav_file_only(wav_path)

        session.commit()

        return RecordingTranscriptionResult(
            recording_id=recording.id,
            original_filename=recording.original_filename,
            transcript_text=text,
            language=detected_language,
            duration_seconds=duration_seconds,
            segments=segment_results,
            lexicon_hits=hits,
            risk_analysis=risk_analysis,
        )

    def _cleanup_wav_file_only(self, wav_path: Optional[Path]) -> None:
        """
        Clean up WAV file only (if enabled).
        Source files are now handled by retention cleanup task.
        
        Args:
            wav_path: Path to the converted WAV file (if any)
        """
        if not wav_path or not wav_path.exists():
            return
        
        try:
            # Only delete if it's in var/processed (our processed directory)
            if "var" in str(wav_path) and "processed" in str(wav_path):
                wav_path.unlink()
                print(f"[HOUSEKEEPING] Deleted WAV file: {wav_path.name}")
        except Exception as e:
            # Log but don't fail the transcription if cleanup fails
            print(f"[HOUSEKEEPING] Warning: Failed to delete WAV file {wav_path}: {e}")

    def _mark_failed(
        self,
        session: Session,
        recording_repo: RecordingRepository,
        conversion_repo: ConversionJobRepository,
        transcription_repo: TranscriptionJobRepository,
        recording: Recording,
        conversion_job: object,
        transcription_job: object,
        *,
        error: str,
        fail_conversion: bool = False,
    ) -> None:
        if fail_conversion and conversion_job:
            conversion_repo.mark_failed(conversion_job, error=error)
        if transcription_job:
            transcription_repo.mark_failed(transcription_job, error=error)
        recording_repo.update_status(recording, status=RecordingStatus.FAILED)
        session.flush()
        session.commit()
