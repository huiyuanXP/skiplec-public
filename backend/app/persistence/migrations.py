"""Explicit, transactional RDS Data API schema migrations."""

import hashlib
import re
from dataclasses import dataclass
from pathlib import Path

from .data_api import DataApiDatabase

_SQL_DIRECTORY = Path(__file__).with_name("sql")
_MIGRATION_FILENAME = re.compile(r"(?P<version>[0-9]{4})_(?P<name>[a-z][a-z0-9_]*)\.sql")
_STATEMENT_MARKER = "-- skiplec:statement"
_ADVISORY_LOCK_SQL = "SELECT pg_advisory_xact_lock(756563697065630001)"
_CREATE_MIGRATION_TABLE_SQL = """
CREATE TABLE IF NOT EXISTS schema_migrations (
    version TEXT PRIMARY KEY CHECK (version ~ '^[0-9]{4}$'),
    name TEXT NOT NULL,
    checksum TEXT NOT NULL CHECK (length(checksum) = 64),
    applied_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
)
""".strip()
_LIST_APPLIED_SQL = """
SELECT version, name, checksum
FROM schema_migrations
ORDER BY version
""".strip()
_RECORD_APPLIED_SQL = """
INSERT INTO schema_migrations (version, name, checksum)
VALUES (:version, :name, :checksum)
""".strip()


class MigrationError(RuntimeError):
    """A migration definition or recorded state is unsafe to continue."""


class MigrationDriftError(MigrationError):
    """Packaged migration content differs from the recorded database state."""


@dataclass(frozen=True)
class _Migration:
    version: str
    name: str
    checksum: str
    statements: tuple[str, ...]


def _statements(source: str) -> tuple[str, ...]:
    chunks = source.split(_STATEMENT_MARKER)
    if chunks[0].strip() or len(chunks) == 1:
        raise MigrationError("Migration SQL must use explicit statement boundaries")
    statements = tuple(chunk.strip() for chunk in chunks[1:])
    if not statements or any(not statement or not statement.endswith(";") for statement in statements):
        raise MigrationError("Migration SQL contains an invalid statement boundary")
    return statements


def _load_migrations() -> tuple[_Migration, ...]:
    try:
        paths = sorted(_SQL_DIRECTORY.glob("*.sql"))
    except OSError:
        raise MigrationError("Packaged migration SQL could not be inspected") from None
    if not paths:
        raise MigrationError("No packaged migration SQL was found")

    migrations: list[_Migration] = []
    versions: set[str] = set()
    for path in paths:
        match = _MIGRATION_FILENAME.fullmatch(path.name)
        if match is None:
            raise MigrationError("A packaged migration has an invalid filename")
        version = match.group("version")
        if version in versions:
            raise MigrationError("Packaged migration versions must be unique")
        versions.add(version)
        try:
            source = path.read_text(encoding="utf-8")
        except OSError:
            raise MigrationError("Packaged migration SQL could not be read") from None
        migrations.append(
            _Migration(
                version=version,
                name=match.group("name"),
                checksum=hashlib.sha256(source.encode()).hexdigest(),
                statements=_statements(source),
            )
        )
    return tuple(migrations)


def _recorded_migrations(rows: list[dict[str, object]]) -> dict[str, tuple[str, str]]:
    recorded: dict[str, tuple[str, str]] = {}
    for row in rows:
        version = row.get("version")
        name = row.get("name")
        checksum = row.get("checksum")
        if not all(isinstance(value, str) for value in (version, name, checksum)):
            raise MigrationDriftError("Recorded migration metadata is invalid")
        assert isinstance(version, str)
        assert isinstance(name, str)
        assert isinstance(checksum, str)
        if version in recorded:
            raise MigrationDriftError("Recorded migration versions are not unique")
        recorded[version] = (name, checksum)
    return recorded


def _verify_recorded(
    migrations: tuple[_Migration, ...],
    recorded: dict[str, tuple[str, str]],
) -> None:
    packaged = {migration.version: migration for migration in migrations}
    for version, (name, checksum) in recorded.items():
        migration = packaged.get(version)
        if migration is None:
            raise MigrationDriftError("The database contains an unknown migration version")
        if (name, checksum) != (migration.name, migration.checksum):
            raise MigrationDriftError("A packaged migration differs from the recorded version")


def apply_migrations(database: DataApiDatabase) -> tuple[str, ...]:
    """Apply packaged migrations in one locked transaction.

    This function is intentionally not wired into any application or Lambda
    startup path. Callers must invoke it from an explicit administrative CLI.
    """
    migrations = _load_migrations()
    applied: list[str] = []
    with database.transaction() as transaction:
        transaction.execute(_ADVISORY_LOCK_SQL)
        transaction.execute(_CREATE_MIGRATION_TABLE_SQL)
        recorded = _recorded_migrations(transaction.query(_LIST_APPLIED_SQL))
        _verify_recorded(migrations, recorded)

        for migration in migrations:
            if migration.version in recorded:
                continue
            for statement in migration.statements:
                transaction.execute(statement)
            transaction.execute(
                _RECORD_APPLIED_SQL,
                {
                    "version": migration.version,
                    "name": migration.name,
                    "checksum": migration.checksum,
                },
            )
            applied.append(migration.version)
    return tuple(applied)
