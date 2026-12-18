from __future__ import annotations

import platform
import shutil
import stat
import subprocess
import sys
import tarfile
import tempfile
import zipfile
from pathlib import Path
from typing import Iterable, Optional
from urllib.request import urlopen
import os

from backend.config import VAR_DIR, get_settings


class FFmpegManager:
    """Handle FFmpeg/FFprobe resolution and optional managed downloads."""

    def __init__(
        self,
        ffmpeg_path: Optional[Path] = None,
        ffprobe_path: Optional[Path] = None,
        managed_dir: Optional[Path] = None,
        allow_missing: bool = True,
    ) -> None:
        self._explicit_ffmpeg = ffmpeg_path
        self._explicit_ffprobe = ffprobe_path
        
        # Determine base directory for managed_dir - handle PyInstaller executable
        if managed_dir:
            self._managed_dir = Path(managed_dir)
        else:
            settings = get_settings()
            self._managed_dir = settings.FFMPEG_MANAGED_DIR_PATH

        # Ensure managed directory exists (within the writable data root when possible)
        try:
            self._managed_dir.mkdir(parents=True, exist_ok=True)
        except OSError:
            pass
        
        self._allow_missing = allow_missing
        self._ffmpeg_path: Optional[Path] = None
        self._ffprobe_path: Optional[Path] = None

        # Try to resolve binaries, but don't fail if allow_missing is True
        try:
            resolved_ffmpeg = self._resolve_binary("ffmpeg", ffmpeg_path)
            resolved_ffprobe = self._resolve_binary("ffprobe", ffprobe_path)
            self._ffmpeg_path = resolved_ffmpeg
            self._ffprobe_path = resolved_ffprobe
            self._inject_into_path(resolved_ffmpeg, resolved_ffprobe)
        except FileNotFoundError as e:
            if allow_missing:
                # Store paths as None - will be resolved lazily when needed
                self._ffmpeg_path = None
                self._ffprobe_path = None
                import logging
                logger = logging.getLogger(__name__)
                logger.warning(f"FFmpeg not found during initialization: {e}. Will attempt to download on first use.")
            else:
                raise

    @property
    def managed_dir(self) -> Path:
        self._managed_dir.mkdir(parents=True, exist_ok=True)
        return self._managed_dir

    def _ensure_ffmpeg_available(self) -> None:
        """Ensure FFmpeg is available, download if needed."""
        if self._ffmpeg_path and self._ffprobe_path:
            return  # Already resolved
        
        # Try to download managed binaries
        if not self.has_managed_binaries():
            try:
                self.install_managed_binaries()
            except Exception as e:
                import logging
                logger = logging.getLogger(__name__)
                logger.warning(f"Failed to download FFmpeg: {e}")
        
        # Try to resolve again
        if not self._ffmpeg_path:
            try:
                self._ffmpeg_path = self._resolve_binary("ffmpeg", self._explicit_ffmpeg)
            except FileNotFoundError:
                self._ffmpeg_path = None
        if not self._ffprobe_path:
            try:
                self._ffprobe_path = self._resolve_binary("ffprobe", self._explicit_ffprobe)
            except FileNotFoundError:
                self._ffprobe_path = None
        
        if self._ffmpeg_path and self._ffprobe_path:
            self._inject_into_path(self._ffmpeg_path, self._ffprobe_path)

    @property
    def ffmpeg_path(self) -> Optional[Path]:
        """Get FFmpeg path, downloading if necessary."""
        if self._ffmpeg_path is None:
            self._ensure_ffmpeg_available()
        return self._ffmpeg_path

    @ffmpeg_path.setter
    def ffmpeg_path(self, value: Optional[Path]) -> None:
        self._ffmpeg_path = value

    @property
    def ffprobe_path(self) -> Optional[Path]:
        """Get FFprobe path, downloading if necessary."""
        if self._ffprobe_path is None:
            self._ensure_ffmpeg_available()
        return self._ffprobe_path

    @ffprobe_path.setter
    def ffprobe_path(self, value: Optional[Path]) -> None:
        self._ffprobe_path = value

    def _resolve_binary(self, name: str, explicit_path: Optional[Path]) -> Path:
        if explicit_path:
            candidate = Path(explicit_path)
            if candidate.exists():
                return candidate
            raise FileNotFoundError(f"{name} not found at {candidate}")

        managed_candidate = self.managed_dir / (f"{name}.exe" if platform.system() == "Windows" else name)
        if managed_candidate.exists():
            return managed_candidate

        system_candidate = shutil.which(name)
        if system_candidate:
            return Path(system_candidate)

        raise FileNotFoundError(
            f"{name} binary could not be resolved. Configure explicit path or download a managed copy."
        )

    def refresh(self, ffmpeg_path: Optional[Path] = None, ffprobe_path: Optional[Path] = None) -> None:
        if ffmpeg_path is not None:
            self._explicit_ffmpeg = ffmpeg_path
        if ffprobe_path is not None:
            self._explicit_ffprobe = ffprobe_path

        self.ffmpeg_path = self._resolve_binary("ffmpeg", self._explicit_ffmpeg)
        self.ffprobe_path = self._resolve_binary("ffprobe", self._explicit_ffprobe)
        self._inject_into_path(self.ffmpeg_path, self.ffprobe_path)

    def get_version(self, binary: str = "ffmpeg") -> Optional[str]:
        try:
            path = self.ffmpeg_path if binary == "ffmpeg" else self.ffprobe_path
            completed = subprocess.run(
                [str(path), "-version"], capture_output=True, text=True, check=True
            )
        except (FileNotFoundError, subprocess.CalledProcessError):
            return None
        return completed.stdout.splitlines()[0] if completed.stdout else None

    # -------------------------- Managed download helpers --------------------------

    def has_managed_binaries(self) -> bool:
        return all(path.exists() for path in self._managed_binary_paths())

    def _managed_binary_paths(self) -> Iterable[Path]:
        suffix = ".exe" if platform.system() == "Windows" else ""
        yield self.managed_dir / f"ffmpeg{suffix}"
        yield self.managed_dir / f"ffprobe{suffix}"

    def install_managed_binaries(self, overwrite: bool = False) -> None:
        if self.has_managed_binaries() and not overwrite:
            return

        archive_path = self._download_static_build()
        try:
            extracted_root = self._extract_archive(archive_path)
            self._promote_binaries(extracted_root)
        finally:
            if archive_path.exists():
                archive_path.unlink()

        self.refresh(self._explicit_ffmpeg, self._explicit_ffprobe)

    def _download_static_build(self) -> Path:
        system = platform.system()
        arch = platform.machine().lower()

        if system == "Windows":
            url = "https://www.gyan.dev/ffmpeg/builds/ffmpeg-release-essentials.zip"
            extension = ".zip"
        elif system == "Linux" and arch in {"x86_64", "amd64"}:
            url = "https://johnvansickle.com/ffmpeg/releases/ffmpeg-release-amd64-static.tar.xz"
            extension = ".tar.xz"
        elif system == "Darwin":
            raise RuntimeError(
                "Managed FFmpeg download is not supported on macOS; please install via Homebrew or supply explicit paths."
            )
        else:
            raise RuntimeError(f"No managed FFmpeg build available for {system} ({arch})")

        self.managed_dir.mkdir(parents=True, exist_ok=True)
        tmp_file = Path(tempfile.mkstemp(prefix="ffmpeg-download-", suffix=extension)[1])

        with urlopen(url) as response, tmp_file.open("wb") as handle:
            shutil.copyfileobj(response, handle)

        return tmp_file

    def _extract_archive(self, archive_path: Path) -> Path:
        extraction_root = Path(tempfile.mkdtemp(prefix="ffmpeg-extract-"))

        if archive_path.suffix == ".zip":
            with zipfile.ZipFile(archive_path) as archive:
                archive.extractall(extraction_root)
        elif archive_path.suffixes[-2:] == [".tar", ".xz"]:
            with tarfile.open(archive_path, mode="r:xz") as archive:
                archive.extractall(extraction_root)
        else:
            raise RuntimeError(f"Unsupported archive format: {archive_path.suffix}")

        return extraction_root

    def _promote_binaries(self, extraction_root: Path) -> None:
        names = ["ffmpeg.exe", "ffprobe.exe"] if platform.system() == "Windows" else ["ffmpeg", "ffprobe"]

        for name in names:
            candidates = list(extraction_root.rglob(name))
            if not candidates:
                raise RuntimeError(f"Could not locate {name} in extracted FFmpeg archive")

            target = self.managed_dir / name
            target.parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(candidates[0], target)
            target.chmod(target.stat().st_mode | stat.S_IEXEC)

        shutil.rmtree(extraction_root, ignore_errors=True)

    # -------------------------- Convenience command builders --------------------------

    def ffmpeg_command(self, *args: str) -> list[str]:
        """Get FFmpeg command, ensuring FFmpeg is available."""
        if not self.ffmpeg_path:
            self._ensure_ffmpeg_available()
        if not self.ffmpeg_path:
            raise FileNotFoundError("FFmpeg is not available and could not be downloaded. Please install FFmpeg manually.")
        return [str(self.ffmpeg_path), *args]

    def ffprobe_command(self, *args: str) -> list[str]:
        """Get FFprobe command, ensuring FFprobe is available."""
        if not self.ffprobe_path:
            self._ensure_ffmpeg_available()
        if not self.ffprobe_path:
            raise FileNotFoundError("FFprobe is not available and could not be downloaded. Please install FFmpeg manually.")
        return [str(self.ffprobe_path), *args]

    def _inject_into_path(self, *binaries: Path) -> None:
        current = os.environ.get("PATH", "")
        parts = current.split(os.pathsep) if current else []
        updated = False
        for binary in binaries:
            directory = str(binary.parent.resolve())
            if directory and directory not in parts:
                parts.insert(0, directory)
                updated = True
        if updated:
            os.environ["PATH"] = os.pathsep.join(parts)

