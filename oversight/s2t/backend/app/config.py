from __future__ import annotations

import json
import os
from functools import lru_cache
from pathlib import Path
from typing import Any, Dict, Optional


# Determine base directory - handle PyInstaller executable
import sys
if getattr(sys, 'frozen', False):
    # Running as compiled executable - use executable directory
    BASE_DIR = Path(sys.executable).parent
else:
    # Running as script - use project root
    BASE_DIR = Path(__file__).resolve().parents[1]


VALID_LOG_LEVELS = {"CRITICAL", "ERROR", "WARNING", "INFO", "DEBUG"}
DEFAULT_LOG_LEVEL = os.getenv("S2T_LOG_LEVEL", "INFO").upper()


def _normalise_log_level(value: Optional[str]) -> str:
    if not value:
        return DEFAULT_LOG_LEVEL
    upper = value.upper()
    return upper if upper in VALID_LOG_LEVELS else DEFAULT_LOG_LEVEL


def _default_data_dir() -> Path:
    """Determine the default writable data directory for the application."""
    env_override = os.getenv("S2T_DATA_DIR") or os.getenv("SENTINEL_DATA_DIR")
    if env_override:
        return Path(env_override).expanduser()

    if sys.platform == "win32":
        program_data = os.getenv("PROGRAMDATA")
        if program_data:
            return (Path(program_data) / "Sentinel").expanduser()
    else:
        # Use XDG style if available, otherwise fall back to BASE_DIR
        xdg_data_home = os.getenv("XDG_DATA_HOME")
        if xdg_data_home:
            return (Path(xdg_data_home) / "sentinel").expanduser()

    return BASE_DIR


DATA_DIR = _default_data_dir().resolve()
VAR_DIR = (DATA_DIR / "var").resolve()
LOG_DIR = (DATA_DIR / "logs").resolve()

for directory in (DATA_DIR, VAR_DIR, LOG_DIR):
    try:
        directory.mkdir(parents=True, exist_ok=True)
    except OSError:
        # Directory may be read-only; downstream code will surface a clearer error if needed
        pass


def _resolve_settings_path() -> Path:
    override = os.getenv("APP_SETTINGS_FILE")
    if override:
        return Path(override).expanduser()
    return VAR_DIR / "app_settings.json"


SETTINGS_FILE = _resolve_settings_path()


class Settings:
    """Application settings with lightweight persistence."""

    def __init__(
        self,
        ffmpeg_path: Optional[Path] = None,
        ffprobe_path: Optional[Path] = None,
        ffmpeg_managed_dir: Optional[Path] = None,
        database_url: Optional[str] = None,
        cleanup_source_files: bool = True,
        cleanup_wav_files: bool = False,
        upload_retention_hours: int = 0,  # 0 = disabled (use manual Clear button)
        log_level: Optional[str] = None,
        cases_parent_dir: Optional[Path] = None,
    ) -> None:
        self.ffmpeg_path = ffmpeg_path
        self.ffprobe_path = ffprobe_path
        self.ffmpeg_managed_dir = ffmpeg_managed_dir or (VAR_DIR / "ffmpeg")
        self.database_url = database_url
        self.cleanup_source_files = cleanup_source_files
        self.cleanup_wav_files = cleanup_wav_files
        self.upload_retention_hours = upload_retention_hours
        self.log_level = _normalise_log_level(log_level)
        if cases_parent_dir:
            resolved_cases_dir = Path(cases_parent_dir).expanduser()
        else:
            resolved_cases_dir = VAR_DIR / "cases"
        try:
            resolved_cases_dir.mkdir(parents=True, exist_ok=True)
            resolved_cases_dir = resolved_cases_dir.resolve()
        except OSError:
            pass
        self.cases_parent_dir = resolved_cases_dir

    def to_serialisable_dict(self) -> Dict[str, Any]:
        return {
            "ffmpeg_path": str(self.ffmpeg_path) if self.ffmpeg_path else None,
            "ffprobe_path": str(self.ffprobe_path) if self.ffprobe_path else None,
            "ffmpeg_managed_dir": str(self.ffmpeg_managed_dir)
            if self.ffmpeg_managed_dir
            else None,
            "database_url": self.database_url,
            "cleanup_source_files": self.cleanup_source_files,
            "cleanup_wav_files": self.cleanup_wav_files,
            "upload_retention_hours": self.upload_retention_hours,
            "log_level": self.log_level,
            "cases_parent_dir": str(self.cases_parent_dir) if self.cases_parent_dir else None,
        }


def _deserialize_path(value: Optional[str]) -> Optional[Path]:
    if value is None:
        return None
    return Path(value)


PATH_FIELDS = {"ffmpeg_path", "ffprobe_path", "ffmpeg_managed_dir", "cases_parent_dir"}


def _load_from_file() -> Dict[str, Any]:
    if not SETTINGS_FILE.exists():
        return {}

    try:
        with SETTINGS_FILE.open("r", encoding="utf-8") as handle:
            data = json.load(handle)
    except json.JSONDecodeError:
        return {}

    resolved: Dict[str, Any] = {}
    for key, value in data.items():
        if key in PATH_FIELDS:
            resolved[key] = _deserialize_path(value)
        else:
            resolved[key] = value
    return resolved


def _load_from_env() -> Dict[str, Any]:
    env_mapping: Dict[str, str] = {
        "ffmpeg_path": "FFMPEG_PATH",
        "ffprobe_path": "FFPROBE_PATH",
        "ffmpeg_managed_dir": "FFMPEG_MANAGED_DIR",
        "database_url": "DATABASE_URL",
        "log_level": "S2T_LOG_LEVEL",
        "cases_parent_dir": "CASES_PARENT_DIR",
    }

    resolved: Dict[str, Any] = {}
    for attr, env_name in env_mapping.items():
        value = os.getenv(env_name)
        if value:
            if attr in PATH_FIELDS:
                resolved[attr] = Path(value)
            else:
                resolved[attr] = value
    return resolved


def load_settings() -> Settings:
    data: Dict[str, Any] = _load_from_file()
    data.update(_load_from_env())

    return Settings(
        ffmpeg_path=data.get("ffmpeg_path"),
        ffprobe_path=data.get("ffprobe_path"),
        ffmpeg_managed_dir=data.get("ffmpeg_managed_dir"),
        database_url=data.get("database_url"),
        cleanup_source_files=data.get("cleanup_source_files", True),
        cleanup_wav_files=data.get("cleanup_wav_files", False),
        upload_retention_hours=data.get("upload_retention_hours", 0),  # 0 = disabled (use manual Clear button)
        log_level=data.get("log_level"),
        cases_parent_dir=data.get("cases_parent_dir"),
    )


def save_settings(settings: Settings) -> None:
    SETTINGS_FILE.parent.mkdir(parents=True, exist_ok=True)
    with SETTINGS_FILE.open("w", encoding="utf-8") as handle:
        json.dump(settings.to_serialisable_dict(), handle, indent=2)


@lru_cache(maxsize=1)
def get_settings() -> Settings:
    return load_settings()


def update_settings(**kwargs: Any) -> Settings:
    current = load_settings()

    if "ffmpeg_path" in kwargs:
        current.ffmpeg_path = _deserialize_path(kwargs["ffmpeg_path"])

    if "ffprobe_path" in kwargs:
        current.ffprobe_path = _deserialize_path(kwargs["ffprobe_path"])

    if "ffmpeg_managed_dir" in kwargs and kwargs["ffmpeg_managed_dir"]:
        current.ffmpeg_managed_dir = Path(kwargs["ffmpeg_managed_dir"])

    if "database_url" in kwargs:
        current.database_url = kwargs["database_url"]

    if "cleanup_source_files" in kwargs:
        current.cleanup_source_files = bool(kwargs["cleanup_source_files"])

    if "cleanup_wav_files" in kwargs:
        current.cleanup_wav_files = bool(kwargs["cleanup_wav_files"])

    if "upload_retention_hours" in kwargs:
        current.upload_retention_hours = int(kwargs["upload_retention_hours"])

    if "log_level" in kwargs:
        current.log_level = _normalise_log_level(kwargs["log_level"])

    if "cases_parent_dir" in kwargs:
        value = kwargs["cases_parent_dir"]
        if value is None or (isinstance(value, str) and not value.strip()):
            default_dir = VAR_DIR / "cases"
            try:
                default_dir.mkdir(parents=True, exist_ok=True)
                default_dir = default_dir.resolve()
            except OSError:
                pass
            current.cases_parent_dir = default_dir
        else:
            path_value = Path(value).expanduser()
            try:
                path_value.mkdir(parents=True, exist_ok=True)
                path_value = path_value.resolve()
            except OSError:
                pass
            current.cases_parent_dir = path_value

    save_settings(current)
    get_settings.cache_clear()
    return get_settings()


def reset_settings_cache() -> None:
    """Clear cached settings so the next access reloads from disk."""
    get_settings.cache_clear()
