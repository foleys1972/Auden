# Database models package

# Import all models to ensure they're registered with SQLAlchemy
from backend.models.base import GUID, TimestampMixin, UUIDPrimaryKeyMixin
from backend.models.recording import Recording, RecordingStatus
from backend.models.lexicon import Lexicon
from backend.models.category_setting import CategorySetting
from backend.models.llm_review_context import LLMReviewContext
from backend.models.audit_log import AuditLog
from backend.models.case import Case
from backend.models.case_recording import case_recordings
from backend.models.case_annotation import CaseAnnotation
from backend.models.alert import Alert
from backend.models.transcript import Transcript
from backend.models.transcript_segment import TranscriptSegment
from backend.models.conversion_job import ConversionJob, ConversionJobStatus
from backend.models.transcription_job import TranscriptionJob, TranscriptionJobStatus
from backend.models.file_artifact import FileArtifact
from backend.models.lexicon_hit import LexiconHit
from backend.models.app_setting import AppSetting
from backend.models.qa_report import QAReport
from backend.models.qa_monitoring_job import QAMonitoringJob
from backend.models.qa_processed_file import QAProcessedFile
from backend.models.llm_call_summary import LLMCallSummary
from backend.models.call_tag import CallTag
from backend.models.site import Site
from backend.models.organisation import Organisation
from backend.models.folder import Folder
from backend.models.technology import Technology
from backend.models.monitored_user import MonitoredUser
from backend.models.monitored_user_identifier import MonitoredUserIdentifier
from backend.models.capture_review import CaptureReview
from backend.models.user import User, UserSession

__all__ = [
    "CaptureReview",
    "User",
    "UserSession",
    "GUID",
    "TimestampMixin",
    "UUIDPrimaryKeyMixin",
    "Recording",
    "RecordingStatus",
    "Lexicon",
    "CategorySetting",
    "LLMReviewContext",
    "AuditLog",
    "Case",
    "CaseAnnotation",
    "case_recordings",
    "Alert",
    "Transcript",
    "TranscriptSegment",
    "ConversionJob",
    "ConversionJobStatus",
    "TranscriptionJob",
    "TranscriptionJobStatus",
    "FileArtifact",
    "LexiconHit",
    "AppSetting",
    "QAReport",
    "QAMonitoringJob",
    "QAProcessedFile",
    "LLMCallSummary",
    "CallTag",
    "Site",
    "Organisation",
    "Folder",
    "Technology",
    "MonitoredUser",
    "MonitoredUserIdentifier",
]
