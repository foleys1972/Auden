from __future__ import annotations

from sqlalchemy import Column, ForeignKey, String, UniqueConstraint

from backend.db.base import Base
from backend.models.base import GUID, TimestampMixin, UUIDPrimaryKeyMixin


class MonitoredUserIdentifier(Base, UUIDPrimaryKeyMixin, TimestampMixin):
    __tablename__ = "monitored_user_identifiers"

    monitored_user_id = Column(GUID(), ForeignKey("monitored_users.id", ondelete="CASCADE"), nullable=False, index=True)
    technology_id = Column(GUID(), ForeignKey("technologies.id", ondelete="CASCADE"), nullable=False, index=True)

    # Technology-specific identifier from metadata (e.g. dealerboard user id, Cisco id, mobile id)
    external_user_id = Column(String(255), nullable=False, index=True)

    __table_args__ = (
        UniqueConstraint("technology_id", "external_user_id", name="uq_monitored_user_identifier_tech_external"),
    )
