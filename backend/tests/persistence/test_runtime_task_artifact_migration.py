"""Contract for the serverless task artifact ownership migration."""

from pathlib import Path

from app.persistence import migrations

SQL_DIRECTORY = Path(__file__).parents[2] / "app" / "persistence" / "sql"
MIGRATION_PATH = SQL_DIRECTORY / "0003_runtime_task_artifacts.sql"


def test_runtime_task_artifact_migration_is_discovered_after_earlier_versions() -> None:
    assert MIGRATION_PATH.exists(), "runtime task artifact metadata needs its own 0003 migration"
    discovered = migrations._load_migrations()
    versions = [migration.version for migration in discovered]

    assert versions == sorted(versions)
    assert "0003" in versions
    assert versions.index("0003") > versions.index("0001")


def test_runtime_task_artifact_migration_enforces_controlled_relative_paths() -> None:
    assert MIGRATION_PATH.exists(), "runtime task artifact metadata needs its own 0003 migration"
    source = MIGRATION_PATH.read_text(encoding="utf-8")

    for column in (
        "storage_namespace TEXT NOT NULL",
        "source_artifact_path TEXT NOT NULL",
        "result_artifact_path TEXT NOT NULL",
    ):
        assert column in source
    assert "source_artifact_path <> result_artifact_path" in source
    assert "^[A-Za-z0-9_-]+(/[A-Za-z0-9_-]+)*$" in source
    assert "^[A-Za-z0-9][A-Za-z0-9._-]*(/[A-Za-z0-9][A-Za-z0-9._-]*)*$" in source
    assert "\\.pdf$" in source
    assert "\\.json$" in source
