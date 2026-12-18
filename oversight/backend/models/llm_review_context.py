from __future__ import annotations

from sqlalchemy import Boolean, Column, Text

from backend.db.base import Base
from backend.models.base import TimestampMixin, UUIDPrimaryKeyMixin


class LLMReviewContext(Base, UUIDPrimaryKeyMixin, TimestampMixin):
    __tablename__ = "llm_review_contexts"

    name = Column(Text, nullable=False, unique=True)
    description = Column(Text, nullable=True)
    prompt_template = Column(Text, nullable=False)
    active = Column(Boolean, nullable=False, default=True)
