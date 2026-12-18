"""
Comprehensive compliance analysis orchestrator.
Combines prosody, emotion, overlap, and risk analysis for complete compliance assessment.
"""
from __future__ import annotations

from pathlib import Path
from typing import Any, Dict, List, Optional

from backend.services.compliance.overlap_detector import OverlapDetector
from backend.services.compliance.risk_analyzer import RiskAnalyzer
from backend.services.emotion.emotion_detector import EmotionDetector
from backend.services.prosody.prosody_analyzer import ProsodyAnalyzer
from backend.services.security.deepfake_detector import DeepfakeDetector


class ComplianceAnalyzer:
    """
    Comprehensive compliance analysis combining all detection services.
    
    Analyzes:
    - Prosody (pitch, jitter, shimmer, HNR, speech rate)
    - Emotion (anger, stress, arousal)
    - Overlaps and dominance
    - Risk patterns (keywords, sentiment)
    - Scripted speech detection
    - Deepfake indicators (future)
    """
    
    def __init__(self):
        """Initialize compliance analyzer with all sub-analyzers."""
        self.prosody_analyzer = ProsodyAnalyzer()
        self.emotion_detector = EmotionDetector()
        self.overlap_detector = OverlapDetector()
        self.risk_analyzer = RiskAnalyzer()
        self.deepfake_detector = DeepfakeDetector()
    
    def analyze_call(
        self,
        audio_path: Path | str,
        *,
        transcript_text: str,
        transcript_segments: List[Dict[str, Any]],
        diarization_segments: Optional[List[Dict[str, Any]]] = None,
        language: Optional[str] = None,
    ) -> Dict[str, Any]:
        """
        Perform comprehensive compliance analysis on a call.
        
        Args:
            audio_path: Path to audio file
            transcript_text: Full transcript text
            transcript_segments: Transcript segments with timestamps
            diarization_segments: Optional diarization segments
            language: Language of the transcript
        
        Returns:
            Comprehensive analysis results:
            {
                "prosody": {...},
                "emotion": {...},
                "overlap": {...},
                "risk": {...},
                "compliance_flags": List[str],
                "overall_risk_score": float,
                "recommendations": List[str]
            }
        """
        if isinstance(audio_path, str):
            audio_path = Path(audio_path)
        
        results = {
            "prosody": {},
            "emotion": {},
            "overlap": {},
            "risk": {},
            "deepfake": {},
            "compliance_flags": [],
            "overall_risk_score": 0.0,
            "recommendations": [],
        }
        
        # 1. Prosody analysis
        try:
            print("[COMPLIANCE] Running prosody analysis...")
            prosody_results = self.prosody_analyzer.analyze_audio(
                audio_path,
                transcript_segments=transcript_segments,
            )
            results["prosody"] = prosody_results
        except Exception as e:
            print(f"[COMPLIANCE] Prosody analysis failed: {e}")
            results["prosody"] = {"error": str(e)}
        
        # 2. Emotion detection
        try:
            print("[COMPLIANCE] Running emotion detection...")
            emotion_results = self.emotion_detector.detect_emotions(
                audio_path,
                prosody_features=results.get("prosody", {}),
            )
            results["emotion"] = emotion_results
        except Exception as e:
            print(f"[COMPLIANCE] Emotion detection failed: {e}")
            results["emotion"] = {"error": str(e)}
        
        # 3. Overlap and dominance detection
        try:
            print("[COMPLIANCE] Running overlap detection...")
            overlap_results = self.overlap_detector.detect_overlaps(
                transcript_segments,
                diarization_segments,
            )
            results["overlap"] = overlap_results
        except Exception as e:
            print(f"[COMPLIANCE] Overlap detection failed: {e}")
            results["overlap"] = {"error": str(e)}
        
        # 4. Risk analysis (keyword-based)
        try:
            print("[COMPLIANCE] Running risk analysis...")
            risk_results = self.risk_analyzer.analyze_transcript(
                transcript_text,
                language=language,
            )
            results["risk"] = risk_results
        except Exception as e:
            print(f"[COMPLIANCE] Risk analysis failed: {e}")
            results["risk"] = {"error": str(e)}
        
        # 5. Deepfake detection
        try:
            print("[COMPLIANCE] Running deepfake detection...")
            deepfake_results = self.deepfake_detector.detect_deepfake(
                audio_path,
                prosody_features=results.get("prosody", {}),
                transcript_segments=transcript_segments,
            )
            results["deepfake"] = deepfake_results
        except Exception as e:
            print(f"[COMPLIANCE] Deepfake detection failed: {e}")
            results["deepfake"] = {"error": str(e)}
        
        # 6. Generate compliance flags
        results["compliance_flags"] = self._generate_compliance_flags(results)
        
        # 7. Calculate overall risk score
        results["overall_risk_score"] = self._calculate_overall_risk_score(results)
        
        # 8. Generate recommendations
        results["recommendations"] = self._generate_recommendations(results)
        
        return results
    
    def _generate_compliance_flags(self, analysis: Dict[str, Any]) -> List[str]:
        """Generate compliance flags from all analysis results."""
        flags = []
        
        # Prosody flags
        prosody = analysis.get("prosody", {})
        if prosody.get("anomalies"):
            flags.extend(prosody["anomalies"])
        
        # Emotion flags
        emotion = analysis.get("emotion", {})
        if emotion.get("anger_score", 0.0) > 0.7:
            flags.append("anger_detected")
        if emotion.get("stress_score", 0.0) > 0.7:
            flags.append("stress_detected")
        if emotion.get("arousal_level") == "high":
            flags.append("high_arousal")
        
        # Overlap flags
        overlap = analysis.get("overlap", {})
        if overlap.get("flags"):
            flags.extend(overlap["flags"])
        
        # Risk flags
        risk = analysis.get("risk", {})
        if risk.get("risk_level") in ["high", "critical"]:
            flags.append(f"high_risk_{risk.get('risk_level')}")
        if risk.get("high_severity_count", 0) > 0:
            flags.append("high_severity_risks")
        
        # Deepfake flags
        deepfake = analysis.get("deepfake", {})
        if deepfake.get("is_deepfake"):
            flags.append("deepfake_detected")
            flags.append("synthetic_voice")
        if deepfake.get("spoof_score", 0.0) > 0.2:
            flags.append("possible_deepfake")
        if deepfake.get("indicators"):
            flags.extend([f"deepfake_{ind}" for ind in deepfake["indicators"]])
        
        # Scripted speech detection
        prosody_anomalies = prosody.get("anomalies", [])
        if "high_speech_rate" in prosody_anomalies and "low_speech_rate" not in prosody_anomalies:
            # Consistent high rate might indicate scripted
            if prosody.get("jitter") and prosody["jitter"] < 0.01:
                flags.append("possible_scripted_speech")
        
        return list(set(flags))  # Remove duplicates
    
    def _calculate_overall_risk_score(self, analysis: Dict[str, Any]) -> float:
        """Calculate overall compliance risk score (0.0-1.0)."""
        scores = []
        weights = []
        
        # Risk analysis score (weight: 0.4)
        risk = analysis.get("risk", {})
        if risk.get("overall_risk_score") is not None:
            scores.append(risk["overall_risk_score"])
            weights.append(0.4)
        
        # Emotion score (weight: 0.3)
        emotion = analysis.get("emotion", {})
        emotion_score = (
            emotion.get("anger_score", 0.0) * 0.5 +
            emotion.get("stress_score", 0.0) * 0.5
        )
        scores.append(emotion_score)
        weights.append(0.3)
        
        # Voice quality score (weight: 0.2)
        prosody = analysis.get("prosody", {})
        if prosody.get("voice_quality_score") is not None:
            # Invert: low quality = high risk
            quality_score = 1.0 - prosody["voice_quality_score"]
            scores.append(quality_score)
            weights.append(0.2)
        
        # Dominance score (weight: 0.1)
        overlap = analysis.get("overlap", {})
        dominance_metrics = overlap.get("dominance_metrics")
        if dominance_metrics and dominance_metrics.get("dominance_flag"):
            dominance_score = min(1.0, dominance_metrics.get("dominance_ratio", 1.0) / 3.0)
            scores.append(dominance_score)
            weights.append(0.1)
        
        # Deepfake score (weight: 0.2) - high priority
        deepfake = analysis.get("deepfake", {})
        if deepfake.get("spoof_score") is not None:
            scores.append(deepfake["spoof_score"])
            weights.append(0.2)
        
        # Calculate weighted average
        if scores and weights:
            total_weight = sum(weights)
            if total_weight > 0:
                weighted_sum = sum(s * w for s, w in zip(scores, weights))
                return min(1.0, weighted_sum / total_weight)
        
        return 0.0
    
    def _generate_recommendations(self, analysis: Dict[str, Any]) -> List[str]:
        """Generate recommendations based on analysis results."""
        recommendations = []
        
        flags = analysis.get("compliance_flags", [])
        risk_score = analysis.get("overall_risk_score", 0.0)
        
        if risk_score > 0.8:
            recommendations.append("CRITICAL: Immediate review required")
        elif risk_score > 0.6:
            recommendations.append("HIGH PRIORITY: Review within 24 hours")
        elif risk_score > 0.4:
            recommendations.append("Review recommended")
        
        if "anger_detected" in flags:
            recommendations.append("Review for unprofessional conduct")
        
        if "excessive_dominance" in flags:
            recommendations.append("Review for potential client pressure or manipulation")
        
        if "possible_scripted_speech" in flags:
            recommendations.append("Verify authenticity - possible scripted delivery")
        
        if "deepfake_detected" in flags:
            recommendations.append("CRITICAL: Synthetic/deepfake voice detected. Immediate manual verification required.")
        elif "possible_deepfake" in flags:
            recommendations.append("Review for synthetic voice - some indicators detected")
        
        if "high_severity_risks" in flags:
            recommendations.append("Multiple high-severity compliance risks detected")
        
        return recommendations

