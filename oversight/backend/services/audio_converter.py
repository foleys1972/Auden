from __future__ import annotations

import gc
import os
import stat
import shutil
import subprocess
import tempfile
import time
from pathlib import Path
from typing import Optional

from backend.services.ffmpeg_manager import FFmpegManager


class AudioConversionError(RuntimeError):
    """Raised when FFmpeg fails to convert an audio file."""


class AudioConverter:
    """Utility for normalising audio files to WAV using FFmpeg."""

    SUPPORTED_EXTENSIONS = {".wav", ".mp3", ".ogg", ".flac", ".aac", ".m4a", ".nmf", ".g729"}

    def __init__(self, manager: FFmpegManager) -> None:
        self.manager = manager

    def ensure_wav(
        self,
        source_path: Path,
        destination_dir: Path,
        *,
        sample_rate: int = 16_000,
        channels: int = 1,
        bit_depth: Optional[int] = None,
    ) -> Path:
        """
        Convert the supplied audio file to a PCM WAV file.

        If the source is already a WAV file with the desired layout, it is copied
        into the destination directory. Returns the path to the resulting WAV file.
        """

        if not source_path.exists():
            raise FileNotFoundError(source_path)

        destination_dir.mkdir(parents=True, exist_ok=True)
        output_path = destination_dir / f"{source_path.stem}.wav"

        # A WAV already in the destination is the output. Return before the cleanup
        # below, which would otherwise delete the source file itself.
        if source_path.suffix.lower() == ".wav" and source_path.resolve() == output_path.resolve():
            return source_path

        # If output file exists and is locked, try to unlock/delete it
        if output_path.exists():
            try:
                # Try to remove read-only attribute if it exists
                os.chmod(output_path, stat.S_IREAD | stat.S_IWRITE | stat.S_IRGRP | stat.S_IROTH)
                # Delete the existing file to overwrite it
                output_path.unlink()
            except (PermissionError, OSError) as e:
                print(f"[AUDIO_CONVERTER] Warning: Could not remove existing file {output_path.name}: {e}")
                # Force garbage collection and wait a bit
                gc.collect()
                time.sleep(0.5)
                try:
                    output_path.unlink()
                except Exception:
                    # If still can't delete, try to use a different filename
                    import uuid
                    output_path = destination_dir / f"{source_path.stem}_{uuid.uuid4().hex[:8]}.wav"
                    print(f"[AUDIO_CONVERTER] Using alternative filename: {output_path.name}")

        if source_path.suffix.lower() == ".wav":
            if source_path == output_path:
                return output_path
            
            # Verify source file still exists before copying
            if not source_path.exists():
                raise FileNotFoundError(f"Source file no longer exists: {source_path}")
            
            # Ensure destination directory exists
            destination_dir.mkdir(parents=True, exist_ok=True)
            
            # Retry logic for copying WAV files (may be locked)
            max_retries = 5
            retry_delay = 0.5  # seconds
            
            for attempt in range(max_retries):
                try:
                    # Verify source file exists on each retry
                    if not source_path.exists():
                        raise FileNotFoundError(f"Source file no longer exists: {source_path}")
                    
                    # Force garbage collection to release any file handles
                    gc.collect()
                    # Small delay to allow Windows to release file locks
                    if attempt > 0:
                        time.sleep(retry_delay * (attempt + 1))  # Exponential backoff
                    
                    # Ensure output path doesn't exist or is writable
                    if output_path.exists():
                        try:
                            os.chmod(output_path, stat.S_IREAD | stat.S_IWRITE | stat.S_IRGRP | stat.S_IROTH)
                            output_path.unlink()
                        except (PermissionError, OSError) as unlock_error:
                            print(f"[AUDIO_CONVERTER] Warning: Could not remove existing output file: {unlock_error}")
                    
                    shutil.copy2(source_path, output_path)
                    
                    # Verify the copy was successful
                    if not output_path.exists():
                        raise FileNotFoundError(f"Copy operation completed but output file not found: {output_path}")
                    
                    return output_path
                except FileNotFoundError as e:
                    # Source file doesn't exist - don't retry
                    print(f"[AUDIO_CONVERTER] Source file not found: {e}")
                    raise
                except (PermissionError, OSError) as e:
                    if attempt < max_retries - 1:
                        print(f"[AUDIO_CONVERTER] File locked during copy, retrying in {retry_delay * (attempt + 2)}s (attempt {attempt + 1}/{max_retries})...")
                    else:
                        print(f"[AUDIO_CONVERTER] Failed to copy file after {max_retries} attempts: {e}")
                        raise

        command = self.manager.ffmpeg_command(
            "-y",
            # Inputs are always local files. Without this, a playlist-style upload
            # could make ffmpeg fetch other URLs while probing it.
            "-protocol_whitelist",
            "file",
            "-i",
            str(source_path),
            "-ar",
            str(sample_rate),
            "-ac",
            str(channels),
        )

        if bit_depth is not None:
            command.extend(["-sample_fmt", f"s{bit_depth}"])

        command.append(str(output_path))

        # Retry logic for FFmpeg conversion (output file may be locked)
        max_retries = 3
        retry_delay = 1.0  # seconds
        
        for attempt in range(max_retries):
            try:
                # Ensure output file doesn't exist or is writable before FFmpeg conversion
                if output_path.exists() and attempt == 0:
                    try:
                        os.chmod(output_path, stat.S_IREAD | stat.S_IWRITE | stat.S_IRGRP | stat.S_IROTH)
                        output_path.unlink()
                    except (PermissionError, OSError):
                        print(f"[AUDIO_CONVERTER] Output file exists and is locked, will retry...")
                        if attempt < max_retries - 1:
                            gc.collect()
                            time.sleep(retry_delay)
                            continue
                        else:
                            # If can't delete, use alternative filename
                            import uuid
                            output_path = destination_dir / f"{source_path.stem}_{uuid.uuid4().hex[:8]}.wav"
                            command[-1] = str(output_path)  # Update command with new path
                            print(f"[AUDIO_CONVERTER] Using alternative filename for conversion: {output_path.name}")
                
                completed = subprocess.run(
                    command,
                    stdout=subprocess.PIPE,
                    stderr=subprocess.PIPE,
                    check=True,
                    text=True,
                )
                # Some Windows + FFmpeg edge cases can report success but not produce the file.
                # Verify output exists (and is non-empty) before returning.
                for _i in range(5):
                    if output_path.exists() and output_path.stat().st_size > 0:
                        return output_path
                    time.sleep(0.2)

                # Retry with a short temp output path and then copy into the destination.
                tmp_dir = Path(tempfile.mkdtemp(prefix="audio-conv-"))
                try:
                    tmp_out = tmp_dir / "out.wav"
                    tmp_cmd = list(command)
                    tmp_cmd[-1] = str(tmp_out)
                    subprocess.run(
                        tmp_cmd,
                        stdout=subprocess.PIPE,
                        stderr=subprocess.PIPE,
                        check=True,
                        text=True,
                    )
                    if not tmp_out.exists() or tmp_out.stat().st_size <= 0:
                        raise AudioConversionError(f"FFmpeg reported success but WAV was not created: {tmp_out}")

                    # Copy into the requested output path.
                    destination_dir.mkdir(parents=True, exist_ok=True)
                    shutil.copy2(tmp_out, output_path)
                    if not output_path.exists() or output_path.stat().st_size <= 0:
                        raise AudioConversionError(f"WAV copy completed but output file not found: {output_path}")
                    return output_path
                finally:
                    try:
                        shutil.rmtree(tmp_dir, ignore_errors=True)
                    except Exception:
                        pass
            except subprocess.CalledProcessError as exc:
                error_msg = exc.stderr or exc.stdout or "FFmpeg conversion failed"
                # Check if it's a permission error
                if "Permission denied" in error_msg or "[Errno 13]" in error_msg:
                    if attempt < max_retries - 1:
                        print(f"[AUDIO_CONVERTER] Permission denied during conversion, retrying in {retry_delay}s...")
                        gc.collect()
                        time.sleep(retry_delay)
                        # Try using alternative filename
                        import uuid
                        output_path = destination_dir / f"{source_path.stem}_{uuid.uuid4().hex[:8]}.wav"
                        command[-1] = str(output_path)  # Update command with new path
                        print(f"[AUDIO_CONVERTER] Using alternative filename: {output_path.name}")
                    else:
                        raise AudioConversionError(f"FFmpeg conversion failed after {max_retries} attempts: {error_msg}") from exc
                else:
                    raise AudioConversionError(error_msg) from exc

        return output_path

    def convert_bytes(
        self,
        data: bytes,
        *,
        suffix: str,
        sample_rate: int = 16_000,
        channels: int = 1,
    ) -> Path:
        """Convert in-memory audio data to a WAV file in a temporary directory."""

        if not suffix.startswith('.'):
            suffix = f'.{suffix}'

        with tempfile.NamedTemporaryFile(suffix=suffix, delete=False) as temporary:
            temporary.write(data)
            temp_path = Path(temporary.name)

        output_dir = Path(tempfile.mkdtemp(prefix="audio-conversion-"))
        try:
            wav_path = self.ensure_wav(temp_path, output_dir, sample_rate=sample_rate, channels=channels)
        finally:
            temp_path.unlink(missing_ok=True)

        return wav_path

