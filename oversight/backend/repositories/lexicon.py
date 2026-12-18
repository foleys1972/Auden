from __future__ import annotations

import uuid
from typing import Iterable, Sequence
from uuid import UUID

from sqlalchemy import select

from backend.models.lexicon import Lexicon
from backend.repositories.base import BaseRepository


class LexiconRepository(BaseRepository[Lexicon]):
    model = Lexicon

    def list_all(self) -> Sequence[Lexicon]:
        statement = select(Lexicon).order_by(Lexicon.name.asc())
        return self.session.execute(statement).scalars().all()

    def get_many(self, ids: Iterable[UUID]) -> Sequence[Lexicon]:
        ids = list(ids)
        if not ids:
            return []
        # Ensure all IDs are UUID objects (convert strings if needed)
        uuid_ids = []
        for id_val in ids:
            if isinstance(id_val, str):
                try:
                    uuid_ids.append(uuid.UUID(id_val))
                except (ValueError, TypeError):
                    # Skip invalid UUIDs
                    continue
            elif isinstance(id_val, UUID):
                uuid_ids.append(id_val)
            else:
                # Try to convert to UUID
                try:
                    uuid_ids.append(uuid.UUID(str(id_val)))
                except (ValueError, TypeError):
                    continue
        
        if not uuid_ids:
            return []
        
        statement = select(Lexicon).where(Lexicon.id.in_(uuid_ids))
        return self.session.execute(statement).scalars().all()

    def create_lexicon(
        self,
        *,
        name: str,
        phrase: str,
        category: str | None = None,
        severity: str | None = None,
        description: str | None = None,
    ) -> Lexicon:
        return self.create(
            name=name,
            phrase=phrase,
            category=category,
            severity=severity,
            description=description,
        )

    def update_lexicon(self, lexicon: Lexicon, **kwargs) -> Lexicon:
        return self.update(lexicon, **kwargs)

    def delete_lexicon(self, lexicon: Lexicon) -> None:
        self.delete(lexicon)

