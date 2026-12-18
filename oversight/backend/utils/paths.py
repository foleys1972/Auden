"""Utility functions for path resolution that work with both development and PyInstaller executable."""

from __future__ import annotations

import sys
from pathlib import Path

from backend.config import BASE_DIR, DATA_DIR, LOG_DIR, VAR_DIR, get_settings


def get_data_dir() -> Path:
    """Return the root directory for persistent application data."""
    return DATA_DIR


def get_base_dir() -> Path:
    """Backward-compatible alias for the persistent data directory."""
    return get_data_dir()


def resolve_path(stored_path: str | Path) -> Path:
    """
    Resolve a stored path (which may be absolute or relative) to an actual file path.
    
    This function handles paths that may be stored as relative paths in the database
    but need to be resolved to absolute paths for file operations, especially in
    PyInstaller executable contexts where the working directory may differ.
    
    Args:
        stored_path: Path stored in database (may be absolute or relative)
        
    Returns:
        Resolved Path object pointing to the actual file location
        
    Raises:
        FileNotFoundError: If the path cannot be resolved to an existing file
    """
    base_dir = get_base_dir()
    var_dir = VAR_DIR
    
    # Normalize the stored path - handle both forward and backslashes
    if isinstance(stored_path, str):
        # Normalize path separators - Windows uses backslashes, but we need to handle both
        # First, normalize to use the correct separator for the platform
        stored_path_str = stored_path
        # On Windows, replace forward slashes with backslashes for consistency
        if sys.platform == 'win32':
            stored_path_str = stored_path_str.replace('/', '\\')
        path = Path(stored_path_str)
    else:
        path = Path(stored_path)
    
    # Debug logging (can be removed in production if desired)
    import logging
    logger = logging.getLogger(__name__)
    logger.debug(f"[PATH_RESOLVE] Resolving: {stored_path}")
    logger.debug(f"[PATH_RESOLVE] Base directory: {base_dir}")
    logger.debug(f"[PATH_RESOLVE] VAR_DIR: {var_dir}")
    logger.debug(f"[PATH_RESOLVE] Path is absolute: {path.is_absolute()}")
    
    # If it's already an absolute path and exists, use it
    if path.is_absolute() and path.exists():
        logger.debug(f"[PATH_RESOLVE] Found absolute path: {path}")
        return path.resolve()
    
    # Get VR storage directory from settings
    settings = get_settings()
    vr_storage_dir = settings.VR_STORAGE_DIR
    
    # If relative, resolve relative to VR storage directory first
    if not path.is_absolute():
        # Most common case: path like "uploads\file.wav" - resolve relative to VR storage
        resolved = (vr_storage_dir / path).resolve()
        if resolved.exists():
            logger.debug(f"[PATH_RESOLVE] Found relative path in VR storage: {resolved}")
            return resolved
        
        # Try with "uploads" or "processed" prefix if path is just a filename
        if path.parts and len(path.parts) == 1:
            # Just a filename, try in uploads and processed directories
            for subdir in ["uploads", "processed"]:
                candidate = (vr_storage_dir / subdir / path).resolve()
                if candidate.exists():
                    logger.debug(f"[PATH_RESOLVE] Found in {subdir}: {candidate}")
                    return candidate
        
        # Try resolving relative to VAR_DIR (for backwards compatibility)
        resolved_var = (var_dir / path).resolve()
        if resolved_var.exists():
            logger.debug(f"[PATH_RESOLVE] Found via VAR_DIR (legacy): {resolved_var}")
            return resolved_var
        
        # Try legacy BASE_DIR (for backwards compatibility)
        legacy_resolved = (BASE_DIR / path).resolve()
        if legacy_resolved.exists():
            logger.debug(f"[PATH_RESOLVE] Found legacy relative path: {legacy_resolved}")
            return legacy_resolved
    
    # If absolute path doesn't exist, try to extract relative part
    if path.is_absolute():
        path_str = str(path).replace('\\', '/')  # Normalize to forward slashes for searching
        # Look for "var" in the path - this is our standard directory structure
        if "var" in path_str.lower():
            var_index = path_str.lower().find("var")
            relative_part = path_str[var_index:]
            # Normalize separators for current platform
            if sys.platform == 'win32':
                relative_part = relative_part.replace('/', '\\')
            candidate = (base_dir / relative_part).resolve()
            if candidate.exists():
                logger.debug(f"[PATH_RESOLVE] Found via var extraction: {candidate}")
                return candidate
            else:
                logger.debug(f"[PATH_RESOLVE] Var extraction failed: {candidate}")
        
        # Try just the filename in VR storage directories
        filename = path.name
        logger.debug(f"[PATH_RESOLVE] Searching for filename: {filename}")
        for search_dir in ["uploads", "processed", ""]:
            search_path = (vr_storage_dir / search_dir) if search_dir else vr_storage_dir
            if search_path.exists():
                # Search recursively for the file
                try:
                    for found_file in search_path.rglob(filename):
                        if found_file.is_file():
                            logger.debug(f"[PATH_RESOLVE] Found via VR storage search: {found_file}")
                            return found_file.resolve()
                except Exception as e:
                    logger.debug(f"[PATH_RESOLVE] Error during VR storage search: {e}")
        
        # Try legacy VAR_DIR directories (for backwards compatibility)
        for search_dir in ["uploads", "processed", "converted_audio", ""]:
            search_path = (var_dir / search_dir) if search_dir else var_dir
            if search_path.exists():
                # Search recursively for the file
                try:
                    for found_file in search_path.rglob(filename):
                        if found_file.is_file():
                            logger.debug(f"[PATH_RESOLVE] Found via legacy VAR_DIR search: {found_file}")
                            return found_file.resolve()
                except Exception as e:
                    logger.debug(f"[PATH_RESOLVE] Error during legacy VAR_DIR search: {e}")

        legacy_var_dir = BASE_DIR / "var"
        if legacy_var_dir.exists():
            for search_dir in ["uploads", "processed", "converted_audio", ""]:
                search_path = legacy_var_dir / search_dir
                if search_path.exists():
                    try:
                        for found_file in search_path.rglob(filename):
                            if found_file.is_file():
                                logger.debug(f"[PATH_RESOLVE] Found via legacy BASE_DIR search: {found_file}")
                                return found_file.resolve()
                    except Exception as e:
                        logger.debug(f"[PATH_RESOLVE] Error during legacy BASE_DIR search: {e}")
    
    # If we get here, the path couldn't be resolved - raise a helpful error
    error_msg = (
        f"Could not resolve path: {stored_path}\n"
        f"Base directory: {base_dir}\n"
        f"VAR directory: {var_dir}\n"
        f"Path exists in base_dir: {(base_dir / path).exists() if not path.is_absolute() else False}\n"
        f"Path exists in VAR_DIR: {(var_dir / path).exists() if not path.is_absolute() else False}"
    )
    logger.error(f"[PATH_RESOLVE] {error_msg}")
    raise FileNotFoundError(f"Path not found: {stored_path}. Checked base_dir={base_dir}, var_dir={var_dir}")


def get_uploads_dir() -> Path:
    """Get the uploads directory path from VR storage."""
    settings = get_settings()
    return settings.UPLOAD_DIR


def get_processed_dir() -> Path:
    """Get the processed files directory path from VR storage."""
    settings = get_settings()
    return settings.PROCESSED_DIR


def get_converted_audio_dir() -> Path:
    """Directory used for transient converted audio files."""
    return VAR_DIR / "converted_audio"


def get_logs_dir() -> Path:
    """Directory for application log files."""
    return LOG_DIR


def get_custom_vocabulary_path() -> Path:
    """Path to the custom vocabulary file."""
    return VAR_DIR / "custom_vocabulary.json"


def get_storage_uri(file_path: Path) -> str:
    """
    Convert a file path to a storage URI (relative to VR storage directory).
    
    This ensures paths stored in the database are relative to the VR storage location.
    """
    settings = get_settings()
    vr_storage_dir = settings.VR_STORAGE_DIR
    
    try:
        # Try to make it relative to VR storage directory
        relative_path = file_path.resolve().relative_to(vr_storage_dir.resolve())
        return str(relative_path)
    except ValueError:
        # Path is not under VR storage directory, store as absolute
        return str(file_path.resolve())


def get_cases_dir() -> Path:
    """Get the cases directory path where case files are stored."""
    settings = get_settings()
    cases_dir = getattr(settings, "cases_parent_dir", None) or (VAR_DIR / "cases")
    if not isinstance(cases_dir, Path):
        cases_dir = Path(cases_dir)
    try:
        cases_dir.mkdir(parents=True, exist_ok=True)
    except OSError:
        pass
    return cases_dir


def get_case_dir(case_number: str) -> Path:
    """Get the directory path for a specific case."""
    # Sanitize case number for filesystem (remove invalid characters)
    import re
    parent_dir = get_cases_dir()
    safe_case_number = re.sub(r'[<>:"/\\|?*]', '_', case_number)
    case_dir = parent_dir / safe_case_number
    try:
        case_dir.mkdir(parents=True, exist_ok=True)
    except OSError:
        pass
    return case_dir
