from __future__ import annotations

import asyncio
import os
import traceback
import threading
import time
import logging
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from pathlib import Path
import shutil
import xml.etree.ElementTree as ET
from uuid import UUID
from uuid import uuid4

logger = logging.getLogger(__name__)


def _metadata_beside(audio_path: Path) -> Path | None:
    """The sidecar that belongs with this recording, same folder and base name."""
    for suffix in (".xml", ".XML"):
        candidate = audio_path.with_suffix(suffix)
        try:
            if candidate.is_file():
                return candidate
        except OSError:
            continue
    return None


def _copy_metadata(src_audio: Path, dest_audio: Path) -> None:
    meta = _metadata_beside(src_audio)
    if meta is None:
        return
    dest = dest_audio.with_suffix(meta.suffix)
    try:
        if dest.exists():
            return
        dest.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(meta, dest)
    except OSError:
        logger.warning("Could not copy metadata %s beside %s", meta, dest_audio)


def _transcript_beside(audio_path: Path) -> Path | None:
    """A transcript already stored with this recording. Whisper must not run again."""
    names = [
        audio_path.with_suffix(".txt"),
        audio_path.with_suffix(".json"),
        audio_path.with_name(audio_path.stem + ".transcript.json"),
        audio_path.with_name("transcript.json"),
        audio_path.with_name("transcript.txt"),
    ]
    for candidate in names:
        try:
            if candidate.is_file() and candidate.stat().st_size > 0:
                return candidate
        except OSError:
            continue
    return None


def _capture_already_transcribes() -> bool:
    """Auden Transcription writes the words into Auden Capture. Review reads them from there."""
    try:
        from backend.services.capture_link import status as capture_status
        return bool(capture_status().get("connected"))
    except Exception:
        return False


def _move_metadata(src_audio: Path, dest_audio: Path) -> None:
    meta = _metadata_beside(src_audio)
    if meta is None:
        return
    dest = dest_audio.with_suffix(meta.suffix)
    try:
        if dest.exists():
            return
        dest.parent.mkdir(parents=True, exist_ok=True)
        shutil.move(str(meta), str(dest))
    except OSError:
        logger.warning("Could not move metadata %s beside %s", meta, dest_audio)

from sqlalchemy import or_, select
from sqlalchemy.orm import Session, sessionmaker

from backend.models.alert import Alert
from backend.models.case import Case
from backend.models.case_recording import case_recordings
from backend.models.qa_report import QAReport
from backend.models.recording import Recording

from backend.config import get_settings
from backend.repositories.qa_monitoring_job import QAMonitoringJobRepository
from backend.repositories.qa_processed_file import QAProcessedFileRepository
from backend.repositories.qa_report import QAReportRepository
from backend.repositories.alert import AlertRepository
from backend.repositories.monitored_user_identifier import MonitoredUserIdentifierRepository
from backend.repositories.recording import RecordingRepository
from backend.repositories.conversion_job import ConversionJobRepository
from backend.repositories.transcription_job import TranscriptionJobRepository
from backend.repositories.lexicon import LexiconRepository
from backend.models.folder import Folder
from backend.models.organisation import Organisation
from backend.models.site import Site
from backend.models.technology import Technology
from backend.models.monitored_user import MonitoredUser
from backend.services.audio_assurance_analyzer import AudioAssuranceAnalyzer
from backend.services.ffmpeg_manager import FFmpegManager
from backend.services.qa_rules import evaluate_rag_and_reasons, load_qa_thresholds
from backend.services.app_settings_service import get_app_setting_int, get_app_setting_str
from backend.services.transcription.transcription_pipeline import TranscriptionPipeline
from backend.utils.paths import get_storage_uri, resolve_path


@dataclass
class _JobHandle:
    thread: threading.Thread
    stop_event: threading.Event


# Retention reads holds and ingest times from the database, so it runs at most this
# often per job rather than on every 5-second scan.
RETENTION_INTERVAL_SECONDS = 600


def _call_key(path: Path) -> str:
    """The base name shared by one call's audio, metadata and transcript files."""
    name = path.name.lower()
    if name.endswith(".transcript.json"):
        return name[: -len(".transcript.json")]
    return Path(name).stem


def _aware(value: datetime) -> datetime:
    return value if value.tzinfo is not None else value.replace(tzinfo=timezone.utc)


def _file_received_at(path: Path) -> datetime:
    """When the file arrived here, for files with no QA report.

    The later of the content and metadata times: a copy or a newly written file
    carries the time it was made here even when its mtime was copied from the source.
    """
    st = path.stat()
    return datetime.fromtimestamp(max(st.st_mtime, st.st_ctime), tz=timezone.utc)


def _retention_facts(session: Session, job) -> tuple[dict[str, datetime], set[str]]:
    """Ingest time per call key for this job, and the call keys under legal hold."""
    reports = session.execute(
        select(QAReport.id, QAReport.source_uri, QAReport.created_at).where(QAReport.monitoring_job_id == job.id)
    ).all()
    ingested: dict[str, datetime] = {}
    uri_by_report: dict[str, str] = {}
    for report_id, uri, created_at in reports:
        if not uri:
            continue
        uri_by_report[str(report_id)] = uri
        key = _call_key(Path(uri))
        when = _aware(created_at) if created_at is not None else datetime.now(timezone.utc)
        if key not in ingested or when > ingested[key]:
            ingested[key] = when

    held: set[str] = set()
    held_case_ids = [str(case_id) for case_id in session.execute(select(Case.id).where(Case.legal_hold.is_(True))).scalars()]
    if held_case_ids:
        alert_sources = session.execute(
            select(Alert.source_type, Alert.source_id).where(Alert.case_id.in_(held_case_ids))
        ).all()
        for source_type, source_id in alert_sources:
            if str(source_type or "").startswith("qa_report") and str(source_id) in uri_by_report:
                held.add(_call_key(Path(uri_by_report[str(source_id)])))

    held_case_uuids = [UUID(case_id) for case_id in held_case_ids]
    linked = []
    if held_case_uuids:
        linked = list(session.execute(
            select(case_recordings.c.recording_id).where(case_recordings.c.case_id.in_(held_case_uuids))
        ).scalars())
    condition = Recording.legal_hold.is_(True)
    if linked:
        condition = or_(condition, Recording.id.in_(linked))
    for storage_uri in session.execute(select(Recording.storage_uri).where(condition)).scalars():
        if storage_uri:
            held.add(_call_key(Path(str(storage_uri))))
    return ingested, held


class QAMonitorService:
    def __init__(self, session_factory: sessionmaker, ffmpeg_manager: FFmpegManager) -> None:
        self._session_factory = session_factory
        self._analyzer = AudioAssuranceAnalyzer(ffmpeg_manager)
        self._ffmpeg_manager = ffmpeg_manager
        self._jobs: dict[str, _JobHandle] = {}
        self._lock = threading.Lock()
        self._retention_last: dict[str, float] = {}

    def running_job_ids(self) -> list[str]:
        with self._lock:
            return list(self._jobs.keys())

    def start(self, job_id) -> None:
        job_key = str(job_id)
        with self._lock:
            if job_key in self._jobs:
                return
            stop_event = threading.Event()
            t = threading.Thread(target=self._run_job_loop, args=(job_id, stop_event), daemon=True)
            self._jobs[job_key] = _JobHandle(thread=t, stop_event=stop_event)
            t.start()

    def stop(self, job_id) -> None:
        job_key = str(job_id)
        with self._lock:
            handle = self._jobs.get(job_key)
            if handle is None:
                return
            handle.stop_event.set()

        handle.thread.join(timeout=10)

        with self._lock:
            self._jobs.pop(job_key, None)

    def stop_all(self) -> None:
        for job_key in self.running_job_ids():
            self.stop(job_key)

    def _run_job_loop(self, job_id, stop_event: threading.Event) -> None:
        poll_seconds = 5
        while not stop_event.is_set():
            try:
                self._scan_once(job_id)
            except Exception:
                try:
                    print(f"[MONITOR] Job {job_id} scan failed:\n{traceback.format_exc()}")
                except Exception:
                    pass
            stop_event.wait(poll_seconds)

    def _scan_once(self, job_id) -> None:
        session: Session = self._session_factory()
        try:
            job_repo = QAMonitoringJobRepository(session)
            proc_repo = QAProcessedFileRepository(session)
            report_repo = QAReportRepository(session)
            mu_ident_repo = MonitoredUserIdentifierRepository(session)

            job = job_repo.get(job_id)
            if job is None or not job.active:
                return

            # Cache these early so we don't touch expired ORM attributes after commits.
            job_pk = getattr(job, "id", None)
            job_id_str = str(job_pk) if job_pk is not None else str(job_id)
            job_name = str(getattr(job, "name", "") or "")
            job_type_value = str(getattr(job, "job_type", "") or "")

            copy_root = (get_app_setting_str(session, "monitoring.copy_root", "") or "").strip()
            min_age_seconds = int(get_app_setting_int(session, "monitoring.min_file_age_seconds", 3))
            max_files_per_scan = int(get_app_setting_int(session, "monitoring.max_files_per_scan", 2))

            cfg = getattr(job, "config", None) or {}
            # QA assurance is a baseline requirement for monitored calls: always run it so the QA dashboard
            # can show every monitored call regardless of job type (QA/Surveillance/Risk).
            apply_qa = True

            thresholds = load_qa_thresholds(session) if apply_qa else {}

            monitor_path = Path(job.monitor_path)
            logger.info(f"[Monitor] Scanning job '{job_name}' at {monitor_path}")

            if not monitor_path.exists() or not monitor_path.is_dir():
                logger.warning(f"[Monitor] Path does not exist or is not a directory: {monitor_path}")
                return

            red_dir = Path(job.red_folder)
            amber_dir = Path(job.amber_folder)
            green_dir = Path(job.green_folder)
            red_dir.mkdir(parents=True, exist_ok=True)
            amber_dir.mkdir(parents=True, exist_ok=True)
            green_dir.mkdir(parents=True, exist_ok=True)

            processed_root = monitor_path / "processed"
            pass_dir = processed_root / "pass"
            fail_dir = processed_root / "fail"
            pass_dir.mkdir(parents=True, exist_ok=True)
            fail_dir.mkdir(parents=True, exist_ok=True)

            # Process new files
            recursive = bool(cfg.get("recursive", True))

            # Get candidates - recursively if enabled
            if recursive:
                candidates = monitor_path.rglob("*")  # Recursive search
            else:
                candidates = monitor_path.iterdir()  # Only root folder

            processed_this_scan = 0
            logger.info(f"[Monitor] Starting scan for audio files (recursive={recursive})")

            for file_path in candidates:
                if max_files_per_scan > 0 and processed_this_scan >= max_files_per_scan:
                    break
                try:
                    if not file_path.is_file():
                        continue
                except Exception:
                    continue

                if file_path.name.startswith("."):
                    continue

                # Ignore internal folders (and anything already routed)
                try:
                    rel_parts = {p.lower() for p in file_path.relative_to(monitor_path).parts}
                    if {"processed", "pass", "fail"} & rel_parts:
                        continue
                except Exception:
                    pass

                ext = file_path.suffix.lower()
                if ext not in {".wav", ".mp3", ".m4a", ".flac", ".ogg", ".aac"}:
                    continue

                try:
                    stat = file_path.stat()
                except Exception:
                    # Common on Windows/network shares while file is still being written.
                    continue

                # Skip very new files to avoid processing while still copying/writing.
                try:
                    if min_age_seconds > 0 and (time.time() - float(stat.st_mtime)) < float(min_age_seconds):
                        continue
                except Exception:
                    pass

                signature = proc_repo.find_by_signature(
                    monitoring_job_id=job.id,
                    source_path=str(file_path),
                    file_size=int(stat.st_size),
                    mtime=int(stat.st_mtime),
                )
                if signature is not None:
                    logger.debug(f"[Monitor] Already processed: {file_path.name}")
                    continue

                logger.info(f"[Monitor] Found new file: {file_path} ({stat.st_size / 1024 / 1024:.1f} MB)")
                # Other copies of this call. The transcript is written beside the archived audio, then copied here too.
                extra_audio: list[Path] = []

                # Optional global copy for monitored calls
                if copy_root:
                    try:
                        safe_job_name = "".join([c if c.isalnum() or c in {"-", "_", " "} else "_" for c in (job.name or "job")]).strip() or "job"
                        dest_dir = Path(copy_root) / safe_job_name
                        dest_dir.mkdir(parents=True, exist_ok=True)
                        dest_path = dest_dir / file_path.name
                        if dest_path.exists():
                            dest_path = dest_dir / f"{file_path.stem}.{int(time.time())}{file_path.suffix}"
                        shutil.copy2(file_path, dest_path)
                        _copy_metadata(file_path, dest_path)
                        extra_audio.append(dest_path)
                    except Exception:
                        pass

                report = {}
                rag_status = "green"
                priority = "low"
                fail_reasons: list[str] = []

                if apply_qa:
                    # Ensure WAV for analysis
                    try:
                        settings = get_settings()
                        analysis_dir = Path(settings.PROCESSED_DIR) / "monitoring" / job_id_str / "qa_analysis"
                        wav_path = self._analyzer.ensure_wav(file_path, analysis_dir)
                        report, _sr = self._analyzer.analyze_wav(wav_path)
                        rag_status, priority, fail_reasons = evaluate_rag_and_reasons(report, thresholds)
                    except Exception:
                        report = {"duration_sec": 0.0, "speech_present": False}
                        rag_status = "red"
                        priority = "high"
                        fail_reasons = ["Could not read audio"]
                        try:
                            print(f"[MONITOR] QA analysis failed for {file_path}:\n{traceback.format_exc()}")
                        except Exception:
                            pass

                report_payload = report.get("global") if "global" in report else report
                try:
                    report_payload = dict(report_payload or {})
                except Exception:
                    report_payload = {"value": report_payload}

                try:
                    sidecar = self._load_sidecar_metadata_for_audio(file_path)
                    if sidecar is not None:
                        report_payload["sidecar_metadata"] = sidecar

                        technology_id = None
                        criteria = None
                        try:
                            cfg = getattr(job, "config", None) or {}
                            if isinstance(cfg, dict):
                                tid = cfg.get("technology_id")
                                if tid:
                                    technology_id = str(tid)
                        except Exception:
                            pass

                        # Fallback to folder-level mapping
                        try:
                            if not technology_id:
                                folder_id = getattr(job, "folder_id", None)
                                if folder_id:
                                    folder_pk = folder_id
                                    try:
                                        if isinstance(folder_id, str):
                                            folder_pk = UUID(folder_id)
                                    except Exception:
                                        folder_pk = folder_id
                                    folder = session.get(Folder, folder_pk)
                                    technology_id = getattr(folder, "technology_id", None) if folder is not None else None
                        except Exception:
                            technology_id = None

                        technology = session.get(Technology, technology_id) if technology_id else None
                        criteria = getattr(technology, "criteria", None) if technology is not None else None

                        mapped = self._extract_display_fields_from_sidecar(sidecar=sidecar, criteria=criteria)
                        if mapped:
                            report_payload["mapped_metadata"] = mapped

                        attribution = self._match_monitored_user_from_sidecar(
                            sidecar=sidecar,
                            technology_id=str(technology_id) if technology_id else None,
                            criteria=criteria,
                            mu_ident_repo=mu_ident_repo,
                        )
                        if attribution is not None:
                            report_payload["monitored_user"] = attribution
                except Exception:
                    pass

                # Route file (QA routing only if enabled)
                target_dir = green_dir
                if apply_qa:
                    if rag_status == "red":
                        target_dir = red_dir
                    elif rag_status == "amber":
                        target_dir = amber_dir

                move_name = file_path.name
                try:
                    # Avoid Windows MAX_PATH issues by shortening extremely long filenames.
                    if len(move_name) > 180 or len(str(target_dir / move_name)) > 240:
                        move_name = f"{uuid4().hex}{file_path.suffix.lower()}"
                except Exception:
                    pass

                final_target_path = (target_dir / move_name)
                try:
                    if final_target_path.exists():
                        # avoid overwrite
                        final_target_path = target_dir / f"{uuid4().hex}{file_path.suffix.lower()}"
                except Exception:
                    pass

                # Assurance-style pass/fail routing (in addition to red/amber/green routing)
                pass_fail_target_dir = pass_dir if rag_status == "green" else fail_dir
                pass_fail_target_path = pass_fail_target_dir / move_name
                try:
                    if pass_fail_target_path.exists():
                        pass_fail_target_path = pass_fail_target_dir / f"{uuid4().hex}{file_path.suffix.lower()}"
                    shutil.copy2(file_path, pass_fail_target_path)
                    _copy_metadata(file_path, pass_fail_target_path)
                    extra_audio.append(pass_fail_target_path)
                except Exception:
                    pass

                qa_report = report_repo.create(
                    monitoring_job_id=job_pk,
                    filename=file_path.name,
                    source_uri=str(final_target_path),
                    assurance_pass=(rag_status == "green"),
                    rag_status=rag_status,
                    priority=priority,
                    fail_reasons=fail_reasons,
                    report=report_payload,
                )
                # Create alerts so dashboards show what was processed.
                # A monitored folder may need to appear in both QA and Surveillance.
                try:
                    alert_repo = AlertRepository(session)

                    # Always create QA outcome alerts when QA is enabled.
                    if apply_qa:
                        existing = alert_repo.find_by_source(source_type="qa_report", source_id=str(qa_report.id))
                        if existing is None:
                            alert_type = "qa_fail" if rag_status != "green" else "qa_pass"
                            alert_repo.create(
                                alert_type=alert_type,
                                severity=rag_status,
                                monitoring_job_id=job_id_str,
                                monitoring_job_name=job_name,
                                job_type="QA",
                                filename=file_path.name,
                                source_uri=str(final_target_path),
                                source_type="qa_report",
                                source_id=str(qa_report.id),
                                notes=", ".join(fail_reasons or []) or None,
                            )
                except Exception:
                    pass

                proc_repo.create(
                    monitoring_job_id=job_pk,
                    source_path=str(file_path),
                    file_size=int(stat.st_size),
                    mtime=int(stat.st_mtime),
                    rag_status=rag_status,
                    priority=priority,
                )

                # Commit early so dashboards populate immediately (QAReport + alert + processed signature)
                # even if transcription/lexicon/LLM takes a long time.
                try:
                    session.commit()
                except Exception:
                    try:
                        print(f"[MONITOR] Early commit failed for {file_path}:\n{traceback.format_exc()}")
                    except Exception:
                        pass
                    try:
                        session.rollback()
                    except Exception:
                        pass

                # Move the source file after the DB rows have been committed.
                # If a commit fails, we don't want to silently lose the QAReport while still moving the file.
                try:
                    if not file_path.exists():
                        continue
                    if os.name == "nt":
                        def _win_long_path(p: Path) -> str:
                            s = str(p)
                            if not s:
                                return s
                            if s.startswith("\\\\?\\"):
                                return s
                            if s.startswith("\\\\"):
                                return "\\\\?\\UNC\\" + s.lstrip("\\")
                            return "\\\\?\\" + s

                        # Retry a few times: Windows can briefly report not-found due to AV scans/locks.
                        for attempt in range(4):
                            try:
                                os.replace(_win_long_path(file_path), _win_long_path(final_target_path))
                                break
                            except FileNotFoundError:
                                if attempt >= 3:
                                    raise
                                time.sleep(0.2 * (attempt + 1))
                    else:
                        file_path.replace(final_target_path)
                    if final_target_path.exists() and not file_path.exists():
                        _move_metadata(file_path, final_target_path)
                except Exception:
                    try:
                        # Fallback: shutil.move can succeed where os.replace fails on Windows edge cases.
                        if not file_path.exists():
                            continue
                        src = str(file_path)
                        dst = str(final_target_path)
                        if os.name == "nt":
                            def _win_long_path(p: Path) -> str:
                                s = str(p)
                                if not s:
                                    return s
                                if s.startswith("\\\\?\\"):
                                    return s
                                if s.startswith("\\\\"):
                                    return "\\\\?\\UNC\\" + s.lstrip("\\")
                                return "\\\\?\\" + s

                            src = _win_long_path(file_path)
                            dst = _win_long_path(final_target_path)
                        shutil.move(src, dst)
                        if final_target_path.exists() and not file_path.exists():
                            _move_metadata(file_path, final_target_path)
                    except Exception:
                        try:
                            print(f"[MONITOR] Move failed from {file_path} -> {final_target_path}:\n{traceback.format_exc()}")
                        except Exception:
                            pass
                    except Exception:
                        pass

                processed_this_scan += 1

                # Optional: full ingestion pipeline (Recording + transcription + lexicons + LLM)
                # so monitored-folder calls can be reviewed like uploads.
                try:
                    apply_transcription = bool(cfg.get("apply_transcription", True))  # Default: ON
                    apply_lexicon = bool(cfg.get("apply_lexicon", False))
                    apply_llm = bool(cfg.get("apply_llm", False))
                    already = _transcript_beside(final_target_path) or _transcript_beside(file_path)
                    if apply_transcription and (already or _capture_already_transcribes()):
                        logger.info(
                            "[Monitor] %s already has a transcript%s; not running Whisper",
                            file_path.name,
                            " in Auden Capture" if not already else f" at {already.name}",
                        )
                        apply_transcription = False
                        apply_lexicon = False
                        apply_llm = False
                    if apply_transcription or apply_lexicon or apply_llm:
                        storage_uri = get_storage_uri(final_target_path)

                        # Run heavy ingestion in a separate session so we don't hold a DB connection
                        # for the entire monitor loop and risk exhausting the pool.
                        ingest_session: Session = self._session_factory()
                        try:
                            recording_repo = RecordingRepository(ingest_session)
                            recording = recording_repo.create_recording(
                                project_id=None,
                                uploader_id=None,
                                original_filename=file_path.name,
                                storage_uri=storage_uri,
                                source_format=(final_target_path.suffix.lower().lstrip(".") or "wav"),
                                mime_type=None,
                                uploaded_at=datetime.now(timezone.utc),
                                extra={
                                    "monitoring_job_id": job_id_str,
                                    "monitoring_job_name": job_name,
                                },
                            )

                            conversion_repo = ConversionJobRepository(ingest_session)
                            conversion_job = conversion_repo.create_job(recording_id=recording.id)

                            transcription_repo = TranscriptionJobRepository(ingest_session)
                            model_size = str(cfg.get("model_size", "base") or "base")
                            language = cfg.get("language")
                            translate = bool(cfg.get("translate", False))
                            transcription_job = transcription_repo.create_job(
                                recording_id=recording.id,
                                conversion_job_id=conversion_job.id,
                                model_size=model_size,
                                language=language,
                                translate=translate,
                            )

                            lexicons = []
                            if apply_lexicon:
                                lexicon_ids = cfg.get("lexicon_ids")
                                if isinstance(lexicon_ids, list) and lexicon_ids:
                                    try:
                                        ids = [UUID(str(x).strip()) for x in lexicon_ids if str(x).strip()]
                                        lexicons = list(LexiconRepository(ingest_session).get_many(ids))
                                    except Exception:
                                        lexicons = []

                            logger.info(f"[Monitor] Transcribing {file_path.name} with WhisperX...")
                            try:
                                pipeline = TranscriptionPipeline(self._ffmpeg_manager)
                                result = pipeline.run(
                                    session=ingest_session,
                                    recording_id=recording.id,
                                    conversion_job_id=conversion_job.id,
                                    transcription_job_id=transcription_job.id,
                                    model_size=model_size,
                                    language=language,
                                    translate=translate,
                                    lexicons=lexicons,
                                )
                                logger.info(f"[Monitor] ✓ Transcription complete: {len(result.segments)} segments")
                                ingest_session.commit()
                                logger.info(f"[Monitor] ✓ Transcript saved to database")
                            except Exception as e:
                                logger.error(f"[Monitor] ✗ Transcription FAILED: {str(e)}")
                                logger.error(f"[Monitor] Error details: {traceback.format_exc()}")
                                raise

                            # Keep the transcript in the same folder as the audio and its metadata.
                            try:
                                transcript_path = final_target_path.with_suffix(".txt")
                                transcript_path.write_text(getattr(result, "transcript_text", "") or "", encoding="utf-8")
                                logger.info("[Monitor] Transcript stored beside %s", final_target_path.name)
                                for extra in extra_audio:
                                    try:
                                        if extra.is_file():
                                            shutil.copy2(transcript_path, extra.with_suffix(".txt"))
                                    except OSError:
                                        logger.warning("Could not copy transcript beside %s", extra)
                            except Exception:
                                logger.warning("Could not store transcript beside %s", final_target_path, exc_info=True)

                            if apply_llm:
                                try:
                                    # Import locally to avoid circular imports.
                                    from backend.api.routes.llm import analyze_recording_transcript

                                    asyncio.run(analyze_recording_transcript(recording.id, db=ingest_session))
                                except Exception:
                                    pass

                            # Ensure there is a Surveillance alert that links to the recording
                            # so the dashboard can open/acknowledge/send-to-case.
                            alert_repo = AlertRepository(ingest_session)
                            existing_rec = alert_repo.find_by_source(source_type="recording_monitor", source_id=str(recording.id))
                            if existing_rec is None:
                                alert_repo.create(
                                    alert_type="monitored_call",
                                    severity=rag_status,
                                    monitoring_job_id=job_id_str,
                                    monitoring_job_name=job_name,
                                    job_type="Surveillance",
                                    filename=file_path.name,
                                    source_uri=str(final_target_path),
                                    source_type="recording_monitor",
                                    source_id=str(recording.id),
                                )

                            try:
                                ingest_session.commit()
                            except Exception:
                                try:
                                    ingest_session.rollback()
                                except Exception:
                                    pass
                        finally:
                            try:
                                ingest_session.close()
                            except Exception:
                                pass
                except Exception:
                    try:
                        print(f"[MONITOR] Ingestion pipeline failed for {file_path}:\n{traceback.format_exc()}")
                    except Exception:
                        pass

                # Commit any ingestion artifacts (Recording, transcript, lexicon hits, LLM, alerts)
                try:
                    session.commit()
                except Exception:
                    try:
                        print(f"[MONITOR] Final commit failed for {file_path}:\n{traceback.format_exc()}")
                    except Exception:
                        pass
                    try:
                        session.rollback()
                    except Exception:
                        pass

            # Retention cleanup
            self._run_retention_cleanup(session, job)

        finally:
            session.close()

    def _run_retention_cleanup(self, session: Session, job, *, force: bool = False) -> None:
        """Delete routed files older than the retention period.

        A file is kept when its call is on legal hold: the recording itself, a case
        the recording is linked to, or a case one of its alerts is attached to. Age
        counts from when Review ingested the call (its QA report), not from the
        file's own timestamp, which routing preserves from the source. Files of one
        call (audio, metadata, transcript) share a base name and are kept or
        deleted together. If the database cannot be read, nothing is deleted.
        """
        job_key = str(getattr(job, "id", ""))
        now = time.monotonic()
        last = self._retention_last.get(job_key)
        if not force and last is not None and now - last < RETENTION_INTERVAL_SECONDS:
            return
        self._retention_last[job_key] = now

        retention_days = self._effective_retention_days(session, job)
        cutoff = datetime.now(timezone.utc) - timedelta(days=int(retention_days))
        monitor_path = Path(job.monitor_path)
        processed_root = monitor_path / "processed"
        pass_dir = processed_root / "pass"
        fail_dir = processed_root / "fail"

        try:
            ingested, held = _retention_facts(session, job)
        except Exception:
            logger.exception("Retention skipped for job %s: could not read holds and ingest times", job_key)
            return

        for folder in [job.red_folder, job.amber_folder, job.green_folder, str(pass_dir), str(fail_dir)]:
            p = Path(folder)
            if not p.exists() or not p.is_dir():
                continue
            for f in p.iterdir():
                if not f.is_file():
                    continue
                try:
                    key = _call_key(f)
                    if key in held:
                        continue
                    received = ingested.get(key) or _file_received_at(f)
                    if received < cutoff:
                        f.unlink(missing_ok=True)
                except Exception:
                    continue

    def _effective_retention_days(self, session: Session, job) -> int:
        # Precedence:
        # Folder.retention_days -> Organisation.retention_days -> Site.retention_days -> job.retention_days
        try:
            folder_id = getattr(job, "folder_id", None)
            if folder_id:
                folder = session.get(Folder, folder_id)
                if folder is not None:
                    v = getattr(folder, "retention_days", None)
                    if v is not None:
                        n = int(v)
                        if n > 0:
                            return n

                    org = session.get(Organisation, getattr(folder, "organisation_id", None))
                    if org is not None:
                        v = getattr(org, "retention_days", None)
                        if v is not None:
                            n = int(v)
                            if n > 0:
                                return n

                        site = session.get(Site, getattr(org, "site_id", None))
                        if site is not None:
                            v = getattr(site, "retention_days", None)
                            if v is not None:
                                n = int(v)
                                if n > 0:
                                    return n
        except Exception:
            pass

        try:
            n = int(getattr(job, "retention_days", 3) or 3)
            return n if n > 0 else 3
        except Exception:
            return 3

    def _load_sidecar_metadata_for_audio(self, audio_path: Path) -> dict | None:
        try:
            xml_path = audio_path.with_suffix(".xml")
            if not xml_path.exists():
                xml_path = audio_path.with_suffix(".XML")
            if not xml_path.exists() or not xml_path.is_file():
                return None
        except Exception:
            return None

        parsed = self._parse_verba_xml(xml_path)
        if parsed is None:
            return None
        return {
            "format": "verint_verba_xml",
            "path": str(xml_path),
            "fields": parsed,
        }

    def _parse_verba_xml(self, xml_path: Path) -> dict | None:
        try:
            tree = ET.parse(str(xml_path))
            root = tree.getroot()
        except Exception:
            return None

        out: dict[str, str] = {}
        try:
            for el in root.iter():
                try:
                    tag = str(getattr(el, "tag", "") or "")
                    if "}" in tag:
                        tag = tag.split("}", 1)[1]
                    tag = tag.strip()
                    if not tag:
                        continue
                    text = str(getattr(el, "text", "") or "").strip()
                    if not text:
                        continue
                    if tag not in out:
                        out[tag] = text
                except Exception:
                    continue
        except Exception:
            return None
        return out

    def _match_monitored_user_from_sidecar(
        self,
        *,
        sidecar: dict,
        technology_id: str | None,
        criteria: dict | None,
        mu_ident_repo: MonitoredUserIdentifierRepository,
    ) -> dict | None:
        if not technology_id:
            return None
        if not isinstance(sidecar, dict):
            return None

        fields = sidecar.get("fields")
        if not isinstance(fields, dict):
            return None

        # Case-insensitive matching + optional aliases lets us onboard new systems
        # with a simple mapping file stored in Technology.criteria.
        fields_lc: dict[str, str] = {}
        try:
            for k, v in fields.items():
                ks = str(k).strip()
                if not ks:
                    continue
                fields_lc[ks.lower()] = str(v).strip() if v is not None else ""
        except Exception:
            fields_lc = {}

        user_id_field = None
        user_id_fields = None
        field_aliases = None
        if isinstance(criteria, dict):
            user_id_field = criteria.get("user_id_field")
            user_id_fields = criteria.get("user_id_fields")
            field_aliases = criteria.get("field_aliases")

        alias_lc: dict[str, str] = {}
        if isinstance(field_aliases, dict):
            try:
                for k, v in field_aliases.items():
                    ks = str(k).strip().lower()
                    vs = str(v).strip().lower()
                    if ks and vs:
                        alias_lc[ks] = vs
            except Exception:
                alias_lc = {}

        # Option A: single field configured per-technology.
        if isinstance(user_id_field, str) and user_id_field.strip():
            user_id_fields = [user_id_field.strip()]

        if not isinstance(user_id_fields, list) or not user_id_fields:
            user_id_fields = [
                "agent_id",
                "source_caller_id",
                "destination_caller_id",
                "recorded_uid",
                "source_user_id",
                "destination_user_id",
                "native_call_id",
            ]

        candidates: list[dict] = []
        for key in user_id_fields:
            try:
                raw_key = str(key).strip()
                if not raw_key:
                    continue

                lookup_key = alias_lc.get(raw_key.lower(), raw_key.lower())

                s = fields_lc.get(lookup_key)
                if s is None:
                    # Fallback to exact key lookup for safety
                    v = fields.get(raw_key)
                    s = str(v).strip() if v is not None else ""
                if not s:
                    continue
                candidates.append({"field": raw_key, "value": s})
            except Exception:
                continue

        matched = None
        for c in candidates:
            # Canonical linkage: external user id equals monitored_users.company_user_id
            try:
                stmt = select(MonitoredUser).where(MonitoredUser.company_user_id == c["value"]).limit(1)
                mu = mu_ident_repo.session.execute(stmt).scalars().first()
                if mu is not None:
                    matched = {"monitored_user_id": str(mu.id), "technology_id": technology_id, **c}
                    break
            except Exception:
                pass

            ident = mu_ident_repo.find_by_technology_and_external_id(
                technology_id=technology_id,
                external_user_id=c["value"],
            )
            if ident is not None:
                matched = {"monitored_user_id": str(ident.monitored_user_id), "technology_id": technology_id, **c}
                break

        # Persist candidates even when no match yet (useful while tuning mappings)
        if matched is None:
            return {"technology_id": technology_id, "candidates": candidates}
        return matched

    def _extract_display_fields_from_sidecar(self, *, sidecar: dict, criteria: dict | None) -> dict:
        if not isinstance(sidecar, dict):
            return {}

        fields = sidecar.get("fields")
        if not isinstance(fields, dict):
            return {}

        display_fields = None
        field_aliases = None
        if isinstance(criteria, dict):
            display_fields = criteria.get("display_fields")
            field_aliases = criteria.get("field_aliases")

        if not isinstance(display_fields, list) or not display_fields:
            return {}

        fields_lc: dict[str, str] = {}
        try:
            for k, v in fields.items():
                ks = str(k).strip()
                if not ks:
                    continue
                fields_lc[ks.lower()] = str(v).strip() if v is not None else ""
        except Exception:
            fields_lc = {}

        alias_lc: dict[str, str] = {}
        if isinstance(field_aliases, dict):
            try:
                for k, v in field_aliases.items():
                    ks = str(k).strip().lower()
                    vs = str(v).strip().lower()
                    if ks and vs:
                        alias_lc[ks] = vs
            except Exception:
                alias_lc = {}

        out: dict[str, str] = {}
        for item in display_fields:
            if not isinstance(item, dict):
                continue
            key = str(item.get("key") or "").strip()
            source = str(item.get("source") or "").strip()
            if not key or not source:
                continue

            lookup_key = alias_lc.get(source.lower(), source.lower())
            val = fields_lc.get(lookup_key)
            if val is None:
                v = fields.get(source)
                val = str(v).strip() if v is not None else ""

            if val:
                out[key] = val

        return out
