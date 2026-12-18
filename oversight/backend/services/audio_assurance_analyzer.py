from __future__ import annotations

import math
import os
import shutil
import tempfile
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Dict, Tuple

import numpy as np
import soundfile as sf

try:
    import torch
except Exception:  # pragma: no cover
    torch = None

from backend.services.ffmpeg_manager import FFmpegManager
from backend.services.audio_converter import AudioConverter


@dataclass
class AssuranceThresholds:
    min_speech_percent: float = 5.0
    max_clipped: int = 0
    max_dc_offset_db: float = -60.0
    max_noise_floor_dbfs: float = -40.0
    min_snr_db: float = 20.0
    min_sti: float = 0.60
    max_tamper: float = 0.05


def _rms(x: np.ndarray) -> float:
    x = np.asarray(x, dtype=np.float32)
    if x.size == 0:
        return 0.0
    return float(np.sqrt(np.mean(np.square(x))))


def _dbfs_from_rms(rms: float) -> float:
    if rms <= 0:
        return -120.0
    return float(20.0 * math.log10(max(rms, 1e-12)))


def _estimate_speech_mask(x: np.ndarray, sr: int) -> np.ndarray:
    frame = int(0.02 * sr)
    hop = int(0.01 * sr)
    if frame <= 0 or hop <= 0 or x.size < frame:
        return np.zeros(x.size, dtype=bool)

    x_f = x.astype(np.float32)
    energies = []
    positions = []
    for start in range(0, x_f.size - frame + 1, hop):
        window = x_f[start : start + frame]
        energies.append(_rms(window))
        positions.append(start)

    e = np.asarray(energies, dtype=np.float32)
    if e.size == 0:
        return np.zeros(x.size, dtype=bool)

    noise_est = float(np.percentile(e, 20))
    thresh = max(noise_est * 3.0, 1e-6)
    voiced_frames = e > thresh

    mask = np.zeros(x.size, dtype=bool)
    for is_voiced, start in zip(voiced_frames, positions):
        if is_voiced:
            mask[start : start + frame] = True

    return mask


_VAD_MODEL = None
_VAD_UTILS = None


def _ensure_vad():
    global _VAD_MODEL, _VAD_UTILS
    if _VAD_MODEL is not None and _VAD_UTILS is not None:
        return _VAD_MODEL, _VAD_UTILS
    if torch is None:
        return None, None
    try:
        model, utils = torch.hub.load(
            repo_or_dir="snakers4/silero-vad",
            model="silero_vad",
            trust_repo=True,
        )
        _VAD_MODEL = model
        _VAD_UTILS = utils
        return _VAD_MODEL, _VAD_UTILS
    except Exception:
        return None, None


def _vad_speech_mask(x: np.ndarray, sr: int) -> np.ndarray:
    model, utils = _ensure_vad()
    if model is None or utils is None:
        return _estimate_speech_mask(x, sr)

    get_speech_timestamps = utils[0]

    wav = np.asarray(x, dtype=np.float32)
    if wav.size == 0:
        return np.zeros(wav.size, dtype=bool)

    if sr != 16000:
        if torch is None:
            return _estimate_speech_mask(wav, sr)
        t = torch.from_numpy(wav)
        if t.dim() == 1:
            t = t.unsqueeze(0)
        try:
            t16 = torch.nn.functional.interpolate(
                t.unsqueeze(0),
                size=int(round(wav.size * (16000.0 / float(sr)))),
                mode="linear",
                align_corners=False,
            ).squeeze(0)
            wav16 = t16.squeeze(0).detach().cpu().numpy().astype(np.float32)
            sr16 = 16000
        except Exception:
            return _estimate_speech_mask(wav, sr)
    else:
        wav16 = wav
        sr16 = sr

    if torch is None:
        return _estimate_speech_mask(wav, sr)

    wav_tensor = torch.from_numpy(wav16)
    try:
        ts = get_speech_timestamps(wav_tensor, model, sampling_rate=sr16)
    except Exception:
        return _estimate_speech_mask(wav, sr)

    mask16 = np.zeros(wav16.size, dtype=bool)
    for it in ts or []:
        try:
            s = int(it.get("start", 0))
            e = int(it.get("end", 0))
            if e > s:
                mask16[s:e] = True
        except Exception:
            continue

    if sr16 == sr and mask16.size == wav.size:
        return mask16

    idx = (np.arange(wav.size, dtype=np.float32) * (float(mask16.size) / float(max(1, wav.size)))).astype(np.int64)
    idx = np.clip(idx, 0, max(0, mask16.size - 1))
    return mask16[idx]


def _sti_proxy_from_snr(snr_db: float) -> float:
    # Map SNR to [0,1] smoothly. This is a proxy (not ITU-T P.56 / STI).
    # 0.0 at 0 dB, ~0.6 at 20 dB, saturating near 1.0.
    return float(1.0 / (1.0 + math.exp(-(snr_db - 15.0) / 5.0)))


def _tamper_proxy(x: np.ndarray, sr: int) -> float:
    # Heuristic: frame-to-frame spectral flux; high flux spikes may indicate splices.
    frame = int(0.05 * sr)
    hop = int(0.025 * sr)
    if frame <= 0 or hop <= 0 or x.size < frame:
        return 0.0

    window = np.hanning(frame).astype(np.float32)
    prev = None
    flux = []
    for start in range(0, x.size - frame + 1, hop):
        seg = x[start : start + frame].astype(np.float32) * window
        spec = np.abs(np.fft.rfft(seg))
        spec = spec / (np.sum(spec) + 1e-12)
        if prev is not None:
            diff = np.maximum(0.0, spec - prev)
            flux.append(float(np.sum(diff)))
        prev = spec

    if not flux:
        return 0.0

    f = np.asarray(flux, dtype=np.float32)
    median = float(np.median(f))
    p95 = float(np.percentile(f, 95))
    spike = max(0.0, p95 - median)

    # Normalize to a small 0..1-ish range
    return float(min(1.0, spike / 0.25))


def _analyze_mono(x: np.ndarray, sr: int) -> Dict[str, Any]:
    x = np.asarray(x, dtype=np.float32)
    if x.size == 0:
        return {
            "duration_sec": 0.0,
            "speech_present": False,
            "speech_percentage": 0.0,
            "clipped_samples": 0,
            "dc_offset_dB": -120.0,
            "active_speech_dBFS": -120.0,
            "noise_floor_dBFS": -120.0,
            "snr_dB": 0.0,
            "sti_intelligibility": 0.0,
            "tamper_score": 0.0,
        }

    duration = float(x.size / sr)

    clipped = int(np.sum(np.abs(x) >= 0.999))

    dc = float(np.mean(x))
    dc_db = -120.0
    if abs(dc) > 0:
        dc_db = float(20.0 * math.log10(max(abs(dc), 1e-12)))

    speech_mask = _vad_speech_mask(x, sr)
    speech_samples = int(np.sum(speech_mask))
    speech_percent = float(100.0 * speech_samples / max(1, x.size))
    speech_present = speech_percent > 0.0

    speech_rms = _rms(x[speech_mask]) if speech_samples > 0 else 0.0
    noise_rms = _rms(x[~speech_mask]) if speech_samples < x.size else 0.0

    speech_dbfs = _dbfs_from_rms(speech_rms)
    noise_dbfs = _dbfs_from_rms(noise_rms)

    snr_db = 0.0
    if noise_rms > 0 and speech_rms > 0:
        snr_db = float(20.0 * math.log10(max(speech_rms, 1e-12) / max(noise_rms, 1e-12)))

    sti = _sti_proxy_from_snr(snr_db)
    tamper = _tamper_proxy(x, sr)

    quality = "poor"
    if speech_percent >= 5.0 and snr_db >= 25.0 and sti >= 0.70 and noise_dbfs <= -45.0 and clipped == 0:
        quality = "good"
    elif speech_percent >= 5.0 and snr_db >= 18.0 and sti >= 0.60 and noise_dbfs <= -40.0:
        quality = "fair"

    return {
        "duration_sec": duration,
        "speech_present": bool(speech_present),
        "speech_percentage": float(round(speech_percent, 2)),
        "vad_speech_present": bool(speech_present),
        "vad_speech_percentage": float(round(speech_percent, 2)),
        "clipped_samples": clipped,
        "dc_offset_dB": float(round(dc_db, 2)),
        "active_speech_dBFS": float(round(speech_dbfs, 2)),
        "noise_floor_dBFS": float(round(noise_dbfs, 2)),
        "snr_dB": float(round(snr_db, 2)),
        "sti_intelligibility": float(round(sti, 3)),
        "tamper_score": float(round(tamper, 3)),
        "quality_rating": quality,
    }


class AudioAssuranceAnalyzer:
    def __init__(self, ffmpeg_manager: FFmpegManager) -> None:
        self._converter = AudioConverter(ffmpeg_manager)

    def analyze_wav(self, wav_path: Path) -> Tuple[Dict[str, Any], int]:
        try:
            data, sr = sf.read(str(wav_path), always_2d=True)
        except Exception:
            # On Windows, very long paths/filenames or transient file locks can cause libsndfile
            # to raise a generic "System error". Retry via a short temp path/name.
            tmp_dir = Path(tempfile.mkdtemp(prefix="assurance-"))
            try:
                short_path = tmp_dir / "input.wav"
                def _win_long_path(p: Path) -> str:
                    s = str(p)
                    if not s:
                        return s
                    if s.startswith("\\\\?\\"):
                        return s
                    if s.startswith("\\\\"):
                        # UNC path: \\server\share\...
                        return "\\\\?\\UNC\\" + s.lstrip("\\")
                    return "\\\\?\\" + s

                src = _win_long_path(wav_path) if os.name == "nt" else str(wav_path)
                dst = _win_long_path(short_path) if os.name == "nt" else str(short_path)
                shutil.copy2(src, dst)
                data, sr = sf.read(str(short_path), always_2d=True)
            finally:
                try:
                    shutil.rmtree(tmp_dir, ignore_errors=True)
                except Exception:
                    pass
        if data.size == 0:
            return {"duration_sec": 0.0, "speech_present": False}, sr

        if data.shape[1] == 1:
            mono = data[:, 0]
            return _analyze_mono(mono, sr), sr

        left = _analyze_mono(data[:, 0], sr)
        right = _analyze_mono(data[:, 1], sr)

        global_metrics = dict(left)
        global_metrics["speech_present"] = bool(left.get("speech_present") or right.get("speech_present"))
        global_metrics["speech_percentage"] = float(round((float(left.get("speech_percentage", 0.0)) + float(right.get("speech_percentage", 0.0))) / 2.0, 2))
        global_metrics["clipped_samples"] = int(left.get("clipped_samples", 0) + right.get("clipped_samples", 0))
        global_metrics["snr_dB"] = float(round((float(left.get("snr_dB", 0.0)) + float(right.get("snr_dB", 0.0))) / 2.0, 2))
        global_metrics["sti_intelligibility"] = float(round((float(left.get("sti_intelligibility", 0.0)) + float(right.get("sti_intelligibility", 0.0))) / 2.0, 3))
        global_metrics["tamper_score"] = float(round(max(float(left.get("tamper_score", 0.0)), float(right.get("tamper_score", 0.0))), 3))

        return {
            "left": left,
            "right": right,
            "global": global_metrics,
        }, sr

    def ensure_wav(self, source_path: Path, output_dir: Path) -> Path:
        return self._converter.ensure_wav(source_path, output_dir)
