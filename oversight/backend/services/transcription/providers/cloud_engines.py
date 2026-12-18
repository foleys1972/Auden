"""Transcription over HTTP: cloud services, and OpenAI-compatible servers on your own network.

  OpenAITranscribeProvider  OpenAI's /audio/transcriptions (gpt-4o-transcribe, whisper-1), or any server with the
                            same API (a self-hosted faster-whisper / speaches / vLLM server) when base_url is set.
  AzureSpeechProvider       Azure AI Speech fast transcription (region or own endpoint).
  DeepgramProvider          Deepgram /v1/listen (nova-3 …); base_url for the EU endpoint.
  AssemblyAIProvider        AssemblyAI (upload, transcribe, read sentences, then delete the transcript there).

Keys are never stored in Oversight's database: each model names the environment variable that holds its key
(set in the service's environment or Oversight's .env). Providers that keep data are asked not to where they offer it.
"""
from __future__ import annotations

import asyncio
import os
import time
from pathlib import Path
from typing import Optional

import httpx

from backend.services.transcription.audio import duration_s
from backend.services.transcription.providers.base import SegmentResult, TranscriptionProvider, TranscriptionResult

TIMEOUT = httpx.Timeout(connect=20, read=30 * 60, write=10 * 60, pool=20)


def credential(name: str | None) -> Optional[str]:
    """A secret from the environment, Oversight's settings, or its .env file. None when it is not set."""
    name = str(name or "").strip()
    if not name:
        return None
    value = os.environ.get(name)
    if value:
        return value
    try:
        from backend.config import settings
        value = getattr(settings, name, None)
        if value:
            return str(value)
    except Exception:
        pass
    env = Path(__file__).resolve().parents[4] / ".env"
    try:
        for line in env.read_text(encoding="utf-8").splitlines():
            key, sep, val = line.strip().partition("=")
            if sep and key.strip() == name and not key.strip().startswith("#"):
                return val.strip().strip('"').strip("'") or None
    except OSError:
        pass
    return None


def _need(name: str, label: str) -> str:
    value = credential(name)
    if not value:
        raise ValueError(f"{label}: the key is not set (environment variable {name})")
    return value


def _check(r: httpx.Response, label: str) -> httpx.Response:
    if r.status_code >= 400:
        raise RuntimeError(f"{label} error {r.status_code}: {r.text[:300]}")
    return r


def _result(segments: list[SegmentResult], language: Optional[str]) -> TranscriptionResult:
    segments = [s for s in segments if s.text]
    scores = [s.confidence for s in segments if s.confidence is not None]
    return TranscriptionResult(text=" ".join(s.text for s in segments), language=language, segments=segments,
                               overall_confidence=round(sum(scores) / len(scores), 3) if scores else None)


def _iso(language: Optional[str]) -> Optional[str]:
    if not language or str(language).lower() == "auto":
        return None
    return str(language).split("-")[0].split("_")[0].lower()


# ---------------------------------------------------------------------------------------------- OpenAI
class OpenAITranscribeProvider(TranscriptionProvider):
    def __init__(self, model: str = "gpt-4o-transcribe", base_url: str = "", key_env: str = "OPENAI_API_KEY",
                 require_key: bool = True, **_):
        self.model = model or "whisper-1"
        self.base_url = (base_url or "https://api.openai.com/v1").rstrip("/")
        self.key = credential(key_env) if not require_key else _need(key_env or "OPENAI_API_KEY", "OpenAI")
        self.label = "OpenAI" if require_key else "Transcription server"

    def get_name(self) -> str:
        return f"{self.label} {self.model}"

    def validate_config(self) -> bool:
        return True

    async def transcribe(self, audio_path: str, language: Optional[str] = None, diarize: bool = True) -> TranscriptionResult:
        # only whisper-style models give timed segments; the gpt-4o models return the text alone
        verbose = not self.model.startswith("gpt-4o")
        data = {"model": self.model, "response_format": "verbose_json" if verbose else "json"}
        if verbose:
            data["timestamp_granularities[]"] = "segment"
        if _iso(language):
            data["language"] = _iso(language)
        headers = {"Authorization": f"Bearer {self.key}"} if self.key else {}
        async with httpx.AsyncClient(timeout=TIMEOUT) as client:
            with open(audio_path, "rb") as f:
                r = _check(await client.post(f"{self.base_url}/audio/transcriptions", data=data, headers=headers,
                                             files={"file": (Path(audio_path).name, f, "audio/wav")}), self.label)
        body = r.json()
        segs = body.get("segments") or []
        if segs:
            from backend.services.transcription.providers.local_engines import _confidence
            segments = [SegmentResult(text=str(s.get("text") or "").strip(), start=float(s.get("start") or 0),
                                      end=float(s.get("end") or 0), confidence=_confidence(s.get("avg_logprob")))
                        for s in segs]
        else:
            text = str(body.get("text") or "").strip()
            segments = [SegmentResult(text=text, start=0.0, end=duration_s(audio_path))] if text else []
        return _result(segments, body.get("language") or _iso(language))


# ---------------------------------------------------------------------------------------------- Azure AI Speech
class AzureSpeechProvider(TranscriptionProvider):
    def __init__(self, region: str = "", endpoint: str = "", key_env: str = "AZURE_SPEECH_KEY", **_):
        self.key = _need(key_env or "AZURE_SPEECH_KEY", "Azure AI Speech")
        region = (region or credential("AZURE_SPEECH_REGION") or "").strip()
        if endpoint:
            self.endpoint = endpoint.rstrip("/")
        elif region:
            self.endpoint = f"https://{region}.api.cognitive.microsoft.com"
        else:
            raise ValueError("Azure AI Speech: set the region (e.g. uksouth) or an endpoint")

    def get_name(self) -> str:
        return "Azure AI Speech"

    def validate_config(self) -> bool:
        return True

    async def transcribe(self, audio_path: str, language: Optional[str] = None, diarize: bool = True) -> TranscriptionResult:
        import json
        locale = language if language and "-" in str(language) else {"en": "en-GB"}.get(str(language or "en"), str(language or "en-GB"))
        definition: dict = {"locales": [locale]}
        if diarize:
            definition["diarization"] = {"enabled": True, "maxSpeakers": 2}
        url = f"{self.endpoint}/speechtotext/transcriptions:transcribe?api-version=2024-11-15"
        async with httpx.AsyncClient(timeout=TIMEOUT) as client:
            with open(audio_path, "rb") as f:
                r = _check(await client.post(url, headers={"Ocp-Apim-Subscription-Key": self.key},
                                             files={"audio": (Path(audio_path).name, f, "audio/wav"),
                                                    "definition": (None, json.dumps(definition), "application/json")}),
                           "Azure AI Speech")
        segments = []
        for p in r.json().get("phrases") or []:
            start = float(p.get("offsetMilliseconds") or 0) / 1000
            end = start + float(p.get("durationMilliseconds") or 0) / 1000
            speaker = p.get("speaker")
            segments.append(SegmentResult(text=str(p.get("text") or "").strip(), start=start, end=end,
                                          confidence=p.get("confidence"),
                                          speaker_label=f"SPEAKER_{int(speaker) - 1:02d}" if isinstance(speaker, int) else None))
        return _result(segments, locale)


# ---------------------------------------------------------------------------------------------- Deepgram
class DeepgramProvider(TranscriptionProvider):
    def __init__(self, model: str = "nova-3", base_url: str = "", key_env: str = "DEEPGRAM_API_KEY", **_):
        self.key = _need(key_env or "DEEPGRAM_API_KEY", "Deepgram")
        self.model = model or "nova-3"
        self.base_url = (base_url or "https://api.deepgram.com").rstrip("/")

    def get_name(self) -> str:
        return f"Deepgram {self.model}"

    def validate_config(self) -> bool:
        return True

    async def transcribe(self, audio_path: str, language: Optional[str] = None, diarize: bool = True) -> TranscriptionResult:
        params = {"model": self.model, "smart_format": "true", "punctuate": "true", "utterances": "true",
                  "diarize": "true" if diarize else "false", "mip_opt_out": "true"}  # not used to train Deepgram's models
        if language and str(language).lower() != "auto":
            params["language"] = str(language)
        async with httpx.AsyncClient(timeout=TIMEOUT) as client:
            r = _check(await client.post(f"{self.base_url}/v1/listen", params=params, content=Path(audio_path).read_bytes(),
                                         headers={"Authorization": f"Token {self.key}", "Content-Type": "audio/wav"}), "Deepgram")
        body = r.json()
        segments = [SegmentResult(text=str(u.get("transcript") or "").strip(), start=float(u.get("start") or 0),
                                  end=float(u.get("end") or 0), confidence=u.get("confidence"),
                                  speaker_label=f"SPEAKER_{int(u['speaker']):02d}" if diarize and u.get("speaker") is not None else None)
                    for u in (body.get("results") or {}).get("utterances") or []]
        return _result(segments, params.get("language"))


# ---------------------------------------------------------------------------------------------- AssemblyAI
class AssemblyAIProvider(TranscriptionProvider):
    def __init__(self, model: str = "universal", base_url: str = "", key_env: str = "ASSEMBLYAI_API_KEY", **_):
        self.key = _need(key_env or "ASSEMBLYAI_API_KEY", "AssemblyAI")
        self.model = model or "universal"
        self.base_url = (base_url or "https://api.assemblyai.com").rstrip("/")

    def get_name(self) -> str:
        return f"AssemblyAI {self.model}"

    def validate_config(self) -> bool:
        return True

    async def transcribe(self, audio_path: str, language: Optional[str] = None, diarize: bool = True) -> TranscriptionResult:
        h = {"authorization": self.key}
        async with httpx.AsyncClient(timeout=TIMEOUT, headers=h) as client:
            up = _check(await client.post(f"{self.base_url}/v2/upload", content=Path(audio_path).read_bytes()), "AssemblyAI").json()
            req = {"audio_url": up["upload_url"], "speech_model": self.model, "speaker_labels": bool(diarize)}
            if _iso(language):
                req["language_code"] = _iso(language)
            job = _check(await client.post(f"{self.base_url}/v2/transcript", json=req), "AssemblyAI").json()
            tid = job["id"]
            try:
                deadline = time.monotonic() + 30 * 60
                while True:
                    job = _check(await client.get(f"{self.base_url}/v2/transcript/{tid}"), "AssemblyAI").json()
                    if job.get("status") == "completed":
                        break
                    if job.get("status") == "error":
                        raise RuntimeError(f"AssemblyAI: {job.get('error')}")
                    if time.monotonic() > deadline:
                        raise TimeoutError("AssemblyAI did not finish in 30 minutes")
                    await asyncio.sleep(3)
                rows = _check(await client.get(f"{self.base_url}/v2/transcript/{tid}/sentences"), "AssemblyAI").json()
            finally:
                # the call's audio and transcript are removed from AssemblyAI once read (or on failure)
                try:
                    await client.delete(f"{self.base_url}/v2/transcript/{tid}")
                except Exception:
                    pass
        segments = [SegmentResult(text=str(s.get("text") or "").strip(), start=float(s.get("start") or 0) / 1000,
                                  end=float(s.get("end") or 0) / 1000, confidence=s.get("confidence"),
                                  speaker_label=f"SPEAKER_{s['speaker']}" if diarize and s.get("speaker") else None)
                    for s in rows.get("sentences") or []]
        return _result(segments, job.get("language_code"))
