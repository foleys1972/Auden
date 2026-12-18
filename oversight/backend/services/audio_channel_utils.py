from __future__ import annotations

from pathlib import Path

from backend.services.ffmpeg_manager import FFmpegManager


def get_audio_channels(ffmpeg_manager: FFmpegManager, audio_path: Path) -> int:
    ffprobe = ffmpeg_manager.ffprobe_path
    if not ffprobe:
        return 1

    import subprocess

    cmd = [
        str(ffprobe),
        "-v",
        "error",
        "-select_streams",
        "a:0",
        "-show_entries",
        "stream=channels",
        "-of",
        "default=noprint_wrappers=1:nokey=1",
        str(audio_path),
    ]
    completed = subprocess.run(cmd, capture_output=True, text=True)
    if completed.returncode != 0:
        return 1

    raw = (completed.stdout or "").strip()
    try:
        channels = int(raw)
    except ValueError:
        return 1

    return channels if channels > 0 else 1


def split_stereo_to_mono(
    ffmpeg_manager: FFmpegManager,
    audio_path: Path,
    *,
    output_dir: Path,
) -> tuple[Path, Path]:
    ffmpeg = ffmpeg_manager.ffmpeg_path
    if not ffmpeg:
        raise FileNotFoundError("FFmpeg is required to split stereo audio")

    import subprocess

    output_dir.mkdir(parents=True, exist_ok=True)
    left_path = (output_dir / f"{audio_path.stem}.ch0.wav").resolve()
    right_path = (output_dir / f"{audio_path.stem}.ch1.wav").resolve()

    cmd = [
        str(ffmpeg),
        "-y",
        "-i",
        str(audio_path),
        "-map_channel",
        "0.0.0",
        str(left_path),
        "-map_channel",
        "0.0.1",
        str(right_path),
    ]

    completed = subprocess.run(cmd, capture_output=True, text=True)
    if completed.returncode != 0:
        stderr = (completed.stderr or "").strip()
        raise RuntimeError(f"Failed to split stereo audio: {stderr}")

    if not left_path.exists() or not right_path.exists():
        raise FileNotFoundError("Stereo split did not produce expected mono files")

    return left_path, right_path
