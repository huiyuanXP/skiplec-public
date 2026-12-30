"""Re-uploading a paper restores its trashed slot, avoids notes' ids and fails 503 on storage reads."""

from __future__ import annotations

import json
from io import BytesIO
from pathlib import Path

import pytest
from fastapi.testclient import TestClient
from sqlmodel import Session, select

from app.auth.service import create_access_token
from app.core.config import settings
from app.core.db import engine
from app.core.db_models import TaskJob
from app.document_parsing.task_service import TaskStatus, TaskType, task_manager
from app.main import app
from app.notes.course_store import SqlCourseStore
from app.notes.trash_store import _transaction, get_trash_store
from app.paper_reader import parse_job, parse_tasks
from app.paper_reader.mineru_client import MinerUParseResult
from app.paper_reader.storage_service import build_document_id, safe_display_name
from app.shared.path_helper import UniversalFileHandler
from app.shared.s3_service import S3Service
from app.shared.storage_utils import use_object_storage
from app.shared.user_paths import resolve_user_task_folder

PDF_DATA = b"%PDF-1.4 fake"
NOTE_TEXT = "original note bytes\n"


def _payload(text: str = "Uploaded paper paragraph.") -> dict:
    return {
        "pdf_info": [
            {
                "page_idx": 0,
                "page_size": [612, 792],
                "para_blocks": [
                    {
                        "index": 1,
                        "type": "text",
                        "bbox": [72, 96, 320, 128],
                        "content": text,
                    }
                ],
            }
        ]
    }


def _json_bytes(text: str = "Uploaded paper paragraph.") -> bytes:
    return json.dumps(_payload(text)).encode("utf-8")


def _upload_pdf(client, name: str = "Identity Paper", pdf_data: bytes = PDF_DATA):
    stem = name.lower().replace(" ", "-")
    return client.post(
        "/api/paper_reader/upload",
        data={"display_name": name},
        files={"pdf_file": (f"{stem}.pdf", BytesIO(pdf_data), "application/pdf")},
    )


def _upload_pair(
    client,
    name: str = "Identity Paper",
    *,
    pdf_name: str | None = None,
    json_name: str | None = None,
    text: str = "Uploaded paper paragraph.",
):
    stem = name.lower().replace(" ", "-")
    return client.post(
        "/api/paper_reader/upload",
        data={"display_name": name},
        files={
            "pdf_file": (pdf_name or f"{stem}.pdf", BytesIO(PDF_DATA), "application/pdf"),
            "json_file": (json_name or f"{stem}.json", BytesIO(_json_bytes(text)), "application/json"),
        },
    )


def _pair_base_id(name: str = "Occupied Paper", text: str = "Uploaded paper paragraph.") -> str:
    stem = name.lower().replace(" ", "-")
    return build_document_id(
        safe_display_name(name),
        f"{stem}.pdf",
        f"{stem}.json",
        PDF_DATA,
        _json_bytes(text),
    )


def _workspace() -> dict:
    return {
        "notes": {"p1-b1": "keep this note"},
        "annotations": [
            {
                "id": "a1",
                "anchor": {
                    "start": {"blockId": "p1-b1", "part": "source", "offset": 0, "text": "Uploaded"},
                    "end": {"blockId": "p1-b1", "part": "source", "offset": 8, "text": "Uploaded"},
                },
                "blockIds": ["p1-b1"],
                "selectedText": "Uploaded",
                "selectedHtml": "<p>Uploaded</p>",
                "noteText": "keep this annotation",
                "color": "yellow",
                "createdAt": 1_700_000_000_000,
            }
        ],
        "board": [],
        "handoff": {"tags": [], "remarks": ""},
    }


def _save_workspace(client, document_id: str) -> None:
    created_at = client.get(f"/api/paper_reader/task/{document_id}/lens-workspace").json()["paper_created_at"]
    response = client.put(
        f"/api/paper_reader/task/{document_id}/lens-workspace",
        json={"base_version": 0, "paper_created_at": created_at, "workspace": _workspace()},
    )
    assert response.status_code == 200, response.text


def _set_title_and_course(client, learner, document_id: str) -> str:
    renamed = client.patch(
        f"/api/paper_reader/task/{document_id}/title",
        json={"new_title": "Renamed Paper"},
    )
    assert renamed.status_code == 200, renamed.text
    course_id = SqlCourseStore().create_course(learner.clerk_user_id, "Identity Course").id
    moved = client.post(
        "/api/paper_reader/papers/move",
        json={"moves": [{"task_id": document_id, "base_version": 0, "folder_id": None, "course_id": course_id}]},
    )
    assert moved.status_code == 200, moved.text
    assert moved.json()["results"][0]["ok"] is True
    return course_id


def _expire_paper_trash(clerk_user_id: str, document_id: str) -> None:
    with _transaction() as transaction:
        transaction.execute(
            "UPDATE artifact_trash SET deleted_at = CURRENT_TIMESTAMP - INTERVAL '8 days' "
            "WHERE clerk_user_id = :clerk_user_id AND kind = 'paper' AND item_id = :document_id",
            {"clerk_user_id": clerk_user_id, "document_id": document_id},
        )


def _task_rows(learner, document_id: str | None = None) -> list[TaskJob]:
    with Session(engine) as session:
        statement = select(TaskJob).where(TaskJob.clerk_user_id == learner.clerk_user_id)
        if document_id is not None:
            statement = statement.where(TaskJob.short_id == document_id)
        return list(session.exec(statement).all())


def _client(learner, *, raise_server_exceptions: bool = True) -> TestClient:
    client = TestClient(app, raise_server_exceptions=raise_server_exceptions)
    token = create_access_token(clerk_user_id=learner.clerk_user_id, username=learner.username)
    client.cookies.set(settings.AUTH_COOKIE_NAME, token)
    return client


@pytest.fixture(autouse=True)
def dispatched(monkeypatch) -> list[str]:
    sent: list[str] = []
    monkeypatch.setattr(parse_tasks, "dispatch_paper_parse_task", lambda *, task_id: sent.append(task_id))
    return sent


class _FakeClient:
    calls: list[str] = []

    def __init__(self, clerk_user_id: str, *, username: str | None = None) -> None:
        self.clerk_user_id = clerk_user_id
        self.username = username

    def parse_pdf(self, pdf_data: bytes, pdf_file_name: str, *, data_id: str | None = None, **kwargs):
        self.__class__.calls.append(str(data_id))
        return MinerUParseResult(
            layout_json=json.dumps(_payload()).encode("utf-8"),
            markdown="# Parsed\n\nBody",
            layout_file_name="layout.json",
            markdown_file_name="full.md",
            pages=1,
        )


@pytest.fixture
def fake_client(monkeypatch):
    _FakeClient.calls = []
    monkeypatch.setattr(parse_job, "MinerUClient", _FakeClient)
    return _FakeClient


def test_reupload_trashed_completed_pdf_only_restores_the_same_paper(learner, dispatched, fake_client):
    client = learner.client()
    first = _upload_pdf(client, "Restored Paper")
    assert first.status_code == 200, first.text
    data = first.json()
    document_id = data["document_id"]
    task_id = data["task_id"]

    parse_job.run_paper_parse(task_id)
    assert task_manager.get_task(task_id).status is TaskStatus.COMPLETED
    assert dispatched == [task_id]
    _save_workspace(client, document_id)
    course_id = _set_title_and_course(client, learner, document_id)
    assert client.delete(f"/api/paper_reader/task/{document_id}").status_code == 200
    assert any(
        entry["kind"] == "paper" and entry["id"] == document_id
        for entry in client.get("/api/html_notes/trash/").json()
    )
    fake_client.calls.clear()

    second = _upload_pdf(client, "Restored Paper")
    assert second.status_code == 200, second.text
    restored = second.json()
    assert restored["document_id"] == document_id
    assert restored["status"] == "completed"
    assert restored["parse_status"] == "completed"
    assert restored["display_name"] == "Renamed Paper"
    assert restored["course_id"] == course_id
    assert dispatched == [task_id]
    assert fake_client.calls == []
    assert not any(
        entry["kind"] == "paper" and entry["id"] == document_id
        for entry in client.get("/api/html_notes/trash/").json()
    )
    workspace = client.get(f"/api/paper_reader/task/{document_id}/lens-workspace").json()
    assert workspace["version"] == 1
    assert workspace["workspace"]["notes"] == {"p1-b1": "keep this note"}
    assert [entry["id"] for entry in workspace["workspace"]["annotations"]] == ["a1"]


def test_reupload_trashed_completed_pdf_and_json_restores_the_same_paper(learner, dispatched):
    client = learner.client()
    first = _upload_pair(client, "Restored Pair")
    assert first.status_code == 200, first.text
    document_id = first.json()["document_id"]
    _save_workspace(client, document_id)
    course_id = _set_title_and_course(client, learner, document_id)
    assert client.delete(f"/api/paper_reader/task/{document_id}").status_code == 200

    second = _upload_pair(client, "Restored Pair")
    assert second.status_code == 200, second.text
    restored = second.json()
    assert restored["document_id"] == document_id
    assert restored["status"] == "completed"
    assert restored["display_name"] == "Renamed Paper"
    assert restored["course_id"] == course_id
    assert dispatched == []
    assert not any(
        entry["kind"] == "paper" and entry["id"] == document_id
        for entry in client.get("/api/html_notes/trash/").json()
    )
    workspace = client.get(f"/api/paper_reader/task/{document_id}/lens-workspace").json()
    assert workspace["version"] == 1
    assert workspace["workspace"]["notes"] == {"p1-b1": "keep this note"}
    assert [entry["id"] for entry in workspace["workspace"]["annotations"]] == ["a1"]


def test_reupload_after_trashing_a_parsing_paper_queues_one_new_parse(learner, dispatched):
    client = learner.client()
    first = _upload_pdf(client, "Parsing Trash Paper")
    assert first.status_code == 200, first.text
    data = first.json()
    document_id = data["document_id"]
    old_task_id = data["task_id"]
    assert dispatched == [old_task_id]
    assert client.delete(f"/api/paper_reader/task/{document_id}").status_code == 200
    assert task_manager.get_task(old_task_id).status is TaskStatus.CANCELLED

    second = _upload_pdf(client, "Parsing Trash Paper")
    assert second.status_code == 200, second.text
    restored = second.json()
    assert restored["document_id"] == document_id
    new_task_id = restored["task_id"]
    assert new_task_id != old_task_id
    assert restored["status"] == "pending"
    assert restored["parse_status"] == "parsing"
    assert dispatched == [old_task_id, new_task_id]
    jobs = _task_rows(learner, document_id)
    assert len([job for job in jobs if job.type == TaskType.PAPER_PARSE.value]) == 2


def test_reupload_after_the_trash_entry_expires_creates_a_clean_paper(learner, dispatched):
    client = learner.client()
    first = _upload_pair(client, "Expired Paper")
    assert first.status_code == 200, first.text
    document_id = first.json()["document_id"]
    _save_workspace(client, document_id)
    _set_title_and_course(client, learner, document_id)
    assert client.delete(f"/api/paper_reader/task/{document_id}").status_code == 200
    _expire_paper_trash(learner.clerk_user_id, document_id)
    assert get_trash_store().is_trashed(learner.clerk_user_id, "paper", document_id)

    second = _upload_pair(client, "Expired Paper")
    assert second.status_code == 200, second.text
    fresh = second.json()
    assert fresh["document_id"] == document_id
    assert fresh["display_name"] == "Expired Paper"
    assert fresh["course_id"] is None
    assert fresh["status"] == "completed"
    assert dispatched == []
    assert not get_trash_store().is_trashed(learner.clerk_user_id, "paper", document_id)
    workspace = client.get(f"/api/paper_reader/task/{document_id}/lens-workspace").json()
    assert workspace["version"] == 0
    assert workspace["workspace"]["notes"] == {}
    assert workspace["workspace"]["annotations"] == []


def test_reupload_returns_503_and_keeps_the_marker_when_purge_fails(learner, dispatched, monkeypatch):
    from app.paper_reader import trash_service

    client = learner.client()
    first = _upload_pdf(client, "Purge Failure Paper")
    assert first.status_code == 200, first.text
    document_id = first.json()["document_id"]
    assert client.delete(f"/api/paper_reader/task/{document_id}").status_code == 200
    _expire_paper_trash(learner.clerk_user_id, document_id)
    dispatched_before = list(dispatched)

    def fail_purge(workspaces):
        raise RuntimeError("artifact store unavailable")

    monkeypatch.setattr(trash_service, "delete_artifact_workspaces", fail_purge)
    second = _upload_pdf(client, "Purge Failure Paper")
    assert second.status_code == 503
    assert get_trash_store().is_trashed(learner.clerk_user_id, "paper", document_id)
    assert dispatched == dispatched_before


def test_a_note_occupied_base_id_moves_the_paper_to_the_next_suffix(learner, dispatched):
    client = learner.client()
    name = "Occupied Paper"
    base_id = _pair_base_id(name)
    note_path = Path(resolve_user_task_folder(learner.username, base_id)) / "note.md"
    s3_key = f"users/{learner.username}/tasks/{base_id}/note.md"
    assert UniversalFileHandler.write_file(str(note_path), NOTE_TEXT, require_s3_sync=True)
    note_snapshot = note_path.read_bytes()
    s3_snapshot = S3Service().get_object_bytes(s3_key, strict=True) if use_object_storage() else None

    expected_id = f"{base_id}-2"
    first = _upload_pair(client, name)
    assert first.status_code == 200, first.text
    assert first.json()["document_id"] == expected_id
    assert note_path.read_bytes() == note_snapshot
    if s3_snapshot is not None:
        assert S3Service().get_object_bytes(s3_key, strict=True) == s3_snapshot

    second = _upload_pair(client, name)
    assert second.status_code == 200, second.text
    assert second.json()["document_id"] == expected_id
    assert note_path.read_bytes() == note_snapshot
    if s3_snapshot is not None:
        assert S3Service().get_object_bytes(s3_key, strict=True) == s3_snapshot
    listed = client.get("/api/paper_reader/list").json()
    assert [item["task_id"] for item in listed if item["task_id"] == expected_id] == [expected_id]


def test_trashed_suffix_paper_is_restored_when_the_base_id_is_free(learner, dispatched):
    client = learner.client()
    name = "Trashed Suffix Paper"
    base_id = _pair_base_id(name)
    note_path = Path(resolve_user_task_folder(learner.username, base_id)) / "note.md"
    assert UniversalFileHandler.write_file(str(note_path), NOTE_TEXT, require_s3_sync=True)

    first = _upload_pair(client, name)
    assert first.status_code == 200, first.text
    document_id = first.json()["document_id"]
    assert document_id == f"{base_id}-2"
    _save_workspace(client, document_id)
    assert client.delete(f"/api/paper_reader/task/{document_id}").status_code == 200
    assert UniversalFileHandler.remove(str(note_path), strict=True)

    second = _upload_pair(client, name)
    assert second.status_code == 200, second.text
    restored = second.json()
    assert restored["document_id"] == document_id
    assert restored["status"] == "completed"
    assert not get_trash_store().is_trashed(learner.clerk_user_id, "paper", document_id)
    listed = client.get("/api/paper_reader/list").json()
    assert [item["task_id"] for item in listed if item["task_id"].startswith(base_id)] == [document_id]
    workspace = client.get(f"/api/paper_reader/task/{document_id}/lens-workspace").json()
    assert workspace["workspace"]["notes"] == {"p1-b1": "keep this note"}


def test_slides_and_presigned_uploads_reject_a_paper_task_folder(
    learner, dispatched, configured_platform_provider
):
    client = learner.client()
    first = _upload_pair(client, "Protected Paper")
    assert first.status_code == 200, first.text
    document_id = first.json()["document_id"]
    rows_before = len(_task_rows(learner))

    slides = client.post(
        "/api/file_parser/slides",
        files=[("files", ("slides.pdf", BytesIO(PDF_DATA), "application/pdf"))],
        data={"model": "gpt-4o-mini", "task_folder": document_id},
    )
    assert slides.status_code == 404
    assert slides.json()["detail"] == "Note not found"

    presign = client.post(
        "/api/file_parser/upload/presign",
        json={
            "filename": "lecture.mp4",
            "task_folder": document_id,
            "file_size": 1000,
            "content_type": "video/mp4",
        },
    )
    assert presign.status_code == 404
    assert presign.json()["detail"] == "Note not found"

    replacement = client.post(
        "/api/file_parser/upload/presign/material-replacement",
        json={
            "filename": "new.pdf",
            "task_folder": document_id,
            "material_id": "a" * 24,
            "file_size": 1000,
            "content_type": "application/pdf",
        },
    )
    assert replacement.status_code == 404
    assert replacement.json()["detail"] == "Note not found"
    assert len(_task_rows(learner)) == rows_before
    assert dispatched == []


def test_object_read_failure_answers_503_before_both_uploads(learner, dispatched, monkeypatch):
    real_get = S3Service.get_object_bytes
    user_prefix = f"users/{learner.username}/"

    def fail_strict_read(self, key: str, bucket_name: str | None = None, *, strict: bool = False):
        if strict and str(key).startswith(user_prefix):
            raise OSError("object storage read failed")
        return real_get(self, key, bucket_name=bucket_name, strict=strict)

    monkeypatch.setattr(S3Service, "get_object_bytes", fail_strict_read)
    client = _client(learner, raise_server_exceptions=False)

    pair = _upload_pair(client, "Read Outage Pair")
    pdf_only = _upload_pdf(client, "Read Outage PDF")

    assert pair.status_code == 503, pair.text
    assert pdf_only.status_code == 503, pdf_only.text
    assert dispatched == []
    assert _task_rows(learner) == []
    assert client.get("/api/paper_reader/list").json() == []
