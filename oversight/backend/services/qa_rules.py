from __future__ import annotations

from typing import Any

from sqlalchemy.orm import Session

from backend.services.app_settings_service import get_app_setting


def load_qa_thresholds(db: Session) -> dict[str, Any]:
    return {
        "min_speech_percent": float(get_app_setting(db, "assurance.min_speech_percent", 5.0)),
        "max_clipped": int(get_app_setting(db, "assurance.max_clipped", 0)),
        "max_dc_offset_db": float(get_app_setting(db, "assurance.max_dc_offset_db", -60.0)),
        "max_noise_floor_dbfs": float(get_app_setting(db, "assurance.max_noise_floor_dbfs", -40.0)),
        "min_snr_db": float(get_app_setting(db, "assurance.min_snr_db", 20.0)),
        "min_sti": float(get_app_setting(db, "assurance.min_sti", 0.60)),
        "max_tamper": float(get_app_setting(db, "assurance.max_tamper", 0.05)),
    }


def evaluate_rag_and_reasons(report: dict, thresholds: dict) -> tuple[str, str, list[str]]:
    metrics = report.get("global") if "global" in report else report
    reasons: list[str] = []

    speech_pct = float(metrics.get("speech_percentage", 0.0) or 0.0)
    clipped = int(metrics.get("clipped_samples", 0) or 0)
    dc_db = float(metrics.get("dc_offset_dB", -120.0) or -120.0)
    noise_db = float(metrics.get("noise_floor_dBFS", -120.0) or -120.0)
    snr_db = float(metrics.get("snr_dB", 0.0) or 0.0)
    sti = float(metrics.get("sti_intelligibility", 0.0) or 0.0)
    tamper = float(metrics.get("tamper_score", 0.0) or 0.0)

    if speech_pct < thresholds["min_speech_percent"]:
        reasons.append("low_speech")
    if snr_db < thresholds["min_snr_db"]:
        reasons.append("low_snr")
    if sti < thresholds["min_sti"]:
        reasons.append("low_sti")
    if tamper > thresholds["max_tamper"]:
        reasons.append("tamper_suspected")

    red_reasons = {"low_speech", "low_snr", "low_sti", "tamper_suspected"}
    if any(r in red_reasons for r in reasons):
        return "red", "high", reasons

    if clipped > thresholds["max_clipped"]:
        reasons.append("clipping")
    if dc_db > thresholds["max_dc_offset_db"]:
        reasons.append("dc_offset")
    if noise_db > thresholds["max_noise_floor_dbfs"]:
        reasons.append("high_noise_floor")

    if reasons:
        return "amber", "medium", reasons

    return "green", "low", []
