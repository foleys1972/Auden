"""
Prosody analysis service using openSMILE and Praat/parselmouth.
Extracts voice quality features: pitch, jitter, shimmer, HNR, speech rate, pauses.
"""
from __future__ import annotations

from pathlib import Path
from typing import Any, Dict, List, Optional
import numpy as np

try:
    import opensmile
    OPENSMILE_AVAILABLE = True
except ImportError:
    OPENSMILE_AVAILABLE = False

try:
    import parselmouth
    PARSELMOUTH_AVAILABLE = True
except ImportError:
    PARSELMOUTH_AVAILABLE = False


class ProsodyAnalyzer:
    """
    Analyzes prosodic features of speech for compliance risk detection.
    
    Features extracted:
    - Pitch statistics (mean, std, range)
    - Jitter (pitch variation)
    - Shimmer (amplitude variation)
    - Harmonics-to-Noise Ratio (HNR)
    - Speech rate (words per second)
    - Pause frequency and duration
    - Voice quality indicators
    """
    
    def __init__(self):
        """Initialize prosody analyzer."""
        self.opensmile_available = OPENSMILE_AVAILABLE
        self.parselmouth_available = PARSELMOUTH_AVAILABLE
        
        if self.opensmile_available:
            # Initialize openSMILE with GeMAPS feature set (prosody-focused)
            try:
                self.smile = opensmile.Smile(
                    feature_set=opensmile.FeatureSet.GeMAPSv01b,
                    feature_level=opensmile.FeatureLevel.Functionals,
                )
                print("[PROSODY] openSMILE initialized successfully")
            except Exception as e:
                print(f"[PROSODY] Warning: openSMILE initialization failed: {e}")
                self.opensmile_available = False
        
        if not self.opensmile_available and not self.parselmouth_available:
            print("[PROSODY] Warning: Neither openSMILE nor parselmouth available. Prosody analysis will be limited.")
    
    def analyze_audio(
        self,
        audio_path: Path | str,
        *,
        transcript_segments: Optional[List[Dict[str, Any]]] = None,
    ) -> Dict[str, Any]:
        """
        Analyze prosodic features of an audio file.
        
        Args:
            audio_path: Path to audio file
            transcript_segments: Optional transcript segments for speech rate calculation
        
        Returns:
            Dictionary with prosody analysis results:
            {
                "pitch_mean": float,
                "pitch_std": float,
                "pitch_range": float,
                "jitter": float,
                "shimmer": float,
                "hnr": float,
                "speech_rate": float,
                "pause_count": int,
                "pause_duration_total": float,
                "voice_quality_score": float,
                "anomalies": List[str]
            }
        """
        if isinstance(audio_path, str):
            audio_path = Path(audio_path)
        
        if not audio_path.exists():
            raise FileNotFoundError(f"Audio file not found: {audio_path}")
        
        results: Dict[str, Any] = {
            "pitch_mean": None,
            "pitch_std": None,
            "pitch_range": None,
            "jitter": None,
            "shimmer": None,
            "hnr": None,
            "speech_rate": None,
            "pause_count": None,
            "pause_duration_total": None,
            "voice_quality_score": None,
            "anomalies": [],
        }
        
        # Use parselmouth for detailed prosody analysis
        if self.parselmouth_available:
            try:
                print(f"[PROSODY] Analyzing with Praat/parselmouth: {audio_path}")
                sound = parselmouth.Sound(str(audio_path))
                
                # Extract pitch
                pitch = sound.to_pitch()
                pitch_values = pitch.selected_array['frequency']
                pitch_values = pitch_values[pitch_values > 0]  # Remove unvoiced
                
                if len(pitch_values) > 0:
                    results["pitch_mean"] = float(np.mean(pitch_values))
                    results["pitch_std"] = float(np.std(pitch_values))
                    results["pitch_range"] = float(np.max(pitch_values) - np.min(pitch_values))
                
                # Extract jitter (pitch variation)
                point_process = parselmouth.praat.call(sound, "To PointProcess (periodic, cc)", 75, 600)
                jitter = parselmouth.praat.call(point_process, "Get jitter (local)", 0, 0, 0.0001, 0.02, 1.3)
                results["jitter"] = float(jitter) if jitter is not None else None
                
                # Extract shimmer (amplitude variation)
                shimmer = parselmouth.praat.call([sound, point_process], "Get shimmer (local)", 0, 0, 0.0001, 0.02, 1.3, 1.6)
                results["shimmer"] = float(shimmer) if shimmer is not None else None
                
                # Extract HNR (Harmonics-to-Noise Ratio)
                hnr = parselmouth.praat.call(sound, "To Harmonicity (cc)", 0.01, 75, 0.1, 1.0)
                hnr_mean = parselmouth.praat.call(hnr, "Get mean", 0, 0)
                results["hnr"] = float(hnr_mean) if hnr_mean is not None else None
                
                print(f"[PROSODY] Praat analysis complete")
                
            except Exception as e:
                print(f"[PROSODY] Error in Praat analysis: {e}")
                import traceback
                traceback.print_exc()
        
        # Use openSMILE for additional features
        if self.opensmile_available:
            try:
                print(f"[PROSODY] Extracting openSMILE features: {audio_path}")
                features = self.smile.process_file(str(audio_path))
                
                # Extract relevant prosody features from openSMILE
                if not features.empty:
                    # Pitch features
                    pitch_cols = [col for col in features.columns if 'pitch' in col.lower() or 'f0' in col.lower()]
                    if pitch_cols:
                        pitch_values = features[pitch_cols].values.flatten()
                        pitch_values = pitch_values[~np.isnan(pitch_values)]
                        if len(pitch_values) > 0:
                            if results["pitch_mean"] is None:
                                results["pitch_mean"] = float(np.mean(pitch_values))
                            if results["pitch_std"] is None:
                                results["pitch_std"] = float(np.std(pitch_values))
                    
                    # Energy/amplitude features (for shimmer estimation)
                    energy_cols = [col for col in features.columns if 'energy' in col.lower() or 'loudness' in col.lower()]
                    if energy_cols:
                        energy_values = features[energy_cols].values.flatten()
                        energy_values = energy_values[~np.isnan(energy_values)]
                        if len(energy_values) > 0 and results["shimmer"] is None:
                            results["shimmer"] = float(np.std(energy_values) / (np.mean(energy_values) + 1e-10))
                
                print(f"[PROSODY] openSMILE analysis complete")
                
            except Exception as e:
                print(f"[PROSODY] Error in openSMILE analysis: {e}")
        
        # Calculate speech rate from transcript segments
        if transcript_segments:
            results.update(self._calculate_speech_rate(transcript_segments))
        
        # Calculate voice quality score
        results["voice_quality_score"] = self._calculate_voice_quality_score(results)
        
        # Detect anomalies
        results["anomalies"] = self._detect_anomalies(results)
        
        return results
    
    def _calculate_speech_rate(self, segments: List[Dict[str, Any]]) -> Dict[str, Any]:
        """Calculate speech rate and pause statistics from transcript segments."""
        if not segments:
            return {
                "speech_rate": None,
                "pause_count": 0,
                "pause_duration_total": 0.0,
            }
        
        total_duration = max(seg.get("end", 0.0) for seg in segments)
        total_words = sum(len(seg.get("text", "").split()) for seg in segments)
        
        # Calculate pauses (gaps between segments)
        pauses = []
        for i in range(len(segments) - 1):
            current_end = segments[i].get("end", 0.0)
            next_start = segments[i + 1].get("start", 0.0)
            pause_duration = next_start - current_end
            if pause_duration > 0.1:  # Pause > 100ms
                pauses.append(pause_duration)
        
        speech_rate = total_words / total_duration if total_duration > 0 else None
        
        return {
            "speech_rate": float(speech_rate) if speech_rate else None,
            "pause_count": len(pauses),
            "pause_duration_total": float(sum(pauses)) if pauses else 0.0,
        }
    
    def _calculate_voice_quality_score(self, results: Dict[str, Any]) -> float:
        """
        Calculate overall voice quality score (0.0-1.0).
        Lower score indicates potential issues (stress, fatigue, etc.)
        """
        score = 1.0
        
        # Penalize high jitter (voice instability)
        if results.get("jitter") is not None:
            jitter = results["jitter"]
            if jitter > 0.01:  # > 1% jitter is concerning
                score -= min(0.3, (jitter - 0.01) * 10)
        
        # Penalize high shimmer (amplitude instability)
        if results.get("shimmer") is not None:
            shimmer = results["shimmer"]
            if shimmer > 0.05:  # > 5% shimmer is concerning
                score -= min(0.3, (shimmer - 0.05) * 2)
        
        # Penalize low HNR (noisy voice)
        if results.get("hnr") is not None:
            hnr = results["hnr"]
            if hnr < 10:  # Low HNR indicates noise
                score -= min(0.2, (10 - hnr) / 50)
        
        # Penalize extreme pitch variation (stress indicator)
        if results.get("pitch_std") is not None and results.get("pitch_mean") is not None:
            pitch_cv = results["pitch_std"] / (results["pitch_mean"] + 1e-10)
            if pitch_cv > 0.3:  # High coefficient of variation
                score -= min(0.2, (pitch_cv - 0.3) * 0.5)
        
        return max(0.0, min(1.0, score))
    
    def _detect_anomalies(self, results: Dict[str, Any]) -> List[str]:
        """Detect prosodic anomalies that might indicate compliance risks."""
        anomalies = []
        
        # High pitch (raised voice / anger)
        if results.get("pitch_mean") is not None:
            # Typical male: 85-180 Hz, female: 165-255 Hz
            # Above 300 Hz for male or 400 Hz for female suggests raised voice
            if results["pitch_mean"] > 300:
                anomalies.append("raised_voice")
        
        # High jitter (stress, fatigue, or voice issues)
        if results.get("jitter") is not None and results["jitter"] > 0.02:
            anomalies.append("high_jitter")
        
        # Low HNR (noisy recording or voice quality issues)
        if results.get("hnr") is not None and results["hnr"] < 5:
            anomalies.append("low_hnr")
        
        # Very high speech rate (rushed speech, possible scripted)
        if results.get("speech_rate") is not None and results["speech_rate"] > 4.0:
            anomalies.append("high_speech_rate")
        
        # Very low speech rate (hesitation, possible deception)
        if results.get("speech_rate") is not None and results["speech_rate"] < 1.5:
            anomalies.append("low_speech_rate")
        
        # Excessive pauses (hesitation, possible deception)
        if results.get("pause_count") is not None and results["pause_count"] > 20:
            anomalies.append("excessive_pauses")
        
        return anomalies

