from __future__ import annotations


def build_surveillance_prompt(*, transcript_text: str) -> str:
    return (
        "You are a bank voice surveillance agent. Your task is to help a compliance officer conduct regulatory review "
        "of a recorded call transcript.\n\n"
        "Return STRICT JSON ONLY (no markdown, no prose, no trailing characters). "
        "Return exactly one JSON object starting with '{' and ending with '}'.\n"
        "Do not include any additional keys.\n\n"
        "Schema:\n"
        "{\n"
        "  \"summary\": string,\n"
        "  \"overall_risk\": \"low\"|\"medium\"|\"high\"|\"critical\",\n"
        "  \"issues\": [\n"
        "    {\n"
        "      \"category\": string,\n"
        "      \"risk_level\": \"low\"|\"medium\"|\"high\"|\"critical\",\n"
        "      \"rationale\": string,\n"
        "      \"evidence_quotes\": [string],\n"
        "      \"recommended_actions\": [string]\n"
        "    }\n"
        "  ],\n"
        "  \"regulatory_context\": [string],\n"
        "  \"follow_up_questions\": [string]\n"
        "}\n\n"
        "Focus on potential financial crime, market abuse, insider dealing, mis-selling, conflicts of interest, "
        "front running, spoofing/layering, communications policy breaches, and conduct risk.\n\n"
        "Transcript:\n"
        f"{transcript_text}\n"
    )


def build_quick_review_prompt(*, transcript_text: str) -> str:
    """A short triage of one call or chat: a risk level and one sentence."""
    return (
        "You are a bank communications surveillance agent. Triage this call or chat transcript for a "
        "compliance officer.\n\n"
        "Return STRICT JSON ONLY (no markdown, no prose). Return exactly one JSON object with these two keys "
        "and no others:\n"
        "{\"overall_risk\": \"low\"|\"medium\"|\"high\"|\"critical\", \"summary\": string}\n\n"
        "The summary is one sentence of at most 30 words saying what was discussed and why it carries that risk.\n"
        "Look for market abuse, insider dealing, front running, collusion, mis-selling, guarantees, "
        "moving the conversation to an unrecorded channel, and conduct risk. "
        "Ordinary business with no such sign is \"low\".\n\n"
        "Transcript:\n"
        f"{transcript_text}\n"
    )
