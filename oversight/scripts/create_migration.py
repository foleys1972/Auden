#!/usr/bin/env python3
"""
Create a new Alembic migration.

Usage:
    python scripts/create_migration.py "description of migration"
"""
import sys
from pathlib import Path

# Add project root to path
project_root = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(project_root))

from alembic.config import Config
from alembic import command

if __name__ == "__main__":
    if len(sys.argv) < 2:
        print("Usage: python scripts/create_migration.py 'description of migration'")
        sys.exit(1)
    
    message = sys.argv[1]
    
    alembic_cfg = Config("alembic.ini")
    print(f"Creating migration: {message}")
    command.revision(alembic_cfg, autogenerate=True, message=message)
    print("Migration created successfully.")


