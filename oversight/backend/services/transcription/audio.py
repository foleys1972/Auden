"""Audio for the transcription engines: Capture's WAV sides as 16 kHz mono, without ffmpeg.

Capture sends each side as 16-bit PCM WAV at the call's rate (8 kHz for G.711, 16 kHz for G.722). Whisper-family
engines want 16 kHz mono floats; whisper.cpp wants a 16 kHz 16-bit WAV file.
"""
from __future__ import annotations

import wave
from math import gcd
from pathlib import Path

import numpy as np

RATE = 16000


def load_16k(path: str | Path) -> np.ndarray:
    """The file as float32 samples in [-1, 1], mono, 16 kHz."""
    with wave.open(str(path), "rb") as w:
        channels, width, rate, frames = w.getnchannels(), w.getsampwidth(), w.getframerate(), w.getnframes()
        raw = w.readframes(frames)
    if width != 2:
        raise ValueError(f"{Path(path).name}: only 16-bit PCM WAV is supported (got {width * 8}-bit)")
    audio = np.frombuffer(raw, dtype="<i2").astype(np.float32) / 32768.0
    if channels > 1:
        audio = audio.reshape(-1, channels).mean(axis=1)
    if rate != RATE and audio.size:
        try:
            from scipy.signal import resample_poly
            g = gcd(RATE, rate)
            audio = resample_poly(audio, RATE // g, rate // g).astype(np.float32)
        except ImportError:
            n = int(round(audio.size * RATE / rate))
            audio = np.interp(np.linspace(0, audio.size - 1, n), np.arange(audio.size), audio).astype(np.float32)
    return np.ascontiguousarray(audio)


def duration_s(path: str | Path) -> float:
    with wave.open(str(path), "rb") as w:
        return w.getnframes() / float(w.getframerate() or 1)


def write_16k(path: str | Path, audio: np.ndarray) -> None:
    """A 16 kHz mono 16-bit WAV (for whisper.cpp)."""
    pcm = (np.clip(audio, -1.0, 1.0) * 32767.0).astype("<i2")
    with wave.open(str(path), "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(RATE)
        w.writeframes(pcm.tobytes())
