"""Stored per-note Vibe Study explanations on real storage."""

from __future__ import annotations

import hashlib
import threading
import time

import pytest
from fastapi import HTTPException
from fastapi.testclient import TestClient

from app.kernel.artifacts import FileArtifactError
from app.main import app
from app.notes.trash_store import get_trash_store
from app.vibe_study.artifacts import VibeArtifacts
from tests.vibe_study.conftest import STEPS, SVG, save_explanation

PREFIX = "/api/vibe-study/notes"
NOTE = "# Memory\n\nThe TLB caches address translations.\n"
DIAGRAM = {"title": "How a TLB hit works", "alt": "A CPU asks the TLB first", "svg": SVG}


def digest(text: str = NOTE) -> str:
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def save_draw(
    user,
    summary: str = "A TLB keeps recent address translations so most memory accesses skip the page table.",
    *,
    task_id: str = "task-one",
    **overrides,
) -> dict:
    fields = {"mode": "draw", "diagram": DIAGRAM, "steps": [], "model": "qwen3.8:27b"}
    fields.update(overrides)
    return save_explanation(user, task_id, summary, **fields)


def test_the_explanation_endpoint_requires_authentication(learner):
    anonymous = TestClient(app)

    assert anonymous.get(f"{PREFIX}/task-one/explanation").status_code == 401


def test_an_unreadable_explanation_preserves_both_versions(learner, failing_storage):
    learner.put_note("task-one", NOTE)
    client = learner.client()
    path = f"{PREFIX}/task-one/explanation"
    save_draw(learner, "First take.")
    save_draw(learner, "Second take.")
    saved = client.get(path).json()
    assert saved["previous"]["summary"] == "First take."

    with failing_storage("GetObject", "/vibe_study/explanations/task-one.json"):
        read = client.get(path)
        with pytest.raises(HTTPException) as failed:
            save_draw(learner, "Third take.")
        assert (read.status_code, failed.value.status_code) == (503, 503)

    assert client.get(path).json() == saved


def test_a_saved_explanation_is_read_back_without_regeneration(learner):
    learner.put_note("task-one", NOTE)
    client = learner.client()
    save_explanation(learner, summary="A TLB caches address translations.", model="qwen3.8:27b", note_sha256=digest())

    reopened = learner.client().get(f"{PREFIX}/task-one/explanation")

    assert reopened.status_code == 200
    body = reopened.json()
    assert body["mode"] == "steps"
    assert [step["say"] for step in body["steps"]] == [step["say"] for step in STEPS]
    assert body["diagram"]["svg"] == SVG
    assert body["model"] == "qwen3.8:27b"
    assert body["stale"] is False and body["created_at"]


def test_regenerating_a_truncated_explanation_keeps_the_previous_complete_one(learner):
    learner.put_note("task-one", NOTE)
    save_draw(learner, "Complete take.")
    truncated = save_explanation(
        learner,
        summary="Partial take.",
        mode="steps",
        diagram=None,
        steps=[{"say": "First step."}],
        output_truncated=True,
    )
    assert truncated["previous"]["summary"] == "Complete take."

    regenerated = save_draw(learner, "Fresh take.")

    assert regenerated["previous"]["summary"] == "Complete take."


def test_an_explanation_turns_stale_when_the_note_changes(learner):
    learner.put_note("task-one", NOTE)
    save_draw(learner, note_sha256=digest())

    learner.put_note("task-one", NOTE + "\nPage tables map virtual pages.\n")

    assert learner.client().get(f"{PREFIX}/task-one/explanation").json()["stale"] is True


def test_a_saved_explanation_is_stale_when_the_note_changed_during_generation(learner):
    learner.put_note("task-one", NOTE)
    changed_digest = digest(NOTE + "\nPage tables map virtual pages.\n")
    learner.put_note("task-one", NOTE + "\nPage tables map virtual pages.\n")

    saved = save_draw(learner, note_sha256=digest())

    assert saved["note_sha256"] == digest() != changed_digest
    assert learner.client().get(f"{PREFIX}/task-one/explanation").json()["stale"] is True


def test_an_explanation_without_a_digest_reports_unknown_staleness(learner):
    learner.put_note("task-one", NOTE)
    path = f"{PREFIX}/task-one/explanation"

    save_draw(learner)
    assert learner.client().get(path).json()["stale"] is None
    stored = VibeArtifacts(learner.username).read_explanation("task-one")
    assert "note_sha256" not in stored

    save_draw(learner, "Second take.")
    assert learner.client().get(path).json()["stale"] is None
    assert learner.client().get(path).json()["previous"]["stale"] is None


def test_resending_the_same_generation_saves_only_once(learner):
    learner.put_note("task-one", NOTE)
    first = save_draw(learner, "First take.", generation_id="gen-1", note_sha256=digest())

    current_again = save_draw(learner, "Resent take.", generation_id="gen-1", note_sha256=digest())
    assert current_again == first

    second = save_draw(learner, "Second take.", generation_id="gen-2", note_sha256=digest())
    assert second["previous"]["summary"] == "First take."

    previous_again = save_draw(learner, "First take.", generation_id="gen-1", note_sha256=digest())
    assert previous_again == second
    assert previous_again["created_at"] == second["created_at"]
    assert previous_again["previous"]["created_at"] == first["created_at"]


def test_another_users_note_is_not_found_on_read_and_write(learner, other_learner):
    learner.put_note("task-one", NOTE)
    save_draw(learner)
    intruder = other_learner.client()

    assert intruder.get(f"{PREFIX}/task-one/explanation").status_code == 404
    with pytest.raises(HTTPException) as denied:
        save_draw(other_learner)
    assert denied.value.status_code == 404
    assert learner.client().get(f"{PREFIX}/task-one/explanation").json()["summary"].startswith("A TLB")


def test_a_note_the_user_does_not_have_cannot_hold_an_explanation(learner):
    with pytest.raises(HTTPException) as missing:
        save_draw(learner, task_id="missing")

    assert missing.value.status_code == 404


def legacy_steps(count: int, *, summary: str | None = None) -> dict:
    return {
        "mode": "steps",
        "summary": summary or f"Legacy explanation with {count} steps.",
        "steps": [{"say": f"Legacy step {index}."} for index in range(1, count + 1)],
        "model": "qwen3.8:27b",
    }


def write_legacy(learner, task_id: str, document: dict) -> None:
    VibeArtifacts(learner.username).write_explanation(
        task_id,
        {
            **document,
            "created_at": "2026-01-01T00:00:00+00:00",
            "note_sha256": hashlib.sha256(NOTE.encode()).hexdigest(),
        },
    )


def test_stored_explanations_with_legacy_step_counts_still_read(learner):
    learner.put_note("task-one", NOTE)
    write_legacy(learner, "task-one", legacy_steps(12))

    read = learner.client().get(f"{PREFIX}/task-one/explanation")

    assert read.status_code == 200, read.text
    assert len(read.json()["steps"]) == 12
    assert read.json()["summary"] == "Legacy explanation with 12 steps."


def test_a_legacy_previous_snapshot_survives_regeneration(learner):
    learner.put_note("task-one", NOTE)
    write_legacy(
        learner,
        "task-one",
        {
            "mode": "steps",
            "diagram": None,
            "summary": "Partial take.",
            "steps": [{"say": "First step."}],
            "model": "qwen3.8:27b",
            "output_truncated": True,
            "previous": {
                **legacy_steps(10, summary="Complete legacy take."),
                "created_at": "2026-01-01T00:00:00+00:00",
                "note_sha256": hashlib.sha256(NOTE.encode()).hexdigest(),
            },
        },
    )
    client = learner.client()
    path = f"{PREFIX}/task-one/explanation"

    read = client.get(path)
    assert read.status_code == 200, read.text
    assert len(read.json()["previous"]["steps"]) == 10

    regenerated = save_draw(learner, "Fresh take.")

    assert regenerated["previous"]["summary"] == "Complete legacy take."
    assert len(regenerated["previous"]["steps"]) == 10


def test_path_like_task_ids_are_not_found(learner):
    client = learner.client()

    assert client.get(f"{PREFIX}/..%2Fother/explanation").status_code == 404
    with pytest.raises(HTTPException) as denied:
        save_draw(learner, task_id="../other")
    assert denied.value.status_code == 404


def test_saving_again_keeps_only_the_previous_version(learner):
    learner.put_note("task-one", NOTE)
    client = learner.client()
    path = f"{PREFIX}/task-one/explanation"
    save_draw(learner, "First take.", note_sha256=digest())
    save_draw(learner, "Second take.", note_sha256=digest())

    body = client.get(path).json()
    assert body["summary"] == "Second take."
    assert body["previous"]["summary"] == "First take."
    assert body["previous"]["stale"] is False
    assert body["previous"]["created_at"]

    third = save_draw(learner, "Third take.", note_sha256=digest())
    assert third["previous"]["summary"] == "Second take."
    assert VibeArtifacts(learner.username).read_explanation("task-one")["previous"]["summary"] == "Second take."


def test_previous_version_tracks_its_own_note_staleness(learner):
    learner.put_note("task-one", NOTE)
    client = learner.client()
    path = f"{PREFIX}/task-one/explanation"
    save_draw(learner, "Written before the edit.", note_sha256=digest())

    edited = NOTE + "\nPage tables map virtual pages.\n"
    learner.put_note("task-one", edited)
    save_draw(learner, "Written after the edit.", note_sha256=digest(edited))

    body = client.get(path).json()
    assert body["stale"] is False
    assert body["previous"]["stale"] is True
    assert body["previous"]["summary"] == "Written before the edit."


def test_a_failed_save_keeps_the_stored_explanation(learner, monkeypatch):
    learner.put_note("task-one", NOTE)
    client = learner.client()
    path = f"{PREFIX}/task-one/explanation"
    save_draw(learner, "Stored take.")

    def fail(self, task_id, document):
        raise FileArtifactError("storage down")

    monkeypatch.setattr(VibeArtifacts, "write_explanation", fail)
    with pytest.raises(HTTPException) as failed:
        save_draw(learner, "Lost take.")

    assert failed.value.status_code == 503
    stored = client.get(path).json()
    assert stored["summary"] == "Stored take." and stored["previous"] is None


def test_a_failed_save_after_delete_keeps_the_deleted_explanation_in_the_trash(learner, monkeypatch):
    learner.put_note("task-one", NOTE)
    client = learner.client()
    path = f"{PREFIX}/task-one/explanation"
    save_draw(learner, "Deleted take.")
    assert client.delete(path).status_code == 200
    store = get_trash_store()
    deleted_ids = store.trashed_ids(learner.clerk_user_id, "explanation")
    assert len(deleted_ids) == 1

    def fail(self, task_id, document):
        raise FileArtifactError("storage down")

    monkeypatch.setattr(VibeArtifacts, "write_explanation", fail)
    with pytest.raises(HTTPException) as failed:
        save_draw(learner, "Lost take.")

    assert failed.value.status_code == 503
    assert client.get(path).status_code == 404
    assert store.trashed_ids(learner.clerk_user_id, "explanation") == deleted_ids

    monkeypatch.undo()
    save_draw(learner, "Fresh take.")
    assert client.get(path).json()["summary"] == "Fresh take."
    assert store.trashed_ids(learner.clerk_user_id, "explanation") == deleted_ids


def test_concurrent_saves_from_two_sessions_keep_each_take(learner, monkeypatch):
    from app.vibe_study import artifacts as artifacts_module

    learner.put_note("task-one", NOTE)
    path = f"{PREFIX}/task-one/explanation"
    save_draw(learner, "Initial take.")
    monkeypatch.setattr(artifacts_module, "_get_task_lock", lambda *_: threading.Lock())
    original_read = VibeArtifacts.read_explanation

    def linger(self, task_id):
        stored = original_read(self, task_id)
        time.sleep(0.3)
        return stored

    monkeypatch.setattr(VibeArtifacts, "read_explanation", linger)
    start = threading.Barrier(2)
    responses: dict[str, int] = {}

    def save(take: str) -> None:
        start.wait(timeout=10)
        try:
            save_draw(learner, take)
            responses[take] = 200
        except HTTPException as exc:
            responses[take] = exc.status_code

    threads = [threading.Thread(target=save, args=(take,)) for take in ("Take A.", "Take B.")]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join(timeout=30)

    assert responses == {"Take A.": 200, "Take B.": 200}
    final = learner.client().get(path).json()
    assert {final["summary"], final["previous"]["summary"]} == {"Take A.", "Take B."}
