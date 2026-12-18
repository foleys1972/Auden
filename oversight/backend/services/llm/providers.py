from __future__ import annotations

import json
from dataclasses import dataclass
from typing import Any, Optional

import httpx


class LLMError(RuntimeError):
    pass


@dataclass
class LLMRequest:
    prompt: str
    model: str
    temperature: float = 0.2
    max_tokens: int | None = None


class LLMProvider:
    async def generate(self, req: LLMRequest) -> str:
        raise NotImplementedError


class OllamaProvider(LLMProvider):
    def __init__(self, *, base_url: str = "http://localhost:11434") -> None:
        self._base_url = base_url.rstrip("/")

    async def generate(self, req: LLMRequest) -> str:
        url = f"{self._base_url}/api/chat"
        payload = {
            "model": req.model,
            "messages": [
                {"role": "system", "content": "You are a helpful assistant."},
                {"role": "user", "content": req.prompt},
            ],
            "stream": False,
            "think": False,
            "format": "json",
            "keep_alive": "30m",
            "options": {"temperature": req.temperature, "num_predict": req.max_tokens or 256},
        }

        async with httpx.AsyncClient(timeout=600) as client:
            r = await client.post(url, json=payload)
            if r.status_code >= 400:
                raise LLMError(f"Ollama error {r.status_code}: {r.text}")
            data = r.json()
            msg = data.get("message") or {}
            return str(msg.get("content") or "")


class OpenAIProvider(LLMProvider):
    def __init__(self, *, api_key: str) -> None:
        self._api_key = api_key

    async def generate(self, req: LLMRequest) -> str:
        url = "https://api.openai.com/v1/chat/completions"
        payload = {
            "model": req.model,
            "messages": [
                {"role": "system", "content": "You are a helpful assistant."},
                {"role": "user", "content": req.prompt},
            ],
            "temperature": req.temperature,
        }
        headers = {"Authorization": f"Bearer {self._api_key}"}

        async with httpx.AsyncClient(timeout=60) as client:
            r = await client.post(url, json=payload, headers=headers)
            if r.status_code >= 400:
                raise LLMError(f"OpenAI error {r.status_code}: {r.text}")
            data = r.json()
            try:
                return str(data["choices"][0]["message"]["content"])  # type: ignore[index]
            except Exception as exc:
                raise LLMError(f"OpenAI response parse error: {exc}")


class GeminiProvider(LLMProvider):
    def __init__(self, *, api_key: str) -> None:
        self._api_key = api_key

    async def generate(self, req: LLMRequest) -> str:
        # Model examples: gemini-1.5-pro, gemini-1.5-flash
        url = (
            f"https://generativelanguage.googleapis.com/v1beta/models/{req.model}:generateContent"
            f"?key={self._api_key}"
        )
        payload = {
            "contents": [{"role": "user", "parts": [{"text": req.prompt}]}],
            "generationConfig": {"temperature": req.temperature},
        }

        async with httpx.AsyncClient(timeout=60) as client:
            r = await client.post(url, json=payload)
            if r.status_code >= 400:
                raise LLMError(f"Gemini error {r.status_code}: {r.text}")
            data = r.json()
            try:
                candidates = data.get("candidates") or []
                content = candidates[0].get("content")
                parts = content.get("parts") if content else []
                return "".join([p.get("text", "") for p in parts])
            except Exception as exc:
                raise LLMError(f"Gemini response parse error: {exc}")


class MistralProvider(LLMProvider):
    def __init__(self, *, api_key: str) -> None:
        self._api_key = api_key

    async def generate(self, req: LLMRequest) -> str:
        url = "https://api.mistral.ai/v1/chat/completions"
        payload = {
            "model": req.model,
            "messages": [
                {"role": "system", "content": "You are a helpful assistant."},
                {"role": "user", "content": req.prompt},
            ],
            "temperature": req.temperature,
        }
        headers = {"Authorization": f"Bearer {self._api_key}"}

        async with httpx.AsyncClient(timeout=60) as client:
            r = await client.post(url, json=payload, headers=headers)
            if r.status_code >= 400:
                raise LLMError(f"Mistral error {r.status_code}: {r.text}")
            data = r.json()
            try:
                return str(data["choices"][0]["message"]["content"])  # type: ignore[index]
            except Exception as exc:
                raise LLMError(f"Mistral response parse error: {exc}")


def try_parse_json(text: str) -> Optional[dict[str, Any]]:
    text = text.strip()
    if not text:
        return None
    # Some local models wrap the answer in a thinking block.
    lower = text.lower()
    if "</think>" in lower:
        text = text[lower.rfind("</think>") + len("</think>"):].strip()

    # Common failure mode: model returns extra text around JSON.
    start = text.find("{")
    end = text.rfind("}")
    if start == -1 or end == -1 or end <= start:
        return None

    candidate = text[start : end + 1]
    try:
        return json.loads(candidate)
    except Exception:
        pass
    import re
    summary = re.search(r'"summary"\s*:\s*"([^"]*)"', text)
    risk = re.search(r'"overall_risk"\s*:\s*"(low|medium|high|critical)"', text, re.IGNORECASE)
    if summary or risk:
        return {
            "summary": summary.group(1) if summary else "",
            "overall_risk": risk.group(1).lower() if risk else "low",
            "issues": [],
        }
    return None
