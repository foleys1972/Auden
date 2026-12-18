#!/usr/bin/env python3
"""
Initialize PostgreSQL database for Auden Oversight.

This script:
1. Creates the database if it doesn't exist
2. Runs Alembic migrations to set up tables
"""
import sys
from pathlib import Path

# Add project root to path
project_root = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(project_root))

import psycopg2
from psycopg2.extensions import ISOLATION_LEVEL_AUTOCOMMIT
from backend.config import get_settings

def create_database():
    """Create the database if it doesn't exist."""
    settings = get_settings()
    
    # Connect to PostgreSQL server (not to a specific database)
    conn = psycopg2.connect(
        host=settings.DATABASE_HOST,
        port=settings.DATABASE_PORT,
        user=settings.DATABASE_USER,
        password=settings.DATABASE_PASSWORD,
        database='postgres'  # Connect to default postgres database
    )
    conn.set_isolation_level(ISOLATION_LEVEL_AUTOCOMMIT)
    
    cursor = conn.cursor()
    
    # Check if database exists
    cursor.execute(
        "SELECT 1 FROM pg_database WHERE datname = %s",
        (settings.DATABASE_NAME,)
    )
    exists = cursor.fetchone()
    
    if not exists:
        print(f"Creating database '{settings.DATABASE_NAME}'...")
        cursor.execute(f'CREATE DATABASE {settings.DATABASE_NAME}')
        print(f"Database '{settings.DATABASE_NAME}' created successfully.")
    else:
        print(f"Database '{settings.DATABASE_NAME}' already exists.")
    
    cursor.close()
    conn.close()

def run_migrations():
    """Run Alembic migrations."""
    from alembic.config import Config
    from alembic import command
    
    alembic_cfg = Config("alembic.ini")
    print("Running database migrations...")
    command.upgrade(alembic_cfg, "head")
    print("Migrations completed successfully.")

if __name__ == "__main__":
    try:
        print("Initializing PostgreSQL database...")
        create_database()
        run_migrations()
        print("\n✅ Database initialization complete!")
    except Exception as e:
        print(f"\n❌ Error initializing database: {e}")
        sys.exit(1)


