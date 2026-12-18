"""
Real-time log streaming via WebSocket.
"""
import logging
from collections import deque
from datetime import datetime
from typing import Set

from fastapi import APIRouter, WebSocket, WebSocketDisconnect

router = APIRouter(prefix="/logs", tags=["logs"])

# Store recent logs in memory (last 1000 lines)
log_buffer = deque(maxlen=1000)
active_connections: Set[WebSocket] = set()


class BufferingHandler(logging.Handler):
    """Custom handler that buffers logs for WebSocket streaming."""

    def emit(self, record):
        try:
            msg = self.format(record)
            timestamp = datetime.now().strftime("%H:%M:%S")
            log_entry = f"[{timestamp}] {msg}"
            log_buffer.append(log_entry)
        except Exception:
            self.handleError(record)


def get_log_handler():
    """Get or create the buffering log handler."""
    handler = BufferingHandler()
    formatter = logging.Formatter(
        "%(name)s - %(levelname)s - %(message)s"
    )
    handler.setFormatter(formatter)
    return handler


@router.websocket("/ws")
async def websocket_endpoint(websocket: WebSocket):
    """WebSocket endpoint for real-time log streaming."""
    await websocket.accept()
    active_connections.add(websocket)

    try:
        # Send recent logs first
        for log_line in log_buffer:
            await websocket.send_text(log_line)

        # Keep connection open and wait for messages
        while True:
            data = await websocket.receive_text()
            # Echo or handle commands if needed
            if data == "ping":
                await websocket.send_text("pong")

    except WebSocketDisconnect:
        active_connections.remove(websocket)
    except Exception as e:
        active_connections.discard(websocket)
        raise


@router.get("/recent")
async def get_recent_logs(limit: int = 100):
    """Get recent logs as JSON."""
    recent = list(log_buffer)[-limit:]
    return {"logs": recent, "total": len(log_buffer)}


def setup_logging():
    """Initialize logging with WebSocket handler."""
    root_logger = logging.getLogger()

    # Add our buffering handler
    handler = get_log_handler()
    handler.setLevel(logging.DEBUG)
    root_logger.addHandler(handler)

    # Also set level for specific loggers
    logging.getLogger("backend").setLevel(logging.DEBUG)
    logging.getLogger("uvicorn").setLevel(logging.INFO)
