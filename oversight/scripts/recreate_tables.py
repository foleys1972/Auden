#!/usr/bin/env python3
"""
Drop and recreate all database tables with the correct UUID types.

WARNING: This will delete all existing data!
"""
import sys
from pathlib import Path

# Add project root to path
project_root = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(project_root))

from sqlalchemy import text
from backend.db.base import Base
from backend.db.session import get_engine
from backend.models import *  # Import all models to register them

def recreate_tables():
    """Drop and recreate all tables."""
    engine = get_engine()
    
    print("Dropping all tables...")
    Base.metadata.drop_all(bind=engine)
    with engine.begin() as conn:
        conn.execute(text("DROP TABLE IF EXISTS alembic_version"))

    print("Creating all tables from the migrations...")
    from backend.db.migrate import upgrade_database
    upgrade_database(engine)
    
    print("✅ Tables recreated successfully!")

if __name__ == "__main__":
    response = input("⚠️  WARNING: This will delete all existing data. Continue? (yes/no): ")
    if response.lower() == "yes":
        recreate_tables()
    else:
        print("Cancelled.")

