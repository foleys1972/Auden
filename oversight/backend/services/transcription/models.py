"""Transcription models: several local and cloud engines, one default, the rest as fallbacks in order.

Settings → Transcription keeps the list in app_settings["transcription.models"]:

  {"models":   [{"id", "name", "provider", "enabled", "language", "options": {...}}],
   "default":  "<id>",
   "fallbacks": ["<id>", ...]}

A call is transcribed with the default model; when that model cannot load or fails on the call, the next fallback is
tried. Cloud models are only used when Auden Capture allows call audio to leave (Capture's Settings → Archiving &
speech → "Allow cloud transcription models"), so the bank that holds the calls decides. Keys are not stored here: a
model names the environment variable holding its key.
"""
from __future__ import annotations

import hashlib
import importlib.util
import json
import logging
import re
import threading
import time
import uuid
from pathlib import Path
from typing import Any, Optional

logger = logging.getLogger(__name__)

SETTING = "transcription.models"

WHISPER_SIZES = ["tiny.en", "tiny", "base.en", "base", "small.en", "small", "medium.en", "medium", "large-v3", "turbo"]

# provider types: label, where the audio goes, the fields an administrator fills in, and the key (if any)
CATALOG: dict[str, dict[str, Any]] = {
    "whisper_local": {
        "label": "Whisper (Python)", "location": "local",
        "description": "OpenAI's Whisper running in Oversight. Models download once; larger models are more accurate and slower.",
        "fields": [
            {"key": "model", "label": "Model", "type": "select", "options": WHISPER_SIZES, "default": "base"},
            {"key": "device", "label": "Device", "type": "select", "options": ["auto", "cpu", "cuda"], "default": "auto"},
        ],
        "package": "whisper", "install": "pip install openai-whisper",
    },
    "faster_whisper": {
        "label": "faster-whisper", "location": "local",
        "description": "The Whisper models on CTranslate2: several times faster than Whisper (Python) on CPU, with a speech filter.",
        "fields": [
            {"key": "model", "label": "Model", "type": "select", "options": WHISPER_SIZES + ["large-v3-turbo", "distil-large-v3"], "default": "small"},
            {"key": "device", "label": "Device", "type": "select", "options": ["auto", "cpu", "cuda"], "default": "auto"},
            {"key": "compute_type", "label": "Precision", "type": "select", "options": ["", "int8", "int8_float16", "float16", "float32"], "default": "",
             "help": "Empty: int8 on CPU, float16 on GPU"},
        ],
        "package": "faster_whisper", "install": "pip install faster-whisper",
    },
    "whisper_cpp": {
        "label": "whisper.cpp", "location": "local",
        "description": "whisper.cpp's whisper-cli with a ggml model file: fast on CPU and needs no Python ML packages.",
        "fields": [
            {"key": "binary", "label": "whisper-cli path", "type": "text", "required": True, "placeholder": r"C:\whisper\whisper-cli.exe"},
            {"key": "model_path", "label": "ggml model file", "type": "text", "required": True, "placeholder": r"C:\whisper\ggml-base.en.bin"},
            {"key": "threads", "label": "Threads", "type": "number", "default": "", "help": "Empty: whisper.cpp's default"},
        ],
    },
    "whisperx": {
        "label": "WhisperX", "location": "local",
        "description": "Whisper with word timings and speaker separation (pyannote) for mono calls.",
        "fields": [
            {"key": "model", "label": "Model", "type": "select", "options": WHISPER_SIZES, "default": "large-v3"},
            {"key": "device", "label": "Device", "type": "select", "options": ["cpu", "cuda"], "default": "cpu"},
        ],
        "package": "whisperx", "install": "pip install whisperx",
    },
    "openai_compatible": {
        "label": "Transcription server on your network", "location": "local",
        "description": "A self-hosted server with OpenAI's transcription API (for example faster-whisper-server, speaches or vLLM).",
        "fields": [
            {"key": "base_url", "label": "Server URL", "type": "text", "required": True, "placeholder": "http://gpu-box:8000/v1"},
            {"key": "model", "label": "Model", "type": "text", "default": "Systran/faster-whisper-large-v3"},
            {"key": "key_env", "label": "Key variable (optional)", "type": "text", "default": ""},
        ],
    },
    "openai": {
        "label": "OpenAI", "location": "cloud",
        "description": "OpenAI's transcription API. whisper-1 gives timed lines; the gpt-4o models return the text as one line.",
        "fields": [
            {"key": "model", "label": "Model", "type": "select", "options": ["gpt-4o-transcribe", "gpt-4o-mini-transcribe", "whisper-1"], "default": "whisper-1"},
            {"key": "key_env", "label": "Key variable", "type": "text", "default": "OPENAI_API_KEY"},
            {"key": "base_url", "label": "API URL (optional)", "type": "text", "default": "", "placeholder": "https://api.openai.com/v1"},
        ],
        "key": "OPENAI_API_KEY",
    },
    "azure_speech": {
        "label": "Azure AI Speech", "location": "cloud",
        "description": "Microsoft's fast transcription, in the Azure region you choose (for example uksouth).",
        "fields": [
            {"key": "region", "label": "Region", "type": "text", "default": "uksouth"},
            {"key": "endpoint", "label": "Endpoint (optional)", "type": "text", "default": "", "help": "Your resource's own endpoint, instead of the region"},
            {"key": "key_env", "label": "Key variable", "type": "text", "default": "AZURE_SPEECH_KEY"},
        ],
        "key": "AZURE_SPEECH_KEY",
    },
    "deepgram": {
        "label": "Deepgram", "location": "cloud",
        "description": "Deepgram's speech models. Opted out of model training. Use https://api.eu.deepgram.com to keep audio in the EU.",
        "fields": [
            {"key": "model", "label": "Model", "type": "select", "options": ["nova-3", "nova-2", "nova-2-phonecall"], "default": "nova-3"},
            {"key": "base_url", "label": "API URL", "type": "select", "options": ["https://api.deepgram.com", "https://api.eu.deepgram.com"], "default": "https://api.deepgram.com"},
            {"key": "key_env", "label": "Key variable", "type": "text", "default": "DEEPGRAM_API_KEY"},
        ],
        "key": "DEEPGRAM_API_KEY",
    },
    "assemblyai": {
        "label": "AssemblyAI", "location": "cloud",
        "description": "AssemblyAI's speech models. Each call's transcript is deleted at AssemblyAI once read. EU endpoint available.",
        "fields": [
            {"key": "model", "label": "Model", "type": "select", "options": ["universal", "slam-1", "best", "nano"], "default": "universal"},
            {"key": "base_url", "label": "API URL", "type": "select", "options": ["https://api.assemblyai.com", "https://api.eu.assemblyai.com"], "default": "https://api.assemblyai.com"},
            {"key": "key_env", "label": "Key variable", "type": "text", "default": "ASSEMBLYAI_API_KEY"},
        ],
        "key": "ASSEMBLYAI_API_KEY",
    },
    "google_chirp": {
        "label": "Google Chirp", "location": "cloud",
        "description": "Google Cloud Speech-to-Text. Uses the service account file in GOOGLE_APPLICATION_CREDENTIALS.",
        "fields": [],
        "package": "google.cloud.speech_v1", "install": "pip install google-cloud-speech",
    },
}

DEFAULT_CONFIG = {
    "models": [{"id": "whisper-base", "name": "Whisper base", "provider": "whisper_local", "enabled": True,
                "language": "en", "options": {"model": "base", "device": "auto"}}],
    "default": "whisper-base",
    "fallbacks": [],
}

_lock = threading.Lock()
_cache: dict[str, Any] = {}       # loaded engines, by model id + settings
_failures: dict[str, tuple[str, float]] = {}  # why a model's engine did not load, and when, by the same key
RETRY_AFTER_S = 600  # a model that failed to load is tried again after this long


# ---------------------------------------------------------------------------------------------- the list
def load(session=None) -> dict[str, Any]:
    """The saved list, or the built-in one when nothing has been saved yet."""
    from backend.services.app_settings_service import get_app_setting
    if session is None:
        from backend.db.session import get_sessionmaker
        with get_sessionmaker()() as db:
            value = get_app_setting(db, SETTING, None)
    else:
        value = get_app_setting(session, SETTING, None)
    return normalise(value) if isinstance(value, dict) and value.get("models") else json.loads(json.dumps(DEFAULT_CONFIG))


def normalise(cfg: dict[str, Any]) -> dict[str, Any]:
    """Checks a list before it is saved: known providers, unique ids, required fields, default and fallbacks exist."""
    models, seen = [], set()
    for raw in cfg.get("models") or []:
        if not isinstance(raw, dict):
            continue
        provider = str(raw.get("provider") or "")
        if provider not in CATALOG:
            raise ValueError(f"Unknown transcription provider '{provider}'")
        mid = re.sub(r"[^a-z0-9-]", "-", str(raw.get("id") or "").lower()).strip("-")[:40] or uuid.uuid4().hex[:8]
        if mid in seen:
            raise ValueError(f"Two models have the id '{mid}'")
        seen.add(mid)
        name = str(raw.get("name") or "").strip()[:80] or CATALOG[provider]["label"]
        options = {}
        for f in CATALOG[provider]["fields"]:
            v = (raw.get("options") or {}).get(f["key"], f.get("default", ""))
            v = "" if v is None else str(v).strip()[:500]
            if f.get("required") and not v:
                raise ValueError(f"{name}: {f['label']} is required")
            options[f["key"]] = v
        models.append({"id": mid, "name": name, "provider": provider, "enabled": bool(raw.get("enabled", True)),
                       "language": str(raw.get("language") or "").strip()[:20], "options": options})
    if not models:
        raise ValueError("Add at least one transcription model")
    ids = [m["id"] for m in models]
    default = str(cfg.get("default") or "")
    if default not in ids:
        default = ids[0]
    fallbacks = []
    for f in cfg.get("fallbacks") or []:
        if f in ids and f != default and f not in fallbacks:
            fallbacks.append(f)
    return {"models": models, "default": default, "fallbacks": fallbacks}


def save(session, cfg: dict[str, Any]) -> dict[str, Any]:
    from backend.services.app_settings_service import upsert_app_setting
    clean = normalise(cfg)
    upsert_app_setting(session, SETTING, clean)
    session.commit()
    with _lock:  # models whose settings changed load again; the rest stay loaded
        keep = {_key(m) for m in clean["models"]}
        for k in list(_cache):
            if k not in keep:
                _cache.pop(k, None)
        _failures.clear()
    return clean


# ---------------------------------------------------------------------------------------------- one model
def location(model: dict) -> str:
    return CATALOG.get(model.get("provider"), {}).get("location", "local")


def _key(model: dict) -> str:
    raw = json.dumps({k: model.get(k) for k in ("id", "provider", "options")}, sort_keys=True)
    return hashlib.sha1(raw.encode()).hexdigest()


def check(model: dict) -> Optional[str]:
    """Why this model cannot be used now (package missing, file missing, no key), without loading it. None: ready."""
    spec = CATALOG.get(model.get("provider"))
    if not spec:
        return "unknown provider"
    o = model.get("options") or {}
    pkg = spec.get("package")
    if pkg:
        try:
            if importlib.util.find_spec(pkg) is None:
                return f"not installed ({spec.get('install')})"
        except (ImportError, ValueError):
            return f"not installed ({spec.get('install')})"
    p = model.get("provider")
    if p == "whisper_cpp":
        if not o.get("binary") or not Path(o["binary"].strip('"')).is_file():
            return "whisper-cli not found at that path"
        if not o.get("model_path") or not Path(o["model_path"].strip('"')).is_file():
            return "model file not found at that path"
    if p == "openai_compatible" and not o.get("base_url"):
        return "server URL not set"
    if p == "google_chirp":
        from backend.services.transcription.providers.cloud_engines import credential
        creds = credential("GOOGLE_APPLICATION_CREDENTIALS")
        if not creds or not Path(creds).is_file():
            return "GOOGLE_APPLICATION_CREDENTIALS does not name a file"
    if spec.get("key"):
        from backend.services.transcription.providers.cloud_engines import credential
        var = o.get("key_env") or spec["key"]
        if not credential(var):
            return f"key not set (environment variable {var})"
    if p == "azure_speech" and not (o.get("region") or o.get("endpoint")):
        from backend.services.transcription.providers.cloud_engines import credential
        if not credential("AZURE_SPEECH_REGION"):
            return "region not set"
    failed = _failures.get(_key(model))
    if failed and time.monotonic() - failed[1] < RETRY_AFTER_S:
        return f"did not load: {failed[0]}"
    return None


def _build(model: dict):
    p, o = model["provider"], dict(model.get("options") or {})
    if p in {"whisper_local", "faster_whisper", "whisper_cpp"}:
        from backend.services.transcription.providers import local_engines as le
        cls = {"whisper_local": le.WhisperLocalProvider, "faster_whisper": le.FasterWhisperProvider,
               "whisper_cpp": le.WhisperCppProvider}[p]
        return cls(**o)
    if p in {"openai", "openai_compatible", "azure_speech", "deepgram", "assemblyai"}:
        from backend.services.transcription.providers import cloud_engines as ce
        if p == "openai_compatible":
            return ce.OpenAITranscribeProvider(model=o.get("model") or "", base_url=o["base_url"], key_env=o.get("key_env") or "", require_key=False)
        cls = {"openai": ce.OpenAITranscribeProvider, "azure_speech": ce.AzureSpeechProvider,
               "deepgram": ce.DeepgramProvider, "assemblyai": ce.AssemblyAIProvider}[p]
        return cls(**o)
    if p == "whisperx":
        from backend.services.transcription.providers.whisperx import WhisperXProvider
        return WhisperXProvider(model_size=o.get("model") or "large-v3", device=o.get("device") or None)
    if p == "google_chirp":
        from backend.services.transcription.providers.google_chirp import GoogleChirpProvider
        return GoogleChirpProvider()
    raise ValueError(f"Unknown transcription provider '{p}'")


def engine(model: dict):
    """The model's engine, loaded once and kept. Raises when it cannot load (and remembers why)."""
    key = _key(model)
    with _lock:
        if key in _cache:
            return _cache[key]
    problem = check(model)
    if problem:
        raise RuntimeError(problem)
    try:
        built = _build(model)
    except Exception as err:  # a broken install (e.g. a PyTorch DLL error) is an OSError, not an ImportError
        with _lock:
            _failures[key] = (str(err)[:300], time.monotonic())
        logger.error("Transcription model %s did not load: %s", model.get("name"), err)
        raise RuntimeError(str(err)[:300]) from err
    with _lock:
        _cache[key] = built
        _failures.pop(key, None)
    return built


def info(model: dict) -> dict[str, Any]:
    """What Capture records against each call it transcribes."""
    o = model.get("options") or {}
    detail = o.get("model") or (Path(o["model_path"]).stem.removeprefix("ggml-") if o.get("model_path") else None)
    return {"id": model["id"], "name": model["name"], "provider": model["provider"], "model": detail, "location": location(model)}


# ---------------------------------------------------------------------------------------------- the order to try
def chain(cfg: dict[str, Any], cloud_allowed: bool) -> list[dict]:
    """Default first, then the fallbacks: enabled, ready, and cloud only when Capture allows it."""
    by_id = {m["id"]: m for m in cfg["models"]}
    out = []
    for mid in [cfg["default"], *cfg.get("fallbacks", [])]:
        m = by_id.get(mid)
        if not m or not m.get("enabled") or m in out:
            continue
        if location(m) == "cloud" and not cloud_allowed:
            continue
        if check(m):
            continue
        out.append(m)
    return out


def describe(models: list[dict]) -> str:
    return " → ".join(f"{m['name']} ({location(m)})" for m in models)


def blocked(cfg: dict[str, Any], cloud_allowed: bool) -> str:
    """Why no model can be used, for Capture's Health page."""
    by_id = {m["id"]: m for m in cfg["models"]}
    reasons = []
    for mid in [cfg["default"], *cfg.get("fallbacks", [])]:
        m = by_id.get(mid)
        if not m:
            continue
        if not m.get("enabled"):
            reasons.append(f"{m['name']}: turned off")
        elif location(m) == "cloud" and not cloud_allowed:
            reasons.append(f"{m['name']}: cloud models are not allowed by Auden Capture")
        else:
            reasons.append(f"{m['name']}: {check(m)}")
    return "No transcription model is ready. " + "; ".join(reasons)
