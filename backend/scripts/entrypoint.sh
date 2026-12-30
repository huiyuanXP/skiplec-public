#!/bin/bash
# =============================================================================
# Backend Entrypoint Script
# =============================================================================
# Handles:
#   1. Environment check
#   2. Wait for PostgreSQL to be ready (with retries)
#   3. Run Alembic migrations (with table-existence safety check)
#   4. Start the application (passed as arguments)
#
# Usage (this script is the image ENTRYPOINT; the Compose command names only the program to start):
#   command: uvicorn app.main:app --host 0.0.0.0 --port 8000
# =============================================================================

set -e

# The backend migrates on behalf of the workers. Only the program being started identifies a worker;
# "celery" inside an argument, such as a test file name, says nothing about it.
IS_WORKER=false
if [ "${1##*/}" = "celery" ]; then
    IS_WORKER=true
fi

# ---- Step 1: Environment check ----
echo "=== Step 1/3: Environment Check ==="
bash /app/backend/scripts/check_env.sh

# ---- Step 2: Wait for PostgreSQL ----
echo "=== Step 2/3: Waiting for PostgreSQL ==="
MAX_RETRIES=30
RETRY_INTERVAL=2

for i in $(seq 1 $MAX_RETRIES); do
    if python -c "
from app.core.db import engine
from sqlalchemy import text
with engine.connect() as conn:
    conn.execute(text('SELECT 1'))
print('OK')
" 2>/dev/null; then
        echo "PostgreSQL is ready."
        break
    fi

    if [ "$i" -eq "$MAX_RETRIES" ]; then
        echo "ERROR: PostgreSQL not ready after $((MAX_RETRIES * RETRY_INTERVAL))s. Exiting."
        exit 1
    fi

    echo "  Waiting for PostgreSQL... ($i/$MAX_RETRIES)"
    sleep $RETRY_INTERVAL
done

# ---- Step 3: Run Alembic migrations with safety check ----
if [ "$IS_WORKER" = true ]; then
    echo "=== Step 3/3: Skipping migrations (worker process) ==="
else
    echo "=== Step 3/3: Database Migrations ==="

    # Check if critical tables actually exist (not just alembic_version)
    TABLES_EXIST=$(python -c "
from app.core.db import engine
from sqlalchemy import inspect
inspector = inspect(engine)
tables = inspector.get_table_names()
# auth_users is the most fundamental table
if 'auth_users' in tables:
    print('yes')
else:
    print('no')
" 2>&1)

    if [[ "$TABLES_EXIST" != "yes" && "$TABLES_EXIST" != "no" ]]; then
        echo "ERROR: Failed to check table existence: $TABLES_EXIST"
        exit 1
    fi

    ALEMBIC_VERSION=$(python -c "
from app.core.db import engine
from sqlalchemy import text, inspect
inspector = inspect(engine)
if 'alembic_version' not in inspector.get_table_names():
    print('none')
else:
    with engine.connect() as conn:
        result = conn.execute(text('SELECT version_num FROM alembic_version'))
        row = result.fetchone()
        print(row[0] if row else 'none')
" 2>&1)

    if [[ "$ALEMBIC_VERSION" == *"Error"* || "$ALEMBIC_VERSION" == *"Traceback"* ]]; then
        echo "ERROR: Failed to check alembic version: $ALEMBIC_VERSION"
        exit 1
    fi

    echo "  Alembic version: $ALEMBIC_VERSION"
    echo "  Critical tables exist: $TABLES_EXIST"

    if [ "$ALEMBIC_VERSION" != "none" ] && [ "$TABLES_EXIST" = "no" ]; then
        # Alembic thinks migrations ran, but tables are missing.
        # This is the bug scenario — reset and re-run.
        echo "  WARNING: Alembic version is set but tables are missing!"
        echo "  Resetting alembic to base and re-running migrations..."
        alembic stamp base
    fi

    # Always run upgrade head — it's idempotent when already at head
    echo "  Running: alembic upgrade head"
    alembic upgrade head
    echo "  Migrations complete."
fi

# ---- Start application ----
echo ""
echo "=== Starting application ==="
echo "  Command: $@"
exec "$@"
