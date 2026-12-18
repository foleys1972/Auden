"""Test setup: a throwaway data directory and database for each test run.

The environment is set before anything from `backend` is imported, because
`backend.config` reads it and creates its directories at import time.
"""
from __future__ import annotations

import os
import shutil
import tempfile
from pathlib import Path

_ROOT = Path(tempfile.mkdtemp(prefix="auden-review-tests-"))
(_ROOT / "storage").mkdir()

os.environ["VOICE_COMPLIANCE_DATA_DIR"] = str(_ROOT / "data")
os.environ["DATABASE_URL"] = f"sqlite:///{(_ROOT / 'test.db').as_posix()}"
os.environ["VR_STORAGE_PATH"] = str(_ROOT / "storage")
os.environ["CAPTURE_CONSOLE_URL"] = ""

import inspect  # noqa: E402

import httpx  # noqa: E402
import pytest  # noqa: E402
from fastapi.testclient import TestClient  # noqa: E402

# requirements.txt pins httpx 0.25, whose Client takes `app=`. Starlette 0.27's
# test client passes it. httpx 0.28 dropped the argument, so with a newer httpx
# installed the test client cannot be built. Starlette also passes its own
# transport, so the argument can be discarded.
if "app" not in inspect.signature(httpx.Client.__init__).parameters:
    _client_init = httpx.Client.__init__

    def _init_without_app(self, *args, app=None, **kwargs):
        _client_init(self, *args, **kwargs)

    httpx.Client.__init__ = _init_without_app


ADMIN = {"username": "admin", "password": "a long test password"}
PASSWORD = "another long password"


@pytest.fixture(scope="session")
def client():
    """The application with its startup run once, signed in as the first administrator."""
    from backend.main import app

    with TestClient(app) as test_client:
        created = test_client.post("/auth/setup", json=ADMIN)
        assert created.status_code == 201, created.text
        yield test_client


@pytest.fixture()
def anon(client):
    """A browser that has not signed in."""
    from backend.main import app

    return TestClient(app)


@pytest.fixture(scope="session")
def sign_in_as(client):
    """Returns a function giving a client signed in with the role asked for."""
    from backend.main import app

    clients: dict[str, TestClient] = {}

    def make(role: str) -> TestClient:
        if role not in clients:
            made = client.post("/users", json={"username": f"test-{role}", "password": PASSWORD, "role": role})
            assert made.status_code == 201, made.text
            browser = TestClient(app)
            signed_in = browser.post("/auth/login", json={"username": f"test-{role}", "password": PASSWORD})
            assert signed_in.status_code == 200, signed_in.text
            clients[role] = browser
        return clients[role]

    return make


@pytest.fixture()
def db(client):
    """A database session on the same database the application uses."""
    from backend.db.session import get_sessionmaker

    session = get_sessionmaker()()
    try:
        yield session
    finally:
        session.close()


def pytest_sessionfinish(session, exitstatus):
    try:
        from backend.db.session import reset_engine

        reset_engine()
    except Exception:
        pass
    shutil.rmtree(_ROOT, ignore_errors=True)
