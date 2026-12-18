"""Transcript API endpoints."""
from typing import Optional
from uuid import UUID
from fastapi import APIRouter, Depends, HTTPException
from sqlalchemy.orm import Session
from backend.db.session import get_db_session
from backend.repositories.transcript import TranscriptRepository
from backend.repositories.transcript_segment import TranscriptSegmentRepository

router = APIRouter(prefix="/transcripts", tags=["transcripts"])


class TranscriptSegmentResponse:
    def __init__(self, segment):
        self.id = str(segment.id)
        self.start = segment.start
        self.end = segment.end
        self.speaker_label = segment.speaker_label
        self.text = segment.text
        self.confidence = segment.confidence
        self.words = segment.words


class TranscriptResponse:
    def __init__(self, transcript, segments=None):
        self.id = str(transcript.id)
        self.recording_id = str(transcript.recording_id) if transcript.recording_id else None
        self.text = transcript.text
        self.summary = transcript.summary
        self.language = transcript.language
        self.word_count = transcript.word_count
        self.created_at = transcript.created_at.isoformat() if transcript.created_at else None
        self.segments = segments or []


@router.get("/")
async def list_transcripts(
    limit: int = 100,
    offset: int = 0,
    db: Session = Depends(get_db_session)
):
    """Get all transcripts with their segments and recording info."""
    try:
        repo = TranscriptRepository(db)
        segment_repo = TranscriptSegmentRepository(db)
        from backend.repositories.recording import RecordingRepository
        recording_repo = RecordingRepository(db)

        # Get transcripts with pagination
        transcripts = repo.list_all(limit=limit, offset=offset)

        result = []
        for transcript in transcripts:
            # Get segments for each transcript
            segments = segment_repo.get_by_transcript_id(transcript.id)
            segment_responses = [
                {
                    "id": str(s.id),
                    "start": s.start,
                    "end": s.end,
                    "speaker_label": s.speaker_label,
                    "text": s.text,
                    "confidence": s.confidence,
                    "words": s.words
                }
                for s in segments
            ]

            # Get recording info
            recording = recording_repo.get(transcript.recording_id) if transcript.recording_id else None
            recording_info = {
                "id": str(recording.id) if recording else None,
                "filename": recording.original_filename if recording else None,
                "storage_uri": recording.storage_uri if recording else None,
                "duration_seconds": recording.duration_seconds if recording else None,
                "mime_type": recording.mime_type if recording else None,
            } if recording else None

            transcript_response = {
                "id": str(transcript.id),
                "recording_id": str(transcript.recording_id) if transcript.recording_id else None,
                "recording": recording_info,
                "text": transcript.text,
                "summary": transcript.summary,
                "language": transcript.language,
                "word_count": transcript.word_count,
                "created_at": transcript.created_at.isoformat() if transcript.created_at else None,
                "segments": segment_responses
            }
            result.append(transcript_response)

        return result
    except Exception as e:
        raise HTTPException(status_code=500, detail=f"Failed to fetch transcripts: {str(e)}")


@router.get("/{transcript_id}")
async def get_transcript(
    transcript_id: UUID,
    db: Session = Depends(get_db_session)
):
    """Get a specific transcript with all its segments and recording info."""
    try:
        repo = TranscriptRepository(db)
        segment_repo = TranscriptSegmentRepository(db)
        from backend.repositories.recording import RecordingRepository
        recording_repo = RecordingRepository(db)

        transcript = repo.get(transcript_id)
        if not transcript:
            raise HTTPException(status_code=404, detail="Transcript not found")

        segments = segment_repo.get_by_transcript_id(transcript_id)
        segment_responses = [
            {
                "id": str(s.id),
                "start": s.start,
                "end": s.end,
                "speaker_label": s.speaker_label,
                "text": s.text,
                "confidence": s.confidence,
                "words": s.words
            }
            for s in segments
        ]

        # Get recording info
        recording = recording_repo.get(transcript.recording_id) if transcript.recording_id else None
        recording_info = {
            "id": str(recording.id) if recording else None,
            "filename": recording.original_filename if recording else None,
            "storage_uri": recording.storage_uri if recording else None,
            "duration_seconds": recording.duration_seconds if recording else None,
            "mime_type": recording.mime_type if recording else None,
        } if recording else None

        return {
            "id": str(transcript.id),
            "recording_id": str(transcript.recording_id) if transcript.recording_id else None,
            "recording": recording_info,
            "text": transcript.text,
            "summary": transcript.summary,
            "language": transcript.language,
            "word_count": transcript.word_count,
            "created_at": transcript.created_at.isoformat() if transcript.created_at else None,
            "segments": segment_responses
        }
    except HTTPException:
        raise
    except Exception as e:
        raise HTTPException(status_code=500, detail=f"Failed to fetch transcript: {str(e)}")
