"""The application starts, and every list endpoint answers."""
from __future__ import annotations

import pytest


def test_health(client):
    body = client.get("/health").json()
    assert body["status"] == "healthy"
    assert body["database"] == "connected"


def test_every_router_is_mounted(client):
    paths = client.get("/openapi.json").json()["paths"]
    for prefix in (
        "/alerts", "/assurance", "/audit", "/auth", "/calls", "/capture", "/cases", "/governance",
        "/lexicons", "/llm", "/qa-monitoring", "/reports", "/settings", "/status", "/users",
    ):
        assert any(p.startswith(prefix) for p in paths), f"no routes under {prefix}"


def _plain_get_paths() -> list[str]:
    from backend.main import app

    paths = []
    for path, methods in app.openapi()["paths"].items():
        if "get" in methods and "{" not in path:
            paths.append(path)
    return sorted(paths)


# These read from Auden Capture, which the tests do not connect.
_NEEDS_CAPTURE = {"/capture/recordings", "/capture/preserved"}


@pytest.mark.parametrize("path", _plain_get_paths())
def test_get_does_not_fail(client, path):
    """An empty system answers every parameterless GET without a server error."""
    res = client.get(path)
    if path in _NEEDS_CAPTURE:
        assert res.status_code == 502
        return
    assert res.status_code < 500, f"{path} -> {res.status_code}: {res.text[:300]}"
