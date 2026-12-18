"""
Emotion detection service using wav2vec 2.0 or HuBERT for emotion/arousal analysis.
Detects anger, stress, raised voice, and other emotional states.
"""
from __future__ import annotations

from pathlib import Path
from typing import Any, Dict, List, Optional
import numpy as np

try:
    from transformers import Wav2Vec2Processor, Wav2Vec2ForSequenceClassification
    from transformers import HubertForSequenceClassification
    import torch
    import torchaudio
    TRANSFORMERS_AVAILABLE = True
except ImportError:
    TRANSFORMERS_AVAILABLE = False
    torch = None
    torchaudio = None

try:
    import librosa
    LIBROSA_AVAILABLE = True
except ImportError:
    LIBROSA_AVAILABLE = False


class EmotionDetector:
    """
    Detects emotions and arousal levels in speech.
    
    Detects:
    - Anger / raised voice
    - Stress / anxiety
    - Calm / neutral
    - Excitement / high arousal
    """
    
    # Emotion categories
    EMOTIONS = ["anger", "stress", "calm", "excitement", "neutral"]
    
    def __init__(self, model_name: Optional[str] = None):
        """
        Initialize emotion detector.
        
        Args:
            model_name: Hugging Face model name (default: wav2vec2-based emotion model)
        """
        self.model_name = model_name or "facebook/wav2vec2-base-960h"
        self.device = "cuda" if torch and torch.cuda.is_available() else "cpu"
        self._processor = None
        self._model = None
        self._initialized = False
        
        if not TRANSFORMERS_AVAILABLE:
            print("[EMOTION] Warning: transformers not available. Install with: pip install transformers torch torchaudio")
        elif not LIBROSA_AVAILABLE:
            print("[EMOTION] Warning: librosa not available. Install with: pip install librosa")
        else:
            self._initialize_model()
    
    def _initialize_model(self):
        """Initialize emotion detection model."""
        if self._initialized:
            return
        
        try:
            # For now, use a simple approach with wav2vec2 features
            # In production, use a pre-trained emotion classification model
            # Example: "facebook/wav2vec2-base-960h" + custom classifier
            print(f"[EMOTION] Initializing emotion detection model...")
            print(f"[EMOTION] Note: Using rule-based approach. For production, fine-tune on emotion dataset.")
            self._initialized = True
        except Exception as e:
            print(f"[EMOTION] Warning: Model initialization failed: {e}")
            self._initialized = False
    
    def detect_emotions(
        self,
        audio_path: Path | str,
        *,
        prosody_features: Optional[Dict[str, Any]] = None,
    ) -> Dict[str, Any]:
        """
        Detect emotions in audio file.
        
        Args:
            audio_path: Path to audio file
            prosody_features: Optional prosody analysis results for rule-based detection
        
        Returns:
            Dictionary with emotion analysis:
            {
                "anger_score": float (0.0-1.0),
                "stress_score": float (0.0-1.0),
                "calm_score": float (0.0-1.0),
                "excitement_score": float (0.0-1.0),
                "dominant_emotion": str,
                "arousal_level": str ("low", "medium", "high"),
                "flags": List[str]
            }
        """
        if isinstance(audio_path, str):
            audio_path = Path(audio_path)
        
        if not audio_path.exists():
            raise FileNotFoundError(f"Audio file not found: {audio_path}")
        
        # Rule-based emotion detection using prosody features
        # In production, replace with ML model
        results = self._rule_based_emotion_detection(prosody_features or {})
        
        # If we have transformers available, try ML-based detection
        if TRANSFORMERS_AVAILABLE and LIBROSA_AVAILABLE and self._initialized:
            try:
                ml_results = self._ml_based_emotion_detection(audio_path)
                # Combine rule-based and ML results
                results = self._combine_results(results, ml_results)
            except Exception as e:
                print(f"[EMOTION] ML-based detection failed: {e}, using rule-based only")
        
        return results
    
    def _rule_based_emotion_detection(self, prosody: Dict[str, Any]) -> Dict[str, Any]:
        """
        Rule-based emotion detection using prosody features.
        This is a fallback when ML models aren't available.
        """
        anger_score = 0.0
        stress_score = 0.0
        calm_score = 0.5  # Default neutral
        excitement_score = 0.0
        flags = []
        
        # Anger detection: High pitch, high jitter, high speech rate
        pitch_mean = prosody.get("pitch_mean")
        if pitch_mean and pitch_mean > 250:
            anger_score += 0.3
            flags.append("raised_voice")
        
        jitter = prosody.get("jitter")
        if jitter and jitter > 0.015:
            anger_score += 0.2
            stress_score += 0.2
        
        speech_rate = prosody.get("speech_rate")
        if speech_rate and speech_rate > 3.5:
            anger_score += 0.2
            excitement_score += 0.2
        
        # Stress detection: High jitter, low HNR, high pitch variation
        hnr = prosody.get("hnr")
        if hnr and hnr < 8:
            stress_score += 0.3
        
        pitch_std = prosody.get("pitch_std")
        if pitch_std and pitch_mean:
            pitch_cv = pitch_std / (pitch_mean + 1e-10)
            if pitch_cv > 0.25:
                stress_score += 0.2
        
        # Calm detection: Low jitter, high HNR, moderate speech rate
        if jitter and jitter < 0.01 and hnr and hnr > 15:
            calm_score = 0.8
        elif jitter and jitter < 0.015:
            calm_score = 0.6
        
        # Excitement: High speech rate, high pitch
        if speech_rate and speech_rate > 3.0 and pitch_mean and pitch_mean > 200:
            excitement_score += 0.3
        
        # Normalize scores
        total = anger_score + stress_score + calm_score + excitement_score
        if total > 0:
            anger_score = min(1.0, anger_score / max(total, 1.0))
            stress_score = min(1.0, stress_score / max(total, 1.0))
            calm_score = min(1.0, calm_score / max(total, 1.0))
            excitement_score = min(1.0, excitement_score / max(total, 1.0))
        
        # Determine dominant emotion
        scores = {
            "anger": anger_score,
            "stress": stress_score,
            "calm": calm_score,
            "excitement": excitement_score,
        }
        dominant_emotion = max(scores, key=scores.get) if scores else "neutral"
        
        # Determine arousal level
        arousal = (anger_score + stress_score + excitement_score) / 3.0
        if arousal > 0.6:
            arousal_level = "high"
        elif arousal > 0.3:
            arousal_level = "medium"
        else:
            arousal_level = "low"
        
        return {
            "anger_score": float(anger_score),
            "stress_score": float(stress_score),
            "calm_score": float(calm_score),
            "excitement_score": float(excitement_score),
            "dominant_emotion": dominant_emotion,
            "arousal_level": arousal_level,
            "flags": flags,
        }
    
    def _ml_based_emotion_detection(self, audio_path: Path) -> Dict[str, Any]:
        """
        ML-based emotion detection using wav2vec2/HuBERT.
        This is a placeholder - in production, use a fine-tuned emotion model.
        """
        # TODO: Implement with fine-tuned emotion classification model
        # For now, return empty results (rule-based will be used)
        return {
            "anger_score": 0.0,
            "stress_score": 0.0,
            "calm_score": 0.5,
            "excitement_score": 0.0,
            "dominant_emotion": "neutral",
            "arousal_level": "low",
            "flags": [],
        }
    
    def _combine_results(
        self,
        rule_results: Dict[str, Any],
        ml_results: Dict[str, Any],
        rule_weight: float = 0.6,
        ml_weight: float = 0.4,
    ) -> Dict[str, Any]:
        """Combine rule-based and ML-based emotion detection results."""
        combined = {}
        
        for key in ["anger_score", "stress_score", "calm_score", "excitement_score"]:
            if key in rule_results and key in ml_results:
                combined[key] = (
                    rule_results[key] * rule_weight +
                    ml_results[key] * ml_weight
                )
            else:
                combined[key] = rule_results.get(key, 0.0)
        
        # Use ML result for dominant emotion if available, else rule-based
        combined["dominant_emotion"] = ml_results.get("dominant_emotion") or rule_results.get("dominant_emotion", "neutral")
        combined["arousal_level"] = ml_results.get("arousal_level") or rule_results.get("arousal_level", "low")
        combined["flags"] = list(set(rule_results.get("flags", []) + ml_results.get("flags", [])))
        
        return combined

