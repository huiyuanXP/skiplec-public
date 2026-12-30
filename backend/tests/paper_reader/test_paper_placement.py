"""Paper placement: moves, folder membership, listing fallbacks and folder uploads."""

from __future__ import annotations

import json
import uuid
from io import BytesIO
from unittest.mock import patch

import pytest
from sqlalchemy import text

from app.core.db import engine
from app.document_parsing.task_service import TaskStatus, task_manager
from app.paper_reader import folder_store, parse_job, parse_tasks, placement_operations, storage_service
from app.paper_reader.mineru_client import MinerUParseResult
from app.paper_reader.storage_service import (
    PaperReaderStorageError,
    document_files_are_remote,
    get_document_metadata,
    update_document_metadata,
)
from tests.paper_reader.conftest import mineru_payload, upload_paper
from tests.paper_reader.test_document_id import local_disk, paper_storage_mode  # noqa: F401
from tests.paper_reader.test_uploads import _remote_upload

PREFIX = "/api/paper_reader"
_MISSING = object()


@pytest.fixture(autouse=True)
def _cleanup_paper_folders(learners):
    yield
    owners = {"a": learners[0].clerk_user_id, "b": learners[1].clerk_user_id}
    with engine.begin() as connection:
        connection.execute(text("DELETE FROM note_folders WHERE clerk_user_id IN (:a, :b)"), owners)


@pytest.fixture
def dispatched(monkeypatch):
    sent: list[str] = []
    monkeypatch.setattr(parse_tasks, "dispatch_paper_parse_task", lambda *, task_id: sent.append(task_id))
    return sent


@pytest.fixture
def completed_mineru(monkeypatch):
    class _FakeClient:
        def __init__(self, clerk_user_id: str, *, username: str | None = None) -> None:
            pass

        def parse_pdf(self, pdf_data: bytes, pdf_file_name: str, *, data_id: str | None = None, **kwargs):
            return MinerUParseResult(
                layout_json=json.dumps(mineru_payload()).encode("utf-8"),
                markdown="# Parsed\n\nBody",
                layout_file_name="layout.json",
                markdown_file_name="full.md",
                pages=1,
            )

    monkeypatch.setattr(parse_job, "MinerUClient", _FakeClient)


def new_course(client, name: str = "Operating Systems") -> str:
    response = client.post("/api/html_notes/courses/", json={"name": name})
    assert response.status_code == 201, response.text
    return response.json()["id"]


def new_folder(client, name: str = "Readings", course_id: str | None = None) -> dict:
    folder_id = str(uuid.uuid4())
    response = client.post(
        f"{PREFIX}/folders",
        json={"folder_id": folder_id, "name": name, "course_id": course_id},
    )
    assert response.status_code == 201, response.text
    return response.json()


def listed(client, task_id: str) -> dict:
    items = client.get(f"{PREFIX}/list").json()
    return next(item for item in items if item["task_id"] == task_id)


def move(client, task_id: str, *, base_version: int = 0, folder_id: str | None = None, course_id=_MISSING):
    payload = {"task_id": task_id, "base_version": base_version, "folder_id": folder_id}
    if course_id is not _MISSING:
        payload["course_id"] = course_id
    return client.post(f"{PREFIX}/papers/move", json={"moves": [payload]})


def moved_result(response) -> dict:
    assert response.status_code == 200, response.text
    return response.json()["results"][0]


def _upload_json(client, name: str, *, folder_id: str | None = None, course_id: str | None = None):
    stem = name.lower().replace(" ", "-")
    data = {"display_name": name}
    if folder_id is not None:
        data["folder_id"] = folder_id
    if course_id is not None:
        data["course_id"] = course_id
    return client.post(
        f"{PREFIX}/upload",
        data=data,
        files={
            "pdf_file": (f"{stem}.pdf", BytesIO(b"%PDF-1.4 fake"), "application/pdf"),
            "json_file": (f"{stem}.json", BytesIO(json.dumps(mineru_payload(name)).encode()), "application/json"),
        },
    )


def _upload_pdf(client, name: str, *, folder_id: str | None = None, course_id: str | None = None):
    stem = name.lower().replace(" ", "-")
    data = {"display_name": name}
    if folder_id is not None:
        data["folder_id"] = folder_id
    if course_id is not None:
        data["course_id"] = course_id
    return client.post(
        f"{PREFIX}/upload",
        data=data,
        files={"pdf_file": (f"{stem}.pdf", BytesIO(b"%PDF-1.4 fake"), "application/pdf")},
    )


def test_moving_a_paper_into_a_folder_adopts_the_folder_course(papers, learner):
    client, task_id = papers
    course_id = new_course(client)
    folder = new_folder(client, "Week 1", course_id)
    assert document_files_are_remote()

    result = moved_result(move(client, task_id, folder_id=folder["id"]))

    assert result == {
        "task_id": task_id,
        "ok": True,
        "error": None,
        "folder_id": folder["id"],
        "course_id": course_id,
        "placement_version": 1,
    }
    item = listed(client, task_id)
    assert (item["folder_id"], item["course_id"], item["placement_version"]) == (folder["id"], course_id, 1)
    metadata = get_document_metadata(learner.username, task_id)
    assert (metadata["folder_id"], metadata["course_id"], metadata["placement_version"]) == (
        folder["id"],
        course_id,
        1,
    )


def test_moving_into_an_uncategorized_folder_clears_the_course(papers):
    client, task_id = papers
    course_id = new_course(client)
    uncategorized = new_folder(client, "Loose")
    assigned = moved_result(move(client, task_id, base_version=0, folder_id=None, course_id=course_id))
    assert (assigned["ok"], assigned["course_id"], assigned["placement_version"]) == (True, course_id, 1)

    result = moved_result(move(client, task_id, base_version=1, folder_id=uncategorized["id"]))

    assert result["ok"] is True
    assert (result["folder_id"], result["course_id"], result["placement_version"]) == (
        uncategorized["id"],
        None,
        2,
    )
    item = listed(client, task_id)
    assert (item["folder_id"], item["course_id"], item["placement_version"]) == (
        uncategorized["id"],
        None,
        2,
    )


def test_moving_out_of_a_folder_keeps_the_course(papers):
    client, task_id = papers
    course_id = new_course(client)
    folder = new_folder(client, "Week 1", course_id)
    assert moved_result(move(client, task_id, folder_id=folder["id"]))["ok"] is True

    result = moved_result(move(client, task_id, base_version=1, folder_id=None))

    assert result["ok"] is True
    assert (result["folder_id"], result["course_id"], result["placement_version"]) == (None, course_id, 2)
    item = listed(client, task_id)
    assert (item["folder_id"], item["course_id"], item["placement_version"]) == (None, course_id, 2)


def test_moving_to_a_course_leaves_the_folder(papers):
    client, task_id = papers
    first_course = new_course(client, "First")
    second_course = new_course(client, "Second")
    folder = new_folder(client, "Week 1", first_course)
    assert moved_result(move(client, task_id, folder_id=folder["id"]))["ok"] is True

    result = moved_result(move(client, task_id, base_version=1, folder_id=None, course_id=second_course))

    assert (result["ok"], result["folder_id"], result["course_id"], result["placement_version"]) == (
        True,
        None,
        second_course,
        2,
    )
    cleared = moved_result(move(client, task_id, base_version=2, folder_id=None, course_id=None))
    assert (cleared["ok"], cleared["course_id"], cleared["placement_version"]) == (True, None, 3)
    item = listed(client, task_id)
    assert (item["folder_id"], item["course_id"], item["placement_version"]) == (None, None, 3)


def test_batch_move_reports_partial_failures_and_applies_the_rest(papers, monkeypatch):
    client, first = papers
    second = upload_paper(client, "Second Paper")
    trashed = upload_paper(client, "Trashed Paper")
    assert client.delete(f"{PREFIX}/task/{trashed}").status_code == 200
    folder = new_folder(client)
    real_move = placement_operations.move_paper_reader_document

    def flaky_move(username, document_id, **kwargs):
        if document_id == second:
            raise PaperReaderStorageError("storage unavailable")
        return real_move(username, document_id, **kwargs)

    monkeypatch.setattr(placement_operations, "move_paper_reader_document", flaky_move)

    response = client.post(
        f"{PREFIX}/papers/move",
        json={
            "moves": [
                {"task_id": first, "base_version": 0, "folder_id": folder["id"]},
                {"task_id": second, "base_version": 0, "folder_id": folder["id"]},
                {"task_id": trashed, "base_version": 0, "folder_id": folder["id"]},
                {"task_id": "no-such-paper", "base_version": 0, "folder_id": folder["id"]},
            ]
        },
    )

    assert response.status_code == 200, response.text
    results = response.json()["results"]
    assert [result["task_id"] for result in results] == [first, second, trashed, "no-such-paper"]
    assert results[0]["ok"] is True and results[0]["folder_id"] == folder["id"]
    assert results[1]["error"] == "failed"
    assert [results[2]["error"], results[3]["error"]] == ["not_found", "not_found"]
    assert listed(client, first)["folder_id"] == folder["id"]
    assert listed(client, second)["folder_id"] is None


def test_stale_version_conflicts_and_keeps_the_placement(papers):
    client, task_id = papers
    first_course = new_course(client, "First")
    second_course = new_course(client, "Second")
    folder = new_folder(client, "Week 1", first_course)
    assert moved_result(move(client, task_id, folder_id=folder["id"]))["ok"] is True

    result = moved_result(move(client, task_id, base_version=0, folder_id=None, course_id=second_course))

    assert result["ok"] is False
    assert result["error"] == "conflict"
    assert (result["folder_id"], result["course_id"], result["placement_version"]) == (
        folder["id"],
        first_course,
        1,
    )
    item = listed(client, task_id)
    assert (item["folder_id"], item["course_id"], item["placement_version"]) == (
        folder["id"],
        first_course,
        1,
    )


def test_repeating_the_same_move_succeeds(papers):
    client, task_id = papers
    folder = new_folder(client)

    first = moved_result(move(client, task_id, base_version=0, folder_id=folder["id"]))
    repeated = moved_result(move(client, task_id, base_version=0, folder_id=folder["id"]))

    assert first["ok"] is True and repeated["ok"] is True
    assert (repeated["folder_id"], repeated["placement_version"]) == (folder["id"], 1)
    assert listed(client, task_id)["placement_version"] == 1


def test_a_note_folder_cannot_be_a_move_target(papers):
    client, task_id = papers
    note_folder = client.post("/api/html_notes/folders/", json={"name": "Notes Folder"})
    assert note_folder.status_code == 201, note_folder.text

    response = move(client, task_id, folder_id=note_folder.json()["id"])

    assert response.status_code == 404
    item = listed(client, task_id)
    assert (item["folder_id"], item["placement_version"]) == (None, 0)


def test_a_trashed_folder_hides_its_papers_until_restored(papers, learner):
    client, task_id = papers
    course_id = new_course(client)
    folder = new_folder(client, "Week 1", course_id)
    assert moved_result(move(client, task_id, folder_id=folder["id"]))["ok"] is True

    deleted = client.delete(
        f"{PREFIX}/folders/{folder['id']}", params={"base_version": folder["version"]}
    )
    assert deleted.status_code == 200, deleted.text
    item = listed(client, task_id)
    assert (item["folder_id"], item["course_id"], item["placement_version"]) == (None, course_id, 1)
    metadata = get_document_metadata(learner.username, task_id)
    assert (metadata["folder_id"], metadata["placement_version"]) == (folder["id"], 1)

    restored = client.post(f"/api/html_notes/trash/paper_folder/{folder['id']}/restore")
    assert restored.status_code == 200, restored.text
    item = listed(client, task_id)
    assert (item["folder_id"], item["course_id"], item["placement_version"]) == (
        folder["id"],
        course_id,
        1,
    )


def test_moving_into_a_folder_of_a_trashed_course_keeps_the_course_until_restored(papers, learner):
    client, task_id = papers
    course_id = new_course(client)
    folder = new_folder(client, "Week 1", course_id)
    assert client.delete(f"/api/html_notes/courses/{course_id}").status_code == 200
    assert move(client, task_id, course_id=course_id).status_code == 404

    result = moved_result(move(client, task_id, folder_id=folder["id"]))

    assert result["ok"] is True
    assert (result["folder_id"], result["course_id"], result["placement_version"]) == (
        folder["id"],
        None,
        1,
    )
    conflict = moved_result(move(client, task_id, base_version=0, folder_id=None))
    assert conflict["error"] == "conflict"
    assert (conflict["folder_id"], conflict["course_id"], conflict["placement_version"]) == (
        folder["id"],
        None,
        1,
    )
    item = listed(client, task_id)
    assert (item["folder_id"], item["course_id"], item["placement_version"]) == (
        folder["id"],
        None,
        1,
    )
    metadata = get_document_metadata(learner.username, task_id)
    assert (metadata["folder_id"], metadata["course_id"], metadata["placement_version"]) == (
        folder["id"],
        course_id,
        1,
    )

    restored = client.post(f"/api/html_notes/trash/course/{course_id}/restore")
    assert restored.status_code == 200, restored.text
    item = listed(client, task_id)
    assert (item["folder_id"], item["course_id"], item["placement_version"]) == (
        folder["id"],
        course_id,
        1,
    )


def test_a_move_reads_each_container_list_once(papers, monkeypatch):
    client, first = papers
    second = upload_paper(client, "Second Paper")
    course_id = new_course(client)
    folder = new_folder(client, "Week 1", course_id)
    calls = {"folders": 0, "courses": 0}
    real_list_folders = folder_store.list_folders
    real_course_store = placement_operations.get_course_store()

    def counted_list_folders(owner: str):
        calls["folders"] += 1
        return real_list_folders(owner)

    class _CountingCourseStore:
        def list_courses(self, owner: str):
            calls["courses"] += 1
            return real_course_store.list_courses(owner)

    monkeypatch.setattr(folder_store, "list_folders", counted_list_folders)
    monkeypatch.setattr(placement_operations, "get_course_store", lambda: _CountingCourseStore())

    response = client.post(
        f"{PREFIX}/papers/move",
        json={
            "moves": [
                {"task_id": first, "base_version": 0, "folder_id": folder["id"]},
                {"task_id": second, "base_version": 0, "folder_id": folder["id"]},
            ]
        },
    )

    assert response.status_code == 200, response.text
    results = response.json()["results"]
    assert [(result["ok"], result["folder_id"], result["course_id"]) for result in results] == [
        (True, folder["id"], course_id),
        (True, folder["id"], course_id),
    ]
    assert calls == {"folders": 1, "courses": 1}


def test_legacy_metadata_without_placement_fields_stays_at_the_top_level(papers, learner):
    client, task_id = papers
    update_document_metadata(
        learner.username,
        task_id,
        {},
        clear_keys={"folder_id", "course_id", "placement_version"},
    )

    item = listed(client, task_id)

    assert (item["folder_id"], item["course_id"], item["placement_version"]) == (None, None, 0)
    folder = new_folder(client)
    result = moved_result(move(client, task_id, base_version=0, folder_id=folder["id"]))
    assert (result["ok"], result["placement_version"]) == (True, 1)


def test_renaming_and_parse_metadata_updates_keep_the_placement(papers, learner):
    client, task_id = papers
    course_id = new_course(client)
    folder = new_folder(client, "Week 1", course_id)
    assert moved_result(move(client, task_id, folder_id=folder["id"]))["ok"] is True

    renamed = client.patch(f"{PREFIX}/task/{task_id}/title", json={"new_title": "Renamed Paper"})
    assert renamed.status_code == 200, renamed.text
    update_document_metadata(learner.username, task_id, {"display_name": "Parsed Paper"})

    item = listed(client, task_id)
    assert (item["folder_id"], item["course_id"], item["placement_version"]) == (folder["id"], course_id, 1)
    metadata = get_document_metadata(learner.username, task_id)
    assert (metadata["folder_id"], metadata["course_id"], metadata["placement_version"]) == (
        folder["id"],
        course_id,
        1,
    )


def test_upload_into_a_folder_uses_the_folder_and_its_course(learner, dispatched):
    client = learner.client()
    folder_course = new_course(client, "Folder Course")
    requested_course = new_course(client, "Requested Course")
    folder = new_folder(client, "Week 1", folder_course)

    response = _upload_json(client, "Folder Upload", folder_id=folder["id"], course_id=requested_course)

    assert response.status_code == 200, response.text
    data = response.json()
    document_id = data["document_id"]
    assert (data["folder_id"], data["course_id"], data["placement_version"]) == (folder["id"], folder_course, 0)
    item = listed(client, document_id)
    assert (item["folder_id"], item["course_id"], item["placement_version"]) == (folder["id"], folder_course, 0)


@pytest.mark.parametrize("kind", ["pdf-and-json", "pdf"])
def test_upload_into_a_folder_of_a_trashed_course_keeps_the_course_until_restored(
    kind, learner, dispatched
):
    client = learner.client()
    course_id = new_course(client)
    folder = new_folder(client, "Week 1", course_id)
    assert client.delete(f"/api/html_notes/courses/{course_id}").status_code == 200
    upload = _upload_json if kind == "pdf-and-json" else _upload_pdf

    response = upload(client, "Trashed Course Upload", folder_id=folder["id"])

    assert response.status_code == 200, response.text
    data = response.json()
    document_id = data["document_id"]
    assert (data["folder_id"], data["course_id"], data["placement_version"]) == (folder["id"], None, 0)
    item = listed(client, document_id)
    assert (item["folder_id"], item["course_id"], item["placement_version"]) == (folder["id"], None, 0)
    metadata = get_document_metadata(learner.username, document_id)
    assert (metadata["folder_id"], metadata["course_id"], metadata["placement_version"]) == (
        folder["id"],
        course_id,
        0,
    )

    restored = client.post(f"/api/html_notes/trash/course/{course_id}/restore")
    assert restored.status_code == 200, restored.text
    item = listed(client, document_id)
    assert (item["folder_id"], item["course_id"], item["placement_version"]) == (
        folder["id"],
        course_id,
        0,
    )


def test_upload_with_a_trashed_folder_or_course_falls_back(learner, dispatched):
    client = learner.client()
    folder = new_folder(client, "Deleted Folder")
    assert (
        client.delete(f"{PREFIX}/folders/{folder['id']}", params={"base_version": folder["version"]}).status_code
        == 200
    )
    course_id = new_course(client, "Deleted Course")
    assert client.delete(f"/api/html_notes/courses/{course_id}").status_code == 200
    live_course = new_course(client, "Live Course")

    top_level = _upload_json(client, "Top Level Paper", folder_id=folder["id"])
    assert top_level.status_code == 200, top_level.text
    assert (top_level.json()["folder_id"], top_level.json()["course_id"]) == (None, None)

    course_fallback = _upload_json(
        client, "Course Fallback Paper", folder_id=folder["id"], course_id=live_course
    )
    assert course_fallback.status_code == 200, course_fallback.text
    assert (course_fallback.json()["folder_id"], course_fallback.json()["course_id"]) == (None, live_course)

    uncategorized = _upload_pdf(client, "Uncategorized Paper", course_id=course_id)
    assert uncategorized.status_code == 200, uncategorized.text
    data = uncategorized.json()
    assert (data["folder_id"], data["course_id"]) == (None, None)
    assert (listed(client, data["document_id"])["folder_id"], listed(client, data["document_id"])["course_id"]) == (
        None,
        None,
    )


def test_reuploading_an_existing_paper_keeps_its_placement(papers):
    client, task_id = papers
    course_id = new_course(client)
    folder = new_folder(client, "Week 1", course_id)
    assert moved_result(move(client, task_id, folder_id=folder["id"]))["ok"] is True
    other_folder = new_folder(client, "Other Folder")

    response = _upload_json(client, "Library Paper", folder_id=other_folder["id"])

    assert response.status_code == 200, response.text
    data = response.json()
    assert data["document_id"] == task_id
    assert (data["folder_id"], data["course_id"], data["placement_version"]) == (folder["id"], course_id, 1)
    item = listed(client, task_id)
    assert (item["folder_id"], item["course_id"], item["placement_version"]) == (folder["id"], course_id, 1)


def _upload_completed(client, upload, name: str, *, folder_id: str | None = None) -> str:
    response = upload(client, name, folder_id=folder_id)
    assert response.status_code == 200, response.text
    data = response.json()
    if data["status"] == "pending":
        parse_job.run_paper_parse(data["task_id"])
        assert task_manager.get_task(data["task_id"]).status is TaskStatus.COMPLETED
    return data["document_id"]


def _trash(client, document_id: str) -> None:
    assert client.delete(f"{PREFIX}/task/{document_id}").status_code == 200


@pytest.mark.parametrize("kind", ["pdf-and-json", "pdf"])
def test_reuploading_a_trashed_paper_moves_it_into_the_upload_folder(
    kind, learner, dispatched, completed_mineru
):
    client = learner.client()
    old_course = new_course(client, "Old Course")
    old_folder = new_folder(client, "Old Folder", old_course)
    target_course = new_course(client, "Target Course")
    target_folder = new_folder(client, "Target Folder", target_course)
    upload = _upload_json if kind == "pdf-and-json" else _upload_pdf
    document_id = _upload_completed(client, upload, "Restored Placement", folder_id=old_folder["id"])
    _trash(client, document_id)

    response = upload(
        client, "Restored Placement", folder_id=target_folder["id"], course_id=old_course
    )

    assert response.status_code == 200, response.text
    data = response.json()
    assert data["document_id"] == document_id
    assert (data["folder_id"], data["course_id"], data["placement_version"]) == (
        target_folder["id"],
        target_course,
        1,
    )
    item = listed(client, document_id)
    assert (item["folder_id"], item["course_id"], item["placement_version"]) == (
        target_folder["id"],
        target_course,
        1,
    )
    metadata = get_document_metadata(learner.username, document_id)
    assert (metadata["folder_id"], metadata["course_id"], metadata["placement_version"]) == (
        target_folder["id"],
        target_course,
        1,
    )


@pytest.mark.usefixtures("paper_storage_mode")
@pytest.mark.parametrize("kind", ["pdf-and-json", "pdf"])
def test_reuploading_a_trashed_paper_into_a_trashed_course_folder_keeps_the_course(
    kind, learner, dispatched, completed_mineru
):
    client = learner.client()
    course_id = new_course(client)
    folder = new_folder(client, "Week 1", course_id)
    upload = _upload_json if kind == "pdf-and-json" else _upload_pdf
    document_id = _upload_completed(client, upload, "Trashed Course Folder", folder_id=folder["id"])
    _trash(client, document_id)
    assert client.delete(f"/api/html_notes/courses/{course_id}").status_code == 200

    response = upload(client, "Trashed Course Folder", folder_id=folder["id"])

    assert response.status_code == 200, response.text
    data = response.json()
    assert data["document_id"] == document_id
    assert (data["folder_id"], data["course_id"], data["placement_version"]) == (folder["id"], None, 0)
    item = listed(client, document_id)
    assert (item["folder_id"], item["course_id"], item["placement_version"]) == (folder["id"], None, 0)
    metadata = get_document_metadata(learner.username, document_id)
    assert (metadata["folder_id"], metadata["course_id"], metadata["placement_version"]) == (
        folder["id"],
        course_id,
        0,
    )

    restored = client.post(f"/api/html_notes/trash/course/{course_id}/restore")
    assert restored.status_code == 200, restored.text
    item = listed(client, document_id)
    assert (item["folder_id"], item["course_id"], item["placement_version"]) == (
        folder["id"],
        course_id,
        0,
    )


@pytest.mark.usefixtures("paper_storage_mode")
@pytest.mark.parametrize("kind", ["pdf-and-json", "pdf"])
def test_reuploading_a_trashed_paper_without_a_target_keeps_its_placement(
    kind, learner, dispatched, completed_mineru
):
    client = learner.client()
    course_id = new_course(client)
    folder = new_folder(client, "Week 1", course_id)
    upload = _upload_json if kind == "pdf-and-json" else _upload_pdf
    document_id = _upload_completed(client, upload, "Kept Placement", folder_id=folder["id"])
    _trash(client, document_id)

    response = upload(client, "Kept Placement")

    assert response.status_code == 200, response.text
    data = response.json()
    assert data["document_id"] == document_id
    assert (data["folder_id"], data["course_id"], data["placement_version"]) == (folder["id"], course_id, 0)
    item = listed(client, document_id)
    assert (item["folder_id"], item["course_id"], item["placement_version"]) == (folder["id"], course_id, 0)


@pytest.mark.usefixtures("paper_storage_mode")
@pytest.mark.parametrize("kind", ["pdf-and-json", "pdf"])
def test_reuploading_a_library_paper_keeps_its_placement(
    kind, learner, dispatched, completed_mineru
):
    client = learner.client()
    course_id = new_course(client)
    folder = new_folder(client, "Week 1", course_id)
    other_folder = new_folder(client, "Other Folder")
    upload = _upload_json if kind == "pdf-and-json" else _upload_pdf
    document_id = _upload_completed(client, upload, "Library Placement", folder_id=folder["id"])

    response = upload(client, "Library Placement", folder_id=other_folder["id"])

    assert response.status_code == 200, response.text
    data = response.json()
    assert data["document_id"] == document_id
    assert (data["folder_id"], data["course_id"], data["placement_version"]) == (folder["id"], course_id, 0)
    item = listed(client, document_id)
    assert (item["folder_id"], item["course_id"], item["placement_version"]) == (folder["id"], course_id, 0)


@pytest.mark.usefixtures("paper_storage_mode")
@pytest.mark.parametrize("kind", ["pdf-and-json", "pdf"])
def test_reuploading_a_trashed_paper_into_a_trashed_folder_goes_to_the_top_level(
    kind, learner, dispatched, completed_mineru
):
    client = learner.client()
    course_id = new_course(client)
    folder = new_folder(client, "Week 1", course_id)
    trashed_folder = new_folder(client, "Deleted Folder")
    upload = _upload_json if kind == "pdf-and-json" else _upload_pdf
    document_id = _upload_completed(client, upload, "Top Level Placement", folder_id=folder["id"])
    _trash(client, document_id)
    assert (
        client.delete(
            f"{PREFIX}/folders/{trashed_folder['id']}", params={"base_version": trashed_folder["version"]}
        ).status_code
        == 200
    )

    response = upload(client, "Top Level Placement", folder_id=trashed_folder["id"])

    assert response.status_code == 200, response.text
    data = response.json()
    assert data["document_id"] == document_id
    assert (data["folder_id"], data["course_id"], data["placement_version"]) == (None, None, 1)
    item = listed(client, document_id)
    assert (item["folder_id"], item["course_id"], item["placement_version"]) == (None, None, 1)


def test_moving_a_paper_on_object_storage_writes_placement_to_remote_metadata(test_data_dir):
    username = "remote_placement_user"
    uploaded: dict[str, bytes] = {}
    payload = mineru_payload("Remote paper")

    with (
        patch("app.paper_reader.storage_service.get_paper_reader_root_dir", return_value=str(test_data_dir)),
        patch("app.paper_reader.storage_service.use_object_storage", return_value=True),
        _remote_upload(test_data_dir, username, uploaded),
    ):
        item = storage_service.create_paper_reader_document(
            username=username,
            display_name="Remote Paper",
            pdf_name="remote.pdf",
            pdf_data=b"%PDF-1.4 fake",
            json_name="remote.json",
            json_data=json.dumps(payload).encode(),
            document_id="remote-paper",
            folder_id="folder-1",
            course_id="course-1",
        )
        assert (item.folder_id, item.course_id, item.placement_version) == ("folder-1", "course-1", 0)
        moved = storage_service.move_paper_reader_document(
            username,
            "remote-paper",
            base_version=0,
            folder_id=None,
            course_id=None,
            keep_course=True,
        )
        assert (moved.folder_id, moved.course_id, moved.placement_version) == (None, "course-1", 1)
        metadata = storage_service.get_document_metadata(username, "remote-paper")
        assert (metadata.get("folder_id"), metadata["course_id"], metadata["placement_version"]) == (
            None,
            "course-1",
            1,
        )

    key = storage_service.build_paper_reader_s3_key(username, "remote-paper", "paper_reader_metadata.json")
    stored = json.loads(uploaded[key].decode())
    assert (stored.get("folder_id"), stored["course_id"], stored["placement_version"]) == (None, "course-1", 1)
