from __future__ import annotations

from typing import Iterable
from uuid import UUID

from sqlalchemy import delete, select
from sqlalchemy.orm import Session

from backend.models.call_tag import CallTag


class CallTagRepository:
    def __init__(self, session: Session) -> None:
        self.session = session

    def list_for_recording(self, recording_id: UUID) -> list[CallTag]:
        stmt = select(CallTag).where(CallTag.recording_id == recording_id).order_by(CallTag.tag.asc())
        return list(self.session.execute(stmt).scalars().all())

    def replace_for_recording(self, *, recording_id: UUID, tags: Iterable[str], source: str = "llm") -> None:
        self.session.execute(delete(CallTag).where(CallTag.recording_id == recording_id, CallTag.source == source))
        seen: set[str] = set()
        for t in tags:
            tag = (t or "").strip()
            if not tag:
                continue
            key = tag.lower()
            if key in seen:
                continue
            seen.add(key)
            self.session.add(CallTag(recording_id=recording_id, tag=tag, source=source))
        self.session.flush()
