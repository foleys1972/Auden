from __future__ import annotations

import os
import sys

import uvicorn


def main() -> None:
    host = os.environ.get("VDO_HOST", "127.0.0.1")
    port = int(os.environ.get("VDO_PORT", "8000"))

    # Ensure local imports work both in source and when bundled.
    repo_root = os.path.abspath(os.path.join(os.path.dirname(__file__), ".."))
    if repo_root not in sys.path:
        sys.path.insert(0, repo_root)

    uvicorn.run(
        "backend.main:app",
        host=host,
        port=port,
        log_level=os.environ.get("VDO_LOG_LEVEL", "info"),
        access_log=False,
    )


if __name__ == "__main__":
    main()
