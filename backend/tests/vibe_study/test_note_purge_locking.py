"""Note purges share the artifact locks with saves, deletes and translation writes."""

from __future__ import annotations

import os
import threading
import time
from contextlib import contextmanager

import pytest

from app.notes import trash
from app.notes.trash_store import get_trash_store
from app.paper_reader.translation_service import (
    get_translation_store_path,
    locked_translation,
    write_translation_store,
)
from app.shared.path_helper import UniversalFileHandler
from app.shared.user_paths import resolve_user_task_folder
from app.vibe_study.artifacts import VibeArtifacts, locked_explanation, locked_retells
from app.vibe_study.explanations import store_explanation
from app.vibe_study.schemas import ExplanationBody
from tests.vibe_study.conftest import put_tree

PREFIX = "/api/vibe-study/notes"
NOTE = "# Memory\n\nThe TLB caches address translations.\n"
SVG = '<svg viewBox="0 0 720 300"><rect x="10" y="10" width="100" height="50"/></svg>'
CARD = {
    "id": "abcdef",
    "anchor_text": "TLB",
    "answer": "It caches recent address translations.",
    "model": "test",
    "created_at": "2026-12-14T02:00:00Z",
}


def _explanation_body() -> dict:
    return {
        "mode": "draw",
        "summary": "A TLB keeps recent address translations.",
        "diagram": {"title": "TLB", "alt": "A TLB", "svg": SVG},
        "steps": [],
        "model": "test",
    }


def _retell_entry() -> dict:
    return {
        "created_at": "2026-12-14T02:00:00Z",
        "mode": "retell",
        "retelling": "It caches recent address translations.",
        "stem": "What does a TLB do?",
        "reference": "The TLB caches address translations.",
        "verdict": {
            "correct": True,
            "error_cause": None,
            "feedback": "Correct.",
            "comparison": {
                "title": "TLB",
                "items": [
                    {
                        "status": "correct",
                        "said": "It caches recent address translations.",
                        "expected": "It caches address translations.",
                    }
                ],
            },
        },
    }


def _wait_until(predicate, timeout: float = 10) -> bool:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if predicate():
            return True
        time.sleep(0.02)
    return predicate()


def _seed_note(task_id: str, learner) -> dict:
    learner.put_note(task_id, NOTE)
    client = learner.client()
    store_explanation(learner.username, learner.clerk_user_id, task_id, ExplanationBody(**_explanation_body()))
    assert client.delete(f"{PREFIX}/{task_id}/explanation").status_code == 200
    VibeArtifacts(learner.username).write_retells(task_id, {"version": 1, "entries": [_retell_entry()]})
    put_tree(learner, f"notes/{task_id}", [CARD])
    write_translation_store(
        learner.username,
        task_id,
        {
            "version": 1,
            "file_name": "paper.md",
            "target_language": "zh-CN",
            "blocks": {
                "p0-b1": {
                    "source_text": "First paragraph.",
                    "source_hash": "hash-one",
                    "translated_text": "第一段译文",
                }
            },
        },
    )
    assert trash.trash_artifact(learner.clerk_user_id, "translation", task_id, "paper.md")
    assert client.delete(f"/api/html_notes/task/{task_id}").status_code == 200
    return client


def _start_purge(learner, task_id: str) -> tuple[threading.Thread, threading.Event, list[BaseException]]:
    finished = threading.Event()
    errors: list[BaseException] = []

    def purge() -> None:
        try:
            trash.sweep_notes(learner.username, learner.clerk_user_id, [task_id])
        except BaseException as exc:
            errors.append(exc)
        finally:
            finished.set()

    thread = threading.Thread(target=purge)
    thread.start()
    return thread, finished, errors


def _settle_claim(clerk_user_id: str, task_id: str) -> None:
    from app.notes.trash_store import _transaction

    with _transaction() as tx:
        tx.execute(
            """UPDATE note_trash SET deleted_at = deleted_at - INTERVAL '25 hours'
            WHERE clerk_user_id = :user AND task_id = :id""",
            {"user": clerk_user_id, "id": task_id},
        )


def _patch_process_locks(monkeypatch: pytest.MonkeyPatch) -> None:
    """Give every caller its own in-process lock so only the database advisory lock serializes."""
    from app.notes import note_cleanup
    from app.paper_reader import translation_service
    from app.vibe_study import artifacts

    for module in (artifacts, translation_service, note_cleanup):
        monkeypatch.setattr(module, "_get_task_lock", lambda *_: threading.Lock())


@pytest.mark.parametrize("held", ["translation", "explanation", "retells"])
def test_purging_a_note_waits_for_each_artifact_lock_then_removes_files_and_markers(
    learner, monkeypatch, held
):
    _patch_process_locks(monkeypatch)
    task_id = f"task-note-purge-{held}"
    client = _seed_note(task_id, learner)
    artifacts = VibeArtifacts(learner.username)
    store = get_trash_store()
    explanation_ids = store.trashed_ids(learner.clerk_user_id, "explanation")
    assert len(explanation_ids) == 1
    delete_id = explanation_ids[0]
    lock_for = {
        "translation": locked_translation,
        "explanation": locked_explanation,
        "retells": locked_retells,
    }

    with lock_for[held](learner.username, task_id):
        thread, finished, errors = _start_purge(learner, task_id)
        if held != "translation":
            assert _wait_until(lambda: not store.is_trashed(learner.clerk_user_id, "translation", task_id))
        if held == "retells":
            assert _wait_until(
                lambda: not store.is_trashed(learner.clerk_user_id, "explanation", delete_id)
            )
        time.sleep(0.2)
        assert not finished.is_set()
        if held == "translation":
            note_path = os.path.join(resolve_user_task_folder(learner.username, task_id), "note.md")
            assert UniversalFileHandler.read_file(note_path) == NOTE
            assert UniversalFileHandler.read_file(get_translation_store_path(learner.username, task_id))
            assert artifacts.read_deleted_explanation(delete_id) is not None
            assert artifacts.read_retells(task_id) is not None
            assert store.is_trashed(learner.clerk_user_id, "translation", task_id)
        elif held == "explanation":
            assert artifacts.read_deleted_explanation(delete_id) is not None
            assert store.is_trashed(learner.clerk_user_id, "explanation", delete_id)
            assert artifacts.read_retells(task_id) is not None
        else:
            assert artifacts.read_deleted_explanation(delete_id) is None
            assert artifacts.read_retells(task_id) is not None
            assert artifacts.read_tree(task_id, scope="note") is not None
        assert errors == []

    thread.join(timeout=15)
    assert not thread.is_alive()
    assert errors == []
    note_path = os.path.join(resolve_user_task_folder(learner.username, task_id), "note.md")
    assert UniversalFileHandler.read_file(note_path, strict=True) is None
    assert UniversalFileHandler.read_file(get_translation_store_path(learner.username, task_id), strict=True) is None
    assert artifacts.read_explanation(task_id) is None
    assert artifacts.read_deleted_explanation(delete_id) is None
    assert artifacts.read_retells(task_id) is None
    assert artifacts.read_tree(task_id, scope="note") is None
    assert store.is_trashed(learner.clerk_user_id, "translation", task_id) is False
    assert store.is_trashed(learner.clerk_user_id, "explanation", delete_id) is False
    assert store.is_trashed(learner.clerk_user_id, "note", task_id) is True
    _settle_claim(learner.clerk_user_id, task_id)
    trash.sweep_notes(learner.username, learner.clerk_user_id, [task_id])
    assert store.is_trashed(learner.clerk_user_id, "note", task_id) is False
    assert client.get(f"{PREFIX}/{task_id}/tree").status_code == 404

def test_purging_a_note_deletes_the_translation_cache_inside_the_lock_and_bulk_files_after(
    learner, monkeypatch
):
    from app.paper_reader import translation_service
    from app.shared.s3_service import S3Service

    task_id = "task-note-purge-short-lock"
    client = learner.client()
    learner.put_note(task_id, NOTE)
    write_translation_store(
        learner.username,
        task_id,
        {
            "version": 1,
            "file_name": "paper.md",
            "target_language": "zh-CN",
            "blocks": {
                "p0-b1": {
                    "source_text": "First paragraph.",
                    "source_hash": "hash-one",
                    "translated_text": "第一段译文",
                }
            },
        },
    )
    assert trash.trash_artifact(learner.clerk_user_id, "translation", task_id, "paper.md")
    assert client.delete(f"/api/html_notes/task/{task_id}").status_code == 200

    events: list[tuple[str, bool]] = []
    lock_held = False
    real_locked = translation_service.locked_translation

    @contextmanager
    def tracked_locked(username: str, target_id: str):
        nonlocal lock_held
        with real_locked(username, target_id):
            lock_held = True
            try:
                yield
            finally:
                lock_held = False

    real_delete = S3Service.delete_file

    def tracked_delete(self, key, *args, **kwargs):
        events.append((str(key), lock_held))
        return real_delete(self, key, *args, **kwargs)

    monkeypatch.setattr(translation_service, "locked_translation", tracked_locked)
    monkeypatch.setattr(S3Service, "delete_file", tracked_delete)

    trash.sweep_notes(learner.username, learner.clerk_user_id, [task_id])

    translation_events = [held for key, held in events if key.endswith("/paper_reader_translations.json")]
    note_events = [held for key, held in events if key.endswith("/note.md")]
    assert translation_events and all(translation_events)
    assert note_events and all(not held for held in note_events)
    assert get_trash_store().is_trashed(learner.clerk_user_id, "translation", task_id) is False

