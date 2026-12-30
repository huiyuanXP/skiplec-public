"""Server-side Lens workspace: per-paper, per-user storage with optimistic concurrency, on real storage."""

from __future__ import annotations

import json
import threading
import time
from io import BytesIO
from pathlib import Path
from unittest.mock import patch

import pytest
from fastapi.testclient import TestClient

from app.kernel.artifacts import get_artifact_store, workspace_for_task_folder
from app.main import app
from app.notes import highlight_undo
from app.paper_reader import lens_service
from app.paper_reader.annotation_locator import point_text
from app.paper_reader.lens_schemas import LensWorkspace
from app.paper_reader.lens_service import LensWorkspaceConflictError
from app.paper_reader.storage_service import (
    PaperReaderStorageError,
    build_document_item,
    complete_paper_reader_parse,
    create_paper_reader_draft,
    get_document_file_path,
    get_document_metadata,
    update_document_metadata,
)
from app.paper_reader.translation_service import get_translation_store_path
from app.persistence.locking import NamedLockTimeout
from app.shared.document_ownership import PAPER_READER_METADATA_FILE
from app.shared.path_helper import StorageReadError, UniversalFileHandler
from app.shared.s3_service import S3Service
from app.shared.user_paths import get_user_base_dir, resolve_user_task_folder
from tests.paper_reader.conftest import upload_paper

PREFIX = "/api/paper_reader/task"
LOCATE_SOURCE = "Attention is all you need. A < b."
LOCATE_QUOTE = "Attention is all you need."
LOCATE_PAPER = {
    "pdf_info": [
        {
            "page_idx": 0,
            "page_size": [612, 792],
            "para_blocks": [
                {"index": 1, "type": "text", "bbox": [72, 96, 320, 128], "content": LOCATE_SOURCE},
                {"index": 2, "type": "text", "bbox": [72, 136, 320, 168], "content": "Repeated."},
                {"index": 3, "type": "text", "bbox": [72, 176, 320, 208], "content": "Repeated."},
            ],
        }
    ]
}


def annotation(
    annotation_id: str = "selection-1", *, note: str = "", color: str | None = "yellow", html: str = "<p>x</p>"
):
    return {
        "id": annotation_id,
        "anchor": {
            "start": {"blockId": "p1-b1", "part": "source", "offset": 0, "text": "attention is all you nee"},
            "end": {"blockId": "p1-b1", "part": "source", "offset": 16, "text": "attention is all"},
        },
        "blockIds": ["p1-b1"],
        "selectedText": "attention is all",
        "selectedHtml": html,
        "noteText": note,
        "color": color,
        "createdAt": 1_700_000_000_000,
    }


def workspace(**overrides):
    body = {"notes": {}, "annotations": [], "board": [], "handoff": {"tags": [], "remarks": ""}}
    body.update(overrides)
    return body


def paper_created_at(client, task_id: str) -> str:
    response = client.get(f"{PREFIX}/{task_id}/lens-workspace")
    assert response.status_code == 200, response.text
    return response.json()["paper_created_at"]


def save(
    client, task_id: str, ws: dict, base_version: int = 0, created_at: str | None = None, *, group: str | None = None
):
    if created_at is None:
        response = client.get(f"{PREFIX}/{task_id}/lens-workspace")
        created_at = response.json().get("paper_created_at", "") if response.status_code == 200 else ""
    body = {"base_version": base_version, "paper_created_at": created_at, "workspace": ws}
    if group is not None:
        body["undo_group_id"] = group
    return client.put(f"{PREFIX}/{task_id}/lens-workspace", json=body)


def undo(client, task_id: str, group: str, created_at: str):
    return client.post(
        f"{PREFIX}/{task_id}/lens-workspace/undo",
        json={"undo_group_id": group, "paper_created_at": created_at},
    )


def stored_snapshot(username: str) -> dict[str, bytes]:
    base = Path(get_user_base_dir(username))
    snapshot = {
        f"local:{path.relative_to(base)}": path.read_bytes()
        for path in base.rglob("*")
        if path.is_file()
    }
    service = S3Service()
    for item in service.list_files_strict(prefix=f"users/{username}/"):
        key = item["name"]
        data = service.get_object_bytes(key, strict=True)
        assert data is not None
        snapshot[f"object:{key}"] = data
    return snapshot


def upload_locate_paper(client, name: str = "Locate Paper") -> str:
    stem = name.lower().replace(" ", "-")
    response = client.post(
        "/api/paper_reader/upload",
        data={"display_name": name},
        files={
            "pdf_file": (f"{stem}.pdf", BytesIO(b"%PDF-1.4 fake"), "application/pdf"),
            "json_file": (f"{stem}.json", BytesIO(json.dumps(LOCATE_PAPER).encode()), "application/json"),
        },
    )
    assert response.status_code == 200, response.text
    return response.json()["task_id"]


def legacy_entry(
    annotation_id: str = "old-1",
    *,
    text: str = LOCATE_QUOTE,
    html: str | None = None,
    block_ids: tuple[str, ...] = ("p0-b1",),
    anchor: object = ...,
    note: str = "",
    color: str | None = "green",
) -> dict:
    return {
        "id": annotation_id,
        "anchor": {
            "start": {"path": [0, 0], "offset": 0},
            "end": {"path": [0, 0], "offset": 27},
        }
        if anchor is ...
        else anchor,
        "blockIds": list(block_ids),
        "selectedText": text,
        "selectedHtml": html if html is not None else f"<p>{text}</p>",
        "noteText": note,
        "color": color,
        "createdAt": 1_700_000_000_000,
    }


def locate_annotations(client, task_id: str, annotations: list[dict]):
    return client.post(
        f"{PREFIX}/{task_id}/lens-workspace/locate-annotations",
        json={"annotations": annotations},
    )


def expected_anchor(source: str, start: int, end: int) -> dict:
    return {
        "start": {"blockId": "p0-b1", "part": "source", "offset": start, "text": point_text(source, start, "start")},
        "end": {"blockId": "p0-b1", "part": "source", "offset": end, "text": point_text(source, end, "end")},
    }


def test_endpoints_require_authentication(papers):
    _, task_id = papers
    anonymous = TestClient(app)

    assert anonymous.get(f"{PREFIX}/{task_id}/lens-workspace").status_code == 401
    assert save(anonymous, task_id, workspace()).status_code == 401
    assert undo(anonymous, task_id, "group", "").status_code == 401
    assert anonymous.get("/api/paper_reader/lens-annotations").status_code == 401
    assert locate_annotations(anonymous, task_id, [legacy_entry()]).status_code == 401


def test_a_paper_without_a_workspace_reads_as_empty(papers):
    client, task_id = papers

    created_at = client.get("/api/paper_reader/list").json()[0]["created_at"]
    response = client.get(f"{PREFIX}/{task_id}/lens-workspace")

    assert response.status_code == 200
    assert response.json() == {
        "task_id": task_id,
        "version": 0,
        "paper_created_at": created_at,
        "workspace": workspace(),
    }


def test_a_saved_workspace_reloads_in_another_session(papers, learner):
    client, task_id = papers
    ws = workspace(
        notes={"p1-b1": "Key definition"},
        annotations=[annotation(note="Revisit this")],
        board=[
            {
                "id": "p1-b1-1",
                "blockId": "p1-b1",
                "kind": "note",
                "title": "Definition",
                "text": "Key definition",
                "pageIndex": 0,
                "createdAt": 1_700_000_000_001,
            }
        ],
        handoff={"tags": ["os", "paging"], "remarks": "Check the TLB section"},
    )

    saved = save(client, task_id, ws)

    assert saved.status_code == 200, saved.text
    assert saved.json()["version"] == 1
    assert saved.json()["paper_created_at"] == paper_created_at(client, task_id)
    reloaded = learner.client().get(f"{PREFIX}/{task_id}/lens-workspace").json()
    assert reloaded["version"] == 1
    assert reloaded["workspace"]["notes"] == {"p1-b1": "Key definition"}
    assert reloaded["workspace"]["annotations"][0]["noteText"] == "Revisit this"
    assert reloaded["workspace"]["annotations"][0]["blockIds"] == ["p1-b1"]
    assert reloaded["workspace"]["board"][0]["blockId"] == "p1-b1"
    assert reloaded["workspace"]["handoff"] == {"tags": ["os", "paging"], "remarks": "Check the TLB section"}


def test_anchors_reload_as_saved_and_a_lost_position_keeps_the_record(papers):
    client, task_id = papers
    in_translation = annotation("selection-2")
    for point in in_translation["anchor"].values():
        point.update(blockId="p1-b2:cell:0:1", part="translation")
    lost = {**annotation("selection-3", note="Still mine"), "anchor": None}
    saved = [annotation(), in_translation, lost]

    assert save(client, task_id, workspace(annotations=saved)).status_code == 200

    assert client.get(f"{PREFIX}/{task_id}/lens-workspace").json()["workspace"]["annotations"] == saved


def test_saving_against_an_old_version_conflicts_and_keeps_the_stored_workspace(papers):
    client, task_id = papers
    assert save(client, task_id, workspace(notes={"p1-b1": "first"})).status_code == 200

    stale = save(client, task_id, workspace(notes={"p1-b1": "from a stale tab"}), base_version=0)

    assert stale.status_code == 409
    assert stale.json()["detail"] == {"reason": "version_conflict", "current_version": 1}
    assert client.get(f"{PREFIX}/{task_id}/lens-workspace").json()["workspace"]["notes"] == {"p1-b1": "first"}
    current = save(client, task_id, workspace(notes={"p1-b1": "second"}), base_version=1)
    assert current.status_code == 200 and current.json()["version"] == 2


def span(item_id, start, end, block="p1-b1", part="source"):
    item = annotation(item_id)
    item["blockIds"] = [block]
    item["anchor"]["start"].update(blockId=block, part=part, offset=start)
    item["anchor"]["end"].update(blockId=block, part=part, offset=end)
    return item


@pytest.mark.parametrize(
    "after",
    [
        [],
        [span("left", 0, 5), span("right", 10, 16), span("middle", 5, 10) | {"color": "pink"}],
    ],
    ids=["delete", "split"],
)
def test_undo_restores_annotations_in_order_once(papers, learner, after):
    client, task_id = papers
    marker = paper_created_at(client, task_id)
    first, last = span("first", 0, 5, "b2"), span("last", 3, 7, "b3")
    before = workspace(annotations=[first, annotation(), last])
    assert save(client, task_id, before, 0, marker).status_code == 200
    changed = workspace(annotations=[first, *after, last])
    assert save(client, task_id, changed, 1, marker, group="edit-1").status_code == 200

    result = undo(client, task_id, "edit-1", marker)
    assert result.status_code == 200, result.text
    assert result.json() == {
        "task_id": task_id, "version": 3, "paper_created_at": marker, "workspace": before, "undone": True
    }
    assert undo(client, task_id, "edit-1", marker).json() == result.json()
    key = workspace_for_task_folder(resolve_user_task_folder(learner.username, task_id))
    store = get_artifact_store()
    history = store.history(key, "paper.annotations", "highlights")
    assert len(history) == 4  # Baseline, original, edit, inverse.
    assert store.read_json(store.head(key, "paper.annotations", "highlights")) == before["annotations"]


def test_undo_and_rewind_preserve_later_workspace_edits(papers, learner):
    client, task_id = papers
    marker = paper_created_at(client, task_id)
    key = workspace_for_task_folder(resolve_user_task_folder(learner.username, task_id))
    store = get_artifact_store()
    original = workspace(annotations=[annotation()])
    assert save(client, task_id, original, 0, marker).status_code == 200
    baseline, created = store.list_workspace_checkpoints(key)
    assert baseline.group_id != created.group_id
    assert created.artifact_kind == "paper.annotations"
    later = workspace(
        notes={"b1": "later"},
        board=[
            {"id": "n", "blockId": "b1", "kind": "note", "title": "Title", "text": "note", "pageIndex": 1, "createdAt": 123}
        ],
        handoff={"tags": ["tag"], "remarks": "later"},
    )
    updated = later | {"annotations": original["annotations"]}
    assert save(client, task_id, later, 0, marker, group="stale").status_code == 409
    assert save(client, task_id, updated, 1, marker).status_code == 200
    assert store.list_workspace_checkpoints(key) == [baseline, created]
    restored = undo(client, task_id, created.group_id, marker).json()
    assert restored["undone"] and restored["workspace"] == later
    for _ in range(2):
        response = client.post(f"/api/checkpoints/{created.id}/rewind", json={"workspace": key})
        assert response.status_code == 200, response.text
        current = client.get(f"{PREFIX}/{task_id}/lens-workspace").json()
        assert current["version"] == 4 and current["workspace"] == updated


@pytest.mark.parametrize(
    ("later", "undone"),
    [
        (annotation(color="pink"), False),
        (span("next", 16, 17), True),
    ],
)
def test_undo_keeps_later_edits_and_rejects_conflicts(papers, later, undone):
    client, task_id = papers
    marker = paper_created_at(client, task_id)
    original = workspace(annotations=[annotation()])
    changed = workspace(annotations=[annotation(color="blue")]) if later["id"] == "selection-1" else workspace()
    assert save(client, task_id, original, 0, marker).status_code == 200
    assert save(client, task_id, changed, 1, marker, group="edit").status_code == 200
    latest = workspace(annotations=[later])
    assert save(client, task_id, latest, 2, marker).status_code == 200

    result = undo(client, task_id, "edit", marker).json()
    assert result["undone"] is undone
    assert result["version"] == (4 if undone else 3)
    expected = workspace(annotations=[annotation(), later]) if undone else latest
    assert result["workspace"] == expected
    assert client.get(f"{PREFIX}/{task_id}/lens-workspace").json()["workspace"] == expected


def test_undo_create_reports_conflict_when_a_new_annotation_replaces_it(papers):
    client, task_id = papers
    marker = paper_created_at(client, task_id)
    original = workspace(annotations=[annotation()])
    redrawn = workspace(annotations=[annotation("redrawn", color="green")])
    assert save(client, task_id, original, 0, marker, group="create").status_code == 200
    assert save(client, task_id, redrawn, 1, marker).status_code == 200
    result = undo(client, task_id, "create", marker).json()
    assert result["undone"] is False
    assert result["version"] == 2 and result["workspace"] == redrawn
    assert client.get(f"{PREFIX}/{task_id}/lens-workspace").json()["workspace"] == redrawn


def test_undo_recolor_preserves_a_relocated_anchor_and_its_block_ids(papers):
    client, task_id = papers
    marker = paper_created_at(client, task_id)
    item = annotation()
    recolored = item | {"color": "blue"}
    moved = span(item["id"], 30, 46, "moved", "translation") | {"color": "blue"}
    assert save(client, task_id, workspace(annotations=[item]), 0, marker).status_code == 200
    assert save(client, task_id, workspace(annotations=[recolored]), 1, marker, group="blue").status_code == 200
    assert save(client, task_id, workspace(annotations=[moved]), 2, marker, group="move").status_code == 200
    assert undo(client, task_id, "move", marker).status_code == 410

    result = undo(client, task_id, "blue", marker).json()
    assert result["undone"] and result["workspace"]["annotations"] == [moved | {"color": "yellow"}]


def test_cross_block_overlap_includes_endpoints_and_intervening_blocks():
    item = span("cross", 4, 9, "start", "translation")
    item["anchor"]["end"].update(blockId="end", part="source")
    item["blockIds"] = ["middle"]
    overlaps = lens_service.PAPER_HIGHLIGHT_TRACK.overlaps
    assert overlaps(item, span("s", 4, 6, "start", "translation"))
    assert overlaps(item, span("m", 200, 250, "middle"))
    assert overlaps(item, span("e", 0, 9, "end"))
    assert not overlaps(item, span("s", 4, 20, "start"))
    assert not overlaps(item, span("e", 9, 20, "end"))


def test_undo_first_change_to_a_workspace_without_checkpoints(papers, learner):
    client, task_id = papers
    marker = paper_created_at(client, task_id)
    original = workspace(annotations=[annotation(note="from disk")])
    path = lens_service.get_lens_workspace_path(learner.username, task_id)
    document = json.dumps({"version": 7, "workspace": original})
    assert UniversalFileHandler.write_file(path, document, require_s3_sync=True)
    assert save(client, task_id, workspace(), 7, marker, group="remove").status_code == 200
    result = undo(client, task_id, "remove", marker).json()
    assert result["version"] == 9 and result["workspace"] == original


def test_undo_rejects_invalid_group_replaced_paper_and_missing_checkpoints(papers, learner):
    client, task_id = papers
    marker = paper_created_at(client, task_id)
    for invalid in ("", "x" * 65, "a_b", "a/b", "中文"):
        assert save(client, task_id, workspace(), 0, marker, group=invalid).status_code == 422
        assert undo(client, task_id, invalid, marker).status_code == 422
    ws = workspace(annotations=[annotation()])
    group = "a" * 64
    assert save(client, task_id, ws, 0, marker, group=group).status_code == 200
    replaced = undo(client, task_id, group, "old-paper")
    assert replaced.status_code == 409
    assert replaced.json()["detail"] == {"reason": "paper_replaced", "current_version": 1}
    key = workspace_for_task_folder(resolve_user_task_folder(learner.username, task_id))
    store = get_artifact_store()
    baseline = store.get(key, "paper.annotations", "highlights", 1)
    assert store.delete_artifacts(key, [baseline.id]) == 1
    for token in ("unknown", group):
        response = undo(client, task_id, token, marker)
        assert response.status_code == 410
        assert response.json()["detail"] == "This highlight change can no longer be undone"
    assert client.get(f"{PREFIX}/{task_id}/lens-workspace").json()["workspace"] == ws


def test_undo_snapshot_read_failure_is_retryable(papers):
    client, task_id = papers
    marker = paper_created_at(client, task_id)
    original = workspace(annotations=[annotation()])
    assert save(client, task_id, original, 0, marker).status_code == 200
    assert save(client, task_id, workspace(), 1, marker, group="erase").status_code == 200
    with patch.object(type(get_artifact_store()), "read_text", side_effect=OSError("unavailable")):
        assert undo(client, task_id, "erase", marker).status_code == 503
    current = client.get(f"{PREFIX}/{task_id}/lens-workspace").json()
    assert current["version"] == 2 and current["workspace"] == workspace()
    result = undo(client, task_id, "erase", marker).json()
    assert result["undone"] and result["version"] == 3 and result["workspace"] == original


def test_locked_paper_save_and_undo_return_the_same_retry_hint(papers):
    client, task_id = papers
    marker = paper_created_at(client, task_id)
    with patch.object(lens_service, "named_lock", side_effect=NamedLockTimeout("lens")):
        responses = [save(client, task_id, workspace(), 0, marker), undo(client, task_id, "edit", marker)]
    for response in responses:
        assert response.status_code == 503 and response.headers["Retry-After"] == "1"


def test_save_and_undo_can_retry_after_checkpoint_or_workspace_write_failure(papers, learner):
    client, task_id = papers
    path = lens_service.get_lens_workspace_path(learner.username, task_id)
    marker = paper_created_at(client, task_id)
    ws = workspace(annotations=[annotation()])
    original_write = UniversalFileHandler.write_file

    def fail_workspace_write(file_path, *args, **kwargs):
        return False if file_path == path else original_write(file_path, *args, **kwargs)

    url = f"{PREFIX}/{task_id}/lens-workspace"
    for failure in (
        patch.object(highlight_undo, "record_change", side_effect=OSError("unavailable")),
        patch.object(UniversalFileHandler, "write_file", side_effect=fail_workspace_write),
    ):
        with failure:
            assert save(client, task_id, ws, 0, marker, group="retry").status_code == 503
        assert client.get(url).json()["version"] == 0
    assert save(client, task_id, ws, 0, marker, group="retry").status_code == 200
    with patch.object(highlight_undo, "record_change", side_effect=OSError("unavailable")):
        assert undo(client, task_id, "retry", marker).status_code == 503
    assert client.get(url).json()["workspace"] == ws
    with patch.object(UniversalFileHandler, "write_file", side_effect=fail_workspace_write):
        assert undo(client, task_id, "retry", marker).status_code == 503
    assert client.get(url).json()["workspace"] == ws
    response = undo(client, task_id, "retry", marker).json()
    assert response["undone"] and response["version"] == 2 and response["workspace"] == workspace()


READ_OVERLAP_SECONDS = 0.1


def test_concurrent_saves_from_two_processes_let_only_one_win(papers, learner):
    """Two processes that both read version 0 leave exactly one save at version 1.

    A fresh task lock per call stands in for two processes: each process builds its own lock, so
    the lock cannot serialize them and the database decides the winner. The read is wrapped to
    linger so the race is decided by the lock and not by thread timing.
    """
    client, task_id = papers
    stored_read = lens_service.read_lens_document

    def read_then_linger(username: str, paper_id: str):
        document = stored_read(username, paper_id)
        time.sleep(READ_OVERLAP_SECONDS)
        return document

    start = threading.Barrier(2)
    outcome: dict[str, object] = {}
    created_at = paper_created_at(client, task_id)

    def save_from_one_process(process: str, note: str) -> None:
        start.wait(timeout=10)
        try:
            outcome[process] = lens_service.save_lens_workspace(
                learner.username, task_id, 0, LensWorkspace(notes={"p1-b1": note}), created_at
            )
        except Exception as error:  # The assertion below reports whatever came back.
            outcome[process] = error

    with (
        patch.object(lens_service, "_get_task_lock", side_effect=lambda *_: threading.Lock()),
        patch.object(lens_service, "read_lens_document", side_effect=read_then_linger),
    ):
        processes = [
            threading.Thread(target=save_from_one_process, args=(process, note), daemon=True)
            for process, note in (("first", "first process wins"), ("second", "second process wins"))
        ]
        for process in processes:
            process.start()
        for process in processes:
            process.join(timeout=30)

    assert len(outcome) == 2, outcome
    saved = [value for value in outcome.values() if isinstance(value, int)]
    conflicts = [value for value in outcome.values() if isinstance(value, LensWorkspaceConflictError)]
    assert saved == [1], outcome
    assert len(conflicts) == 1, outcome
    assert conflicts[0].current_version == 1
    assert client.get(f"{PREFIX}/{task_id}/lens-workspace").json()["version"] == 1


def test_another_users_paper_is_not_found(papers, other_learner):
    client, task_id = papers
    save(client, task_id, workspace(notes={"p1-b1": "private"}))
    other = other_learner.client()

    assert other.get(f"{PREFIX}/{task_id}/lens-workspace").status_code == 404
    assert save(other, task_id, workspace(notes={"p1-b1": "overwrite"})).status_code == 404
    assert undo(other, task_id, "group", "").status_code == 404
    assert client.get(f"{PREFIX}/{task_id}/lens-workspace").json()["workspace"]["notes"] == {"p1-b1": "private"}


def test_an_unknown_or_path_like_paper_is_not_found(learner):
    client = learner.client()

    assert client.get(f"{PREFIX}/no-such-paper/lens-workspace").status_code == 404
    assert save(client, "no-such-paper", workspace()).status_code == 404
    assert undo(client, "no-such-paper", "group", "").status_code == 404
    assert client.get(f"{PREFIX}/..%2Fescape/lens-workspace").status_code == 404


def test_invalid_workspaces_are_rejected(papers):
    client, task_id = papers

    assert save(client, task_id, workspace(annotations=[annotation(color="red")])).status_code == 422
    no_marker = client.put(
        f"{PREFIX}/{task_id}/lens-workspace",
        json={"base_version": 0, "workspace": workspace()},
    )
    assert no_marker.status_code == 422
    for field, value in (("offset", -1), ("part", "note"), ("blockId", ""), ("text", "x" * 49)):
        bad_anchor = annotation()
        bad_anchor["anchor"]["start"][field] = value
        assert save(client, task_id, workspace(annotations=[bad_anchor])).status_code == 422, field
    without_anchor = annotation()
    del without_anchor["anchor"]
    assert save(client, task_id, workspace(annotations=[without_anchor])).status_code == 422
    dom_path = {"path": [0, 0], "offset": 0}
    outdated = {**annotation(), "anchor": {"start": dom_path, "end": dom_path}}
    assert save(client, task_id, workspace(annotations=[outdated])).status_code == 422
    assert save(client, task_id, workspace(notes={"p1-b1": "x" * 20_001})).status_code == 422
    assert client.put(f"{PREFIX}/{task_id}/lens-workspace", json={"workspace": workspace()}).status_code == 422
    assert client.get(f"{PREFIX}/{task_id}/lens-workspace").json()["version"] == 0


def test_an_oversized_workspace_is_rejected_without_replacing_the_stored_one(papers):
    client, task_id = papers
    assert save(client, task_id, workspace(notes={"p1-b1": "kept"})).status_code == 200
    heavy = [annotation(f"selection-{index}", html="<p>" + "x" * 99_000 + "</p>") for index in range(25)]

    response = save(client, task_id, workspace(annotations=heavy), base_version=1)

    assert response.status_code == 413
    stored = client.get(f"{PREFIX}/{task_id}/lens-workspace").json()
    assert stored["version"] == 1 and stored["workspace"]["notes"] == {"p1-b1": "kept"}


def test_purging_the_paper_deletes_its_workspace(papers, learner):
    client, task_id = papers
    ws = workspace(notes={"p1-b1": "gone with the paper"}, annotations=[annotation()])
    assert save(client, task_id, ws, group="create").status_code == 200
    store = get_artifact_store()
    key = workspace_for_task_folder(resolve_user_task_folder(learner.username, task_id))
    assert store.list_group_checkpoints(key, "create")

    assert client.delete(f"{PREFIX}/{task_id}").status_code == 200
    assert client.get(f"{PREFIX}/{task_id}/lens-workspace").status_code == 404
    assert client.delete(f"/api/html_notes/trash/paper/{task_id}").status_code == 200

    assert client.get(f"{PREFIX}/{task_id}/lens-workspace").status_code == 404
    assert store.history(key, "paper.annotations", "highlights") == []
    assert store.list_group_checkpoints(key, "create") == []
    assert upload_paper(client) == task_id  # identical upload, identical document id
    assert undo(client, task_id, "create", paper_created_at(client, task_id)).status_code == 410
    assert client.get(f"{PREFIX}/{task_id}/lens-workspace").json()["version"] == 0


def test_a_markdown_note_has_no_paper_lens_workspace(learner):
    learner.put_note("legacy-paper", "# Legacy\n\nBody.")
    client = learner.client()

    assert save(client, "legacy-paper", workspace(notes={"p1-b1": "legacy note"})).status_code == 404
    assert undo(client, "legacy-paper", "group", "").status_code == 404
    assert client.get(f"{PREFIX}/legacy-paper/lens-workspace").status_code == 404
    assert client.get("/api/paper_reader/lens-annotations").json()["papers"] == []


def test_the_annotations_overview_lists_every_paper_that_has_annotations(papers, other_learner):
    client, first = papers
    second = upload_paper(client, "Second Paper")
    third = upload_paper(client, "Third Paper")
    save(
        client,
        first,
        workspace(annotations=[annotation(note="Mine"), annotation("selection-2", color=None, note="Only a note")]),
    )
    save(client, second, workspace(notes={"p1-b1": "Block note"}))
    save(client, third, workspace(handoff={"tags": ["t"], "remarks": "no annotations here"}))
    save(
        other_learner.client(),
        upload_paper(other_learner.client(), "Foreign Paper"),
        workspace(notes={"p1-b1": "foreign"}),
    )

    overview = client.get("/api/paper_reader/lens-annotations")

    assert overview.status_code == 200
    papers_by_id = {paper["task_id"]: paper for paper in overview.json()["papers"]}
    assert set(papers_by_id) == {first, second}
    assert papers_by_id[first]["title"] == "Library Paper"
    assert [a["noteText"] for a in papers_by_id[first]["annotations"]] == ["Mine", "Only a note"]
    assert papers_by_id[second]["notes"] == {"p1-b1": "Block note"}


def test_an_unreadable_stored_workspace_is_never_read_as_empty(papers):
    client, task_id = papers
    assert save(client, task_id, workspace(notes={"p1-b1": "precious"})).status_code == 200

    with patch("app.paper_reader.lens_service.UniversalFileHandler.read_file", return_value=None):
        read = client.get(f"{PREFIX}/{task_id}/lens-workspace")
        overwrite = save(client, task_id, workspace(notes={"p1-b1": "empty-state edit"}), base_version=0)
        overview = client.get("/api/paper_reader/lens-annotations")

    assert read.status_code == 503
    assert overwrite.status_code == 503
    assert overview.status_code == 503
    stored = client.get(f"{PREFIX}/{task_id}/lens-workspace").json()
    assert stored["version"] == 1 and stored["workspace"]["notes"] == {"p1-b1": "precious"}


def test_a_stored_workspace_in_another_format_answers_503_and_stays_as_it_is(papers, learner):
    client, task_id = papers
    dom_path = {"start": {"path": [0, 0], "offset": 2}, "end": {"path": [0, 0], "offset": 9}}
    unmigrated = workspace(annotations=[{**annotation(note="precious"), "anchor": dom_path}])
    content = json.dumps({"version": 3, "workspace": unmigrated})
    path = lens_service.get_lens_workspace_path(learner.username, task_id)
    assert UniversalFileHandler.write_file(path, content, require_s3_sync=True)

    for base_version in (0, 3):
        assert save(client, task_id, workspace(notes={"p1-b1": "overwrite"}), base_version).status_code == 503
    assert client.get(f"{PREFIX}/{task_id}/lens-workspace").status_code == 503
    assert client.get("/api/paper_reader/lens-annotations").status_code == 503
    assert UniversalFileHandler.read_bytes(path, strict=True) == content.encode()


def test_saving_after_the_paper_is_deleted_leaves_no_workspace(papers, learner):
    client, task_id = papers
    created_at = paper_created_at(client, task_id)
    assert client.delete(f"{PREFIX}/{task_id}").status_code == 200

    with pytest.raises(LookupError):
        lens_service.save_lens_workspace(
            learner.username, task_id, 0, LensWorkspace(notes={"p1-b1": "late save"}), created_at
        )

    assert (
        UniversalFileHandler.read_file(lens_service.get_lens_workspace_path(learner.username, task_id), strict=True)
        is None
    )


def test_legacy_annotations_are_located_in_the_paper_without_writing_storage(learner):
    client = learner.client()
    task_id = upload_locate_paper(client)
    assert save(client, task_id, workspace(notes={"p0-b1": "block note"})).status_code == 200
    item = build_document_item(learner.username, task_id)
    translation_path = get_translation_store_path(learner.username, task_id)
    assert UniversalFileHandler.write_file(
        translation_path,
        json.dumps({"version": 1, "file_name": item.file_name, "target_language": "zh-CN", "blocks": {}}),
        require_s3_sync=True,
    )
    snapshot_paths = [
        lens_service.get_lens_workspace_path(learner.username, task_id),
        get_document_file_path(learner.username, task_id, item.json_file_name),
        translation_path,
    ]
    before = {path: UniversalFileHandler.read_bytes(path, strict=True) for path in snapshot_paths}
    entry = legacy_entry(note="revisit this")

    response = locate_annotations(client, task_id, [entry])

    assert response.status_code == 200, response.text
    located = response.json()["annotations"]
    end = LOCATE_SOURCE.index(LOCATE_QUOTE) + len(LOCATE_QUOTE)
    assert located == [{**entry, "anchor": expected_anchor(LOCATE_SOURCE, 0, end)}]
    assert {path: UniversalFileHandler.read_bytes(path, strict=True) for path in snapshot_paths} == before
    assert client.get(f"{PREFIX}/{task_id}/lens-workspace").json()["version"] == 1


def test_unmatched_and_repeated_quotes_keep_their_text_and_note_with_anchor_null(learner):
    client = learner.client()
    task_id = upload_locate_paper(client)
    unmatched = legacy_entry("old-1", text="never written", html="<p>never written</p>", note="keep me", color="blue")
    repeated = legacy_entry(
        "old-2",
        text="Repeated.",
        html="<p>Repeated.</p>",
        block_ids=("p0-b2",),
        note="also keep me",
        color=None,
    )

    response = locate_annotations(client, task_id, [unmatched, repeated])

    assert response.status_code == 200, response.text
    assert response.json()["annotations"] == [{**unmatched, "anchor": None}, {**repeated, "anchor": None}]


def test_current_missing_and_damaged_anchors_are_handled_in_order(learner):
    client = learner.client()
    task_id = upload_locate_paper(client)
    current_anchor = {
        "start": {"blockId": "p0-b1", "part": "source", "offset": 0, "text": "Attention is all you need"},
        "end": {"blockId": "p0-b1", "part": "source", "offset": 27, "text": "all you need"},
    }
    current = legacy_entry("current", anchor=current_anchor)
    lost = legacy_entry("lost", text="keep this text", html="<p>keep this text</p>", anchor=None, note="still here")
    missing = legacy_entry("missing", text="A < b.", html="<p>A &lt; b.</p>")
    del missing["anchor"]
    damaged = legacy_entry("damaged", anchor={"start": [0, 0]})
    localised = legacy_entry("localised")

    response = locate_annotations(client, task_id, [localised, current, lost, missing, damaged])

    assert response.status_code == 200, response.text
    entries = response.json()["annotations"]
    assert [entry["id"] for entry in entries] == ["localised", "current", "lost", "missing", "damaged"]
    assert entries[0]["anchor"]["start"]["blockId"] == "p0-b1"
    assert entries[1] == current and entries[1]["anchor"] == current_anchor
    assert entries[2] == lost and entries[2]["anchor"] is None
    prefix_start = LOCATE_SOURCE.index("A < b.")
    assert entries[3] == {**missing, "anchor": expected_anchor(LOCATE_SOURCE, prefix_start, len(LOCATE_SOURCE))}
    assert entries[4]["anchor"]["start"]["blockId"] == "p0-b1"


def test_locate_answers_404_for_unknown_foreign_and_note_papers(learner, other_learner):
    client = learner.client()
    task_id = upload_locate_paper(client)
    foreign = upload_locate_paper(other_learner.client(), "Foreign Paper")
    learner.put_note("legacy-paper", "# Legacy\n\nBody.")
    body = {"annotations": [legacy_entry()]}

    for caller, paper_id in (
        (client, "no-such-paper"),
        (client, foreign),
        (learner.client(), "legacy-paper"),
        (other_learner.client(), task_id),
    ):
        response = caller.post(f"{PREFIX}/{paper_id}/lens-workspace/locate-annotations", json=body)
        assert response.status_code == 404, (paper_id, response.text)


def test_invalid_locate_requests_answer_422_and_store_nothing(learner):
    client = learner.client()
    task_id = upload_locate_paper(client)

    assert locate_annotations(client, task_id, [legacy_entry(color="red")]).status_code == 422
    bad = legacy_entry()
    del bad["selectedText"]
    assert locate_annotations(client, task_id, [bad]).status_code == 422
    assert client.post(f"{PREFIX}/{task_id}/lens-workspace/locate-annotations", json={}).status_code == 422
    assert client.get(f"{PREFIX}/{task_id}/lens-workspace").json()["version"] == 0


def test_layout_or_translation_failures_answer_503_and_storage_stays_for_a_retry(learner):
    client = learner.client()
    task_id = upload_locate_paper(client)
    assert save(client, task_id, workspace(notes={"p0-b1": "still mine"})).status_code == 200
    item = build_document_item(learner.username, task_id)
    snapshot_paths = [
        lens_service.get_lens_workspace_path(learner.username, task_id),
        get_document_file_path(learner.username, task_id, item.json_file_name),
    ]
    before = {path: UniversalFileHandler.read_bytes(path, strict=True) for path in snapshot_paths}
    entry = legacy_entry()

    with patch("app.paper_reader.storage_service.read_document_json", side_effect=PaperReaderStorageError("down")):
        assert locate_annotations(client, task_id, [entry]).status_code == 503
    with patch("app.paper_reader.storage_service.read_document_json", side_effect=StorageReadError("down")):
        assert locate_annotations(client, task_id, [entry]).status_code == 503
    with patch("app.paper_reader.translation_service.read_translation_store", side_effect=StorageReadError("down")):
        assert locate_annotations(client, task_id, [entry]).status_code == 503

    assert {path: UniversalFileHandler.read_bytes(path, strict=True) for path in snapshot_paths} == before

    with patch("app.paper_reader.storage_service.read_document_json", side_effect=FileNotFoundError):
        missing_layout = locate_annotations(client, task_id, [entry])
    assert missing_layout.status_code == 200
    assert missing_layout.json()["annotations"] == [{**entry, "anchor": None}]

    retried = locate_annotations(client, task_id, [entry])
    assert retried.status_code == 200 and retried.json()["annotations"][0]["anchor"] is not None
    assert {path: UniversalFileHandler.read_bytes(path, strict=True) for path in snapshot_paths} == before


def test_a_metadata_outage_answers_503_until_it_recovers_and_a_deleted_paper_answers_404(
    learner, unreadable_object
):
    client = learner.client()
    task_id = upload_locate_paper(client)
    assert save(client, task_id, workspace(notes={"p0-b1": "still mine"})).status_code == 200
    metadata_path = Path(get_user_base_dir(learner.username), "PaperReader", task_id, PAPER_READER_METADATA_FILE)
    entry = legacy_entry()
    before = stored_snapshot(learner.username)

    with unreadable_object(metadata_path):
        assert client.get(f"{PREFIX}/{task_id}/lens-workspace").status_code == 503
        assert save(client, task_id, workspace(notes={"p0-b1": "overwrite"}), base_version=1).status_code == 503
        assert locate_annotations(client, task_id, [entry]).status_code == 503

    assert stored_snapshot(learner.username) == before

    recovered = client.get(f"{PREFIX}/{task_id}/lens-workspace")
    assert recovered.status_code == 200 and recovered.json()["version"] == 1
    assert locate_annotations(client, task_id, [entry]).status_code == 200
    assert save(client, task_id, workspace(notes={"p0-b1": "after recovery"}), base_version=1).status_code == 200

    assert client.delete(f"{PREFIX}/{task_id}").status_code == 200
    assert client.get(f"{PREFIX}/{task_id}/lens-workspace").status_code == 404
    assert save(client, task_id, workspace()).status_code == 404
    assert locate_annotations(client, task_id, [entry]).status_code == 404


def test_created_at_stays_the_same_across_rename_and_parse_completion(learner):
    client = learner.client()
    payload = {
        "pdf_info": [
            {
                "page_idx": 0,
                "page_size": [612, 792],
                "para_blocks": [{"index": 1, "type": "text", "bbox": [72, 96, 320, 128], "content": "Body."}],
            }
        ]
    }
    draft = create_paper_reader_draft(
        username=learner.username,
        pdf_name="Parse Paper.pdf",
        pdf_data=b"%PDF-1.4 fake",
        display_name="Parse Paper",
    )
    created_at = get_document_metadata(learner.username, draft.task_id)["created_at"]
    assert created_at and draft.created_at == created_at
    assert next(
        item for item in client.get("/api/paper_reader/list").json() if item["task_id"] == draft.task_id
    )["created_at"] == created_at

    renamed = client.patch(
        f"{PREFIX}/{draft.task_id}/title", json={"new_title": "Renamed Parse Paper"}
    )
    assert renamed.status_code == 200, renamed.text
    assert get_document_metadata(learner.username, draft.task_id)["created_at"] == created_at

    completed = complete_paper_reader_parse(
        username=learner.username,
        document_id=draft.task_id,
        layout_json=json.dumps(payload).encode(),
        payload=payload,
        parse_task_id="parse-1",
    )
    assert completed.parse_status == "completed" and completed.created_at == created_at
    assert get_document_metadata(learner.username, draft.task_id)["created_at"] == created_at
    listed = next(
        item for item in client.get("/api/paper_reader/list").json() if item["task_id"] == draft.task_id
    )
    assert listed["created_at"] == created_at and listed["parse_status"] == "completed"
    assert paper_created_at(client, draft.task_id) == created_at


def test_metadata_without_created_at_answers_empty_marker_and_still_saves(papers, learner):
    client, task_id = papers
    update_document_metadata(learner.username, task_id, {}, clear_keys={"created_at"})

    read = client.get(f"{PREFIX}/{task_id}/lens-workspace")
    listed = next(item for item in client.get("/api/paper_reader/list").json() if item["task_id"] == task_id)
    saved = save(client, task_id, workspace(notes={"p1-b1": "legacy paper"}), created_at="")

    assert read.status_code == 200
    assert read.json()["paper_created_at"] == ""
    assert listed["created_at"] == ""
    assert saved.status_code == 200, saved.text
    assert saved.json()["paper_created_at"] == ""
    assert client.get(f"{PREFIX}/{task_id}/lens-workspace").json()["workspace"]["notes"] == {
        "p1-b1": "legacy paper"
    }


def test_metadata_read_failure_answers_503_and_keeps_the_workspace(papers):
    client, task_id = papers
    assert save(client, task_id, workspace(notes={"p1-b1": "kept"})).status_code == 200
    before = client.get(f"{PREFIX}/{task_id}/lens-workspace").json()
    marker = before["paper_created_at"]

    outage = StorageReadError("metadata down")
    with patch("app.paper_reader.storage_service.get_document_metadata", side_effect=outage):
        read = client.get(f"{PREFIX}/{task_id}/lens-workspace")
        write = client.put(
            f"{PREFIX}/{task_id}/lens-workspace",
            json={"base_version": 1, "paper_created_at": marker, "workspace": workspace(notes={"p1-b1": "new"})},
        )

    assert read.status_code == 503
    assert write.status_code == 503
    assert client.get(f"{PREFIX}/{task_id}/lens-workspace").json() == before


def test_missing_metadata_on_an_existing_paper_answers_404(papers):
    client, task_id = papers
    marker = paper_created_at(client, task_id)

    with patch(
        "app.paper_reader.storage_service.get_document_metadata",
        side_effect=FileNotFoundError(task_id),
    ):
        read = client.get(f"{PREFIX}/{task_id}/lens-workspace")
        write = client.put(
            f"{PREFIX}/{task_id}/lens-workspace",
            json={"base_version": 0, "paper_created_at": marker, "workspace": workspace()},
        )

    assert read.status_code == 404
    assert write.status_code == 404
