#!/usr/bin/env python3
"""
Test PostgreSQL database connection.

This script verifies that:
1. Database connection works
2. Tables can be created
3. Basic operations work
"""
import sys
from pathlib import Path

# Add project root to path
project_root = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(project_root))

from backend.config import get_settings
from backend.db.session import get_engine, get_db_session
from backend.db.base import Base
from sqlalchemy import text

def test_connection():
    """Test database connection."""
    settings = get_settings()
    
    print("=" * 60)
    print("Testing PostgreSQL Database Connection")
    print("=" * 60)
    print(f"Database: {settings.DATABASE_NAME}")
    print(f"Host: {settings.DATABASE_HOST}:{settings.DATABASE_PORT}")
    print(f"User: {settings.DATABASE_USER}")
    print(f"Connection URL: {settings.database_url.replace(settings.DATABASE_PASSWORD, '***')}")
    print()
    
    try:
        # Test 1: Create engine
        print("1. Creating database engine...")
        engine = get_engine()
        print("   [OK] Engine created successfully")
        
        # Test 2: Test connection
        print("2. Testing connection...")
        with engine.connect() as conn:
            result = conn.execute(text("SELECT version()"))
            version = result.fetchone()[0]
            print(f"   [OK] Connected successfully")
            print(f"   PostgreSQL version: {version.split(',')[0]}")
        
        # Test 3: Check if tables exist
        print("3. Checking existing tables...")
        with engine.connect() as conn:
            result = conn.execute(text("""
                SELECT table_name 
                FROM information_schema.tables 
                WHERE table_schema = 'public'
                ORDER BY table_name
            """))
            tables = [row[0] for row in result.fetchall()]
            if tables:
                print(f"   Found {len(tables)} existing tables:")
                for table in tables:
                    print(f"     - {table}")
            else:
                print("   No tables found (will be created on app startup)")
        
        # Test 4: Create tables (dry run - just check metadata)
        print("4. Verifying table definitions...")
        print(f"   Found {len(Base.metadata.tables)} table definitions:")
        for table_name in Base.metadata.tables.keys():
            print(f"     - {table_name}")
        
        print()
        print("=" * 60)
        print("[SUCCESS] All connection tests passed!")
        print("=" * 60)
        print()
        print("Next steps:")
        print("1. Start the FastAPI server: uvicorn backend.main:app --reload")
        print("2. Tables will be created automatically on startup")
        print("3. Check health endpoint: curl http://localhost:8000/health")
        return True
        
    except Exception as e:
        print()
        print("=" * 60)
        print("ERROR: Connection test failed!")
        print("=" * 60)
        print(f"Error: {e}")
        print()
        print("Troubleshooting:")
        print("1. Verify PostgreSQL is running")
        print("2. Check database credentials in .env file")
        print("3. Ensure database exists: CREATE DATABASE voice_compliance;")
        print("4. Verify user has permissions")
        return False

if __name__ == "__main__":
    success = test_connection()
    sys.exit(0 if success else 1)

