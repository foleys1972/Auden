"""Serve the built UI (a Next.js static export) from the backend."""
from __future__ import annotations

import os
from pathlib import PurePosixPath

import anyio
from starlette.staticfiles import StaticFiles
from starlette.types import Scope


class ExportedUI(StaticFiles):
    """Static files, plus the export's page-per-file layout.

    The export writes the page at /login as login.html. Plain static serving
    only finds it when the browser asks for /login.html, so opening /login
    directly, or being sent there to sign in, would be a 404.
    """

    def __init__(self, directory: str) -> None:
        super().__init__(directory=directory, html=True)

    async def get_response(self, path: str, scope: Scope):
        page = path.replace("\\", "/").strip("/")
        if page and "." not in PurePosixPath(page).name:
            full_path, stat_result = await anyio.to_thread.run_sync(self.lookup_path, f"{page}.html")
            if stat_result is not None and os.path.isfile(full_path):
                return self.file_response(full_path, stat_result, scope)
        return await super().get_response(path, scope)
