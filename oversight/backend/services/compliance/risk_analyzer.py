"""Lightweight risk analysis service using keyword-based heuristics and pattern matching."""

from __future__ import annotations

import re
from typing import Any, Dict, List, Optional
from dataclasses import dataclass


@dataclass
class RiskPattern:
    """Pattern for risk detection."""
    category: str
    pattern: str
    severity: str
    label: str


class RiskAnalyzer:
    """Analyzes transcripts for risk indicators without requiring an LLM."""
    
    DEFAULT_PATTERNS: List[RiskPattern] = [
        # Trading/compliance risks
        RiskPattern("trading", r"\b(insider|inside information|non-public|confidential\s+information|material\s+non-public)\b", "high", "Insider Information"),
        RiskPattern("trading", r"\b(front\s+running|pre\s+running|quote\s+stuffing)\b", "high", "Market Manipulation"),
        RiskPattern("trading", r"\b(wash\s+trade|matched\s+trade|collusion)\b", "high", "Trade Manipulation"),
        
        # Financial risk
        RiskPattern("financial", r"\b(excessive\s+leverage|over\s+leverage|reckless\s+trading)\b", "medium", "Leverage Risk"),
        RiskPattern("financial", r"\b(unauthorized\s+trade|no\s+authorization|not\s+approved)\b", "high", "Unauthorized Trading"),
        RiskPattern("financial", r"\b(hide\s+loss|conceal\s+loss|cover\s+up)\b", "high", "Loss Concealment"),
        
        # Compliance/regulatory
        RiskPattern("compliance", r"\b(violate|violation|non\s+compliance|against\s+policy)\b", "medium", "Policy Violation"),
        RiskPattern("compliance", r"\b(regulator|regulatory\s+investigation|sec\s+inquiry)\b", "high", "Regulatory Interest"),
        RiskPattern("compliance", r"\b(wipe|delete\s+record|destroy\s+evidence)\b", "high", "Record Tampering"),
        
        # Behavior/conduct
        RiskPattern("conduct", r"\b(discrimination|discriminatory|racist|sexist)\b", "high", "Discriminatory Conduct"),
        RiskPattern("conduct", r"\b(harassment|harass|inappropriate\s+behavior)\b", "high", "Harassment"),
        RiskPattern("conduct", r"\b(threat|threatening|intimidation)\b", "high", "Threatening Behavior"),
        RiskPattern("conduct", r"\b(abuse|exploitation|exploit)\b", "medium", "Abusive Conduct"),
        
        # Data security
        RiskPattern("security", r"\b(data\s+breach|leak|unauthorized\s+access|hack)\b", "high", "Security Breach"),
        RiskPattern("security", r"\b(share\s+password|reveal\s+credentials|weak\s+security)\b", "medium", "Security Risk"),
        
        # Conflicts of interest
        RiskPattern("conflict", r"\b(conflict\s+of\s+interest|competing\s+interest)\b", "medium", "Conflict of Interest"),
        RiskPattern("conflict", r"\b(personal\s+benefit|self\s+dealing)\b", "medium", "Self-Dealing"),
    ]
    
    def __init__(self, custom_patterns: Optional[List[RiskPattern]] = None):
        """Initialize analyzer with optional custom patterns."""
        self.patterns = custom_patterns or self.DEFAULT_PATTERNS
    
    def analyze_transcript(
        self,
        text: str,
        language: Optional[str] = None
    ) -> Dict[str, Any]:
        """
        Analyze a transcript for risk indicators.
        
        Args:
            text: The transcript text to analyze
            language: Optional language hint (future use for pattern localization)
        
        Returns:
            Dictionary with risk analysis results including:
            - overall_risk_score: 0.0-1.0
            - risk_level: "low", "medium", "high", "critical"
            - total_risks: count of risk events found
            - events: list of individual risk events
        """
        if not text or not text.strip():
            return self._empty_result()
        
        events = []
        text_lower = text.lower()
        
        for pattern in self.patterns:
            matches = re.finditer(pattern.pattern, text_lower, re.IGNORECASE)
            for match in matches:
                start_pos = match.start()
                end_pos = match.end()
                
                # Extract context (surrounding 100 chars)
                context_start = max(0, start_pos - 100)
                context_end = min(len(text), end_pos + 100)
                snippet = text[context_start:context_end].strip()
                
                events.append({
                    "category": pattern.category,
                    "label": pattern.label,
                    "severity": pattern.severity,
                    "confidence": 0.85,  # Pattern-based confidence
                    "context_start": context_start / len(text) if len(text) > 0 else 0,
                    "context_end": context_end / len(text) if len(text) > 0 else 0,
                    "snippet": snippet,
                })
        
        # Calculate overall risk score
        risk_score = self._calculate_risk_score(events)
        risk_level = self._determine_risk_level(risk_score)
        
        return {
            "overall_risk_score": risk_score,
            "risk_level": risk_level,
            "total_risks": len(events),
            "high_severity_count": sum(1 for e in events if e["severity"] == "high"),
            "medium_severity_count": sum(1 for e in events if e["severity"] == "medium"),
            "low_severity_count": sum(1 for e in events if e["severity"] == "low"),
            "events": events,
        }
    
    def _calculate_risk_score(self, events: List[Dict[str, Any]]) -> float:
        """Calculate overall risk score from events."""
        if not events:
            return 0.0
        
        # Weight by severity
        weights = {"critical": 1.0, "high": 0.7, "medium": 0.4, "low": 0.2}
        weighted_score = sum(
            weights.get(event.get("severity", "low"), 0.2)
            for event in events
        )
        
        # Normalize to 0-1 range with saturation
        # More events = higher score, but with diminishing returns
        normalized = min(1.0, weighted_score / 10.0)
        
        return round(normalized, 3)
    
    def _determine_risk_level(self, score: float) -> str:
        """Determine risk level from score."""
        if score >= 0.8:
            return "critical"
        elif score >= 0.6:
            return "high"
        elif score >= 0.3:
            return "medium"
        else:
            return "low"
    
    def _empty_result(self) -> Dict[str, Any]:
        """Return empty analysis result."""
        return {
            "overall_risk_score": 0.0,
            "risk_level": "low",
            "total_risks": 0,
            "high_severity_count": 0,
            "medium_severity_count": 0,
            "low_severity_count": 0,
            "events": [],
        }

