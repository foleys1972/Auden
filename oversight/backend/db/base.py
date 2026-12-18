from __future__ import annotations

from sqlalchemy.orm import declarative_base


Base = declarative_base()

# Import models to ensure metadata is populated for migrations
from backend import models  # noqa: E402,F401  # pylint: disable=wrong-import-position, unused-import

