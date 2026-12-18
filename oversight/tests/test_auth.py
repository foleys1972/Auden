"""Signing in, what each role may do, and that nothing is open by default."""
from __future__ import annotations

import pytest
from fastapi.routing import APIRoute
from fastapi.testclient import TestClient
from starlette.websockets import WebSocketDisconnect

from backend.repositories.alert import AlertRepository
from backend.services import auth
from tests.conftest import ADMIN, PASSWORD

# The only endpoints anyone may call without signing in.
OPEN = {
    ("GET", "/"), ("GET", "/health"), ("GET", "/auth/status"),
    ("POST", "/auth/setup"), ("POST", "/auth/login"), ("POST", "/auth/logout"),
}


def _routes() -> list[tuple[str, str]]:
    from backend.main import app

    found = []
    for route in app.routes:
        if isinstance(route, APIRoute):
            for method in sorted(route.methods - {"HEAD", "OPTIONS"}):
                found.append((method, route.path))
    return sorted(set(found))


@pytest.mark.parametrize("method,path", [r for r in _routes() if r not in OPEN])
def test_every_endpoint_refuses_a_request_without_a_session(anon, method, path):
    url = path.replace("{", "").replace("}", "")
    res = anon.request(method, url)
    assert res.status_code == 401, f"{method} {path} answered {res.status_code} without a session"


def test_log_stream_refuses_a_connection_without_a_session(anon):
    with pytest.raises(WebSocketDisconnect) as refused:
        with anon.websocket_connect("/logs/ws"):
            pass
    assert refused.value.code == 1008


def test_log_stream_refuses_a_role_without_audit_access(sign_in_as):
    with pytest.raises(WebSocketDisconnect) as refused:
        with sign_in_as("reviewer").websocket_connect("/logs/ws"):
            pass
    assert refused.value.code == 1008


def test_log_stream_opens_for_an_administrator(client):
    with client.websocket_connect("/logs/ws") as socket:
        socket.send_text("ping")
        assert socket.receive_text() is not None


# --- setup and sign-in -------------------------------------------------------

def test_setup_is_refused_once_an_account_exists(client, anon):
    assert client.get("/auth/status").json()["setup_required"] is False
    again = anon.post("/auth/setup", json={"username": "intruder", "password": PASSWORD})
    assert again.status_code == 409


def test_me_reports_the_role_and_permissions(client):
    me = client.get("/auth/me").json()
    assert me["username"] == "admin"
    assert me["role"] == "admin"
    assert "users.manage" in me["permissions"]


def test_wrong_password_is_refused_and_right_password_signs_in(client, anon):
    assert anon.post("/auth/login", json={"username": "admin", "password": "not the password"}).status_code == 401
    assert anon.get("/alerts").status_code == 401

    ok = anon.post("/auth/login", json=ADMIN)
    assert ok.status_code == 200
    cookie = ok.headers["set-cookie"].lower()
    assert "httponly" in cookie and "samesite=lax" in cookie
    assert anon.get("/alerts").status_code == 200

    assert anon.post("/auth/logout").status_code == 200
    assert anon.get("/alerts").status_code == 401


def test_secure_cookie_follows_https_and_can_be_forced(client, monkeypatch):
    from backend.api.routes.auth import _sign_in
    from backend.config import settings
    from starlette.requests import Request
    from starlette.responses import Response

    class Db:
        def commit(self):
            pass

    monkeypatch.setattr(auth, "start_session", lambda *args, **kwargs: "token")
    for scheme, forced, expected in (("http", None, False), ("https", None, True), ("http", True, True)):
        monkeypatch.setattr(settings, "SESSION_COOKIE_SECURE", forced)
        request = Request({
            "type": "http", "method": "POST", "scheme": scheme, "path": "/",
            "headers": [], "client": None, "server": ("testserver", 443 if scheme == "https" else 80),
        })
        response = Response()
        _sign_in(request, response, Db(), type("User", (), {"id": "1", "username": "test"})())
        assert ("secure" in response.headers["set-cookie"].lower()) is expected


def test_a_signed_out_session_cannot_be_replayed(client):
    from backend.main import app

    browser = TestClient(app)
    token = browser.post("/auth/login", json=ADMIN).cookies[auth.SESSION_COOKIE]
    browser.post("/auth/logout")

    replay = TestClient(app, cookies={auth.SESSION_COOKIE: token})
    assert replay.get("/auth/me").status_code == 401


def test_account_locks_after_repeated_failures(client, anon):
    client.post("/users", json={"username": "lockme", "password": PASSWORD, "role": "reviewer"})
    for _ in range(5):
        assert anon.post("/auth/login", json={"username": "lockme", "password": "wrong wrong wrong"}).status_code == 401

    locked = anon.post("/auth/login", json={"username": "lockme", "password": PASSWORD})
    assert locked.status_code == 401
    assert "locked" in locked.json()["detail"]

    user_id = next(u["id"] for u in client.get("/users").json() if u["username"] == "lockme")
    assert client.patch(f"/users/{user_id}", json={"unlock": True}).json()["locked"] is False
    assert anon.post("/auth/login", json={"username": "lockme", "password": PASSWORD}).status_code == 200


def test_short_password_is_refused(client):
    res = client.post("/users", json={"username": "shorty", "password": "short", "role": "reviewer"})
    assert res.status_code == 400


def test_passwords_are_stored_hashed(client, db):
    from backend.models.user import User

    stored = db.query(User).filter(User.username == "admin").one().password_hash
    assert stored.startswith("scrypt$")
    assert ADMIN["password"] not in stored


# --- roles -------------------------------------------------------------------

def test_reviewer_can_review_but_not_configure_audit_export_or_delete(sign_in_as, db):
    reviewer = sign_in_as("reviewer")
    assert reviewer.get("/alerts").status_code == 200
    assert reviewer.post("/cases", json={"title": "Reviewer case"}).status_code == 201
    assert reviewer.get("/lexicons").status_code == 200

    assert reviewer.post("/lexicons", json={"name": "x", "phrase": "y"}).status_code == 403
    assert reviewer.put("/settings", json={}).status_code == 403
    assert reviewer.get("/audit").status_code == 403
    assert reviewer.get("/users").status_code == 403
    assert reviewer.get("/reports/calls.csv").status_code == 403
    assert reviewer.put("/capture/console", json={"url": "http://example.invalid"}).status_code == 403

    alert = AlertRepository(db).create(alert_type="llm_flag", severity="red", source_type="test", source_id="role-1")
    db.commit()
    assert reviewer.delete(f"/alerts/{alert.id}").status_code == 403
    assert reviewer.post("/alerts/purge-by-source", json={"source_type": "test", "source_id": "role-1"}).status_code == 403


def test_auditor_reads_everything_and_changes_nothing(sign_in_as):
    auditor = sign_in_as("auditor")
    assert auditor.get("/alerts").status_code == 200
    assert auditor.get("/audit").status_code == 200
    assert auditor.post("/cases", json={"title": "Auditor case"}).status_code == 403
    assert auditor.get("/reports/calls.csv").status_code == 403


def test_supervisor_can_export_and_read_the_audit_trail(sign_in_as):
    supervisor = sign_in_as("supervisor")
    assert supervisor.get("/reports/calls.csv").status_code == 200
    assert supervisor.get("/audit").status_code == 200
    assert supervisor.post("/lexicons", json={"name": "x", "phrase": "y"}).status_code == 403
    assert supervisor.get("/users").status_code == 403


@pytest.mark.parametrize(
    "area,method,path,expected",
    [
        ("review", "GET", "/alerts", "review.read"),
        ("review", "POST", "/alerts/1/acknowledge", "review.write"),
        ("review", "DELETE", "/alerts/1", "review.purge"),
        ("review", "POST", "/calls/surveillance-calls/purge", "review.purge"),
        ("review", "DELETE", "/cases/1/recordings/2", "review.write"),
        ("review", "GET", "/calls/1/audio", "playback"),
        ("review", "GET", "/calls/1/transcript.txt", "download"),
        ("review", "GET", "/assurance/reports/1/download", "download"),
        ("review", "PUT", "/capture/console", "config.write"),
        ("config", "GET", "/lexicons", "config.read"),
        ("config", "PATCH", "/lexicons/1", "config.write"),
        ("audit", "GET", "/audit", "audit.read"),
        ("users", "GET", "/users", "users.manage"),
    ],
)
def test_required_permission(area, method, path, expected):
    assert auth.required_permission(area, method, path) == expected


# --- accounts ----------------------------------------------------------------

def test_deactivating_an_account_signs_it_out(client):
    from backend.main import app

    made = client.post("/users", json={"username": "leaver", "password": PASSWORD, "role": "reviewer"}).json()
    browser = TestClient(app)
    assert browser.post("/auth/login", json={"username": "leaver", "password": PASSWORD}).status_code == 200
    assert browser.get("/alerts").status_code == 200

    assert client.patch(f"/users/{made['id']}", json={"active": False}).json()["active"] is False
    assert browser.get("/alerts").status_code == 401
    assert browser.post("/auth/login", json={"username": "leaver", "password": PASSWORD}).status_code == 401


def test_the_last_administrator_cannot_be_demoted_or_deactivated(client):
    admin_id = client.get("/auth/me").json()["id"]
    assert client.patch(f"/users/{admin_id}", json={"role": "reviewer"}).status_code == 400
    assert client.patch(f"/users/{admin_id}", json={"active": False}).status_code == 400


def test_changing_your_password_signs_out_your_other_sessions(client):
    from backend.main import app

    client.post("/users", json={"username": "changer", "password": PASSWORD, "role": "reviewer"})
    first, second = TestClient(app), TestClient(app)
    for browser in (first, second):
        assert browser.post("/auth/login", json={"username": "changer", "password": PASSWORD}).status_code == 200

    changed = first.post("/auth/password", json={"current_password": PASSWORD, "new_password": "a brand new password"})
    assert changed.status_code == 200
    assert first.get("/auth/me").status_code == 200
    assert second.get("/auth/me").status_code == 401


# --- audit -------------------------------------------------------------------

def test_audit_trail_names_who_made_each_request(client, sign_in_as):
    reviewer = sign_in_as("reviewer")
    reviewer.post("/cases", json={"title": "Audited case"})

    rows = client.get("/audit", params={"path_prefix": "/cases", "method": "POST"}).json()["items"]
    assert any(row["username"] == "test-reviewer" for row in rows)


def test_audit_trail_records_a_failed_sign_in_with_the_name_tried(client, anon):
    anon.post("/auth/login", json={"username": "Nobody.Here", "password": "wrong wrong wrong"})
    rows = client.get("/audit", params={"path_prefix": "/auth/login"}).json()["items"]
    assert any(row["username"] == "nobody.here" and row["status_code"] == 401 for row in rows)
