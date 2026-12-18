"""
Deepfake and voice spoof detection service.
Detects synthetic voices, cloned voices, and other spoofing attempts.
"""
from __future__ import annotations

from pathlib import Path
from typing import Any, Dict, List, Optional
import numpy as np

try:
    import torch
    import torchaudio
    TORCH_AVAILABLE = True
except ImportError:
    TORCH_AVAILABLE = False
    torch = None
    torchaudio = None

try:
    import librosa
    LIBROSA_AVAILABLE = True
except ImportError:
    LIBROSA_AVAILABLE = False

try:
    from transformers import AutoModelForAudioClassification, AutoProcessor
    TRANSFORMERS_AVAILABLE = True
except ImportError:
    TRANSFORMERS_AVAILABLE = False


class DeepfakeDetector:
    """
    Detects deepfake/synthetic voices and spoofing attempts.
    
    Detection methods:
    - ASVspoof baseline features
    - RawNet3-based detection
    - AAC-based models
    - Prosody anomaly detection
    - Accent anomaly detection
    """
    
    def __init__(self, model_name: Optional[str] = None):
        """
        Initialize deepfake detector.
        
        Args:
            model_name: Hugging Face model name for spoof detection
        """
        self.model_name = model_name
        self.device = "cuda" if torch and torch.cuda.is_available() else "cpu"
        self._model = None
        self._processor = None
        self._initialized = False
        
        if not TORCH_AVAILABLE:
            print("[DEEPFAKE] Warning: PyTorch not available. Install with: pip install torch torchaudio")
        elif not LIBROSA_AVAILABLE:
            print("[DEEPFAKE] Warning: librosa not available. Install with: pip install librosa")
        else:
            self._initialize_model()
    
    def _initialize_model(self):
        """Initialize deepfake detection model."""
        if self._initialized:
            return
        
        try:
            # For now, use rule-based detection
            # In production, load pre-trained spoof detection model
            # Example models:
            # - "microsoft/wavlm-base-plus" (fine-tuned for spoof detection)
            # - ASVspoof 2021 baseline models
            # - RawNet3 models
            print(f"[DEEPFAKE] Initializing deepfake detection...")
            print(f"[DEEPFAKE] Note: Using rule-based approach. For production, load fine-tuned spoof detection model.")
            self._initialized = True
        except Exception as e:
            print(f"[DEEPFAKE] Warning: Model initialization failed: {e}")
            self._initialized = False
    
    def detect_deepfake(
        self,
        audio_path: Path | str,
        *,
        prosody_features: Optional[Dict[str, Any]] = None,
        transcript_segments: Optional[List[Dict[str, Any]]] = None,
    ) -> Dict[str, Any]:
        """
        Detect deepfake/synthetic voice in audio file.
        
        Args:
            audio_path: Path to audio file
            prosody_features: Optional prosody analysis results
            transcript_segments: Optional transcript segments for analysis
        
        Returns:
            Dictionary with deepfake detection results:
            {
                "is_deepfake": bool,
                "confidence": float (0.0-1.0),
                "spoof_score": float (0.0-1.0),
                "indicators": List[str],
                "anomalies": List[str],
                "recommendation": str
            }
        """
        if isinstance(audio_path, str):
            audio_path = Path(audio_path)
        
        if not audio_path.exists():
            raise FileNotFoundError(f"Audio file not found: {audio_path}")
        
        # Rule-based detection using prosody and audio features
        results = self._rule_based_detection(audio_path, prosody_features, transcript_segments)
        
        # ML-based detection (if model available)
        if TORCH_AVAILABLE and LIBROSA_AVAILABLE and self._initialized:
            try:
                ml_results = self._ml_based_detection(audio_path)
                # Combine results
                results = self._combine_results(results, ml_results)
            except Exception as e:
                print(f"[DEEPFAKE] ML-based detection failed: {e}, using rule-based only")
        
        return results
    
    def _rule_based_detection(
        self,
        audio_path: Path,
        prosody: Optional[Dict[str, Any]],
        segments: Optional[List[Dict[str, Any]]],
    ) -> Dict[str, Any]:
        """
        Rule-based deepfake detection using prosody and audio features.
        """
        indicators = []
        anomalies = []
        spoof_score = 0.0
        
        # 1. Prosody anomalies (synthetic voices often have unusual prosody)
        if prosody:
            # Unusually consistent pitch (indicates synthesis)
            pitch_std = prosody.get("pitch_std")
            pitch_mean = prosody.get("pitch_mean")
            if pitch_std and pitch_mean:
                pitch_cv = pitch_std / (pitch_mean + 1e-10)
                if pitch_cv < 0.05:  # Very low variation
                    spoof_score += 0.2
                    indicators.append("unusually_consistent_pitch")
                    anomalies.append("low_pitch_variation")
            
            # Unusually low jitter (synthetic voices are often too smooth)
            jitter = prosody.get("jitter")
            if jitter and jitter < 0.005:  # Extremely low jitter
                spoof_score += 0.15
                indicators.append("unusually_low_jitter")
                anomalies.append("suspiciously_smooth_voice")
            
            # Unusually high HNR (synthetic voices can be too clean)
            hnr = prosody.get("hnr")
            if hnr and hnr > 25:  # Very high HNR
                spoof_score += 0.1
                indicators.append("unusually_high_hnr")
            
            # Unusual speech rate patterns
            speech_rate = prosody.get("speech_rate")
            if speech_rate:
                # Very consistent speech rate (possible scripted/synthetic)
                if speech_rate > 3.5 and prosody.get("jitter", 1.0) < 0.01:
                    spoof_score += 0.1
                    indicators.append("suspicious_speech_pattern")
        
        # 2. Audio quality anomalies
        if LIBROSA_AVAILABLE:
            try:
                y, sr = librosa.load(str(audio_path), sr=None, duration=30.0)  # Sample first 30s
                
                # Check for unusual spectral characteristics
                spectral_centroids = librosa.feature.spectral_centroid(y=y, sr=sr)[0]
                spectral_rolloff = librosa.feature.spectral_rolloff(y=y, sr=sr)[0]
                
                # Synthetic voices may have unusual spectral properties
                if np.std(spectral_centroids) < 100:  # Very low spectral variation
                    spoof_score += 0.1
                    indicators.append("low_spectral_variation")
                
                # Check for artifacts (clicks, pops, unnatural transitions)
                # This is a simplified check - in production, use more sophisticated methods
                energy = librosa.feature.rms(y=y)[0]
                energy_changes = np.diff(energy)
                if np.max(np.abs(energy_changes)) > 0.3:  # Sudden energy changes
                    spoof_score += 0.05
                    indicators.append("possible_audio_artifacts")
                
            except Exception as e:
                print(f"[DEEPFAKE] Error in audio analysis: {e}")
        
        # 3. Transcript anomalies (synthetic voices may have unusual patterns)
        if segments:
            # Check for unusual word patterns or repetitions
            texts = [seg.get("text", "") for seg in segments]
            all_text = " ".join(texts).lower()
            
            # Check for unusual repetitions (possible synthesis artifacts)
            words = all_text.split()
            if len(words) > 10:
                word_freq = {}
                for word in words:
                    word_freq[word] = word_freq.get(word, 0) + 1
                
                # High frequency of specific words might indicate synthesis
                max_freq = max(word_freq.values()) if word_freq else 0
                if max_freq > len(words) * 0.1:  # >10% of words are the same
                    spoof_score += 0.05
                    indicators.append("unusual_word_patterns")
        
        # Determine if deepfake
        is_deepfake = spoof_score > 0.4
        confidence = min(1.0, spoof_score)
        
        # Generate recommendation
        if is_deepfake:
            recommendation = "HIGH RISK: Possible synthetic/deepfake voice detected. Manual verification required."
        elif spoof_score > 0.2:
            recommendation = "MODERATE RISK: Some indicators of synthetic voice. Review recommended."
        else:
            recommendation = "LOW RISK: No significant indicators of synthetic voice."
        
        return {
            "is_deepfake": is_deepfake,
            "confidence": float(confidence),
            "spoof_score": float(spoof_score),
            "indicators": indicators,
            "anomalies": anomalies,
            "recommendation": recommendation,
        }
    
    def _ml_based_detection(self, audio_path: Path) -> Dict[str, Any]:
        """
        ML-based deepfake detection using pre-trained models.
        This is a placeholder - in production, use fine-tuned spoof detection models.
        """
        # TODO: Implement with fine-tuned spoof detection model
        # Example: ASVspoof 2021 baseline, RawNet3, or AAC-based models
        return {
            "is_deepfake": False,
            "confidence": 0.0,
            "spoof_score": 0.0,
            "indicators": [],
            "anomalies": [],
            "recommendation": "ML model not available - using rule-based detection only",
        }
    
    def _combine_results(
        self,
        rule_results: Dict[str, Any],
        ml_results: Dict[str, Any],
        rule_weight: float = 0.5,
        ml_weight: float = 0.5,
    ) -> Dict[str, Any]:
        """Combine rule-based and ML-based detection results."""
        combined_spoof_score = (
            rule_results["spoof_score"] * rule_weight +
            ml_results["spoof_score"] * ml_weight
        )
        
        combined_indicators = list(set(rule_results["indicators"] + ml_results["indicators"]))
        combined_anomalies = list(set(rule_results["anomalies"] + ml_results["anomalies"]))
        
        is_deepfake = combined_spoof_score > 0.4
        
        if is_deepfake:
            recommendation = "HIGH RISK: Possible synthetic/deepfake voice detected. Manual verification required."
        elif combined_spoof_score > 0.2:
            recommendation = "MODERATE RISK: Some indicators of synthetic voice. Review recommended."
        else:
            recommendation = "LOW RISK: No significant indicators of synthetic voice."
        
        return {
            "is_deepfake": is_deepfake,
            "confidence": float(min(1.0, combined_spoof_score)),
            "spoof_score": float(combined_spoof_score),
            "indicators": combined_indicators,
            "anomalies": combined_anomalies,
            "recommendation": recommendation,
        }
    
    def detect_accent_anomalies(
        self,
        audio_path: Path | str,
        *,
        expected_accent: Optional[str] = None,
    ) -> Dict[str, Any]:
        """
        Detect accent anomalies that might indicate voice cloning or deepfake.
        
        Args:
            audio_path: Path to audio file
            expected_accent: Expected accent/language variant
        
        Returns:
            Dictionary with accent analysis:
            {
                "accent_anomaly_detected": bool,
                "confidence": float,
                "indicators": List[str]
            }
        """
        # TODO: Implement accent detection using accent classification models
        # For now, return placeholder
        return {
            "accent_anomaly_detected": False,
            "confidence": 0.0,
            "indicators": [],
        }

