from __future__ import annotations

from datetime import datetime, timezone
from typing import Optional

from sqlalchemy import or_, select

from backend.models.monitored_user import MonitoredUser
from backend.repositories.base import BaseRepository


class MonitoredUserRepository(BaseRepository[MonitoredUser]):
    model = MonitoredUser

    def list_all(self, *, include_inactive: bool = True, organisation_id: Optional[str] = None) -> list[MonitoredUser]:
        stmt = select(MonitoredUser).order_by(MonitoredUser.display_name.asc())
        if organisation_id:
            stmt = stmt.where(MonitoredUser.organisation_id == organisation_id)
        if not include_inactive:
            stmt = stmt.where(MonitoredUser.active == True)  # noqa: E712
        return list(self.session.execute(stmt).scalars().all())

    def find_by_ad_identity(self, *, upn: Optional[str], sam: Optional[str]) -> MonitoredUser | None:
        filters = []
        if upn:
            filters.append(MonitoredUser.ad_user_principal_name == upn)
        if sam:
            filters.append(MonitoredUser.ad_sam_account_name == sam)
        if not filters:
            return None
        stmt = select(MonitoredUser).where(or_(*filters)).limit(1)
        return self.session.execute(stmt).scalars().first()

    def end_date(self, user: MonitoredUser) -> None:
        user.active = False
        user.end_dated_at = datetime.now(timezone.utc)
        self.session.flush()

    def reactivate(self, user: MonitoredUser) -> None:
        user.active = True
        user.end_dated_at = None
        self.session.flush()
