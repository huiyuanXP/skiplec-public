"""A scratch Postgres database that stands in for the RDS Data API in note-domain tests.

`PgDatabase` exposes the `transaction()` surface of `DataApiDatabase`, so the real Data API
SQL runs unchanged. The database is migrated with the packaged `persistence/sql/*.sql` files.
"""

from __future__ import annotations

import uuid
from collections.abc import Iterator
from contextlib import contextmanager

from sqlalchemy import create_engine, text
from sqlalchemy.engine import make_url

from app.core.config import settings
from app.persistence.migrations import apply_migrations
from tests.worker_isolation import worker_name


class PgTransaction:
    """Data API transaction surface on a plain Postgres connection."""

    def __init__(self, connection):
        self._connection = connection

    def query(self, sql, parameters=None):
        result = self._connection.execute(text(sql), parameters or {})
        if not result.returns_rows:
            return []
        return [{k: (str(v) if isinstance(v, uuid.UUID) else v) for k, v in row._mapping.items()} for row in result]

    def execute(self, sql, parameters=None):
        return self._connection.execute(text(sql), parameters or {}).rowcount


class PgDatabase:
    def __init__(self, url, truncate: str):
        self._engine = create_engine(url)
        self._truncate = truncate

    @contextmanager
    def transaction(self):
        with self._engine.begin() as connection:
            yield PgTransaction(connection)

    def reset(self):
        with self._engine.begin() as connection:
            connection.execute(text(f"TRUNCATE {self._truncate} CASCADE"))

    def dispose(self):
        self._engine.dispose()


@contextmanager
def scratch_database(name: str, truncate: str) -> Iterator[PgDatabase]:
    """Create `name`, migrate it, and drop it afterwards; `reset()` truncates the `truncate` tables."""
    name = worker_name(name)
    base = make_url(settings.DATABASE_URL)
    admin = create_engine(base.set(database="postgres"), isolation_level="AUTOCOMMIT")
    with admin.connect() as connection:
        connection.execute(text(f"DROP DATABASE IF EXISTS {name} WITH (FORCE)"))
        connection.execute(text(f"CREATE DATABASE {name}"))
    database = PgDatabase(base.set(database=name), truncate)
    try:
        apply_migrations(database)
        yield database
    finally:
        database.dispose()
        with admin.connect() as connection:
            connection.execute(text(f"DROP DATABASE IF EXISTS {name} WITH (FORCE)"))
        admin.dispose()
