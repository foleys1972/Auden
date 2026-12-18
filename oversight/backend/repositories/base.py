from __future__ import annotations

import uuid
from typing import Any, Dict, Generic, Iterable, Optional, Sequence, Type, TypeVar

from sqlalchemy import select
from sqlalchemy.orm import Session

from backend.db.base import Base


ModelType = TypeVar("ModelType", bound=Base)


class BaseRepository(Generic[ModelType]):
    """Generic repository providing CRUD helpers for SQLAlchemy models."""

    model: Type[ModelType]

    def __init__(self, session: Session) -> None:
        if not hasattr(self, "model"):
            raise NotImplementedError("Subclasses must define the 'model' attribute")
        self.session = session

    # ---------------------------------------------------------------------
    # Basic operations
    # ---------------------------------------------------------------------
    def get(self, entity_id: Any) -> Optional[ModelType]:
        """
        Get an entity by ID, handling UUID conversion for SQLite compatibility.
        
        For SQLite with StaticPool, we need to pass UUIDs as strings directly
        to avoid parameter binding issues.
        """
        # Normalize to string UUID format
        if isinstance(entity_id, uuid.UUID):
            entity_id_str = str(entity_id)
        elif isinstance(entity_id, str):
            # Validate it's a valid UUID format
            try:
                # Validate UUID format but keep as string
                uuid.UUID(entity_id)
                entity_id_str = entity_id
            except (ValueError, TypeError):
                # If invalid UUID, pass as-is (will fail at database level)
                entity_id_str = entity_id
        else:
            # Try to convert to string UUID
            try:
                uuid_obj = uuid.UUID(str(entity_id))
                entity_id_str = str(uuid_obj)
            except (ValueError, TypeError):
                # If invalid UUID, pass as-is (will fail at database level)
                entity_id_str = str(entity_id)
        
        # For SQLite with StaticPool, we need to handle UUID binding carefully
        # The GUID type decorator expects either UUID object or string
        # For SQLite, it converts UUID to string, so we should pass string directly
        try:
            # Approach 1: Use string directly (GUID type will handle conversion)
            # This works best with SQLite StaticPool
            try:
                statement = select(self.model).where(self.model.id == entity_id_str)
                result = self.session.execute(statement)
                entity = result.scalars().first()
                if entity is not None:
                    return entity
            except Exception as e1:
                # If string approach fails, try UUID object
                pass
            
            # Approach 2: Use UUID object (GUID type will convert to string for SQLite)
            try:
                uuid_obj = uuid.UUID(entity_id_str)
                statement = select(self.model).where(self.model.id == uuid_obj)
                result = self.session.execute(statement)
                entity = result.scalars().first()
                if entity is not None:
                    return entity
            except Exception as e2:
                # If UUID object approach fails, try session.get()
                pass
            
            # Approach 3: Use session.get() as fallback
            try:
                uuid_obj = uuid.UUID(entity_id_str)
                entity = self.session.get(self.model, uuid_obj)
                if entity is not None:
                    return entity
            except Exception as e3:
                pass
            
            # If all approaches failed, return None
            return None
        except (ValueError, TypeError) as e:
            # Invalid UUID format
            print(f"[REPOSITORY] Invalid UUID format: {entity_id_str}")
            return None
        except Exception as e:
            # Log the error for debugging
            print(f"[REPOSITORY] Error getting entity {entity_id_str}: {e}")
            import traceback
            traceback.print_exc()
            return None

    def list(
        self,
        *,
        filters: Optional[Dict[str, Any]] = None,
        offset: int = 0,
        limit: Optional[int] = None,
    ) -> Sequence[ModelType]:
        statement = select(self.model)
        if filters:
            for column, value in filters.items():
                statement = statement.where(getattr(self.model, column) == value)
        if offset:
            statement = statement.offset(offset)
        if limit is not None:
            statement = statement.limit(limit)
        result = self.session.execute(statement)
        return result.scalars().all()

    def create(self, **kwargs: Any) -> ModelType:
        instance = self.model(**kwargs)
        self.session.add(instance)
        self.session.flush()  # Ensure PK assigned
        return instance

    def create_many(self, items: Iterable[Dict[str, Any]]) -> Sequence[ModelType]:
        instances = [self.model(**item) for item in items]
        self.session.add_all(instances)
        self.session.flush()
        return instances

    def update(self, instance: ModelType, **kwargs: Any) -> ModelType:
        for column, value in kwargs.items():
            setattr(instance, column, value)
        self.session.flush()
        return instance

    def delete(self, instance: ModelType) -> None:
        self.session.delete(instance)

    def delete_by_id(self, entity_id: Any) -> None:
        instance = self.get(entity_id)
        if instance is None:
            return
        self.delete(instance)

