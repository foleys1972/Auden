"""Auden Oversight's connection to Auden Capture.

Review asks to join with the console address. An admin approves it under
Integrations, Recorders, Join requests. Review then reads call metadata,
transcripts, chat text and the audio from that console. The audio stays in
the Capture archive.
"""
from __future__ import annotations

import json
import socket
import threading
import urllib.error
import urllib.request
from pathlib import Path
from typing import Any

from backend.config import settings
from backend.utils.paths import VAR_DIR

_lock = threading.Lock()
_state: dict[str, Any] = {
    "console_url": "",
    "connected": False,
    "pending": False,
    "message": "Auden Capture is not configured",
}
_stop = threading.Event()
_thread: threading.Thread | None = None


def _link_path() -> Path:
    return Path(VAR_DIR) / "capture_link.json"


def _load() -> dict[str, Any]:
    path = _link_path()
    if not path.is_file():
        return {}
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except Exception:
        return {}


def _save(data: dict[str, Any]) -> None:
    path = _link_path()
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(data), encoding="utf-8")


def _set(**kwargs: Any) -> None:
    with _lock:
        _state.update(kwargs)


def status() -> dict[str, Any]:
    with _lock:
        return dict(_state)


def _request(method: str, url: str, *, body: dict | None = None, headers: dict | None = None, timeout: int = 20):
    data = None if body is None else json.dumps(body).encode("utf-8")
    req = urllib.request.Request(url, data=data, method=method)
    req.add_header("Accept", "application/json")
    if body is not None:
        req.add_header("Content-Type", "application/json")
    for key, value in (headers or {}).items():
        req.add_header(key, value)
    try:
        with urllib.request.urlopen(req, timeout=timeout) as res:
            raw = res.read()
            if not raw:
                return res.status, None
            ctype = res.headers.get("Content-Type", "")
            if "json" in ctype or raw[:1] in (b"{", b"["):
                return res.status, json.loads(raw.decode("utf-8"))
            return res.status, raw
    except urllib.error.HTTPError as err:
        detail = err.read().decode("utf-8", errors="replace")
        try:
            parsed = json.loads(detail)
            message = parsed.get("error") or parsed.get("message") or detail
        except Exception:
            message = detail or str(err.reason)
        raise RuntimeError(f"{err.code}: {message}") from err


def _name() -> str:
    host = socket.gethostname().lower()
    safe = "".join(c if c.isalnum() or c == "-" else "-" for c in host).strip("-") or "review"
    return f"oversight-{safe}"[:63]


def _join(console: str, saved: dict) -> dict:
    if saved.get("token") and saved.get("console_url") == console:
        return saved
    if saved.get("join_id") and saved.get("join_secret") and saved.get("console_url") == console:
        return saved
    _code, body = _request("POST", f"{console}/api/join", body={
        "role": "oversight",
        "name": _name(),
        "hostname": socket.gethostname(),
        "version": "0.1.0",
    })
    if not isinstance(body, dict):
        raise RuntimeError("Auden Capture did not accept the join request")
    saved = {
        "console_url": console,
        "join_id": body.get("id"),
        "join_secret": body.get("secret"),
        "code": body.get("code"),
    }
    _save(saved)
    return saved


def _poll(console: str, saved: dict) -> dict:
    if saved.get("token"):
        return saved
    _code, body = _request(
        "GET",
        f"{console}/api/join/{saved['join_id']}",
        headers={"X-Join-Secret": saved["join_secret"]},
    )
    if not isinstance(body, dict):
        return saved
    if body.get("token"):
        saved = {**saved, "token": body["token"], "recorder_name": (body.get("recorder") or {}).get("name")}
        _save(saved)
    elif body.get("status") == "pending":
        code = saved.get("code") or ""
        _set(pending=True, connected=False, message=f"Waiting for approval in Auden Capture. Code {code}".strip())
    elif body.get("status") == "rejected":
        _set(pending=False, connected=False, message="The join request was rejected in Auden Capture")
    return saved


def _beat(console: str, token: str) -> None:
    # Capture shows activeCalls as the calls being transcribed, and sipListening as the transcription engine
    try:
        from backend.services import capture_transcription
        work = capture_transcription.status()
    except Exception:
        work = {"active": 0, "engine": None}
    _code, reply = _request(
        "POST",
        f"{console}/api/ingest/heartbeat",
        body={"hostname": socket.gethostname(), "version": "0.2.0", "activeCalls": work.get("active", 0), "spoolSessions": 0,
              # the engine, or why it is not working (shown on Capture's Health and Topology pages)
              "sipListening": work.get("engine") or work.get("error") or ""},
        headers={"Authorization": f"Bearer {token}"},
    )
    if isinstance(reply, dict) and reply.get("pace") is not None:
        try:
            from backend.services import capture_transcription
            capture_transcription.set_pace(reply["pace"])
            capture_transcription.set_policy(reply.get("policy"))
        except Exception:
            pass


def _capture(method: str, path: str, body: dict | None = None):
    saved = _load()
    token = saved.get("token")
    console = str(saved.get("console_url") or "").rstrip("/")
    if not token or not console:
        raise RuntimeError(status().get("message") or "Auden Capture is not connected")
    _code, payload = _request(
        method, f"{console}{path}", body=body,
        headers={"Authorization": f"Bearer {token}"}, timeout=120,
    )
    return payload


def capture_get(path: str):
    return _capture("GET", path)


def capture_post(path: str, body: dict):
    return _capture("POST", path, body)


def capture_download(path: str, dest: str, timeout: int = 600) -> int:
    """Streams a file from Capture (e.g. one side of a call) to dest. Returns the bytes written."""
    saved = _load()
    token = saved.get("token")
    console = str(saved.get("console_url") or "").rstrip("/")
    if not token or not console:
        raise RuntimeError(status().get("message") or "Auden Capture is not connected")
    req = urllib.request.Request(f"{console}{path}", method="GET")
    req.add_header("Authorization", f"Bearer {token}")
    written = 0
    try:
        with urllib.request.urlopen(req, timeout=timeout) as res, open(dest, "wb") as out:
            while True:
                chunk = res.read(1 << 20)
                if not chunk:
                    break
                out.write(chunk)
                written += len(chunk)
    except urllib.error.HTTPError as err:
        raise RuntimeError(f"{err.code}: {err.read().decode('utf-8', errors='replace')[:300]}") from err
    return written


def connected() -> bool:
    """A token is held: Capture approved this server."""
    saved = _load()
    return bool(saved.get("token") and saved.get("console_url"))


def _loop(console: str) -> None:
    while not _stop.is_set():
        try:
            saved = _load()
            if saved.get("console_url") not in (None, "", console):
                saved = {}
            saved = _join(console, saved)
            saved = _poll(console, saved)
            token = saved.get("token")
            if token:
                _beat(console, token)
                _set(console_url=console, connected=True, pending=False, message="Connected to Auden Capture")
                _stop.wait(10)
            else:
                _stop.wait(5)
        except Exception as err:
            _set(console_url=console, connected=False, pending=False, message=str(err))
            _stop.wait(10)


def configure(console_url: str) -> dict[str, Any]:
    """Point Oversight at a Capture console. An admin still has to approve the join."""
    global _thread
    console = str(console_url or "").strip().rstrip("/")
    if not console.startswith("http://") and not console.startswith("https://"):
        raise RuntimeError("Console address must start with http:// or https://")
    _stop.set()
    if _thread and _thread.is_alive():
        _thread.join(timeout=2)
    _stop.clear()
    saved = _load()
    if saved.get("console_url") != console:
        _save({"console_url": console})
    _set(console_url=console, connected=False, pending=True, message="Asking Auden Capture to accept Auden Oversight")
    _thread = threading.Thread(target=_loop, args=(console,), name="capture-link", daemon=True)
    _thread.start()
    return status()


def start() -> None:
    url = (getattr(settings, "CAPTURE_CONSOLE_URL", None) or "").strip()
    saved = _load()
    if not url:
        url = str(saved.get("console_url") or "").strip()
    if url:
        configure(url)
    else:
        _set(message="Auden Capture is not configured. Set the console address to review its calls.")
