"""
Overlap and dominance detection service.
Detects when speakers talk over each other and calculates dominance metrics.
"""
from __future__ import annotations

from typing import Any, Dict, List, Optional
from dataclasses import dataclass


@dataclass
class OverlapEvent:
    """Represents an overlap event where speakers talk simultaneously."""
    start_time: float
    end_time: float
    speaker_1: str
    speaker_2: str
    duration: float
    overlap_type: str  # "interruption", "simultaneous", "backchannel"


@dataclass
class DominanceMetrics:
    """Metrics for speaker dominance analysis."""
    speaker_1_talk_time: float
    speaker_2_talk_time: float
    speaker_1_overlap_time: float
    speaker_2_overlap_time: float
    dominance_ratio: float  # speaker_1 / speaker_2
    total_overlaps: int
    interruption_count: int
    dominance_flag: bool  # True if one speaker dominates (> threshold)


class OverlapDetector:
    """
    Detects speech overlaps and calculates dominance metrics.
    
    Uses:
    - WhisperX word-level timestamps for precise overlap detection
    - pyannote.audio diarization for speaker identification
    """
    
    def __init__(self, dominance_threshold: float = 0.3):
        """
        Initialize overlap detector.
        
        Args:
            dominance_threshold: Threshold for dominance flag (0.3 = 30% more speaking time)
        """
        self.dominance_threshold = dominance_threshold
    
    def detect_overlaps(
        self,
        transcript_segments: List[Dict[str, Any]],
        diarization_segments: Optional[List[Dict[str, Any]]] = None,
    ) -> Dict[str, Any]:
        """
        Detect overlaps and calculate dominance metrics.
        
        Args:
            transcript_segments: Transcript segments with timestamps and speaker labels
            diarization_segments: Optional diarization segments for validation
        
        Returns:
            Dictionary with overlap analysis:
            {
                "overlap_events": List[OverlapEvent],
                "dominance_metrics": DominanceMetrics,
                "flags": List[str]
            }
        """
        if not transcript_segments:
            return {
                "overlap_events": [],
                "dominance_metrics": None,
                "flags": [],
            }
        
        # Group segments by speaker
        speaker_segments = self._group_by_speaker(transcript_segments)
        
        # Detect overlaps
        overlap_events = self._find_overlaps(speaker_segments)
        
        # Calculate dominance metrics
        dominance_metrics = self._calculate_dominance(speaker_segments, overlap_events)
        
        # Generate flags
        flags = self._generate_flags(dominance_metrics, overlap_events)
        
        return {
            "overlap_events": [
                {
                    "start_time": event.start_time,
                    "end_time": event.end_time,
                    "speaker_1": event.speaker_1,
                    "speaker_2": event.speaker_2,
                    "duration": event.duration,
                    "overlap_type": event.overlap_type,
                }
                for event in overlap_events
            ],
            "dominance_metrics": {
                "speaker_1_talk_time": dominance_metrics.speaker_1_talk_time,
                "speaker_2_talk_time": dominance_metrics.speaker_2_talk_time,
                "speaker_1_overlap_time": dominance_metrics.speaker_1_overlap_time,
                "speaker_2_overlap_time": dominance_metrics.speaker_2_overlap_time,
                "dominance_ratio": dominance_metrics.dominance_ratio,
                "total_overlaps": dominance_metrics.total_overlaps,
                "interruption_count": dominance_metrics.interruption_count,
                "dominance_flag": dominance_metrics.dominance_flag,
            } if dominance_metrics else None,
            "flags": flags,
        }
    
    def _group_by_speaker(self, segments: List[Dict[str, Any]]) -> Dict[str, List[Dict[str, Any]]]:
        """Group transcript segments by speaker."""
        speaker_segments = {}
        
        for segment in segments:
            speaker = segment.get("speaker_label") or "Unknown Speaker"
            if speaker not in speaker_segments:
                speaker_segments[speaker] = []
            speaker_segments[speaker].append(segment)
        
        return speaker_segments
    
    def _find_overlaps(
        self,
        speaker_segments: Dict[str, List[Dict[str, Any]]]
    ) -> List[OverlapEvent]:
        """Find overlapping speech segments between speakers."""
        overlaps = []
        speakers = list(speaker_segments.keys())
        
        if len(speakers) < 2:
            return overlaps
        
        # Compare each pair of speakers
        for i, speaker1 in enumerate(speakers):
            for speaker2 in speakers[i + 1:]:
                for seg1 in speaker_segments[speaker1]:
                    for seg2 in speaker_segments[speaker2]:
                        overlap = self._calculate_overlap(seg1, seg2)
                        if overlap:
                            overlaps.append(overlap)
        
        # Sort by start time
        overlaps.sort(key=lambda x: x.start_time)
        
        # Merge adjacent overlaps
        merged = self._merge_overlaps(overlaps)
        
        return merged
    
    def _calculate_overlap(
        self,
        seg1: Dict[str, Any],
        seg2: Dict[str, Any]
    ) -> Optional[OverlapEvent]:
        """Calculate overlap between two segments."""
        start1 = seg1.get("start", 0.0)
        end1 = seg1.get("end", 0.0)
        start2 = seg2.get("start", 0.0)
        end2 = seg2.get("end", 0.0)
        
        # Calculate overlap
        overlap_start = max(start1, start2)
        overlap_end = min(end1, end2)
        overlap_duration = max(0.0, overlap_end - overlap_start)
        
        if overlap_duration < 0.1:  # Ignore overlaps < 100ms
            return None
        
        # Determine overlap type
        overlap_type = "simultaneous"
        if start2 < end1 and start2 > start1:
            overlap_type = "interruption"  # Speaker 2 interrupts speaker 1
        elif start1 < end2 and start1 > start2:
            overlap_type = "interruption"  # Speaker 1 interrupts speaker 2
        elif overlap_duration < 0.5:
            overlap_type = "backchannel"  # Short overlap, likely backchannel
        
        return OverlapEvent(
            start_time=overlap_start,
            end_time=overlap_end,
            speaker_1=seg1.get("speaker_label", "Unknown"),
            speaker_2=seg2.get("speaker_label", "Unknown"),
            duration=overlap_duration,
            overlap_type=overlap_type,
        )
    
    def _merge_overlaps(self, overlaps: List[OverlapEvent]) -> List[OverlapEvent]:
        """Merge adjacent or overlapping events."""
        if not overlaps:
            return []
        
        merged = [overlaps[0]]
        
        for current in overlaps[1:]:
            last = merged[-1]
            
            # Check if current overlaps with last
            if (current.start_time <= last.end_time and
                current.speaker_1 == last.speaker_1 and
                current.speaker_2 == last.speaker_2):
                # Merge
                last.end_time = max(last.end_time, current.end_time)
                last.duration = last.end_time - last.start_time
            else:
                merged.append(current)
        
        return merged
    
    def _calculate_dominance(
        self,
        speaker_segments: Dict[str, List[Dict[str, Any]]],
        overlap_events: List[OverlapEvent],
    ) -> Optional[DominanceMetrics]:
        """Calculate dominance metrics."""
        if len(speaker_segments) < 2:
            return None
        
        speakers = list(speaker_segments.keys())[:2]  # Take first two speakers
        speaker1, speaker2 = speakers[0], speakers[1]
        
        # Calculate total talk time (excluding overlaps)
        talk_time1 = sum(
            seg.get("end", 0.0) - seg.get("start", 0.0)
            for seg in speaker_segments[speaker1]
        )
        talk_time2 = sum(
            seg.get("end", 0.0) - seg.get("start", 0.0)
            for seg in speaker_segments[speaker2]
        )
        
        # Calculate overlap time for each speaker
        overlap_time1 = sum(
            event.duration
            for event in overlap_events
            if event.speaker_1 == speaker1 or event.speaker_2 == speaker1
        )
        overlap_time2 = sum(
            event.duration
            for event in overlap_events
            if event.speaker_1 == speaker2 or event.speaker_2 == speaker2
        )
        
        # Calculate dominance ratio
        total_time1 = talk_time1 + overlap_time1
        total_time2 = talk_time2 + overlap_time2
        
        if total_time2 > 0:
            dominance_ratio = total_time1 / total_time2
        else:
            dominance_ratio = float('inf') if total_time1 > 0 else 1.0
        
        # Count interruptions
        interruption_count = sum(
            1 for event in overlap_events
            if event.overlap_type == "interruption"
        )
        
        # Check dominance flag
        # Flag if one speaker has >30% more speaking time
        time_diff_ratio = abs(total_time1 - total_time2) / max(total_time1 + total_time2, 1.0)
        dominance_flag = time_diff_ratio > self.dominance_threshold
        
        return DominanceMetrics(
            speaker_1_talk_time=talk_time1,
            speaker_2_talk_time=talk_time2,
            speaker_1_overlap_time=overlap_time1,
            speaker_2_overlap_time=overlap_time2,
            dominance_ratio=dominance_ratio,
            total_overlaps=len(overlap_events),
            interruption_count=interruption_count,
            dominance_flag=dominance_flag,
        )
    
    def _generate_flags(
        self,
        dominance_metrics: Optional[DominanceMetrics],
        overlap_events: List[OverlapEvent],
    ) -> List[str]:
        """Generate compliance flags based on dominance and overlap analysis."""
        flags = []
        
        if not dominance_metrics:
            return flags
        
        # Excessive dominance
        if dominance_metrics.dominance_flag:
            if dominance_metrics.dominance_ratio > 2.0:
                flags.append("excessive_dominance")
            elif dominance_metrics.dominance_ratio > 1.5:
                flags.append("moderate_dominance")
        
        # High interruption count
        if dominance_metrics.interruption_count > 10:
            flags.append("excessive_interruptions")
        elif dominance_metrics.interruption_count > 5:
            flags.append("frequent_interruptions")
        
        # High overlap ratio
        total_overlap_time = sum(event.duration for event in overlap_events)
        total_talk_time = (
            dominance_metrics.speaker_1_talk_time +
            dominance_metrics.speaker_2_talk_time
        )
        if total_talk_time > 0:
            overlap_ratio = total_overlap_time / total_talk_time
            if overlap_ratio > 0.2:  # >20% overlap
                flags.append("excessive_overlap")
        
        return flags

