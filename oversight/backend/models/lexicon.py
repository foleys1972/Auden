from __future__ import annotations

from sqlalchemy import Column, String, Text
from sqlalchemy.orm import relationship

from backend.models.base import TimestampMixin, UUIDPrimaryKeyMixin
from backend.db.base import Base


class Lexicon(Base, UUIDPrimaryKeyMixin, TimestampMixin):
    __tablename__ = "lexicons"

    name = Column(String(255), nullable=False)
    phrase = Column(String(255), nullable=False, index=True)
    category = Column(String(128), nullable=True)
    severity = Column(String(64), nullable=True)
    description = Column(Text, nullable=True)

    hits = relationship(
        "LexiconHit",
        back_populates="lexicon",
        cascade="all, delete-orphan",
        passive_deletes=True,
    )

