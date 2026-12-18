"""Local transcription engines: the audio never leaves this machine.

  WhisperLocalProvider   OpenAI Whisper in Python (openai-whisper). Models download once to ~/.cache/whisper.
  FasterWhisperProvider  faster-whisper (CTranslate2): the same models, several times faster on CPU.
  WhisperCppProvider     whisper.cpp's whisper-cli with a ggml model file: no Python ML stack needed.

Each takes a 16 kHz mono side (backend/services/transcription/audio.py) and returns segments with a confidence
derived from the model's average log-probability.
"""
from __future__ import annotations

import json
import math
import os
import re
import subprocess
import tempfile
import threading
from functools import lru_cache
from pathlib import Path
from typing import Optional

from backend.services.transcription.audio import load_16k, write_16k
from backend.services.transcription.providers.base import SegmentResult, TranscriptionProvider, TranscriptionResult

# lines engines print for silence, music or noise, not speech: "[BLANK_AUDIO]", "(upbeat music)", "[Music]", "♪"
MARKER = re.compile(r"^\s*(\[[^\]]*\]|\([^)]*\)|[♪♫\s]+)\s*$")


def _language(language: Optional[str]) -> Optional[str]:
    """Whisper wants an ISO 639-1 code (en), or nothing to detect it. en-GB becomes en."""
    if not language or str(language).strip().lower() in {"", "auto"}:
        return None
    return str(language).split("-")[0].split("_")[0].lower()


def _confidence(avg_logprob) -> Optional[float]:
    try:
        return round(max(0.0, min(1.0, math.exp(float(avg_logprob)))), 3)
    except (TypeError, ValueError):
        return None


def _result(segments: list[SegmentResult], language: Optional[str]) -> TranscriptionResult:
    segments = [s for s in segments if s.text and not MARKER.match(s.text)]
    scores = [s.confidence for s in segments if s.confidence is not None]
    return TranscriptionResult(
        text=" ".join(s.text for s in segments),
        language=language,
        segments=segments,
        overall_confidence=round(sum(scores) / len(scores), 3) if scores else None,
    )


def _device(device: Optional[str]) -> str:
    if device and device != "auto":
        return device
    try:
        import torch
        return "cuda" if torch.cuda.is_available() else "cpu"
    except Exception:
        return "cpu"


# ---------------------------------------------------------------------------------------------- openai-whisper
@lru_cache(maxsize=3)
def _whisper_model(name: str, device: str):
    import whisper  # openai-whisper
    return whisper.load_model(name, device=device)


class WhisperLocalProvider(TranscriptionProvider):
    def __init__(self, model: str = "base", device: Optional[str] = None, **_):
        import whisper  # noqa: F401  (fails here when openai-whisper is not installed)
        self.model = model or "base"
        self.device = _device(device)
        self._lock = threading.Lock()  # one transcription at a time per loaded model

    def get_name(self) -> str:
        return f"Whisper {self.model}"

    def validate_config(self) -> bool:
        return True

    async def transcribe(self, audio_path: str, language: Optional[str] = None, diarize: bool = True) -> TranscriptionResult:
        audio = load_16k(audio_path)
        model = _whisper_model(self.model, self.device)
        with self._lock:
            out = model.transcribe(audio, language=_language(language), fp16=self.device == "cuda",
                                   condition_on_previous_text=False, verbose=None)
        # Whisper's own rule for a segment that is not speech: likely silence and decoded with low confidence
        segments = [SegmentResult(text=str(s.get("text") or "").strip(), start=float(s.get("start") or 0),
                                  end=float(s.get("end") or 0), confidence=_confidence(s.get("avg_logprob")))
                    for s in out.get("segments") or []
                    if not (float(s.get("no_speech_prob") or 0) > 0.6 and float(s.get("avg_logprob") or 0) < -1.0)]
        return _result(segments, out.get("language"))


# ---------------------------------------------------------------------------------------------- faster-whisper
@lru_cache(maxsize=3)
def _faster_model(name: str, device: str, compute_type: str):
    from faster_whisper import WhisperModel
    return WhisperModel(name, device=device, compute_type=compute_type)


class FasterWhisperProvider(TranscriptionProvider):
    def __init__(self, model: str = "small", device: Optional[str] = None, compute_type: Optional[str] = None, **_):
        import faster_whisper  # noqa: F401
        self.model = model or "small"
        self.device = _device(device)
        self.compute_type = compute_type or ("float16" if self.device == "cuda" else "int8")
        self._lock = threading.Lock()

    def get_name(self) -> str:
        return f"faster-whisper {self.model}"

    def validate_config(self) -> bool:
        return True

    async def transcribe(self, audio_path: str, language: Optional[str] = None, diarize: bool = True) -> TranscriptionResult:
        audio = load_16k(audio_path)
        model = _faster_model(self.model, self.device, self.compute_type)
        with self._lock:
            parts, info = model.transcribe(audio, language=_language(language), vad_filter=True,
                                           condition_on_previous_text=False)
            segments = [SegmentResult(text=str(s.text or "").strip(), start=float(s.start), end=float(s.end),
                                      confidence=_confidence(s.avg_logprob)) for s in parts]
        return _result(segments, getattr(info, "language", None))


# ---------------------------------------------------------------------------------------------- whisper.cpp
class WhisperCppProvider(TranscriptionProvider):
    def __init__(self, binary: str = "", model_path: str = "", threads: int | str | None = None, **_):
        self.binary = str(binary or "").strip().strip('"')
        self.model_path = str(model_path or "").strip().strip('"')
        if not self.binary or not Path(self.binary).is_file():
            raise FileNotFoundError(f"whisper-cli not found at {self.binary or '(not set)'}")
        if not self.model_path or not Path(self.model_path).is_file():
            raise FileNotFoundError(f"ggml model not found at {self.model_path or '(not set)'}")
        self.threads = int(threads) if str(threads or "").strip().isdigit() else 0

    def get_name(self) -> str:
        return f"whisper.cpp {Path(self.model_path).stem.removeprefix('ggml-')}"

    def validate_config(self) -> bool:
        return True

    async def transcribe(self, audio_path: str, language: Optional[str] = None, diarize: bool = True) -> TranscriptionResult:
        with tempfile.TemporaryDirectory(prefix="whispercpp-") as work:
            wav = Path(work) / "side.wav"
            write_16k(wav, load_16k(audio_path))
            base = Path(work) / "out"
            args = [self.binary, "-m", self.model_path, "-f", str(wav), "-oj", "-of", str(base), "-np"]
            lang = _language(language)
            args += ["-l", lang or "auto"]
            if self.threads > 0:
                args += ["-t", str(self.threads)]
            flags = subprocess.CREATE_NO_WINDOW if os.name == "nt" else 0
            done = subprocess.run(args, capture_output=True, text=True, timeout=30 * 60, creationflags=flags)
            if done.returncode != 0:
                tail = (done.stderr or done.stdout or "").strip().splitlines()[-3:]
                raise RuntimeError(f"whisper-cli exited {done.returncode}: {' '.join(tail)[:300]}")
            out = base.with_suffix(".json") if base.with_suffix(".json").exists() else base
            doc = json.loads(out.read_text(encoding="utf-8", errors="replace"))
        segments = []
        for row in doc.get("transcription") or []:
            text = re.sub(r"\s+", " ", str(row.get("text") or "")).strip()
            o = row.get("offsets") or {}
            try:
                start, end = float(o["from"]) / 1000, float(o["to"]) / 1000
            except (KeyError, TypeError, ValueError):
                continue
            segments.append(SegmentResult(text=text, start=start, end=max(start, end)))
        return _result(segments, (doc.get("result") or {}).get("language") or lang)
