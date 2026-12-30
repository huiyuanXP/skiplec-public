"""Note highlights sidecar API: CRUD, undo, validation, ownership and concurrent writes."""

from __future__ import annotations

import json
import threading
import time
import uuid
from concurrent.futures import ThreadPoolExecutor
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any

import pytest
from fastapi import Request
from fastapi.testclient import TestClient

from app.auth.dependencies import CurrentUser, get_current_user
from app.kernel.artifacts import get_artifact_store
from app.kernel.retention import run_retention
from app.main import app
from app.notes import highlight_store, note_store, search_index, trash
from app.shared.path_helper import UniversalFileHandler

NOW = datetime(2026, 11, 1, 8, 30, 0, tzinfo=UTC)


class Harness:
    def __init__(self, client: TestClient, alice: str, bob: str, tmp_path: Path):
        self.client = client
        self.alice = alice
        self.bob = bob
        self.tmp_path = tmp_path

    def _headers(self, user: str) -> dict[str, str]:
        return {"x-test-user": user}

    def get(self, user: str, path: str):
        return self.client.get(f"/api/html_notes{path}", headers=self._headers(user))

    def post(self, user: str, path: str, body=None):
        return self.client.post(f"/api/html_notes{path}", headers=self._headers(user), json=body)

    def patch(self, user: str, path: str, body=None):
        return self.client.patch(f"/api/html_notes{path}", headers=self._headers(user), json=body)

    def delete(self, user: str, *ids: str, task_id: str = "task-1"):
        return self.post(user, f"/task/{task_id}/highlights/delete", {"ids": ids})

    def undo(self, group_id: str, *, user: str | None = None, task_id: str = "task-1"):
        return self.post(user or self.alice, f"/task/{task_id}/highlights/undo", {"group_id": group_id})

    def assert_undo(self, result, expected, *, undone=True):
        response = self.undo(result["undo_group_id"])
        assert response.status_code == 200, response.text
        assert response.json() == {"highlights": expected, "undone": undone}
        assert self.highlights(self.alice) == expected

    @property
    def workspace(self):
        return f"users/{self.alice}/tasks/task-1"

    def checkpoints(self):
        return [
            record for record in get_artifact_store().list_workspace_checkpoints(self.workspace)
            if record.artifact_kind == "note.highlights"
        ]

    def task_folder(self, user: str, task_id: str = "task-1") -> Path:
        return self.tmp_path / "users" / user / "tasks" / task_id

    def sidecar(self, user: str, task_id: str = "task-1") -> Path:
        return self.task_folder(user, task_id) / highlight_store.NOTE_HIGHLIGHTS_FILE

    def highlights(self, user: str, task_id: str = "task-1") -> list[dict[str, Any]]:
        response = self.get(user, f"/task/{task_id}/highlights")
        assert response.status_code == 200, response.text
        return response.json()["highlights"]

    def create_result(
        self,
        user: str,
        *,
        color: str = "yellow",
        quote: str = "content",
        start: int = 8,
        prefix: str | None = None,
        suffix: str | None = None,
        more: list[dict[str, Any]] | None = None,
    ) -> dict[str, Any]:
        body: dict[str, Any] = {"color": color, "quote": quote, "start": start}
        if prefix is not None:
            body["prefix"] = prefix
        if suffix is not None:
            body["suffix"] = suffix
        if more is not None:
            body["more"] = more
        response = self.post(user, "/task/task-1/highlights", body)
        assert response.status_code == 201, response.text
        return response.json()

    def create(
        self,
        user: str,
        *,
        color: str = "yellow",
        quote: str = "content",
        start: int = 8,
        prefix: str | None = None,
        suffix: str | None = None,
        more: list[dict[str, Any]] | None = None,
    ) -> dict[str, Any]:
        return self.create_result(
            user, color=color, quote=quote, start=start, prefix=prefix, suffix=suffix, more=more
        )["highlight"]


@pytest.fixture
def harness(monkeypatch, tmp_path):
    alice = f"alice-{uuid.uuid4().hex[:8]}"
    bob = f"bob-{uuid.uuid4().hex[:8]}"

    def fake_current_user(request: Request) -> CurrentUser:
        username = request.headers["x-test-user"]
        return CurrentUser(clerk_user_id=f"clerk_{username}", username=username, role="user")

    monkeypatch.setitem(app.dependency_overrides, get_current_user, fake_current_user)
    monkeypatch.setattr("app.shared.path_helper._DEV_DATA_DIR", str(tmp_path))
    monkeypatch.setattr("app.shared.storage_utils.use_object_storage", lambda: False)
    # A remote copy would mask a corrupt local sidecar during fallback reads.
    monkeypatch.setattr(UniversalFileHandler, "_get_s3_key_from_path", staticmethod(lambda path: None))
    search_index.mark_ready(alice)
    search_index.mark_ready(bob)
    harness = Harness(TestClient(app), alice, bob, tmp_path)
    note_store.save_note(alice, "task-1", "# Note\n\ncontent", source="import", now=NOW, file_name="note.md")
    yield harness
    get_artifact_store().delete_workspaces([harness.workspace, f"users/{bob}/tasks/task-1"])
    search_index.delete_user(alice)
    search_index.delete_user(bob)


# --- round trip and persistence ---------------------------------------------------------


def test_create_list_recolor_delete_round_trip_keeps_note_markdown_clean(harness):
    note_file = harness.task_folder(harness.alice) / "note.md"
    assert note_file.read_text(encoding="utf-8") == "# Note\n\ncontent"

    first = harness.create(harness.alice, color="yellow", quote="content", start=8)

    assert first["id"]
    assert first["color"] == "yellow"
    assert first["quote"] == "content"
    assert first["start"] == 8
    assert first["created_at"].endswith("Z")
    assert note_file.read_text(encoding="utf-8") == "# Note\n\ncontent"
    stored = json.loads(harness.sidecar(harness.alice).read_text(encoding="utf-8"))
    assert set(stored) == {"highlights"}
    assert set(stored["highlights"][0]) == {
        "id",
        "color",
        "quote",
        "start",
        "prefix",
        "suffix",
        "group_id",
        "revision",
        "created_at",
    }
    assert stored["highlights"] == [first]
    assert harness.highlights(harness.alice) == [first]

    second = harness.create(harness.alice, color="blue", quote="Note", start=2)
    assert [item["id"] for item in harness.highlights(harness.alice)] == [first["id"], second["id"]]

    recolored = harness.patch(
        harness.alice,
        f"/task/task-1/highlights/{first['id']}",
        {"color": "purple"},
    )
    assert recolored.status_code == 200, recolored.text
    updated = recolored.json()["highlight"]
    assert recolored.json()["highlights"] == [updated, second]
    assert recolored.json()["undo_group_id"]
    assert first["revision"] is None and updated["revision"]
    assert updated == {**first, "color": "purple", "revision": updated["revision"]}
    assert harness.highlights(harness.alice)[0] == updated
    assert json.loads(harness.sidecar(harness.alice).read_text(encoding="utf-8"))["highlights"][0] == updated

    deleted = harness.delete(harness.alice, first["id"])
    assert deleted.status_code == 200, deleted.text
    assert deleted.json()["highlights"] == [second]
    assert deleted.json()["undo_group_id"]
    assert harness.highlights(harness.alice) == [second]
    assert note_file.read_text(encoding="utf-8") == "# Note\n\ncontent"

    assert harness.delete(harness.alice, "missing").json() == {"highlights": [second], "undo_group_id": None}
    assert harness.patch(harness.alice, "/task/task-1/highlights/missing", {"color": "pink"}).status_code == 404
    harness.assert_undo(deleted.json(), [updated, second])


def test_delete_many_is_one_write_and_one_undo_preserves_order(harness, monkeypatch):
    first = harness.create(harness.alice, more=[{"quote": "tail", "start": 30}])
    other = harness.create(harness.alice, color="green", start=50)
    last = harness.create(harness.alice, color="purple", start=70)
    before = harness.highlights(harness.alice)
    checkpoints = harness.checkpoints()
    writes = []
    write = highlight_store._write_highlights

    def track_write(username, task_id, highlights):
        writes.append([h.model_dump() for h in highlights])
        write(username, task_id, highlights)

    monkeypatch.setattr(highlight_store, "_write_highlights", track_write)
    response = harness.delete(harness.alice, last["id"], "missing", first["id"], last["id"])
    assert response.status_code == 200, response.text
    deleted = response.json()
    assert deleted["highlights"] == [other]
    assert len(harness.checkpoints()) == len(checkpoints) + 1
    assert harness.checkpoints()[-1].group_id == deleted["undo_group_id"]
    harness.assert_undo(deleted, before)
    harness.assert_undo(deleted, before)
    assert writes == [[other], before]
    assert len(harness.checkpoints()) == len(checkpoints) + 2


def test_undo_conflict_keeps_newer_color_then_successive_undos_restore_original(harness):
    created = harness.create_result(harness.alice)
    path = f"/task/task-1/highlights/{created['highlight']['id']}"
    blue = harness.patch(harness.alice, path, {"color": "blue"}).json()
    pink = harness.patch(harness.alice, path, {"color": "pink"}).json()
    checkpoints = harness.checkpoints()
    harness.assert_undo(blue, pink["highlights"], undone=False)
    assert harness.checkpoints() == checkpoints
    harness.assert_undo(pink, blue["highlights"])
    harness.assert_undo(blue, created["highlights"])
    harness.assert_undo(created, [])


def test_delete_undo_detects_utf16_overlap_with_a_later_addition(harness):
    item = harness.create(harness.alice, quote="a😀", start=0)
    deleted = harness.delete(harness.alice, item["id"]).json()
    other = harness.create(harness.alice, start=2)
    harness.assert_undo(deleted, [other], undone=False)


def test_delete_and_undo_validate_ids(harness):
    for ids in [[], [""], ["id"] * (highlight_store.MAX_NOTE_HIGHLIGHTS + 1)]:
        assert harness.delete(harness.alice, *ids).status_code == 422
    for group in ["", "a" * 65]:
        assert harness.undo(group).status_code == 422
    assert not harness.sidecar(harness.alice).exists()


def test_unknown_or_expired_undo_group_returns_gone(harness):
    created = harness.create_result(harness.alice)
    outcome = run_retention(
        username=harness.alice, workspace=harness.workspace, now=datetime.now(UTC) + timedelta(days=8)
    )
    assert outcome.pruned_versions > 0
    for group in ["unknown", created["undo_group_id"]]:
        response = harness.undo(group)
        assert response.status_code == 410, response.text
        assert response.json()["detail"] == "This highlight change can no longer be undone"
    assert harness.highlights(harness.alice) == created["highlights"]


def test_undo_sidecar_failure_is_retryable(harness, monkeypatch):
    created = harness.create_result(harness.alice)
    checkpoints = harness.checkpoints()
    with monkeypatch.context() as patch:
        _fail_sidecar_write(patch)
        assert harness.undo(created["undo_group_id"]).status_code == 503
    assert harness.highlights(harness.alice) == created["highlights"]
    assert len(harness.checkpoints()) == len(checkpoints) + 1
    harness.assert_undo(created, [])
    assert len(harness.checkpoints()) == len(checkpoints) + 3


def test_checkpoint_rewind_projects_highlights_to_sidecar(harness):
    item = harness.create(harness.alice)
    checkpoint = harness.checkpoints()[-1]
    assert harness.delete(harness.alice, item["id"]).json()["highlights"] == []
    response = harness.client.post(
        f"/api/checkpoints/{checkpoint.id}/rewind",
        headers=harness._headers(harness.alice),
        json={"workspace": harness.workspace},
    )
    assert response.status_code == 200, response.text
    assert harness.highlights(harness.alice) == [item]


def test_batch_anchor_updates_apply_once_and_skip_deleted_and_missing_ids(harness, monkeypatch):
    first = harness.create(harness.alice, color="yellow", quote="content", start=8)
    second = harness.create(harness.alice, color="blue", quote="Note", start=2)
    removed = harness.create(harness.alice, color="pink", quote="gone", start=20)
    assert harness.delete(harness.alice, removed["id"]).status_code == 200
    writes = 0
    write_highlights = highlight_store._write_highlights

    def counting_write(username, task_id, highlights):
        nonlocal writes
        writes += 1
        write_highlights(username, task_id, highlights)

    monkeypatch.setattr(highlight_store, "_write_highlights", counting_write)

    response = harness.patch(
        harness.alice,
        "/task/task-1/highlights/anchors",
        {
            "updates": [
                {"id": first["id"], "start": 10, "prefix": "# Note\n\nco", "suffix": "ntent tail"},
                {"id": removed["id"], "start": 4, "prefix": "", "suffix": ""},
                {"id": "missing-id", "start": 4, "prefix": "", "suffix": ""},
                {"id": second["id"], "start": 3, "prefix": "# ", "suffix": "te\n\n"},
                {"id": "missing-id", "start": 5, "prefix": "", "suffix": ""},
            ]
        },
    )

    assert response.status_code == 200, response.text
    result = response.json()
    assert result["skipped_ids"] == [removed["id"], "missing-id"]
    expected = [
        {**first, "start": 10, "prefix": "# Note\n\nco", "suffix": "ntent tail"},
        {**second, "start": 3, "prefix": "# ", "suffix": "te\n\n"},
    ]
    assert result["highlights"] == expected
    assert writes == 1
    assert harness.highlights(harness.alice) == expected
    assert json.loads(harness.sidecar(harness.alice).read_text(encoding="utf-8"))["highlights"] == expected


def test_batch_anchor_updates_validate_offsets_and_context(harness):
    created = harness.create(harness.alice)
    stored = harness.sidecar(harness.alice).read_text(encoding="utf-8")
    over_limit = highlight_store.MAX_NOTE_CONTENT_LENGTH + 1

    for update in (
        {"id": created["id"], "start": over_limit, "prefix": "", "suffix": ""},
        {"id": created["id"], "start": -1, "prefix": "", "suffix": ""},
        {"id": created["id"], "start": 8, "prefix": "x" * 33, "suffix": ""},
        {"id": created["id"], "start": 8, "prefix": "", "suffix": "x" * 33},
    ):
        response = harness.patch(
            harness.alice,
            "/task/task-1/highlights/anchors",
            {"updates": [update]},
        )
        assert response.status_code == 422, response.text

    assert harness.sidecar(harness.alice).read_text(encoding="utf-8") == stored


@pytest.mark.parametrize("missing", ["prefix", "suffix"])
def test_batch_anchor_updates_require_prefix_and_suffix(harness, missing):
    created = harness.create(harness.alice)
    stored = harness.sidecar(harness.alice).read_text(encoding="utf-8")
    update = {"id": created["id"], "start": 8, "prefix": "", "suffix": ""}
    del update[missing]

    response = harness.patch(
        harness.alice,
        "/task/task-1/highlights/anchors",
        {"updates": [update]},
    )

    assert response.status_code == 422, response.text
    assert harness.sidecar(harness.alice).read_text(encoding="utf-8") == stored


def test_legacy_records_get_empty_anchor_context_and_persist_fields_on_write(harness):
    legacy = {
        "id": "legacy-1",
        "color": "yellow",
        "quote": "content",
        "start": 8,
        "created_at": "2026-11-01T08:30:00Z",
    }
    harness.sidecar(harness.alice).write_text(
        json.dumps({"highlights": [legacy]}, ensure_ascii=False),
        encoding="utf-8",
    )

    listed = harness.highlights(harness.alice)
    assert listed == [{**legacy, "prefix": "", "suffix": "", "group_id": None, "revision": None}]

    recolored = harness.patch(
        harness.alice,
        "/task/task-1/highlights/legacy-1",
        {"color": "blue"},
    )
    assert recolored.status_code == 200, recolored.text
    stored = json.loads(harness.sidecar(harness.alice).read_text(encoding="utf-8"))
    revision = recolored.json()["highlight"]["revision"]
    assert revision
    assert stored["highlights"] == [{**listed[0], "color": "blue", "revision": revision}]
    harness.assert_undo(recolored.json(), listed)


# --- validation -------------------------------------------------------------------------


def test_invalid_color_is_rejected_with_422(harness):
    color = "orange"
    response = harness.post(
        harness.alice,
        "/task/task-1/highlights",
        {"color": color, "quote": "content", "start": 0},
    )
    assert response.status_code == 422

    created = harness.create(harness.alice)
    response = harness.patch(
        harness.alice,
        f"/task/task-1/highlights/{created['id']}",
        {"color": color},
    )
    assert response.status_code == 422
    assert harness.highlights(harness.alice) == [created]


@pytest.mark.parametrize("quote", ["", "   ", "x" * 2001, None])
def test_invalid_quote_is_rejected_with_422(harness, quote):
    response = harness.post(
        harness.alice,
        "/task/task-1/highlights",
        {"color": "yellow", "quote": quote, "start": 0},
    )
    assert response.status_code == 422
    assert not harness.sidecar(harness.alice).exists()


def test_quote_at_the_length_limit_is_accepted(harness):
    created = harness.create(harness.alice, quote="x" * 2000)
    assert len(created["quote"]) == 2000


@pytest.mark.parametrize("start", [-1, "not-a-number", None])
def test_invalid_start_is_rejected_with_422(harness, start):
    response = harness.post(
        harness.alice,
        "/task/task-1/highlights",
        {"color": "yellow", "quote": "content", "start": start},
    )
    assert response.status_code == 422


def test_anchor_context_over_the_limit_is_rejected(harness):
    response = harness.post(
        harness.alice,
        "/task/task-1/highlights",
        {"color": "yellow", "quote": "content", "start": 0, "prefix": "x" * 33},
    )
    assert response.status_code == 422


def test_note_highlight_limit_is_enforced_under_the_document(harness, monkeypatch):
    monkeypatch.setattr(highlight_store, "MAX_NOTE_HIGHLIGHTS", 3)
    entries = [
        {
            "id": f"existing-{index}",
            "color": "yellow",
            "quote": "x",
            "start": 100_000 + index * 2,
            "created_at": "2026-11-01T08:30:00Z",
        }
        for index in range(highlight_store.MAX_NOTE_HIGHLIGHTS)
    ]
    harness.sidecar(harness.alice).write_text(
        json.dumps({"highlights": entries}, ensure_ascii=False),
        encoding="utf-8",
    )

    response = harness.post(
        harness.alice,
        "/task/task-1/highlights",
        {"color": "blue", "quote": "content", "start": 0},
    )
    assert response.status_code == 422
    original = harness.highlights(harness.alice)
    assert len(original) == highlight_store.MAX_NOTE_HIGHLIGHTS

    deleted = harness.delete(harness.alice, "existing-0")
    assert deleted.status_code == 200
    created = harness.create(harness.alice, color="blue")
    assert len(harness.highlights(harness.alice)) == highlight_store.MAX_NOTE_HIGHLIGHTS
    assert harness.highlights(harness.alice)[-1]["id"] == created["id"]

    sidecar = harness.sidecar(harness.alice)
    full = sidecar.read_bytes()
    checkpoints = harness.checkpoints()
    assert harness.undo(deleted.json()["undo_group_id"]).status_code == 422
    assert sidecar.read_bytes() == full
    assert harness.checkpoints() == checkpoints
    assert harness.delete(harness.alice, created["id"]).status_code == 200
    harness.assert_undo(deleted.json(), original)


def test_create_replaces_fully_overlapping_highlights(harness):
    old = harness.create(harness.alice, color="yellow", quote="content", start=8)

    result = harness.create_result(harness.alice, color="blue", quote="content", start=8)

    assert result["replaced_ids"] == [old["id"]]
    assert result["highlight"]["id"] != old["id"]
    assert result["highlights"] == [result["highlight"]]
    assert harness.highlights(harness.alice) == [result["highlight"]]
    stored = json.loads(harness.sidecar(harness.alice).read_text(encoding="utf-8"))
    assert stored["highlights"] == [result["highlight"]]


def test_new_highlight_inside_an_old_one_splits_both_sides(harness):
    old = harness.create(
        harness.alice,
        color="yellow",
        quote="content",
        start=8,
        prefix="# Note\n\n",
        suffix=" tail",
    )

    result = harness.create_result(harness.alice, color="purple", quote="nte", start=10)

    assert result["replaced_ids"] == [old["id"]]
    left, right, created = result["highlights"]
    assert (left["quote"], left["start"], left["color"]) == ("co", 8, "yellow")
    assert left["prefix"] == "# Note\n\n"
    assert left["suffix"] == "ntent tail"
    assert (right["quote"], right["start"], right["color"]) == ("nt", 13, "yellow")
    assert right["prefix"] == "# Note\n\nconte"
    assert right["suffix"] == " tail"
    assert created == result["highlight"]
    assert {left["id"], right["id"], created["id"]} == {item["id"] for item in harness.highlights(harness.alice)}


def test_overlap_splitting_uses_utf16_offsets(harness):
    old = harness.create(
        harness.alice,
        color="yellow",
        quote="a😀b",
        start=10,
    )

    result = harness.create_result(harness.alice, color="blue", quote="😀", start=11)

    assert result["replaced_ids"] == [old["id"]]
    assert [(item["quote"], item["start"], item["color"]) for item in result["highlights"]] == [
        ("a", 10, "yellow"),
        ("b", 13, "yellow"),
        ("😀", 11, "blue"),
    ]


# --- grouped highlights ----------------------------------------------------------------


def test_multi_passage_create_writes_once_and_shares_a_group_id(harness, monkeypatch):
    writes = 0
    write_highlights = highlight_store._write_highlights

    def counting_write(username, task_id, highlights):
        nonlocal writes
        writes += 1
        write_highlights(username, task_id, highlights)

    monkeypatch.setattr(highlight_store, "_write_highlights", counting_write)

    result = harness.create_result(
        harness.alice,
        color="green",
        quote="alpha",
        start=0,
        more=[
            {"quote": "beta", "start": 10},
            {"quote": "gamma", "start": 20},
        ],
    )

    assert writes == 1
    group_id = result["highlight"]["group_id"]
    assert group_id
    assert result["highlight"] == result["highlights"][0]
    assert [item["group_id"] for item in result["highlights"]] == [group_id] * 3
    assert [(item["quote"], item["start"]) for item in result["highlights"]] == [
        ("alpha", 0),
        ("beta", 10),
        ("gamma", 20),
    ]
    assert harness.highlights(harness.alice) == result["highlights"]

    single = harness.create(harness.alice, color="yellow", quote="delta", start=40)
    assert single["group_id"] is None


def test_group_recolor_and_delete_apply_to_every_segment_and_leave_others(harness):
    result = harness.create_result(
        harness.alice,
        color="yellow",
        quote="content",
        start=8,
        more=[{"quote": "Note", "start": 2}],
    )
    first, second = result["highlights"]
    other = harness.create(harness.alice, color="blue", quote="tail", start=100)
    assert first["group_id"] and first["group_id"] == second["group_id"]

    recolored = harness.patch(
        harness.alice,
        f"/task/task-1/highlights/{first['id']}",
        {"color": "purple"},
    )
    assert recolored.status_code == 200, recolored.text
    revision = recolored.json()["highlight"]["revision"]
    assert revision
    assert recolored.json()["highlight"] == {**first, "color": "purple", "revision": revision}
    assert harness.highlights(harness.alice) == [
        {**first, "color": "purple", "revision": revision},
        {**second, "color": "purple", "revision": revision},
        other,
    ]

    deleted = harness.delete(harness.alice, first["id"])
    assert deleted.status_code == 200, deleted.text
    assert harness.highlights(harness.alice) == [other]
    repeated = harness.delete(harness.alice, second["id"])
    assert repeated.status_code == 200
    assert repeated.json() == {"highlights": [other], "undo_group_id": None}
    assert (
        harness.patch(
            harness.alice,
            f"/task/task-1/highlights/{second['id']}",
            {"color": "pink"},
        ).status_code
        == 404
    )
    assert harness.highlights(harness.alice) == [other]
    harness.assert_undo(deleted.json(), recolored.json()["highlights"])
    harness.assert_undo(recolored.json(), [first, second, other])
    harness.assert_undo(result, [other])


def test_patch_anchor_only_moves_the_selected_segment(harness):
    result = harness.create_result(
        harness.alice,
        color="yellow",
        quote="content",
        start=8,
        more=[{"quote": "Note", "start": 2}],
    )
    first, second = result["highlights"]

    moved = harness.patch(
        harness.alice,
        f"/task/task-1/highlights/{second['id']}",
        {"start": 3, "prefix": "# ", "suffix": "te\n\n"},
    )

    assert moved.status_code == 200, moved.text
    assert moved.json()["highlight"] == {**second, "start": 3, "prefix": "# ", "suffix": "te\n\n"}
    assert harness.highlights(harness.alice) == [first, moved.json()["highlight"]]


def test_multi_passage_create_splits_an_existing_long_highlight_and_reports_only_its_id(harness):
    old = harness.create(harness.alice, color="yellow", quote="content", start=8)

    result = harness.create_result(
        harness.alice,
        color="green",
        quote="on",
        start=9,
        more=[{"quote": "en", "start": 12}],
    )

    assert result["replaced_ids"] == [old["id"]]
    fragments = [item for item in result["highlights"] if item["color"] == "yellow"]
    assert [(item["quote"], item["start"]) for item in fragments] == [
        ("c", 8),
        ("t", 11),
        ("t", 14),
    ]
    assert all(item["group_id"] is None for item in fragments)
    created = [item for item in result["highlights"] if item["color"] == "green"]
    assert [(item["quote"], item["start"]) for item in created] == [("on", 9), ("en", 12)]
    assert created[0]["group_id"] and created[0]["group_id"] == created[1]["group_id"]
    assert harness.highlights(harness.alice) == result["highlights"]
    harness.assert_undo(result, [old])


def test_fragments_of_a_multi_passage_highlight_stay_in_its_group(harness):
    result = harness.create_result(
        harness.alice,
        color="yellow",
        quote="alpha",
        start=0,
        more=[{"quote": "beta", "start": 10}, {"quote": "gamma", "start": 20}],
    )
    group_id = result["highlight"]["group_id"]
    created = harness.create_result(harness.alice, color="blue", quote="lp", start=1)

    split = harness.highlights(harness.alice)
    fragments = [item for item in split if item["group_id"] == group_id]
    assert [(item["quote"], item["start"]) for item in fragments] == [
        ("a", 0),
        ("ha", 3),
        ("beta", 10),
        ("gamma", 20),
    ]
    assert {item["group_id"] for item in split if item["id"] in {f["id"] for f in fragments}} == {group_id}
    assert created["highlight"]["group_id"] is None

    deleted = harness.delete(harness.alice, fragments[0]["id"])
    assert deleted.status_code == 200, deleted.text
    assert harness.highlights(harness.alice) == [created["highlight"]]


def test_multi_passage_create_over_the_highlight_limit_keeps_the_sidecar(harness):
    entries = [
        {
            "id": f"existing-{index}",
            "color": "yellow",
            "quote": "x",
            "start": 100_000 + index * 2,
            "created_at": "2026-11-01T08:30:00Z",
        }
        for index in range(highlight_store.MAX_NOTE_HIGHLIGHTS)
    ]
    payload = json.dumps({"highlights": entries}, ensure_ascii=False)
    harness.sidecar(harness.alice).write_text(payload, encoding="utf-8")

    response = harness.post(
        harness.alice,
        "/task/task-1/highlights",
        {
            "color": "blue",
            "quote": "alpha",
            "start": 0,
            "more": [{"quote": "beta", "start": 10}],
        },
    )

    assert response.status_code == 422, response.text
    assert harness.sidecar(harness.alice).read_text(encoding="utf-8") == payload


def _fail_sidecar_write(monkeypatch, *, raise_error=False):
    write_file = UniversalFileHandler.write_file

    def fail(file_path, *args, **kwargs):
        if Path(file_path).name == highlight_store.NOTE_HIGHLIGHTS_FILE:
            if raise_error:
                raise OSError("disk full")
            return False
        return write_file(file_path, *args, **kwargs)

    monkeypatch.setattr(UniversalFileHandler, "write_file", staticmethod(fail))


def test_limit_counts_the_split_result_and_keeps_the_sidecar_on_rejection(harness):
    entries = [
        {
            "id": f"existing-{index}",
            "color": "yellow",
            "quote": "x",
            "start": 100_000 + index * 2,
            "created_at": "2026-11-01T08:30:00Z",
        }
        for index in range(highlight_store.MAX_NOTE_HIGHLIGHTS - 1)
    ]
    entries.append(
        {
            "id": "wide",
            "color": "green",
            "quote": "content",
            "start": 8,
            "created_at": "2026-11-01T08:30:00Z",
        }
    )
    payload = json.dumps({"highlights": entries}, ensure_ascii=False)
    harness.sidecar(harness.alice).write_text(payload, encoding="utf-8")

    response = harness.post(
        harness.alice,
        "/task/task-1/highlights",
        {"color": "blue", "quote": "nte", "start": 10},
    )

    assert response.status_code == 422
    assert harness.sidecar(harness.alice).read_text(encoding="utf-8") == payload


def test_two_threads_creating_highlights_both_persist_under_the_real_lock(harness, monkeypatch):
    write_highlights = highlight_store._write_highlights
    barrier = threading.Barrier(2)

    def slow_write(username, task_id, highlights):
        time.sleep(0.05)
        write_highlights(username, task_id, highlights)

    monkeypatch.setattr(highlight_store, "_write_highlights", slow_write)

    def create(index: int) -> str:
        barrier.wait()
        result = highlight_store.create_highlight(
            harness.alice,
            "task-1",
            color="yellow",
            passages=[highlight_store.HighlightPassage(quote=f"part-{index}", start=8 + index * 20)],
        )
        return result.highlight.id

    with ThreadPoolExecutor(max_workers=2) as pool:
        created_ids = list(pool.map(create, [0, 1]))

    stored_ids = {item["id"] for item in harness.highlights(harness.alice)}
    assert set(created_ids) <= stored_ids
    assert len(stored_ids) == 2


def test_corrupt_sidecar_reports_storage_unavailable(harness):
    harness.sidecar(harness.alice).write_text("{not json", encoding="utf-8")
    response = harness.get(harness.alice, "/task/task-1/highlights")
    assert response.status_code == 503
    assert harness.sidecar(harness.alice).read_text(encoding="utf-8") == "{not json"


def test_unreadable_local_sidecar_reports_storage_unavailable(harness):
    harness.create(harness.alice)
    harness.sidecar(harness.alice).write_bytes(b"\xff\xfe")

    response = harness.get(harness.alice, "/task/task-1/highlights")

    assert response.status_code == 503
    assert response.json()["detail"] == "The stored highlights could not be read"
    assert harness.sidecar(harness.alice).read_bytes() == b"\xff\xfe"


def test_write_failure_returns_503_and_keeps_the_stored_document(harness, monkeypatch):
    created = harness.create(harness.alice, color="yellow")
    stored = harness.sidecar(harness.alice).read_text(encoding="utf-8")

    _fail_sidecar_write(monkeypatch)

    response = harness.post(
        harness.alice,
        "/task/task-1/highlights",
        {"color": "blue", "quote": "content", "start": 8},
    )
    assert response.status_code == 503
    assert response.json()["detail"] == "Failed to store highlights"
    assert harness.sidecar(harness.alice).read_text(encoding="utf-8") == stored

    recolored = harness.patch(
        harness.alice,
        f"/task/task-1/highlights/{created['id']}",
        {"color": "pink"},
    )
    assert recolored.status_code == 503
    assert harness.sidecar(harness.alice).read_text(encoding="utf-8") == stored

    removed = harness.delete(harness.alice, created["id"])
    assert removed.status_code == 503
    assert harness.sidecar(harness.alice).read_text(encoding="utf-8") == stored


def test_write_exception_returns_503_without_reporting_success(harness, monkeypatch):
    _fail_sidecar_write(monkeypatch, raise_error=True)

    response = harness.post(
        harness.alice,
        "/task/task-1/highlights",
        {"color": "blue", "quote": "content", "start": 8},
    )
    assert response.status_code == 503
    assert response.json()["detail"] == "Failed to store highlights"
    assert not harness.sidecar(harness.alice).exists()


# --- ownership and missing resources ----------------------------------------------------


def test_another_user_gets_404_and_cannot_change_the_owners_highlights(harness):
    created = harness.create(harness.alice, color="yellow")

    assert harness.get(harness.bob, "/task/task-1/highlights").status_code == 404
    assert (
        harness.post(
            harness.bob,
            "/task/task-1/highlights",
            {"color": "pink", "quote": "content", "start": 0},
        ).status_code
        == 404
    )
    assert (
        harness.patch(
            harness.bob,
            f"/task/task-1/highlights/{created['id']}",
            {"color": "pink"},
        ).status_code
        == 404
    )
    assert harness.delete(harness.bob, created["id"]).status_code == 404
    assert harness.undo("group", user=harness.bob).status_code == 404
    assert (
        harness.patch(
            harness.bob,
            "/task/task-1/highlights/anchors",
            {"updates": [{"id": created["id"], "start": 0, "prefix": "", "suffix": ""}]},
        ).status_code
        == 404
    )

    assert harness.highlights(harness.alice) == [created]
    assert not harness.sidecar(harness.bob).exists()


def test_trashed_note_returns_404_for_all_highlights_routes(harness, monkeypatch):
    created = harness.create(harness.alice)
    trashed = {"value": True}

    class FakeTrashStore:
        def is_note_trashed(self, clerk_user_id: str, task_id: str) -> bool:
            return trashed["value"] and task_id == "task-1"

    monkeypatch.setattr(trash, "get_trash_store", lambda: FakeTrashStore())

    assert harness.get(harness.alice, "/task/task-1/highlights").status_code == 404
    assert (
        harness.post(
            harness.alice,
            "/task/task-1/highlights",
            {"color": "blue", "quote": "content", "start": 0},
        ).status_code
        == 404
    )
    assert (
        harness.patch(
            harness.alice,
            f"/task/task-1/highlights/{created['id']}",
            {"color": "blue"},
        ).status_code
        == 404
    )
    assert harness.delete(harness.alice, created["id"]).status_code == 404
    assert harness.undo("group", user=harness.alice).status_code == 404
    assert (
        harness.patch(
            harness.alice,
            "/task/task-1/highlights/anchors",
            {"updates": [{"id": created["id"], "start": 0, "prefix": "", "suffix": ""}]},
        ).status_code
        == 404
    )

    trashed["value"] = False
    assert harness.highlights(harness.alice) == [created]


def test_uploaded_paper_returns_404_for_all_highlights_routes(harness, monkeypatch):
    monkeypatch.setattr(trash, "paper_document_ids", lambda username: {"paper-1"})

    assert harness.get(harness.alice, "/task/paper-1/highlights").status_code == 404
    assert (
        harness.post(
            harness.alice,
            "/task/paper-1/highlights",
            {"color": "blue", "quote": "content", "start": 0},
        ).status_code
        == 404
    )
    assert (
        harness.patch(
            harness.alice,
            "/task/paper-1/highlights/any",
            {"color": "blue"},
        ).status_code
        == 404
    )
    assert harness.delete(harness.alice, "any", task_id="paper-1").status_code == 404
    assert harness.undo("group", task_id="paper-1").status_code == 404
    assert (
        harness.patch(
            harness.alice,
            "/task/paper-1/highlights/anchors",
            {"updates": [{"id": "any", "start": 0, "prefix": "", "suffix": ""}]},
        ).status_code
        == 404
    )


@pytest.mark.parametrize("task_id", ["..%2Fetc", "bad%2Ftask", "bad%5Ctask", "%2E"])
def test_invalid_task_id_is_rejected(harness, task_id):
    assert harness.get(harness.alice, f"/task/{task_id}/highlights").status_code in (400, 404)


def test_highlights_require_authentication(client):
    assert client.get("/api/html_notes/task/task-1/highlights").status_code == 401
    assert client.post("/api/html_notes/task/task-1/highlights", json={}).status_code == 401
    assert client.patch("/api/html_notes/task/task-1/highlights/any", json={}).status_code == 401
    assert client.patch("/api/html_notes/task/task-1/highlights/anchors", json={}).status_code == 401
    assert client.post("/api/html_notes/task/task-1/highlights/delete", json={"ids": ["any"]}).status_code == 401
    assert client.post("/api/html_notes/task/task-1/highlights/undo", json={"group_id": "g"}).status_code == 401
