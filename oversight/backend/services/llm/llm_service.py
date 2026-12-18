from __future__ import annotations

import os
from typing import Any

from sqlalchemy.orm import Session

from backend.services.app_settings_service import get_app_setting_str
from backend.services.llm.prompts import build_surveillance_prompt
from backend.services.llm.providers import (
    GeminiProvider,
    LLMError,
    LLMRequest,
    MistralProvider,
    OllamaProvider,
    OpenAIProvider,
    try_parse_json,
)


class LLMService:
    def __init__(self) -> None:
        pass

    def _provider_from_settings(self, db: Session):
        provider = get_app_setting_str(db, "llm.provider", "ollama")
        model = get_app_setting_str(db, "llm.model", "llama3.2:3b")

        if provider == "ollama":
            base_url = get_app_setting_str(db, "llm.ollama.base_url", os.getenv("OLLAMA_BASE_URL", "http://localhost:11434"))
            return provider, model, OllamaProvider(base_url=base_url)

        if provider == "openai":
            api_key = os.getenv("OPENAI_API_KEY")
            if not api_key:
                raise LLMError("OPENAI_API_KEY is not set")
            return provider, model, OpenAIProvider(api_key=api_key)

        if provider == "gemini":
            api_key = os.getenv("GOOGLE_API_KEY")
            if not api_key:
                raise LLMError("GOOGLE_API_KEY is not set")
            return provider, model, GeminiProvider(api_key=api_key)

        if provider == "mistral":
            api_key = os.getenv("MISTRAL_API_KEY")
            if not api_key:
                raise LLMError("MISTRAL_API_KEY is not set")
            return provider, model, MistralProvider(api_key=api_key)

        raise LLMError(f"Unsupported LLM provider: {provider}")

    async def analyze_transcript(self, *, db: Session, transcript_text: str) -> dict[str, Any]:
        provider_name, model, provider = self._provider_from_settings(db)
        safe_text = transcript_text or ""
        # Keep prompts bounded to reduce latency/timeouts with local models.
        # Use head+tail to keep both context and the most recent part of the call.
        max_chars = 6000
        if len(safe_text) > max_chars:
            head = safe_text[:3000]
            tail = safe_text[-3000:]
            safe_text = head + "\n\n[...TRUNCATED...]\n\n" + tail

        prompt = build_surveillance_prompt(transcript_text=safe_text)

        text = await provider.generate(LLMRequest(prompt=prompt, model=model, temperature=0.2))
        parsed = try_parse_json(text)
        if parsed is None:
            # Fallback shape so UI gets something useful
            return {
                "provider": provider_name,
                "model": model,
                "raw": text,
                "parsed": None,
            }

        return {
            "provider": provider_name,
            "model": model,
            "raw": text,
            "parsed": parsed,
        }
