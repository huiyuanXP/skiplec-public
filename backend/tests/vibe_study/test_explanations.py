"""HTTP contract of the per-note Vibe Study explanation on real storage."""

from __future__ import annotations

import hashlib
import threading
import time

import pytest
from fastapi.testclient import TestClient

from app.kernel.artifacts import FileArtifactError
from app.main import app
from app.notes.trash_store import get_trash_store
from app.vibe_study.artifacts import VibeArtifacts

PREFIX = "/api/vibe-study/notes"
NOTE = "# Memory\n\nThe TLB caches address translations.\n"
SVG = '<svg viewBox="0 0 720 300"><rect x="10" y="10" width="100" height="50"/></svg>'


def digest(text: str = NOTE) -> str:
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def draw_body(**overrides):
    body = {
        "mode": "draw",
        "summary": "A TLB keeps recent address translations so most memory accesses skip the page table.",
        "diagram": {"title": "How a TLB hit works", "alt": "A CPU asks the TLB first", "svg": SVG},
        "steps": [],
        "model": "qwen3.8:27b",
    }
    body.update(overrides)
    return body


def steps_body():
    return draw_body(mode="steps", steps=[{"say": "The CPU issues an address."}, {"say": "The TLB answers."}])


def test_endpoints_require_authentication(learner):
    anonymous = TestClient(app)

    assert anonymous.get(f"{PREFIX}/task-one/explanation").status_code == 401
    assert anonymous.put(f"{PREFIX}/task-one/explanation", json=draw_body()).status_code == 401


def test_an_unreadable_explanation_preserves_both_versions(learner, failing_storage):
    learner.put_note("task-one", NOTE)
    client = learner.client()
    path = f"{PREFIX}/task-one/explanation"
    assert client.put(path, json=draw_body(summary="First take.")).status_code == 200
    saved = client.put(path, json=draw_body(summary="Second take.")).json()
    assert saved["previous"]["summary"] == "First take."

    with failing_storage("GetObject", "/vibe_study/explanations/task-one.json"):
        read = client.get(path)
        write = client.put(path, json=draw_body(summary="Third take."))
        assert (read.status_code, write.status_code) == (503, 503)

    assert client.get(path).json() == saved


def test_a_saved_explanation_is_read_back_without_regeneration(learner):
    learner.put_note("task-one", NOTE)
    client = learner.client()
    body_to_save = steps_body()
    body_to_save["note_sha256"] = digest()

    saved = client.put(f"{PREFIX}/task-one/explanation", json=body_to_save)

    assert saved.status_code == 200, saved.text
    reopened = learner.client().get(f"{PREFIX}/task-one/explanation")
    assert reopened.status_code == 200
    body = reopened.json()
    assert body["mode"] == "steps"
    assert [step["say"] for step in body["steps"]] == ["The CPU issues an address.", "The TLB answers."]
    assert body["diagram"]["svg"] == SVG
    assert body["model"] == "qwen3.8:27b"
    assert body["stale"] is False and body["created_at"]


def test_regenerating_a_truncated_explanation_keeps_the_previous_complete_one(learner):
    learner.put_note("task-one", NOTE)
    client = learner.client()
    path = f"{PREFIX}/task-one/explanation"
    client.put(path, json=draw_body(summary="Complete take."))
    truncated = draw_body(
        mode="steps",
        diagram=None,
        summary="Partial take.",
        steps=[{"say": "First step."}],
        output_truncated=True,
    )
    assert client.put(path, json=truncated).status_code == 200
    assert client.get(path).json()["previous"]["summary"] == "Complete take."

    regenerated = client.put(path, json=draw_body(summary="Fresh take."))

    assert regenerated.status_code == 200
    assert regenerated.json()["previous"]["summary"] == "Complete take."


def test_an_explanation_turns_stale_when_the_note_changes(learner):
    learner.put_note("task-one", NOTE)
    client = learner.client()
    client.put(f"{PREFIX}/task-one/explanation", json=draw_body(note_sha256=digest()))

    learner.put_note("task-one", NOTE + "\nPage tables map virtual pages.\n")

    assert client.get(f"{PREFIX}/task-one/explanation").json()["stale"] is True


def test_a_saved_explanation_is_stale_when_the_note_changed_during_generation(learner):
    learner.put_note("task-one", NOTE)
    client = learner.client()
    path = f"{PREFIX}/task-one/explanation"
    changed = NOTE + "\nPage tables map virtual pages.\n"
    learner.put_note("task-one", changed)

    saved = client.put(path, json=draw_body(note_sha256=digest()))

    assert saved.status_code == 200, saved.text
    assert saved.json()["stale"] is True
    assert client.get(path).json()["stale"] is True


def test_an_explanation_without_a_digest_reports_unknown_staleness(learner):
    learner.put_note("task-one", NOTE)
    client = learner.client()
    path = f"{PREFIX}/task-one/explanation"

    saved = client.put(path, json=draw_body())
    assert saved.status_code == 200, saved.text
    assert saved.json()["stale"] is None
    assert client.get(path).json()["stale"] is None
    stored = VibeArtifacts(learner.username).read_explanation("task-one")
    assert "note_sha256" not in stored

    second = client.put(path, json=draw_body(summary="Second take."))
    assert second.status_code == 200, second.text
    assert second.json()["stale"] is None
    assert second.json()["previous"]["stale"] is None


def test_resending_the_same_generation_returns_the_stored_explanation(learner):
    learner.put_note("task-one", NOTE)
    client = learner.client()
    path = f"{PREFIX}/task-one/explanation"
    first = client.put(path, json=draw_body(summary="First take.", generation_id="gen-1", note_sha256=digest()))
    assert first.status_code == 200, first.text
    second = client.put(path, json=draw_body(summary="Second take.", generation_id="gen-2", note_sha256=digest()))
    assert second.status_code == 200, second.text
    before = client.get(path).json()

    resent = client.put(path, json=draw_body(summary="Resent take.", generation_id="gen-1", note_sha256=digest()))

    assert resent.status_code == 200, resent.text
    assert resent.json() == before
    stored = VibeArtifacts(learner.username).read_explanation("task-one")
    assert stored["summary"] == "Second take."
    assert stored["created_at"] == second.json()["created_at"]
    assert stored["generation_id"] == "gen-2"
    assert stored["previous"]["summary"] == "First take."
    assert stored["previous"]["generation_id"] == "gen-1"


def test_resending_a_generation_after_another_window_saved_keeps_the_newer_version(learner):
    learner.put_note("task-one", NOTE)
    client = learner.client()
    path = f"{PREFIX}/task-one/explanation"
    first = client.put(path, json=draw_body(summary="First take.", generation_id="gen-1", note_sha256=digest()))
    assert first.status_code == 200, first.text
    lost_created_at = first.json()["created_at"]
    newer = client.put(path, json=draw_body(summary="Second take.", generation_id="gen-2", note_sha256=digest()))
    assert newer.status_code == 200, newer.text
    before = client.get(path).json()

    resent = client.put(path, json=draw_body(summary="First take.", generation_id="gen-1", note_sha256=digest()))

    assert resent.status_code == 200, resent.text
    assert resent.json() == before
    stored = VibeArtifacts(learner.username).read_explanation("task-one")
    assert stored["summary"] == "Second take."
    assert stored["created_at"] == newer.json()["created_at"]
    assert stored["previous"]["summary"] == "First take."
    assert stored["previous"]["created_at"] == lost_created_at


def test_a_save_with_a_mismatched_base_is_rejected_without_changing_the_file(learner):
    learner.put_note("task-one", NOTE)
    client = learner.client()
    path = f"{PREFIX}/task-one/explanation"
    first = client.put(path, json=draw_body(summary="First take.", note_sha256=digest()))
    assert first.status_code == 200, first.text
    stored_before = VibeArtifacts(learner.username).read_explanation("task-one")

    conflict = client.put(
        path,
        json=draw_body(summary="Lost take.", note_sha256=digest(), base_created_at="2000-01-01T00:00:00+00:00"),
    )

    assert conflict.status_code == 409, conflict.text
    assert conflict.json()["detail"] == {"code": "EXPLANATION_CHANGED", "created_at": first.json()["created_at"]}
    assert VibeArtifacts(learner.username).read_explanation("task-one") == stored_before


def test_a_save_with_a_base_but_no_explanation_is_rejected(learner):
    learner.put_note("task-one", NOTE)
    client = learner.client()
    path = f"{PREFIX}/task-one/explanation"

    conflict = client.put(path, json=draw_body(base_created_at="2026-01-01T00:00:00+00:00"))

    assert conflict.status_code == 409, conflict.text
    assert conflict.json()["detail"] == {"code": "EXPLANATION_CHANGED", "created_at": None}
    assert client.get(path).status_code == 404
    assert VibeArtifacts(learner.username).read_explanation("task-one") is None


def test_a_save_with_a_null_base_succeeds_without_an_explanation(learner):
    learner.put_note("task-one", NOTE)
    client = learner.client()
    path = f"{PREFIX}/task-one/explanation"

    saved = client.put(path, json=draw_body(generation_id="gen-1", base_created_at=None))

    assert saved.status_code == 200, saved.text
    assert client.get(path).json()["summary"].startswith("A TLB")


def test_a_save_with_the_current_base_replaces_the_explanation(learner):
    learner.put_note("task-one", NOTE)
    client = learner.client()
    path = f"{PREFIX}/task-one/explanation"
    first = client.put(path, json=draw_body(summary="First take."))
    assert first.status_code == 200, first.text

    second = client.put(
        path,
        json=draw_body(summary="Second take.", base_created_at=first.json()["created_at"]),
    )

    assert second.status_code == 200, second.text
    assert second.json()["previous"]["summary"] == "First take."


def test_a_resent_generation_is_returned_before_checking_the_base(learner):
    learner.put_note("task-one", NOTE)
    client = learner.client()
    path = f"{PREFIX}/task-one/explanation"
    first = client.put(path, json=draw_body(summary="First take.", generation_id="gen-1"))
    assert first.status_code == 200, first.text
    newer = client.put(path, json=draw_body(summary="Second take.", generation_id="gen-2"))
    assert newer.status_code == 200, newer.text
    before = client.get(path).json()

    resent = client.put(
        path,
        json=draw_body(summary="First take.", generation_id="gen-1", base_created_at="2000-01-01T00:00:00+00:00"),
    )

    assert resent.status_code == 200, resent.text
    assert resent.json() == before



def test_another_users_note_is_not_found_on_read_and_write(learner, other_learner):
    learner.put_note("task-one", NOTE)
    learner.client().put(f"{PREFIX}/task-one/explanation", json=draw_body())
    intruder = other_learner.client()

    assert intruder.get(f"{PREFIX}/task-one/explanation").status_code == 404
    assert intruder.put(f"{PREFIX}/task-one/explanation", json=draw_body()).status_code == 404
    assert learner.client().get(f"{PREFIX}/task-one/explanation").json()["summary"].startswith("A TLB")


def test_a_note_the_user_does_not_have_cannot_hold_an_explanation(learner):
    assert learner.client().put(f"{PREFIX}/missing/explanation", json=draw_body()).status_code == 404


@pytest.mark.parametrize(
    "body",
    [
        draw_body(diagram={"title": "t", "alt": "a", "svg": "<div>not svg</div>"}),
        draw_body(mode="steps", steps=[{"say": "s"}] * 8),
        draw_body(mode="steps", steps=[{"say": "s"}] * 13),
        draw_body(mode="movie"),
        draw_body(note_sha256="A" * 64),
        draw_body(note_sha256="a" * 63),
        draw_body(generation_id="has space"),
        draw_body(generation_id="g" * 65),
        draw_body(generation_id=""),
    ],
)
def test_invalid_explanations_are_rejected(learner, body):
    learner.put_note("task-one", NOTE)

    assert learner.client().put(f"{PREFIX}/task-one/explanation", json=body).status_code == 422
    assert learner.client().get(f"{PREFIX}/task-one/explanation").status_code == 404


def test_a_whiteboard_with_seven_steps_is_accepted(learner):
    learner.put_note("task-one", NOTE)
    client = learner.client()
    steps = [{"say": f"Step {index}."} for index in range(1, 8)]

    saved = client.put(f"{PREFIX}/task-one/explanation", json=draw_body(mode="steps", steps=steps))

    assert saved.status_code == 200, saved.text
    assert [step["say"] for step in saved.json()["steps"]] == [step["say"] for step in steps]


def legacy_steps(count: int, *, summary: str | None = None) -> dict:
    return draw_body(
        mode="steps",
        summary=summary or f"Legacy explanation with {count} steps.",
        steps=[{"say": f"Legacy step {index}."} for index in range(1, count + 1)],
    )


def write_legacy(learner, task_id: str, document: dict) -> None:
    VibeArtifacts(learner.username).write_explanation(
        task_id,
        {
            **document,
            "created_at": "2026-01-01T00:00:00+00:00",
            "note_sha256": __import__("hashlib").sha256(NOTE.encode()).hexdigest(),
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
            **draw_body(
                mode="steps",
                diagram=None,
                summary="Partial take.",
                steps=[{"say": "First step."}],
                output_truncated=True,
            ),
            "previous": {
                **legacy_steps(10, summary="Complete legacy take."),
                "created_at": "2026-01-01T00:00:00+00:00",
                "note_sha256": __import__("hashlib").sha256(NOTE.encode()).hexdigest(),
            },
        },
    )
    client = learner.client()
    path = f"{PREFIX}/task-one/explanation"

    read = client.get(path)
    assert read.status_code == 200, read.text
    assert len(read.json()["previous"]["steps"]) == 10

    regenerated = client.put(path, json=draw_body(summary="Fresh take."))

    assert regenerated.status_code == 200, regenerated.text
    assert regenerated.json()["previous"]["summary"] == "Complete legacy take."
    assert len(regenerated.json()["previous"]["steps"]) == 10


def test_path_like_task_ids_are_not_found(learner):
    client = learner.client()

    assert client.get(f"{PREFIX}/..%2Fother/explanation").status_code == 404
    assert client.put(f"{PREFIX}/..%2Fother/explanation", json=draw_body()).status_code == 404


def test_saving_again_keeps_only_the_previous_version(learner):
    learner.put_note("task-one", NOTE)
    client = learner.client()
    path = f"{PREFIX}/task-one/explanation"
    client.put(path, json=draw_body(summary="First take.", note_sha256=digest()))
    second = client.put(path, json=draw_body(summary="Second take.", note_sha256=digest()))

    assert second.status_code == 200
    body = second.json()
    assert body["summary"] == "Second take."
    assert body["previous"]["summary"] == "First take."
    assert body["previous"]["stale"] is False
    assert body["previous"]["created_at"]

    third = client.put(path, json=draw_body(summary="Third take.", note_sha256=digest())).json()
    assert third["previous"]["summary"] == "Second take."
    assert VibeArtifacts(learner.username).read_explanation("task-one")["previous"]["summary"] == "Second take."


def test_previous_version_tracks_its_own_note_staleness(learner):
    learner.put_note("task-one", NOTE)
    client = learner.client()
    path = f"{PREFIX}/task-one/explanation"
    client.put(path, json=draw_body(summary="Written before the edit.", note_sha256=digest()))

    edited = NOTE + "\nPage tables map virtual pages.\n"
    learner.put_note("task-one", edited)
    body = client.put(path, json=draw_body(summary="Written after the edit.", note_sha256=digest(edited))).json()

    assert body["stale"] is False
    assert body["previous"]["stale"] is True
    assert body["previous"]["summary"] == "Written before the edit."


def test_a_failed_save_keeps_the_stored_explanation(learner, monkeypatch):
    learner.put_note("task-one", NOTE)
    client = learner.client()
    path = f"{PREFIX}/task-one/explanation"
    client.put(path, json=draw_body(summary="Stored take."))

    def fail(self, task_id, document):
        raise FileArtifactError("storage down")

    monkeypatch.setattr(VibeArtifacts, "write_explanation", fail)
    failed = client.put(path, json=draw_body(summary="Lost take."))

    assert failed.status_code == 503
    stored = client.get(path).json()
    assert stored["summary"] == "Stored take." and stored["previous"] is None


def test_a_failed_save_after_delete_keeps_the_deleted_explanation_in_the_trash(learner, monkeypatch):
    learner.put_note("task-one", NOTE)
    client = learner.client()
    path = f"{PREFIX}/task-one/explanation"
    client.put(path, json=draw_body(summary="Deleted take."))
    assert client.delete(path).status_code == 200
    store = get_trash_store()
    deleted_ids = store.trashed_ids(learner.clerk_user_id, "explanation")
    assert len(deleted_ids) == 1

    def fail(self, task_id, document):
        raise FileArtifactError("storage down")

    monkeypatch.setattr(VibeArtifacts, "write_explanation", fail)
    failed = client.put(path, json=draw_body(summary="Lost take."))

    assert failed.status_code == 503
    assert client.get(path).status_code == 404
    assert store.trashed_ids(learner.clerk_user_id, "explanation") == deleted_ids

    monkeypatch.undo()
    saved = client.put(path, json=draw_body(summary="Fresh take."))
    assert saved.status_code == 200
    assert client.get(path).json()["summary"] == "Fresh take."
    assert store.trashed_ids(learner.clerk_user_id, "explanation") == deleted_ids


def test_concurrent_saves_from_two_sessions_keep_each_take(learner, monkeypatch):
    from app.vibe_study import artifacts as artifacts_module
    from app.vibe_study import routes as vibe_routes

    learner.put_note("task-one", NOTE)
    client = learner.client()
    path = f"{PREFIX}/task-one/explanation"
    assert client.put(path, json=draw_body(summary="Initial take.")).status_code == 200
    for module in (vibe_routes, artifacts_module):
        if hasattr(module, "_get_task_lock"):
            monkeypatch.setattr(module, "_get_task_lock", lambda *_: threading.Lock())
    original_read = VibeArtifacts.read_explanation

    def linger(self, task_id):
        stored = original_read(self, task_id)
        time.sleep(0.3)
        return stored

    monkeypatch.setattr(VibeArtifacts, "read_explanation", linger)
    start = threading.Barrier(2)
    responses: dict[str, int] = {}

    def save(take: str) -> None:
        thread_client = learner.client()
        start.wait(timeout=10)
        response = thread_client.put(path, json=draw_body(summary=take))
        responses[take] = response.status_code

    threads = [threading.Thread(target=save, args=(take,)) for take in ("Take A.", "Take B.")]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join(timeout=30)

    assert responses == {"Take A.": 200, "Take B.": 200}
    final = learner.client().get(path).json()
    assert {final["summary"], final["previous"]["summary"]} == {"Take A.", "Take B."}
