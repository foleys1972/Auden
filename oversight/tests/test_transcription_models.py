"""The transcription model list: checking what is saved, readiness, the order models are tried in, and the
engines' handling of Capture's audio (no PyTorch needed)."""
from __future__ import annotations

import wave

import numpy as np
import pytest

from backend.services.transcription import models
from backend.services.transcription.audio import load_16k
from backend.services.transcription.providers.local_engines import MARKER, _language


def test_normalise_fills_defaults_and_checks_ids():
    cfg = models.normalise({"models": [{"name": "Deepgram EU", "provider": "deepgram", "options": {"base_url": "https://api.eu.deepgram.com"}}],
                            "default": "missing", "fallbacks": ["missing"]})
    m = cfg["models"][0]
    assert m["options"] == {"model": "nova-3", "base_url": "https://api.eu.deepgram.com", "key_env": "DEEPGRAM_API_KEY"}
    assert cfg["default"] == m["id"] and cfg["fallbacks"] == []
    with pytest.raises(ValueError, match="Unknown transcription provider"):
        models.normalise({"models": [{"provider": "nope"}]})
    with pytest.raises(ValueError, match="same|id"):
        models.normalise({"models": [{"id": "a", "provider": "openai"}, {"id": "a", "provider": "openai"}]})
    with pytest.raises(ValueError, match="whisper-cli path is required"):
        models.normalise({"models": [{"id": "c", "name": "cpp", "provider": "whisper_cpp", "options": {}}]})
    with pytest.raises(ValueError, match="at least one"):
        models.normalise({"models": []})


def test_cloud_keys_are_named_not_stored(monkeypatch):
    monkeypatch.delenv("MY_DG_KEY", raising=False)
    m = models.normalise({"models": [{"id": "dg", "provider": "deepgram", "options": {"key_env": "MY_DG_KEY"}}]})["models"][0]
    assert models.check(m) == "key not set (environment variable MY_DG_KEY)"
    monkeypatch.setenv("MY_DG_KEY", "secret")
    assert models.check(m) is None
    assert "secret" not in str(m)


def test_chain_orders_default_then_fallbacks_and_skips_what_cannot_run(monkeypatch, tmp_path):
    exe, ggml = tmp_path / "whisper-cli.exe", tmp_path / "ggml-base.en.bin"
    exe.write_bytes(b"x"); ggml.write_bytes(b"x")
    monkeypatch.setenv("DEEPGRAM_API_KEY", "k")
    cfg = models.normalise({"models": [
        {"id": "dg", "name": "Deepgram", "provider": "deepgram"},
        {"id": "cpp", "name": "whisper.cpp", "provider": "whisper_cpp", "options": {"binary": str(exe), "model_path": str(ggml)}},
        {"id": "off", "name": "Off", "provider": "whisper_cpp", "enabled": False, "options": {"binary": str(exe), "model_path": str(ggml)}},
        {"id": "gone", "name": "Gone", "provider": "whisper_cpp", "options": {"binary": str(tmp_path / "none.exe"), "model_path": str(ggml)}},
    ], "default": "dg", "fallbacks": ["off", "gone", "cpp"]})
    assert [m["id"] for m in models.chain(cfg, cloud_allowed=True)] == ["dg", "cpp"]
    assert [m["id"] for m in models.chain(cfg, cloud_allowed=False)] == ["cpp"]
    assert models.describe(models.chain(cfg, True)) == "Deepgram (cloud) → whisper.cpp (local)"
    assert models.info(cfg["models"][1]) == {"id": "cpp", "name": "whisper.cpp", "provider": "whisper_cpp", "model": "base.en", "location": "local"}


def test_a_model_that_failed_to_load_waits_before_it_is_tried_again(monkeypatch):
    m = models.normalise({"models": [{"id": "x", "provider": "openai_compatible", "options": {"base_url": "http://box/v1"}}]})["models"][0]
    monkeypatch.setattr(models, "_build", lambda model: (_ for _ in ()).throw(OSError("[WinError 6] torch DLL")))
    models._cache.clear(); models._failures.clear()
    with pytest.raises(RuntimeError, match="WinError 6"):
        models.engine(m)
    assert models.check(m).startswith("did not load: [WinError 6]")
    monkeypatch.setattr(models.time, "monotonic", lambda: 10 ** 9)
    assert models.check(m) is None, "tried again after RETRY_AFTER_S"
    models._failures.clear()


def test_capture_audio_becomes_16k_mono(tmp_path):
    path = tmp_path / "side.wav"
    tone = (np.sin(np.arange(8000) / 8000 * 2 * np.pi * 440) * 16000).astype("<i2")
    with wave.open(str(path), "wb") as w:
        w.setnchannels(1); w.setsampwidth(2); w.setframerate(8000); w.writeframes(tone.tobytes())
    audio = load_16k(path)
    assert audio.dtype == np.float32 and abs(audio.size - 16000) <= 2
    assert 0.4 < float(np.abs(audio).max()) < 0.55


def test_non_speech_markers_and_language_codes():
    for line in ["[BLANK_AUDIO]", "(upbeat music)", "[Music]", " ♪ ♪ ", "(dramatic music)"]:
        assert MARKER.match(line), line
    assert not MARKER.match("Buy fifty (50) million")
    assert _language("en-GB") == "en" and _language("auto") is None and _language("") is None
