"""Give each pytest-xdist worker its own database, Redis database, bucket and local directories.

`isolate_worker()` runs in `conftest.py` before any app module reads the environment. Outside a
worker (`pytest` without `-n`) every value stays as configured.
"""

from __future__ import annotations

import functools
import os
import tempfile

import boto3
from sqlalchemy import create_engine, text
from sqlalchemy.engine import make_url

WORKER = os.environ.get("PYTEST_XDIST_WORKER", "")


def worker_name(name: str) -> str:
    """Return `name` made unique to this worker, for databases that tests create themselves."""
    return f"{name}_{WORKER}" if WORKER else name


# Once per process: tests import `tests.conftest`, which runs conftest.py a second time under that name.
@functools.cache
def isolate_worker() -> None:
    if not WORKER:
        return
    os.environ["DATABASE_URL"] = _clone_database(os.environ["DATABASE_URL"])
    if redis_url := os.environ.get("REDIS_URL"):
        os.environ["REDIS_URL"] = f"{redis_url.rsplit('/', 1)[0]}/{WORKER.removeprefix('gw')}"
    if endpoint := os.environ.get("S3_ENDPOINT_URL"):
        bucket = f"{os.environ['S3_BUCKET_NAME']}-{WORKER}"
        boto3.client("s3", endpoint_url=endpoint, region_name="us-east-1").create_bucket(Bucket=bucket)
        os.environ["S3_BUCKET_NAME"] = bucket
    # tempfile caches its directory, which pytest has already asked for.
    os.environ["TMPDIR"] = tempfile.tempdir = tempfile.mkdtemp(prefix=f"skiplec-{WORKER}-")


@functools.cache
def isolate_data_dir() -> None:
    """Move this worker's application data directory; called once the app is importable."""
    if WORKER:
        from app.shared import path_helper

        path_helper._DEV_DATA_DIR = os.path.join(path_helper._DEV_DATA_DIR, WORKER)


def _clone_database(database_url: str) -> str:
    """Copy the migrated test database, which nothing connects to while workers start."""
    base = make_url(database_url)
    if base.get_backend_name() == "sqlite":
        return str(base.set(database=f"{base.database}.{WORKER}"))
    clone = worker_name(str(base.database))
    admin = create_engine(base.set(database="postgres"), isolation_level="AUTOCOMMIT")
    with admin.connect() as connection:
        connection.execute(text(f'DROP DATABASE IF EXISTS "{clone}" WITH (FORCE)'))
        connection.execute(text(f'CREATE DATABASE "{clone}" TEMPLATE "{base.database}"'))
    admin.dispose()
    return base.set(database=clone).render_as_string(hide_password=False)
