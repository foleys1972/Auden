"""
Configuration settings for the application
"""
import os
import sys
from functools import lru_cache
from pathlib import Path
from typing import Optional
from pydantic_settings import BaseSettings

# Determine base directory - handle PyInstaller executable
if getattr(sys, 'frozen', False):
    # Running as compiled executable - use executable directory
    BASE_DIR = Path(sys.executable).parent
else:
    # Running as script - use project root
    BASE_DIR = Path(__file__).resolve().parents[1]

# Determine data directory
def _default_data_dir() -> Path:
    """Determine the default writable data directory for the application."""
    env_override = os.getenv("VOICE_COMPLIANCE_DATA_DIR")
    if env_override:
        return Path(env_override).expanduser()

    if sys.platform == "win32":
        program_data = os.getenv("PROGRAMDATA")
        if program_data:
            return (Path(program_data) / "VoiceCompliance").expanduser()
    else:
        # Use XDG style if available, otherwise fall back to BASE_DIR
        xdg_data_home = os.getenv("XDG_DATA_HOME")
        if xdg_data_home:
            return (Path(xdg_data_home) / "voice-compliance").expanduser()

    return BASE_DIR

DATA_DIR = _default_data_dir().resolve()
VAR_DIR = (DATA_DIR / "var").resolve()
LOG_DIR = (DATA_DIR / "logs").resolve()

# Create directories
for directory in (DATA_DIR, VAR_DIR, LOG_DIR):
    try:
        directory.mkdir(parents=True, exist_ok=True)
    except OSError:
        pass

class Settings(BaseSettings):
    # Application
    APP_NAME: str = "Auden Oversight"
    DEBUG: bool = False
    
    # Database
    # If DATABASE_URL is not set, we default to a local SQLite database under VAR_DIR.
    # To use Postgres, set DATABASE_URL explicitly (e.g. postgresql://user:password@host:port/dbname).
    DATABASE_URL: Optional[str] = None
    DATABASE_HOST: str = "localhost"
    DATABASE_PORT: int = 5432
    DATABASE_NAME: str = "voice_compliance"
    DATABASE_USER: str = "voice_user"
    DATABASE_PASSWORD: str = "voice_password"
    
    @property
    def database_url(self) -> str:
        """Return the configured DB URL.

        Defaults to SQLite for local/dev unless DATABASE_URL is explicitly provided.
        """
        if self.DATABASE_URL:
            return self.DATABASE_URL

        # Default: SQLite file in the app's writable var directory
        return f"sqlite:///{(VAR_DIR / 'voice_deck_oversight.db').as_posix()}"
    
    # Storage (MinIO/S3)
    STORAGE_ENDPOINT: str = "localhost:9000"
    STORAGE_ACCESS_KEY: str = "minioadmin"
    STORAGE_SECRET_KEY: str = "minioadmin"
    STORAGE_BUCKET: str = "voice-recordings"
    STORAGE_USE_SSL: bool = False
    
    # WhisperX
    WHISPER_MODEL: str = "large-v3"
    WHISPER_DEVICE: str = "cpu"  # Use "cpu" if CUDA driver is outdated, "cuda" for GPU
    WHISPER_BATCH_SIZE: int = 16
    
    # Pyannote
    PYANNOTE_AUTH_TOKEN: Optional[str] = None  # Get from huggingface.co
    
    # Processing
    MAX_AUDIO_DURATION: int = 3600  # seconds (1 hour)
    SUPPORTED_AUDIO_FORMATS: list = [".wav", ".mp3", ".flac", ".m4a"]
    
    # Analysis Thresholds
    ANGER_THRESHOLD: float = 0.7
    STRESS_THRESHOLD: float = 0.6
    DOMINANCE_OVERLAP_THRESHOLD: float = 0.3  # 30% of speaking time
    SCRIPTED_SPEECH_THRESHOLD: float = 0.85
    DEEPFAKE_THRESHOLD: float = 0.5
    
    # FFmpeg (from s2t)
    FFMPEG_PATH: Optional[str] = None
    FFPROBE_PATH: Optional[str] = None
    FFMPEG_MANAGED_DIR: Optional[str] = None
    
    # File cleanup (from s2t)
    CLEANUP_SOURCE_FILES: bool = True
    CLEANUP_WAV_FILES: bool = False
    UPLOAD_RETENTION_HOURS: int = 0  # 0 = disabled
    
    # Logging
    LOG_LEVEL: str = "INFO"
    
    # Voice Recording Storage Path
    VR_STORAGE_PATH: Optional[str] = "E:\\VR_Storage"  # Default to G:\VR_Storage

    # Sign-in. A session ends after SESSION_HOURS, or SESSION_IDLE_MINUTES without a request.
    SESSION_HOURS: int = 12
    SESSION_IDLE_MINUTES: int = 60
    # None follows the request scheme. Set true behind a properly configured HTTPS proxy.
    SESSION_COOKIE_SECURE: Optional[bool] = None
    LOGIN_MAX_FAILURES: int = 5
    LOGIN_LOCK_MINUTES: int = 15
    PASSWORD_MIN_LENGTH: int = 12

    # Browser origins allowed to call the API, comma separated. Only needed when the
    # UI is served from somewhere other than this backend (the Next.js dev server).
    CORS_ORIGINS: str = "http://localhost:3000,http://localhost:3001,http://127.0.0.1:3000,http://127.0.0.1:3001"

    # Auden Capture console. When set, Oversight joins that console: it reads its calls and chats for review
    # and takes its transcription jobs (Capture: Settings → Archiving & speech → Transcription = Auden Oversight).
    CAPTURE_CONSOLE_URL: Optional[str] = None
    CAPTURE_TRANSCRIBE: bool = True  # take Capture's transcription jobs when Capture asks for them
    CAPTURE_TRANSCRIBE_PARALLEL: int = 1  # calls transcribed at once
    CAPTURE_TRANSCRIBE_LANGUAGE: Optional[str] = "en"  # language code, or empty to let the provider detect it

    # Transcription Provider
    TRANSCRIPTION_PROVIDER: str = "whisperx"  # Options: "whisperx", "google_chirp", "claude"
    LOW_CONFIDENCE_THRESHOLD: float = 0.7  # Flag words below this confidence (0-1)

    # Paths (computed from VR_STORAGE_PATH or VAR_DIR)
    @property
    def VR_STORAGE_DIR(self) -> Path:
        """Base directory for voice recording storage."""
        if self.VR_STORAGE_PATH:
            return Path(self.VR_STORAGE_PATH).resolve()
        return VAR_DIR / "vr_storage"
    
    @property
    def UPLOAD_DIR(self) -> Path:
        """Directory for uploaded audio files."""
        return self.VR_STORAGE_DIR / "uploads"
    
    @property
    def PROCESSED_DIR(self) -> Path:
        """Directory for processed audio files."""
        return self.VR_STORAGE_DIR / "processed"
    
    @property
    def MODELS_DIR(self) -> Path:
        return VAR_DIR / "models"
    
    @property
    def FFMPEG_MANAGED_DIR_PATH(self) -> Path:
        if self.FFMPEG_MANAGED_DIR:
            return Path(self.FFMPEG_MANAGED_DIR)
        return VAR_DIR / "ffmpeg"
    
    class Config:
        env_file = ".env"
        case_sensitive = True

@lru_cache(maxsize=1)
def get_settings() -> Settings:
    """Get cached settings instance."""
    return Settings()

settings = get_settings()

# Create necessary directories
settings.VR_STORAGE_DIR.mkdir(exist_ok=True)
settings.UPLOAD_DIR.mkdir(exist_ok=True)
settings.PROCESSED_DIR.mkdir(exist_ok=True)
settings.MODELS_DIR.mkdir(exist_ok=True)
settings.FFMPEG_MANAGED_DIR_PATH.mkdir(exist_ok=True)

