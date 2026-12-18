from __future__ import annotations

from sqlalchemy import Boolean, Column, DateTime, String

from backend.db.base import Base
from backend.models.base import TimestampMixin, UUIDPrimaryKeyMixin


class MonitoredUser(Base, UUIDPrimaryKeyMixin, TimestampMixin):
    __tablename__ = "monitored_users"

    display_name = Column(String(255), nullable=False)
    company_user_id = Column(String(255), nullable=True, index=True)
    email = Column(String(255), nullable=True, index=True)

    # Primary AD identity (optional). Used by group sync.
    ad_user_principal_name = Column(String(255), nullable=True, index=True)
    ad_sam_account_name = Column(String(255), nullable=True, index=True)

    # Governance mapping (string UUIDs for now to keep it flexible)
    site_id = Column(String(36), nullable=True, index=True)
    organisation_id = Column(String(36), nullable=True, index=True)
    folder_id = Column(String(36), nullable=True, index=True)

    active = Column(Boolean, nullable=False, default=True)
    end_dated_at = Column(DateTime(timezone=True), nullable=True)
