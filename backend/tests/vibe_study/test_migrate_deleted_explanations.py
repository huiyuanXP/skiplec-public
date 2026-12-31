"""One-time migration of Vibe Study explanation markers to per-deletion snapshots on real storage."""

from __future__ import annotations

import re

from app.kernel.artifacts import FileArtifactError
from app.notes import trash
from app.notes.trash_store import _transaction
from app.vibe_study import migrate_deleted_explanations as migration
from app.vibe_study.artifacts import VibeArtifacts

NOTE = "# Quantum\n\nThe needle sentence about entanglement.\n"
SVG = "<svg viewBox='0 0 10 10'></svg>"
DOCUMENT = {
    "mode": "draw",
    "summary": "Deleted take.",
    "diagram": {"title": "TLB", "alt": "CPU asks the TLB", "svg": SVG},
    "steps": [],
    "model": "test-model",
    "created_at": "2026-12-01T00:00:00+00:00",
    "note_sha256": "digest",
    "previous": {
        "mode": "draw",
        "summary": "Earlier take.",
        "diagram": None,
        "steps": [],
        "model": "test-model",
        "created_at": "2026-11-01T00:00:00+00:00",
        "note_sha256": "earlier-digest",
    },
}


def _old_marker(clerk_user_id: str, task_id: str, name: str, days: int) -> None:
    with _transaction() as tx:
        tx.execute(
            f"""INSERT INTO artifact_trash (clerk_user_id, kind, item_id, name, deleted_at)
            VALUES (:user, 'explanation', :id, CAST(:name AS text), CURRENT_TIMESTAMP - INTERVAL '{int(days)} days')""",
            {"user": clerk_user_id, "id": task_id, "name": name},
        )


def _markers(clerk_user_id: str) -> list[dict]:
    with _transaction() as tx:
        rows = tx.query(
            """SELECT CAST(item_id AS text) AS item_id, name,
            CAST(EXTRACT(EPOCH FROM (CURRENT_TIMESTAMP - deleted_at)) AS bigint) AS age_seconds
            FROM artifact_trash WHERE clerk_user_id = :user AND kind = 'explanation'""",
            {"user": clerk_user_id},
        )
    return [{"id": str(row["item_id"]), "name": row["name"], "age": int(row["age_seconds"])} for row in rows]


def test_migration_moves_the_current_file_to_a_deletion_snapshot_and_keeps_name_and_age(learner, capsys):
    learner.put_note("task-one", NOTE)
    artifacts = VibeArtifacts(learner.username)
    artifacts.write_explanation("task-one", DOCUMENT)
    _old_marker(learner.clerk_user_id, "task-one", "Quantum", days=2)

    assert migration.main(["--username", learner.username]) == 0
    rehearsal = capsys.readouterr().out
    assert "migrated=1" in rehearsal
    assert "markers=1->1 snapshots=0->0" in rehearsal
    assert artifacts.read_explanation("task-one") == DOCUMENT
    assert [marker["id"] for marker in _markers(learner.clerk_user_id)] == ["task-one"]

    assert migration.main(["--username", learner.username, "--apply"]) == 0
    applied = capsys.readouterr().out
    assert "markers=1->1 snapshots=0->1" in applied
    markers = _markers(learner.clerk_user_id)
    assert len(markers) == 1
    marker = markers[0]
    assert re.fullmatch(r"task-one\.[0-9a-f]{12}", marker["id"])
    assert marker["name"] == "Quantum"
    assert 2 * 86400 - 300 <= marker["age"] <= 2 * 86400 + 300
    assert artifacts.read_explanation("task-one") is None
    assert artifacts.read_deleted_explanation(marker["id"]) == DOCUMENT

    assert migration.main(["--username", learner.username, "--apply"]) == 0
    assert [entry["id"] for entry in _markers(learner.clerk_user_id)] == [marker["id"]]
    assert artifacts.read_deleted_explanation(marker["id"]) == DOCUMENT

    assert trash.restore(learner.current_user, "explanation", marker["id"]) is True
    restored = learner.client().get("/api/vibe-study/notes/task-one/explanation")
    assert restored.status_code == 200, restored.text
    assert restored.json()["summary"] == "Deleted take."
    assert restored.json()["previous"]["summary"] == "Earlier take."


def test_migration_removes_a_marker_whose_explanation_file_is_missing(learner, capsys):
    _old_marker(learner.clerk_user_id, "missing-note", "Gone", days=3)

    assert migration.main(["--username", learner.username]) == 0
    rehearsal = capsys.readouterr().out
    assert "missing=1" in rehearsal
    assert "markers=1->1 snapshots=0->0" in rehearsal
    assert [marker["id"] for marker in _markers(learner.clerk_user_id)] == ["missing-note"]

    assert migration.main(["--username", learner.username, "--apply"]) == 0
    applied = capsys.readouterr().out
    assert "missing=1" in applied
    assert "markers=1->0 snapshots=0->0" in applied
    assert _markers(learner.clerk_user_id) == []


def test_migration_keeps_a_marker_when_reading_its_explanation_fails(learner, failing_storage, capsys):
    learner.put_note("task-one", NOTE)
    artifacts = VibeArtifacts(learner.username)
    artifacts.write_explanation("task-one", DOCUMENT)
    _old_marker(learner.clerk_user_id, "task-one", "Quantum", days=2)

    with failing_storage("GetObject", "/vibe_study/explanations/task-one.json"):
        assert migration.main(["--username", learner.username, "--apply"]) == 1

    assert "failed" in capsys.readouterr().err
    assert [marker["id"] for marker in _markers(learner.clerk_user_id)] == ["task-one"]
    assert artifacts.read_explanation("task-one") == DOCUMENT


def test_a_removed_missing_marker_does_not_move_a_later_explanation(learner, capsys):
    artifacts = VibeArtifacts(learner.username)
    _old_marker(learner.clerk_user_id, "task-one", "Gone", days=3)
    assert migration.main(["--username", learner.username, "--apply"]) == 0
    capsys.readouterr()
    artifacts.write_explanation("task-one", DOCUMENT)

    assert migration.main(["--username", learner.username, "--apply"]) == 0

    assert artifacts.read_explanation("task-one") == DOCUMENT
    assert _markers(learner.clerk_user_id) == []


def test_migration_reports_a_failure_and_keeps_the_old_marker(learner, monkeypatch, capsys):
    learner.put_note("task-one", NOTE)
    artifacts = VibeArtifacts(learner.username)
    artifacts.write_explanation("task-one", DOCUMENT)
    _old_marker(learner.clerk_user_id, "task-one", "Quantum", days=2)

    def fail(self, delete_id, document):
        raise FileArtifactError("storage down")

    monkeypatch.setattr(VibeArtifacts, "write_deleted_explanation", fail)
    assert migration.main(["--username", learner.username, "--apply"]) == 1
    assert "failed" in capsys.readouterr().err
    assert [marker["id"] for marker in _markers(learner.clerk_user_id)] == ["task-one"]
    assert artifacts.read_explanation("task-one") == DOCUMENT


def test_migration_reports_mismatched_marker_counts(learner, monkeypatch, capsys):
    learner.put_note("task-one", NOTE)
    artifacts = VibeArtifacts(learner.username)
    artifacts.write_explanation("task-one", DOCUMENT)
    _old_marker(learner.clerk_user_id, "task-one", "Quantum", days=2)

    def duplicate(clerk_user_id: str, task_id: str, delete_id: str) -> None:
        with _transaction() as tx:
            tx.execute(
                """INSERT INTO artifact_trash (clerk_user_id, kind, item_id, name, deleted_at)
                VALUES (:user, 'explanation', :id, 'Quantum', CURRENT_TIMESTAMP)""",
                {"user": clerk_user_id, "id": delete_id},
            )

    monkeypatch.setattr(migration, "_swap_old_marker", duplicate)
    assert migration.main(["--username", learner.username, "--apply"]) == 1
    assert "counts changed unexpectedly" in capsys.readouterr().err
