from __future__ import annotations

from sqlalchemy import select

from backend.models.monitored_user_identifier import MonitoredUserIdentifier
from backend.repositories.base import BaseRepository


class MonitoredUserIdentifierRepository(BaseRepository[MonitoredUserIdentifier]):
    model = MonitoredUserIdentifier

    def find_by_technology_and_external_id(self, *, technology_id: str, external_user_id: str) -> MonitoredUserIdentifier | None:
        stmt = select(MonitoredUserIdentifier).where(
            MonitoredUserIdentifier.technology_id == technology_id,
            MonitoredUserIdentifier.external_user_id == external_user_id,
        )
        return self.session.execute(stmt).scalars().first()

    def list_all(self) -> list[MonitoredUserIdentifier]:
        return list(self.session.execute(select(MonitoredUserIdentifier)).scalars().all())

    def list_for_user(self, monitored_user_id: str) -> list[MonitoredUserIdentifier]:
        stmt = select(MonitoredUserIdentifier).where(MonitoredUserIdentifier.monitored_user_id == monitored_user_id)
        return list(self.session.execute(stmt).scalars().all())
