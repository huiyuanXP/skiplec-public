"""Library management of uploaded papers: rename and placement moves, on real storage."""

from __future__ import annotations

import asyncio

import pytest
from fastapi.testclient import TestClient

from app.main import app
from app.paper_reader import document_routes
from app.paper_reader.storage_service import build_paper_reader_s3_key, document_files_are_remote
from app.shared.s3_service import S3Service

PREFIX = "/api/paper_reader/task"


def listed(client, task_id: str) -> dict:
    items = client.get("/api/paper_reader/list").json()
    return next(item for item in items if item["task_id"] == task_id)


def new_course(client, name: str = "Operating Systems") -> str:
    response = client.post("/api/html_notes/courses/", json={"name": name})
    assert response.status_code == 201, response.text
    return response.json()["id"]


@pytest.mark.parametrize(
    "path",
    ["/api/paper_reader/list", "/api/paper_reader/lens-annotations", "/api/search?q=paper&types=paper"],
)
def test_paper_listing_runs_outside_event_loop(authenticated_client, monkeypatch, path):
    seen = []

    def list_documents(username):
        try:
            asyncio.get_running_loop()
        except RuntimeError:
            seen.append("worker")
        else:
            seen.append("event_loop")
        return []

    monkeypatch.setattr(document_routes, "list_paper_reader_documents", list_documents)
    response = authenticated_client.get(path)
    assert response.status_code == 200
    assert seen == ["worker"]


def test_endpoints_require_authentication(papers):
    _, task_id = papers
    anonymous = TestClient(app)

    assert anonymous.patch(f"{PREFIX}/{task_id}/title", json={"new_title": "X"}).status_code == 401
    assert (
        anonymous.post(
            "/api/paper_reader/papers/move",
            json={"moves": [{"task_id": task_id, "base_version": 0, "folder_id": None}]},
        ).status_code
        == 401
    )


def test_rename_changes_the_listed_title_and_keeps_the_document(papers):
    client, task_id = papers

    response = client.patch(f"{PREFIX}/{task_id}/title", json={"new_title": "  Attention Is All You Need  "})

    assert response.status_code == 200
    assert response.json()["new_title"] == "Attention Is All You Need"
    item = listed(client, task_id)
    assert item["display_name"] == "Attention Is All You Need"
    assert client.get(f"{PREFIX}/{task_id}/markdown/note.md").status_code == 200


def test_static_file_serves_byte_ranges_from_object_storage(papers, monkeypatch):
    assert document_files_are_remote()
    client, task_id = papers
    file_name = listed(client, task_id)["pdf_file_name"]
    url = f"{PREFIX}/{task_id}/file/{file_name}"
    expected = b"%PDF-1.4 fake"
    requested_ranges: list[tuple[int, int]] = []
    original_read_range = document_routes.read_document_file_range

    def record_range(username, document_id, file_path, start, end):
        requested_ranges.append((start, end))
        return original_read_range(username, document_id, file_path, start, end)

    monkeypatch.setattr(document_routes, "read_document_file_range", record_range)

    full = client.get(url)
    assert full.status_code == 200
    assert full.content == expected
    assert full.headers["accept-ranges"] == "bytes"
    assert requested_ranges == []

    partial = client.get(url, headers={"Range": "bytes=5-8"})
    assert partial.status_code == 206
    assert partial.content == b"1.4 "
    assert partial.headers["accept-ranges"] == "bytes"
    assert partial.headers["content-range"] == f"bytes 5-8/{len(expected)}"
    assert partial.headers["content-length"] == "4"
    assert requested_ranges == [(5, 8)]

    invalid = client.get(url, headers={"Range": f"bytes={len(expected)}-"})
    assert invalid.status_code == 416
    assert invalid.headers["accept-ranges"] == "bytes"
    assert invalid.headers["content-range"] == f"bytes */{len(expected)}"
    assert requested_ranges == [(5, 8)]


def test_empty_remote_file_with_range_returns_416(papers, learner):
    assert document_files_are_remote()
    client, task_id = papers
    file_name = "empty.pdf"
    key = build_paper_reader_s3_key(learner.username, task_id, file_name)
    assert S3Service().put_object_bytes(key, b"")
    url = f"{PREFIX}/{task_id}/file/{file_name}"

    full = client.get(url)
    assert full.status_code == 200
    assert full.content == b""
    assert full.headers["content-length"] == "0"

    ranged = client.get(url, headers={"Range": "bytes=0-"})
    assert ranged.status_code == 416
    assert ranged.headers["accept-ranges"] == "bytes"
    assert ranged.headers["content-range"] == "bytes */0"


def test_rename_rejects_a_blank_title(papers):
    client, task_id = papers

    assert client.patch(f"{PREFIX}/{task_id}/title", json={"new_title": "   "}).status_code == 422
    assert client.patch(f"{PREFIX}/{task_id}/title", json={}).status_code == 422
    assert listed(client, task_id)["display_name"] == "Library Paper"


def test_renaming_another_users_paper_is_not_found(papers, other_learner):
    client, task_id = papers

    response = other_learner.client().patch(f"{PREFIX}/{task_id}/title", json={"new_title": "Mine now"})

    assert response.status_code == 404
    assert listed(client, task_id)["display_name"] == "Library Paper"


def test_renaming_an_unknown_paper_is_not_found(learner):
    response = learner.client().patch(f"{PREFIX}/no-such-paper/title", json={"new_title": "Anything"})

    assert response.status_code == 404


def test_a_markdown_note_stays_in_notes_and_is_not_a_paper(learner):
    learner.put_note("legacy-paper", "# Old Title\n\nBody.")
    client = learner.client()

    assert all(item["task_id"] != "legacy-paper" for item in client.get("/api/paper_reader/list").json())
    assert client.get(f"{PREFIX}/legacy-paper/markdown/note.md").status_code == 404
    assert client.patch(f"{PREFIX}/legacy-paper/title", json={"new_title": "New Title"}).status_code == 404
    assert client.delete(f"{PREFIX}/legacy-paper").status_code == 404

    notes = client.get("/api/html_notes/list").json()
    assert any(note["task_id"] == "legacy-paper" for note in notes)
    content = client.get("/api/html_notes/task/legacy-paper/markdown/note.md")
    assert content.status_code == 200
    assert content.text.startswith("# Old Title")


def test_a_paper_moves_into_a_course_and_back(papers):
    client, task_id = papers
    course_id = new_course(client)

    moved = client.post(
        "/api/paper_reader/papers/move",
        json={"moves": [{"task_id": task_id, "base_version": 0, "folder_id": None, "course_id": course_id}]},
    )

    assert moved.status_code == 200, moved.text
    result = moved.json()["results"][0]
    assert (result["ok"], result["course_id"], result["placement_version"]) == (True, course_id, 1)
    assert listed(client, task_id)["course_id"] == course_id
    cleared = client.post(
        "/api/paper_reader/papers/move",
        json={"moves": [{"task_id": task_id, "base_version": 1, "folder_id": None, "course_id": None}]},
    )
    assert cleared.status_code == 200, cleared.text
    assert cleared.json()["results"][0]["ok"] is True
    assert listed(client, task_id)["course_id"] is None


def test_a_course_of_another_user_cannot_be_assigned(papers, other_learner):
    client, task_id = papers
    foreign_course = new_course(other_learner.client(), "Not yours")

    response = client.post(
        "/api/paper_reader/papers/move",
        json={"moves": [{"task_id": task_id, "base_version": 0, "folder_id": None, "course_id": foreign_course}]},
    )

    assert response.status_code == 404
    assert listed(client, task_id)["course_id"] is None


def test_moving_another_users_paper_is_not_found(papers, other_learner):
    _, task_id = papers
    other = other_learner.client()
    course_id = new_course(other)

    moved = other.post(
        "/api/paper_reader/papers/move",
        json={"moves": [{"task_id": task_id, "base_version": 0, "folder_id": None, "course_id": course_id}]},
    )
    assert moved.status_code == 200, moved.text
    assert moved.json()["results"][0]["error"] == "not_found"
    invalid_target = other.post(
        "/api/paper_reader/papers/move",
        json={"moves": [{"task_id": task_id, "base_version": 0, "folder_id": None, "course_id": "not-a-uuid"}]},
    )
    assert invalid_target.status_code == 404


def test_moving_an_unknown_paper_is_not_found(learner):
    client = learner.client()
    course_id = new_course(client)

    response = client.post(
        "/api/paper_reader/papers/move",
        json={"moves": [{"task_id": "no-such-paper", "base_version": 0, "folder_id": None, "course_id": course_id}]},
    )

    assert response.status_code == 200, response.text
    assert response.json()["results"][0]["error"] == "not_found"


def test_a_note_cannot_move_through_paper_move(learner):
    learner.put_note("legacy-paper", "# Legacy\n\nBody.")
    client = learner.client()
    course_id = new_course(client)

    response = client.post(
        "/api/paper_reader/papers/move",
        json={"moves": [{"task_id": "legacy-paper", "base_version": 0, "folder_id": None, "course_id": course_id}]},
    )

    assert response.status_code == 200, response.text
    assert response.json()["results"][0]["error"] == "not_found"
    assert all(item["task_id"] != "legacy-paper" for item in client.get("/api/paper_reader/list").json())


def test_a_trashed_note_is_not_found_on_paper_routes(learner):
    learner.put_note("legacy-paper", "# Legacy\n\nBody.")
    client = learner.client()
    assert client.delete("/api/html_notes/task/legacy-paper").status_code == 200

    requests = (
        ("GET", f"{PREFIX}/legacy-paper/markdown/note.md", None),
        ("GET", f"{PREFIX}/legacy-paper/file/note.md", None),
        ("GET", f"{PREFIX}/legacy-paper/pdf-manifest", None),
        ("GET", f"{PREFIX}/legacy-paper/mineru-layout", None),
        ("GET", f"{PREFIX}/legacy-paper/lens-workspace", None),
        (
            "PUT",
            f"{PREFIX}/legacy-paper/lens-workspace",
            {
                "base_version": 0,
                "paper_created_at": "",
                "workspace": {"notes": {}, "annotations": [], "board": [], "handoff": {"tags": [], "remarks": ""}},
            },
        ),
        ("PATCH", f"{PREFIX}/legacy-paper/title", {"new_title": "Renamed"}),
        ("DELETE", f"{PREFIX}/legacy-paper", None),
        ("GET", f"{PREFIX}/legacy-paper/translations?file_name=note.md", None),
        (
            "POST",
            f"{PREFIX}/legacy-paper/translations/generate",
            {"file_name": "note.md", "model": "gpt-5", "blocks": [{"id": "b1", "text": "Body."}]},
        ),
        ("POST", "/api/paper_reader/export/html", {"task_id": "legacy-paper", "html": "<p>Body.</p>"}),
        ("POST", "/api/paper_reader/export/pdf", {"task_id": "legacy-paper", "html": "<p>Body.</p>"}),
    )
    statuses = [
        client.request(method, path, json=body).status_code for method, path, body in requests
    ]

    assert statuses == [404] * len(requests)


def test_a_trashed_notes_tasks_are_not_found_on_the_task_routes(learner):
    import uuid

    from sqlmodel import Session

    from app.core.db import engine
    from app.core.db_models import TaskJob

    learner.put_note("legacy-paper", "# Legacy\n\nBody.")
    job_id = str(uuid.uuid4())
    with Session(engine) as session:
        session.add(
            TaskJob(
                id=job_id,
                clerk_user_id=learner.clerk_user_id,
                type="note_generation",
                status="completed",
                short_id="legacy-paper",
                original_filename="paper.pdf",
                result={"note": "done"},
            )
        )
        session.commit()
    client = learner.client()
    assert client.delete("/api/html_notes/task/legacy-paper").status_code == 200

    assert client.get(f"/api/file_parser/task/{job_id}").status_code == 404
    listed = client.get("/api/file_parser/tasks")
    assert listed.status_code == 200
    assert all(task["task_id"] != job_id for task in listed.json()["tasks"])
    assert client.post(f"/api/file_parser/task/{job_id}/cancel").status_code == 404
    assert client.post(f"/api/file_parser/task/{job_id}/retry", data={"model": "gpt-4o-mini"}).status_code == 404
    assert (
        client.post(
            f"/api/file_parser/task/{job_id}/retry-images",
            json={"image_keys": ["page-1"], "model": "gpt-4o-mini"},
        ).status_code
        == 404
    )

    # Trashing cancels unfinished tasks; a task that starts while the note is in the trash (a
    # concurrent creation) is still hidden from the active list until the note is restored.
    active_job_id = str(uuid.uuid4())
    with Session(engine) as session:
        session.add(
            TaskJob(
                id=active_job_id,
                clerk_user_id=learner.clerk_user_id,
                type="note_generation",
                status="processing",
                short_id="legacy-paper",
                original_filename="paper.pdf",
            )
        )
        session.commit()
    active = client.get("/api/file_parser/tasks/active")
    assert active.status_code == 200
    assert all(task["task_id"] != active_job_id for task in active.json()["tasks"])

    assert client.post("/api/html_notes/trash/note/legacy-paper/restore").status_code == 200
    assert client.get(f"/api/file_parser/task/{job_id}").status_code == 200
    restored_tasks = client.get("/api/file_parser/tasks").json()["tasks"]
    assert any(task["task_id"] == job_id for task in restored_tasks)
    restored_active = client.get("/api/file_parser/tasks/active").json()["tasks"]
    assert any(task["task_id"] == active_job_id for task in restored_active)


def test_deleting_the_course_leaves_its_papers_uncategorized(papers):
    client, task_id = papers
    course_id = new_course(client)
    assert (
        client.post(
            "/api/paper_reader/papers/move",
            json={"moves": [{"task_id": task_id, "base_version": 0, "folder_id": None, "course_id": course_id}]},
        ).status_code
        == 200
    )

    assert client.delete(f"/api/html_notes/courses/{course_id}").status_code == 200

    assert listed(client, task_id)["course_id"] is None
