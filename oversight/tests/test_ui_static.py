"""The built UI is served so that a page can be opened by its own address."""
from __future__ import annotations

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from backend.ui_static import ExportedUI


@pytest.fixture()
def ui(tmp_path):
    (tmp_path / "settings").mkdir()
    (tmp_path / "_next").mkdir()
    (tmp_path / "index.html").write_text("home page")
    (tmp_path / "login.html").write_text("login page")
    (tmp_path / "404.html").write_text("not found page")
    (tmp_path / "settings" / "accounts.html").write_text("accounts page")
    (tmp_path / "_next" / "app.js").write_text("script")

    app = FastAPI()

    @app.get("/health")
    def health():
        return {"status": "healthy"}

    app.mount("/", ExportedUI(directory=str(tmp_path)), name="ui")
    return TestClient(app)


@pytest.mark.parametrize(
    "path,body",
    [
        ("/", "home page"),
        ("/login", "login page"),
        ("/login/", "login page"),
        ("/login?next=%2Fqa", "login page"),
        ("/login.html", "login page"),
        ("/settings/accounts", "accounts page"),
        ("/_next/app.js", "script"),
    ],
)
def test_page_is_served(ui, path, body):
    res = ui.get(path)
    assert res.status_code == 200
    assert res.text == body


def test_unknown_page_is_the_not_found_page(ui):
    res = ui.get("/nothing-here")
    assert res.status_code == 404
    assert res.text == "not found page"


def test_api_routes_still_win(ui):
    assert ui.get("/health").json() == {"status": "healthy"}


def test_cannot_step_outside_the_ui_folder(ui):
    assert ui.get("/../secret").status_code == 404
    assert ui.get("/%2e%2e/%2e%2e/secret").status_code == 404
