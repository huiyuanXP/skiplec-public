"""PDF-only PaperReader upload, MinerU parse worker and retry."""

from __future__ import annotations

import json
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
from datetime import datetime, timedelta, timezone
from io import BytesIO
from pathlib import Path

import pytest
from sqlmodel import Session, select

from app.core.config import settings
from app.core.db import engine
from app.core.db_models import TaskJob
from app.document_parsing.task_service import TaskStatus, TaskStoreUnavailableError, TaskType, task_manager
from app.gateway.billing import CallAttribution
from app.kernel.artifacts import get_artifact_store, read_json_artifact, workspace_for_task_folder
from app.kernel.operations import OperationCaller, execute_operation
from app.paper_reader import parse_job, parse_tasks
from app.paper_reader.mineru_client import MinerUParseFailedError, MinerUParseResult
from app.paper_reader.parse_tasks import PaperParseConflictError, start_paper_parse_upload
from app.paper_reader.storage_service import (
    get_document_metadata,
    get_paper_reader_root_dir,
    read_document_pdf_bytes,
    update_document_metadata,
)


def _payload(pages: int = 1, text: str = "Parsed paragraph.") -> dict:
    return {
        "pdf_info": [
            {
                "page_idx": index,
                "page_size": [612, 792],
                "para_blocks": [
                    {
                        "index": 1,
                        "type": "text",
                        "bbox": [72, 96, 320, 128],
                        "content": f"{text} page {index + 1}",
                    }
                ],
            }
            for index in range(pages)
        ]
    }


@pytest.fixture(autouse=True)
def dispatched(monkeypatch) -> list[str]:
    sent: list[str] = []
    monkeypatch.setattr(parse_tasks, "dispatch_paper_parse_task", lambda *, task_id: sent.append(task_id))
    return sent


def _upload_pdf(client, name: str = "Parsed Paper", pdf_data: bytes = b"%PDF-1.4 fake"):
    return client.post(
        "/api/paper_reader/upload",
        data={"display_name": name},
        files={"pdf_file": (f"{name.lower().replace(' ', '-')}.pdf", BytesIO(pdf_data), "application/pdf")},
    )


def _task(task_id: str):
    task = task_manager.get_task(task_id)
    assert task is not None
    return task


class _FakeClient:
    calls: list[dict] = []
    result_payload: dict = _payload(3)

    def __init__(self, clerk_user_id: str, *, username: str | None = None) -> None:
        self.clerk_user_id = clerk_user_id
        self.username = username

    def parse_pdf(
        self, pdf_data: bytes, pdf_file_name: str, *, data_id: str | None = None, **kwargs
    ):
        self.__class__.calls.append(
            {
                "clerk_user_id": self.clerk_user_id,
                "username": self.username,
                "pdf_data": pdf_data,
                "pdf_file_name": pdf_file_name,
                "data_id": data_id,
                "attribution": kwargs["attribution"],
            }
        )
        on_uploaded = kwargs.get("on_uploaded")
        if on_uploaded is not None:
            on_uploaded()
        layout = self.__class__.result_payload
        return MinerUParseResult(
            layout_json=json.dumps(layout).encode("utf-8"),
            markdown="# Parsed\n\nBody",
            layout_file_name="layout.json",
            markdown_file_name="full.md",
            pages=len(layout["pdf_info"]),
        )


@pytest.fixture
def fake_client(monkeypatch):
    _FakeClient.calls = []
    _FakeClient.result_payload = _payload(3)
    monkeypatch.setattr(parse_job, "MinerUClient", _FakeClient)
    return _FakeClient


def test_paper_parse_timeouts_are_ordered(monkeypatch):
    parse_job.validate_paper_parse_timeout_order()
    assert (
        0
        < settings.MINERU_POLL_TIMEOUT_SECONDS
        < settings.ONEOFF_TASK_TIMEOUT_SECONDS
        < parse_job.STALE_PAPER_PARSE_TIMEOUT_SECONDS
    )

    monkeypatch.setattr(parse_job, "STALE_PAPER_PARSE_TIMEOUT_SECONDS", 500)
    with pytest.raises(RuntimeError, match="Paper parse timeouts must satisfy"):
        parse_job.validate_paper_parse_timeout_order()


def test_pdf_only_upload_saves_pdf_queues_parse_task_and_returns_pending(learner, dispatched):
    client = learner.client()
    response = _upload_pdf(client, "My Paper")

    assert response.status_code == 200, response.text
    data = response.json()
    assert data["status"] == "pending"
    assert data["parse_status"] == "parsing"
    assert data["display_name"] == "My Paper"
    assert data["task_id"] == data["parse_task_id"]
    assert data["document_id"] != data["task_id"]
    assert dispatched == [data["task_id"]]

    task = _task(data["task_id"])
    assert task.type is TaskType.PAPER_PARSE
    assert task.status is TaskStatus.PENDING
    assert task.current_step == "uploading"
    assert task.short_id == data["document_id"]
    assert task.result["workflow"]["document_id"] == data["document_id"]
    assert task.result["workflow"]["username"] == learner.username

    document_dir = get_paper_reader_root_dir(learner.username) + f"/{data['document_id']}"
    root = Path(document_dir)
    assert (root / "my-paper.pdf").read_bytes() == b"%PDF-1.4 fake"
    assert not (root / "note.md").exists()
    metadata = json.loads((root / "paper_reader_metadata.json").read_text(encoding="utf-8"))
    assert metadata["parse_status"] == "parsing"
    assert metadata["parse_task_id"] == data["task_id"]
    assert metadata["json_file_name"] == ""

    listed = client.get("/api/paper_reader/list").json()
    item = next(entry for entry in listed if entry["task_id"] == data["document_id"])
    assert item["parse_status"] == "parsing"
    assert item["parse_task_id"] == data["task_id"]


def test_blank_json_file_name_uses_the_pdf_only_parse_flow(learner, dispatched):
    client = learner.client()
    body = (
        b"--blank-json\r\n"
        b'Content-Disposition: form-data; name="display_name"\r\n\r\n'
        b"Blank JSON\r\n"
        b"--blank-json\r\n"
        b'Content-Disposition: form-data; name="pdf_file"; filename="blank-json.pdf"\r\n'
        b"Content-Type: application/pdf\r\n\r\n"
        b"%PDF-1.4 fake\r\n"
        b"--blank-json\r\n"
        b'Content-Disposition: form-data; name="json_file"; filename=""\r\n'
        b"Content-Type: application/json\r\n\r\n"
        b"{}\r\n"
        b"--blank-json--\r\n"
    )
    response = client.post(
        "/api/paper_reader/upload",
        content=body,
        headers={"Content-Type": "multipart/form-data; boundary=blank-json"},
    )

    assert response.status_code == 200, response.text
    data = response.json()
    assert data["status"] == "pending"
    assert data["parse_status"] == "parsing"
    assert dispatched == [data["task_id"]]


def test_upload_with_non_ascii_pdf_name_uses_mineru_safe_data_id(
    learner, dispatched, fake_client, monkeypatch
):
    import re

    client = learner.client()
    response = _upload_pdf(client, "注意力机制")
    assert response.status_code == 200, response.text
    upload = response.json()
    assert "注意力机制" in upload["document_id"]
    assert "注意力机制" in upload["pdf_file_name"]

    parse_job.run_paper_parse(upload["task_id"])

    assert len(fake_client.calls) == 1
    data_id = fake_client.calls[0]["data_id"]
    assert re.fullmatch(r"[A-Za-z0-9_.-]{1,128}", data_id)
    assert data_id == upload["task_id"]


def test_worker_parses_stores_artifacts_and_bills_per_page(learner, dispatched, fake_client, monkeypatch):
    client = learner.client()
    upload = _upload_pdf(client, "Parsed Paper").json()
    document_id = upload["document_id"]
    task_id = upload["task_id"]

    steps: list[tuple[TaskStatus, str | None]] = []
    original = task_manager.update_task_status

    def spy(tid, status, **kwargs):
        if tid == task_id:
            steps.append((status, kwargs.get("current_step")))
        return original(tid, status, **kwargs)

    monkeypatch.setattr(parse_job.task_manager, "update_task_status", spy)

    parse_job.run_paper_parse(task_id)

    task = _task(task_id)
    assert task.status is TaskStatus.COMPLETED
    assert task.progress == 100
    assert task.current_step == "completed"
    assert task.result["pages"] == 3
    assert steps == [
        (TaskStatus.PROCESSING, "uploading"),
        (TaskStatus.PROCESSING, "parsing"),
        (TaskStatus.PROCESSING, "saving"),
        (TaskStatus.COMPLETED, "completed"),
    ]
    assert fake_client.calls == [
        {
            "clerk_user_id": learner.clerk_user_id,
            "username": learner.username,
            "pdf_data": b"%PDF-1.4 fake",
            "pdf_file_name": "parsed-paper.pdf",
            "data_id": task_id,
            "attribution": CallAttribution("paper_parse", task_id=task_id),
        }
    ]

    root = Path(get_paper_reader_root_dir(learner.username)) / document_id
    metadata = json.loads((root / "paper_reader_metadata.json").read_text(encoding="utf-8"))
    assert metadata["parse_status"] == "completed"
    assert metadata["json_file_name"] == "parsed-paper.json"
    assert "parse_error" not in metadata
    assert "Parsed paragraph. page 1" in (root / "note.md").read_text(encoding="utf-8")
    assert (root / "parsed-paper.json").exists()
    assert (root / "pdf_manifest.json").exists()
    assert read_document_pdf_bytes(learner.username, document_id) == b"%PDF-1.4 fake"

    workspace = workspace_for_task_folder(str(root))
    assert get_artifact_store().head(workspace, "source.paper", "parsed-paper.pdf") is not None
    assert get_artifact_store().head(workspace, "source.paper_json", "parsed-paper.json") is not None
    layout, layout_payload = read_json_artifact(str(root), "paper.layout", "parsed-paper.json")
    assert layout.status == "accepted"
    assert layout_payload["pages"][0]["blocks"][0]["text"] == "Parsed paragraph. page 1"

    listed = client.get("/api/paper_reader/list").json()
    item = next(entry for entry in listed if entry["task_id"] == document_id)
    assert item["parse_status"] == "completed"
    assert item["json_file_name"] == "parsed-paper.json"
    assert client.get(f"/api/paper_reader/task/{document_id}/markdown/note.md").status_code == 200
    assert client.get(f"/api/paper_reader/task/{document_id}/mineru-layout").json()["pages"][0]["blocks"][0][
        "text"
    ] == "Parsed paragraph. page 1"

    assert client.delete(f"/api/paper_reader/task/{document_id}").status_code == 200
    assert client.delete(f"/api/html_notes/trash/paper/{document_id}").status_code == 200
    assert get_artifact_store().list_heads(workspace) == []


def test_paper_parse_retries_a_busy_layout_lock(
    learner, dispatched, fake_client, monkeypatch
):
    from app.paper_reader import storage_service
    from app.persistence import locking
    from app.persistence.locking import NamedLockTimeout

    client = learner.client()
    upload = _upload_pdf(client, "Lock Retry Paper").json()
    document_id = upload["document_id"]
    task_id = upload["task_id"]
    monkeypatch.setattr(locking, "WRITER_LOCK_RETRY_DELAY_SECONDS", 0)
    attempts = {"count": 0}
    real_lock = storage_service.folder_projection_lock

    @contextmanager
    def flaky_lock(kind, folder):
        attempts["count"] += 1
        if attempts["count"] == 1:
            raise NamedLockTimeout(f"artifact-projection:{kind}:test")
        with real_lock(kind, folder):
            yield

    monkeypatch.setattr(storage_service, "folder_projection_lock", flaky_lock)

    parse_job.run_paper_parse(task_id)

    task = _task(task_id)
    assert task.status is TaskStatus.COMPLETED
    assert attempts["count"] == 2
    metadata = json.loads(
        (Path(get_paper_reader_root_dir(learner.username), document_id, "paper_reader_metadata.json")).read_text(
            encoding="utf-8"
        )
    )
    assert metadata["parse_status"] == "completed"


def test_reupload_completed_pdf_returns_existing_item_without_new_task(
    learner, dispatched, fake_client, monkeypatch
):
    client = learner.client()
    upload = _upload_pdf(client, "Completed Reupload").json()
    document_id = upload["document_id"]
    task_id = upload["task_id"]

    parse_job.run_paper_parse(task_id)
    assert _task(task_id).status is TaskStatus.COMPLETED
    course = client.post("/api/html_notes/courses/", json={"name": "Kept Course"})
    assert course.status_code == 201, course.text
    course_id = course.json()["id"]
    update_document_metadata(
        learner.username,
        document_id,
        {"display_name": "Renamed Completed", "course_id": course_id},
    )
    monkeypatch.setattr(parse_tasks, "resolve_mineru_token", lambda username: "")
    fake_client.calls.clear()

    def fail_draft(**kwargs):
        raise AssertionError("completed reupload must not rewrite the draft")

    monkeypatch.setattr(parse_tasks, "create_paper_reader_draft", fail_draft)
    response = _upload_pdf(client, "Completed Reupload")

    assert response.status_code == 200, response.text
    data = response.json()
    assert data["status"] == "completed"
    assert data["parse_status"] == "completed"
    assert data["document_id"] == document_id
    assert data["parse_task_id"] == task_id
    assert data["display_name"] == "Renamed Completed"
    assert data["course_id"] == course_id
    assert dispatched == [task_id]
    assert fake_client.calls == []


def test_reupload_completed_pdf_without_local_cache_returns_existing_item(
    learner, dispatched, fake_client, monkeypatch
):
    import shutil

    client = learner.client()
    upload = _upload_pdf(client, "Cold Cache Completed").json()
    document_id = upload["document_id"]
    task_id = upload["task_id"]
    parse_job.run_paper_parse(task_id)
    assert _task(task_id).status is TaskStatus.COMPLETED

    document_dir = Path(get_paper_reader_root_dir(learner.username), document_id)
    shutil.rmtree(document_dir)
    fake_client.calls.clear()

    response = _upload_pdf(client, "Cold Cache Completed")

    assert response.status_code == 200, response.text
    data = response.json()
    assert data["status"] == "completed"
    assert data["parse_status"] == "completed"
    assert data["document_id"] == document_id
    assert data["parse_task_id"] == task_id
    assert dispatched == [task_id]
    assert fake_client.calls == []
    assert client.get(f"/api/paper_reader/task/{document_id}/markdown/note.md").status_code == 200


def test_reupload_failed_pdf_reuses_existing_draft_and_metadata(learner, dispatched, monkeypatch):
    client = learner.client()
    upload = _upload_pdf(client, "Failed Reupload").json()
    document_id = upload["document_id"]
    old_task_id = upload["task_id"]

    class FailingClient:
        def __init__(self, clerk_user_id: str, *, username: str | None = None) -> None:
            pass

        def parse_pdf(self, *args, **kwargs):
            raise MinerUParseFailedError("encrypted PDF")

    monkeypatch.setattr(parse_job, "MinerUClient", FailingClient)
    parse_job.run_paper_parse(old_task_id)
    assert _task(old_task_id).status is TaskStatus.FAILED
    course = client.post("/api/html_notes/courses/", json={"name": "Kept Course"})
    assert course.status_code == 201, course.text
    course_id = course.json()["id"]
    update_document_metadata(
        learner.username,
        document_id,
        {"display_name": "Renamed Failed", "course_id": course_id},
    )
    draft_calls: list[dict] = []
    real_create = parse_tasks.create_paper_reader_draft

    def track_draft(**kwargs):
        draft_calls.append(kwargs)
        return real_create(**kwargs)

    monkeypatch.setattr(parse_tasks, "create_paper_reader_draft", track_draft)

    response = _upload_pdf(client, "Failed Reupload")

    assert response.status_code == 200, response.text
    data = response.json()
    assert data["status"] == "pending"
    assert data["parse_status"] == "parsing"
    assert data["document_id"] == document_id
    new_task_id = data["task_id"]
    assert new_task_id != old_task_id
    assert data["parse_task_id"] == new_task_id
    assert data["display_name"] == "Renamed Failed"
    assert data["course_id"] == course_id
    assert draft_calls == []
    assert _task(old_task_id).status is TaskStatus.FAILED
    assert _task(new_task_id).status is TaskStatus.PENDING
    assert dispatched == [old_task_id, new_task_id]
    metadata = get_document_metadata(learner.username, document_id)
    assert metadata["display_name"] == "Renamed Failed"
    assert metadata["course_id"] == course_id
    assert metadata["parse_task_id"] == new_task_id
    assert "parse_error" not in metadata


def test_worker_failure_records_reason_and_retry_requeues_same_paper(learner, dispatched, monkeypatch):
    client = learner.client()
    upload = _upload_pdf(client, "Failing Paper").json()
    document_id = upload["document_id"]
    failed_task_id = upload["task_id"]

    class FailingClient:
        def __init__(self, clerk_user_id: str, *, username: str | None = None) -> None:
            pass

        def parse_pdf(self, *args, **kwargs):
            raise MinerUParseFailedError("MinerU parsing failed: encrypted PDF")

    monkeypatch.setattr(parse_job, "MinerUClient", FailingClient)
    parse_job.run_paper_parse(failed_task_id)

    failed = _task(failed_task_id)
    assert failed.status is TaskStatus.FAILED
    assert "encrypted PDF" in (failed.error_message or "")
    listed = client.get("/api/paper_reader/list").json()
    item = next(entry for entry in listed if entry["task_id"] == document_id)
    assert item["parse_status"] == "failed"
    assert "encrypted PDF" in (item["parse_error"] or "")

    retry = client.post(f"/api/paper_reader/task/{document_id}/parse/retry")
    assert retry.status_code == 200, retry.text
    retry_data = retry.json()
    assert retry_data["status"] == "pending"
    assert retry_data["task_id"] != failed_task_id
    assert dispatched[-1] == retry_data["task_id"]
    new_task = _task(retry_data["task_id"])
    assert new_task.type is TaskType.PAPER_PARSE
    assert new_task.status is TaskStatus.PENDING
    assert new_task.result["workflow"]["document_id"] == document_id

    listed_after = client.get("/api/paper_reader/list").json()
    item_after = next(entry for entry in listed_after if entry["task_id"] == document_id)
    assert item_after["parse_status"] == "parsing"
    assert item_after["parse_task_id"] == retry_data["task_id"]
    assert item_after["parse_error"] is None

    duplicate = client.post(f"/api/paper_reader/task/{document_id}/parse/retry")
    assert duplicate.status_code == 409


def test_retry_accepts_the_failed_parse_task_id_for_the_owner(learner, dispatched, monkeypatch):
    client = learner.client()
    upload = _upload_pdf(client, "Task Id Retry").json()
    failed_task_id = upload["task_id"]
    task_manager.update_task_status(failed_task_id, TaskStatus.FAILED, error_message="boom")

    response = client.post(f"/api/paper_reader/task/{failed_task_id}/parse/retry")
    # Metadata still says parsing and no task is active, so the retry maps the task id to its paper.
    assert response.status_code == 200, response.text
    assert response.json()["task_id"] != failed_task_id
    assert response.json()["task_id"] in dispatched


def test_duplicate_pdf_submit_while_parsing_returns_409(learner, dispatched):
    client = learner.client()
    first = _upload_pdf(client, "Duplicate Paper")
    assert first.status_code == 200
    second = _upload_pdf(client, "Duplicate Paper")
    assert second.status_code == 409
    assert len(dispatched) == 1
    listed = client.get("/api/paper_reader/list").json()
    assert len([item for item in listed if item["display_name"] == "Duplicate Paper"]) == 1


def test_other_learners_paper_and_parse_task_return_404(learner, other_learner, dispatched):
    client = learner.client()
    upload = _upload_pdf(client, "Private Paper").json()
    other = other_learner.client()

    assert other.post(f"/api/paper_reader/task/{upload['document_id']}/parse/retry").status_code == 404
    assert other.post(f"/api/paper_reader/task/{upload['task_id']}/parse/retry").status_code == 404
    assert other.get(f"/api/file_parser/task/{upload['task_id']}").status_code == 404
    assert all(item["display_name"] != "Private Paper" for item in other.get("/api/paper_reader/list").json())


def test_unconfigured_mineru_returns_503_without_files_or_task(learner, dispatched, monkeypatch):
    monkeypatch.setattr(parse_tasks, "resolve_mineru_token", lambda username: "")
    client = learner.client()
    response = _upload_pdf(client, "Unconfigured Paper")

    assert response.status_code == 503
    assert response.json()["detail"] == "MinerU 未配置"
    assert dispatched == []
    assert client.get("/api/paper_reader/list").json() == []
    assert all(task.type is not TaskType.PAPER_PARSE for task in task_manager.get_active_tasks(learner.clerk_user_id).values())


def test_non_pdf_and_oversized_pdf_are_rejected(learner, dispatched, monkeypatch):
    from app.paper_reader import upload_routes

    client = learner.client()
    non_pdf = client.post(
        "/api/paper_reader/upload",
        files={"pdf_file": ("paper.txt", BytesIO(b"hello"), "text/plain")},
    )
    assert non_pdf.status_code == 422

    plain_text_pdf = client.post(
        "/api/paper_reader/upload",
        files={"pdf_file": ("not-a-pdf.pdf", BytesIO(b"plain text, not a PDF"), "application/pdf")},
    )
    assert plain_text_pdf.status_code == 422
    assert plain_text_pdf.json()["detail"] == "Invalid PDF file"

    plain_text_pair = client.post(
        "/api/paper_reader/upload",
        files={
            "pdf_file": ("not-a-pdf.pdf", BytesIO(b"plain text, not a PDF"), "application/pdf"),
            "json_file": ("not-a-pdf.json", BytesIO(b"{}"), "application/json"),
        },
    )
    assert plain_text_pair.status_code == 422

    monkeypatch.setattr(upload_routes, "MAX_PAPER_PDF_BYTES", 4)
    too_big = _upload_pdf(client, "Big Paper", pdf_data=b"%PDF-1.4 too big")
    assert too_big.status_code == 413
    assert dispatched == []
    assert client.get("/api/paper_reader/list").json() == []


def test_upload_dispatch_failure_marks_task_failed_and_returns_503(learner, monkeypatch):
    def boom(*, task_id):
        raise RuntimeError("queue down")

    monkeypatch.setattr(parse_tasks, "dispatch_paper_parse_task", boom)
    client = learner.client()
    response = _upload_pdf(client, "Dispatch Failure")

    assert response.status_code == 503
    assert response.json()["detail"] == "Failed to start paper parsing"
    listed = client.get("/api/paper_reader/list").json()
    assert len(listed) == 1
    assert listed[0]["parse_status"] == "failed"
    assert listed[0]["parse_error"] == "Failed to start paper parsing"


def test_retry_on_completed_paper_returns_409(learner, dispatched, monkeypatch):
    client = learner.client()
    upload = _upload_pdf(client, "Complete Paper").json()
    parse_tasks.update_paper_parse_state(learner.username, upload["document_id"], status="completed")
    response = client.post(f"/api/paper_reader/task/{upload['document_id']}/parse/retry")
    assert response.status_code == 409

def test_worker_redelivery_after_save_skips_mineru(learner, dispatched, fake_client, monkeypatch):
    client = learner.client()
    upload = _upload_pdf(client, "Redelivered Paper").json()
    document_id = upload["document_id"]
    task_id = upload["task_id"]
    update_document_metadata(
        learner.username,
        document_id,
        {"parse_status": "completed", "parse_task_id": task_id, "parse_pages": 3},
    )

    parse_job.run_paper_parse(task_id)

    assert _task(task_id).status is TaskStatus.COMPLETED
    assert _task(task_id).result["pages"] == 3
    assert fake_client.calls == []


def test_timed_out_task_does_not_call_mineru(learner, dispatched, fake_client, monkeypatch):
    client = learner.client()
    upload = _upload_pdf(client, "Timed Out Paper").json()
    document_id = upload["document_id"]
    task_id = upload["task_id"]
    task_manager.update_task_status(task_id, TaskStatus.TIMED_OUT, error_message="timeout")
    update_document_metadata(
        learner.username,
        document_id,
        {"parse_status": "completed", "parse_task_id": task_id, "parse_pages": 3},
    )

    parse_job.run_paper_parse(task_id)

    assert _task(task_id).status is TaskStatus.TIMED_OUT
    assert fake_client.calls == []


def test_trashing_paper_during_parse_is_not_recreated_by_worker(learner, dispatched, monkeypatch):
    from app.paper_reader.trash_service import trash_paper

    client = learner.client()
    upload = _upload_pdf(client, "Deleted Paper").json()
    document_id = upload["document_id"]
    task_id = upload["task_id"]
    document_dir = Path(get_paper_reader_root_dir(learner.username), document_id)

    class DeletingClient:
        def __init__(self, clerk_user_id: str, *, username: str | None = None) -> None:
            pass

        def parse_pdf(self, *args, **kwargs):
            assert trash_paper(learner.username, learner.clerk_user_id, document_id)
            layout = _payload(1)
            return MinerUParseResult(
                layout_json=json.dumps(layout).encode("utf-8"),
                markdown="# Parsed",
                layout_file_name="layout.json",
                markdown_file_name="full.md",
                pages=1,
            )

    monkeypatch.setattr(parse_job, "MinerUClient", DeletingClient)

    parse_job.run_paper_parse(task_id)

    assert _task(task_id).status is TaskStatus.CANCELLED
    assert (document_dir / "paper_reader_metadata.json").is_file()
    assert client.get("/api/paper_reader/list").json() == []


def test_trashing_paper_cancels_active_parse_and_purge_allows_reupload(learner, dispatched):
    client = learner.client()
    first = _upload_pdf(client, "Reupload Paper")
    assert first.status_code == 200
    first_data = first.json()
    document_id = first_data["document_id"]

    deleted = client.delete(f"/api/paper_reader/task/{document_id}")
    assert deleted.status_code == 200
    assert deleted.json()["restorable"] is True
    assert _task(first_data["task_id"]).status is TaskStatus.CANCELLED
    assert client.get("/api/paper_reader/list").json() == []

    purged = client.delete(f"/api/html_notes/trash/paper/{document_id}")
    assert purged.status_code == 200, purged.text
    assert task_manager.get_task(first_data["task_id"]) is None

    second = _upload_pdf(client, "Reupload Paper")
    assert second.status_code == 200, second.text
    second_data = second.json()
    assert second_data["document_id"] == document_id
    assert second_data["task_id"] != first_data["task_id"]
    assert len(dispatched) == 2

    parse_job.run_paper_parse(first_data["task_id"])

    assert task_manager.get_task(first_data["task_id"]) is None
    listed = client.get("/api/paper_reader/list").json()
    item = next(entry for entry in listed if entry["task_id"] == document_id)
    assert item["parse_status"] == "parsing"
    assert item["parse_task_id"] == second_data["task_id"]


def test_task_creation_failure_marks_draft_failed_and_allows_retry(learner, dispatched, monkeypatch):
    client = learner.client()
    real_create = task_manager.create_task
    attempts = {"count": 0}

    def fail_once(*args, **kwargs):
        if attempts["count"] == 0:
            attempts["count"] += 1
            raise RuntimeError("task store unavailable")
        return real_create(*args, **kwargs)

    monkeypatch.setattr(task_manager, "create_task", fail_once)
    response = _upload_pdf(client, "Task Create Failure")

    assert response.status_code == 503
    assert response.json()["detail"] == "Failed to start paper parsing"
    listed = client.get("/api/paper_reader/list").json()
    item = next(entry for entry in listed if entry["display_name"] == "Task Create Failure")
    assert item["parse_status"] == "failed"
    assert item["parse_error"] == "Failed to start paper parsing"
    assert item["parse_task_id"] is None
    assert dispatched == []

    retry = client.post(f"/api/paper_reader/task/{item['task_id']}/parse/retry")
    assert retry.status_code == 200, retry.text
    assert retry.json()["status"] == "pending"
    assert len(dispatched) == 1


def test_redelivery_of_a_trashed_paper_does_not_call_mineru(learner, dispatched, fake_client, monkeypatch):
    client = learner.client()
    upload = _upload_pdf(client, "Cancelled Redelivery Paper").json()
    document_id = upload["document_id"]
    task_id = upload["task_id"]
    update_document_metadata(
        learner.username,
        document_id,
        {"parse_status": "completed", "parse_task_id": task_id, "parse_pages": 3},
    )
    deleted = client.delete(f"/api/paper_reader/task/{document_id}")
    assert deleted.status_code == 200

    parse_job.run_paper_parse(task_id)

    assert _task(task_id).status is TaskStatus.CANCELLED
    assert fake_client.calls == []


def test_pdf_only_upload_local_write_failure_returns_500_without_queueing(learner, dispatched, monkeypatch):
    from app.shared.path_helper import UniversalFileHandler

    monkeypatch.setattr("app.paper_reader.storage_service.use_object_storage", lambda: False)
    monkeypatch.setattr(UniversalFileHandler, "write_bytes", lambda *args, **kwargs: False)

    response = _upload_pdf(learner.client(), "Unwritable Paper")

    assert response.status_code == 500
    assert response.json()["detail"] == "Paper could not be persisted"
    assert dispatched == []


def test_cancelling_active_parse_marks_paper_failed_and_blocks_the_worker(
    learner, dispatched, fake_client, monkeypatch
):
    client = learner.client()
    upload = _upload_pdf(client, "Cancelled Paper").json()
    document_id = upload["document_id"]
    task_id = upload["task_id"]
    monkeypatch.setattr(
        "app.document_parsing.job_operations.stop_dispatched_task",
        lambda *args, **kwargs: "celery_task",
    )

    response = client.post(f"/api/file_parser/task/{task_id}/cancel")

    assert response.status_code == 200, response.text
    assert _task(task_id).status is TaskStatus.CANCELLED
    metadata = json.loads(
        (Path(get_paper_reader_root_dir(learner.username), document_id, "paper_reader_metadata.json")).read_text(
            encoding="utf-8"
        )
    )
    assert metadata["parse_status"] == "failed"
    assert metadata["parse_error"] == "Paper parsing cancelled"

    parse_job.run_paper_parse(task_id)

    assert fake_client.calls == []


def test_paper_parse_timeout_handler_escapes_locks_then_runner_marks_paper_failed(
    learner, dispatched, fake_client, monkeypatch
):
    from app.document_parsing import oneoff_runner

    client = learner.client()
    upload = _upload_pdf(client, "Timeout Paper").json()
    document_id = upload["document_id"]
    task_id = upload["task_id"]

    handler = oneoff_runner._make_timeout_handler(task_id, "paper_parse")
    with pytest.raises(oneoff_runner._OneOffTaskTimeout):
        handler(None, None)
    assert _task(task_id).status is TaskStatus.PENDING

    def raise_timeout(*args, **kwargs):
        raise oneoff_runner._OneOffTaskTimeout()

    monkeypatch.setattr(oneoff_runner, "run_oneoff_task", raise_timeout)
    monkeypatch.setenv("SKIPLEC_ONEOFF_TASK_ID", task_id)
    monkeypatch.setenv("SKIPLEC_ONEOFF_KIND", "paper_parse")
    with pytest.raises(SystemExit) as exc:
        oneoff_runner.main()
    assert exc.value.code == 1

    assert _task(task_id).status is TaskStatus.TIMED_OUT
    metadata = json.loads(
        (Path(get_paper_reader_root_dir(learner.username), document_id, "paper_reader_metadata.json")).read_text(
            encoding="utf-8"
        )
    )
    assert metadata["parse_status"] == "failed"
    assert metadata["parse_error"] == "Task timed out"

    parse_job.run_paper_parse(task_id)

    assert fake_client.calls == []


def _create_runner_task(execution_run_id: str) -> str:
    task = task_manager.create_task(
        task_type=TaskType.PAPER_PARSE,
        model="gpt-4",
        original_filename="paper.pdf",
        clerk_user_id="clerk_testuser",
    )
    task_manager.update_task_status(
        task.id,
        TaskStatus.PROCESSING,
        result={"execution": {"backend": "ecs_oneoff", "run_id": execution_run_id}},
    )
    return task.id


def _delete_runner_task(task_id: str) -> None:
    with Session(engine) as session:
        job = session.get(TaskJob, task_id)
        if job:
            session.delete(job)
        session.commit()


@pytest.mark.parametrize(("stored_run", "env_run", "expected_write"), [("current-run", "old-run", False), ("current-run", "current-run", True)])
def test_oneoff_runner_holds_the_run_id_from_the_environment(monkeypatch, stored_run, env_run, expected_write):
    from app.document_parsing import oneoff_runner

    task_id = _create_runner_task(stored_run)
    try:
        write_results = []

        def run_oneoff_task(task_id, kind):
            write_results.append(
                task_manager.update_task_status(task_id, TaskStatus.FAILED, error_message="runner failure")
            )

        monkeypatch.setattr(oneoff_runner, "run_oneoff_task", run_oneoff_task)
        monkeypatch.setenv("SKIPLEC_ONEOFF_TASK_ID", task_id)
        monkeypatch.setenv("SKIPLEC_ONEOFF_KIND", "paper_parse")
        monkeypatch.setenv("SKIPLEC_ONEOFF_RUN_ID", env_run)

        oneoff_runner.main()

        assert write_results == [expected_write]
        stored = _task(task_id)
        assert stored.status == (TaskStatus.FAILED if expected_write else TaskStatus.PROCESSING)
        assert stored.result["execution"]["run_id"] == stored_run
    finally:
        _delete_runner_task(task_id)


def test_oneoff_runner_keeps_hold_run_during_timeout_reconciliation(monkeypatch):
    from app.document_parsing import oneoff_runner

    task_id = _create_runner_task("current-run")
    try:
        write_results = []

        def raise_timeout(*args, **kwargs):
            raise oneoff_runner._OneOffTaskTimeout()

        def timeout_paper_parse_task(task_id):
            write_results.append(
                task_manager.update_task_status(task_id, TaskStatus.TIMED_OUT, error_message="Task timed out")
            )

        monkeypatch.setattr(oneoff_runner, "run_oneoff_task", raise_timeout)
        monkeypatch.setattr(parse_job, "timeout_paper_parse_task", timeout_paper_parse_task)
        monkeypatch.setenv("SKIPLEC_ONEOFF_TASK_ID", task_id)
        monkeypatch.setenv("SKIPLEC_ONEOFF_KIND", "paper_parse")
        monkeypatch.setenv("SKIPLEC_ONEOFF_RUN_ID", "old-run")

        with pytest.raises(SystemExit) as exc:
            oneoff_runner.main()

        assert exc.value.code == 1
        assert write_results == [False]
        stored = _task(task_id)
        assert stored.status == TaskStatus.PROCESSING
        assert stored.error_message is None
        assert stored.result["execution"]["run_id"] == "current-run"
    finally:
        _delete_runner_task(task_id)


def test_redelivery_reconciles_external_terminal_status_into_failed_metadata(
    learner, dispatched, fake_client
):
    client = learner.client()
    upload = _upload_pdf(client, "External Terminal Paper").json()
    document_id = upload["document_id"]
    task_id = upload["task_id"]
    task_manager.update_task_status(task_id, TaskStatus.CANCELLED)

    parse_job.run_paper_parse(task_id)

    metadata = json.loads(
        (Path(get_paper_reader_root_dir(learner.username), document_id, "paper_reader_metadata.json")).read_text(
            encoding="utf-8"
        )
    )
    assert metadata["parse_status"] == "failed"
    assert metadata["parse_error"] == "Paper parsing cancelled"
    assert fake_client.calls == []


def test_retry_local_metadata_write_failure_returns_500_without_queueing(learner, dispatched, monkeypatch):
    from app.shared.path_helper import UniversalFileHandler

    client = learner.client()
    upload = _upload_pdf(client, "Retry Unwritable Paper").json()
    document_id = upload["document_id"]
    task_id = upload["task_id"]
    task_manager.update_task_status(task_id, TaskStatus.FAILED, error_message="parse failed")
    parse_tasks.update_paper_parse_state(
        learner.username,
        document_id,
        status="failed",
        error="parse failed",
        parse_task_id=task_id,
    )
    monkeypatch.setattr("app.paper_reader.storage_service.use_object_storage", lambda: False)
    monkeypatch.setattr(UniversalFileHandler, "write_bytes", lambda *args, **kwargs: False)
    dispatched_before = len(dispatched)

    response = client.post(f"/api/paper_reader/task/{document_id}/parse/retry")

    assert response.status_code == 500
    assert response.json()["detail"] == "Paper could not be persisted"
    assert len(dispatched) == dispatched_before


def test_duplicate_upload_is_serialized_under_the_document_lock(learner, dispatched):
    def attempt():
        try:
            start_paper_parse_upload(
                current_user=learner.current_user,
                pdf_name="Race Paper.pdf",
                pdf_data=b"%PDF-1.4 fake race",
                display_name="Race Paper",
            )
            return "ok"
        except PaperParseConflictError:
            return "conflict"

    with ThreadPoolExecutor(max_workers=2) as pool:
        results = list(pool.map(lambda _: attempt(), range(2)))

    assert sorted(results) == ["conflict", "ok"]
    assert len(dispatched) == 1
    listed = learner.client().get("/api/paper_reader/list").json()
    assert len([item for item in listed if item["display_name"] == "Race Paper"]) == 1


def test_active_parse_older_than_recovery_window_still_blocks_duplicate(learner, dispatched):
    client = learner.client()
    first = _upload_pdf(client, "Old Parse Paper")
    assert first.status_code == 200
    task_id = first.json()["task_id"]
    with Session(engine) as session:
        job = session.exec(select(TaskJob).where(TaskJob.id == task_id)).first()
        assert job is not None
        job.created_at = datetime.now(timezone.utc).replace(tzinfo=None) - timedelta(hours=25)
        session.add(job)
        session.commit()

    duplicate = _upload_pdf(client, "Old Parse Paper")

    assert duplicate.status_code == 409
    assert len(dispatched) == 1


def test_timeout_after_completed_artifacts_completes_instead_of_failing(learner, dispatched, fake_client, monkeypatch):
    client = learner.client()
    upload = _upload_pdf(client, "Completed Timeout Paper").json()
    document_id = upload["document_id"]
    task_id = upload["task_id"]
    update_document_metadata(
        learner.username,
        document_id,
        {"parse_status": "completed", "parse_task_id": task_id, "parse_pages": 3},
    )

    assert parse_job.timeout_paper_parse_task(task_id) is True
    task = _task(task_id)
    assert task.status is TaskStatus.COMPLETED
    assert task.result["pages"] == 3
    metadata = json.loads(
        (Path(get_paper_reader_root_dir(learner.username), document_id, "paper_reader_metadata.json")).read_text(
            encoding="utf-8"
        )
    )
    assert metadata["parse_status"] == "completed"
    assert fake_client.calls == []


def test_timeout_paper_parse_task_keeps_a_task_updated_within_idle(learner, dispatched):
    from app.document_parsing import run_liveness

    client = learner.client()
    upload = _upload_pdf(client, "Fresh Idle Paper").json()
    document_id = upload["document_id"]
    task_id = upload["task_id"]

    assert (
        parse_job.timeout_paper_parse_task(
            task_id,
            idle=run_liveness.RUN_START_GRACE,
            error_message=run_liveness.LOST_RUN_MESSAGE,
        )
        is False
    )
    assert _task(task_id).status is TaskStatus.PENDING
    metadata = json.loads(
        (Path(get_paper_reader_root_dir(learner.username), document_id, "paper_reader_metadata.json")).read_text(
            encoding="utf-8"
        )
    )
    assert metadata["parse_status"] == "parsing"

    _age_task(task_id, minutes=5)
    assert (
        parse_job.timeout_paper_parse_task(
            task_id,
            idle=run_liveness.RUN_START_GRACE,
            error_message=run_liveness.LOST_RUN_MESSAGE,
        )
        is True
    )
    task = _task(task_id)
    assert task.status is TaskStatus.TIMED_OUT
    assert task.error_message == run_liveness.LOST_RUN_MESSAGE
    metadata = json.loads(
        (Path(get_paper_reader_root_dir(learner.username), document_id, "paper_reader_metadata.json")).read_text(
            encoding="utf-8"
        )
    )
    assert metadata["parse_status"] == "failed"
    assert metadata["parse_error"] == run_liveness.LOST_RUN_MESSAGE


def test_timeout_paper_parse_task_skips_a_task_that_left_pending_or_processing(learner, dispatched):
    from app.document_parsing import run_liveness

    client = learner.client()
    upload = _upload_pdf(client, "Already Completed Paper").json()
    task_id = upload["task_id"]
    assert task_manager.update_task_status(
        task_id,
        TaskStatus.COMPLETED,
        progress=100,
        current_step="completed",
        result={"pages": 3},
    )

    assert (
        parse_job.timeout_paper_parse_task(
            task_id,
            idle=run_liveness.RUN_START_GRACE,
            error_message=run_liveness.LOST_RUN_MESSAGE,
        )
        is False
    )
    assert _task(task_id).status is TaskStatus.COMPLETED


def test_lost_paper_parse_run_marks_task_and_paper_metadata_with_lost_run_message(learner, dispatched, monkeypatch):
    from app.document_parsing import run_liveness
    from tests.document_parsing.test_run_liveness import FakeRedis

    client = learner.client()
    upload = _upload_pdf(client, "Lost Run Paper").json()
    document_id = upload["document_id"]
    task_id = upload["task_id"]
    assert task_manager.update_task_status(
        task_id,
        TaskStatus.PROCESSING,
        progress=25,
        current_step="parsing",
        result={"execution": {"backend": "celery", "run_id": "paper-lost-run"}},
    )
    _age_task(task_id)
    broker = FakeRedis()
    monkeypatch.setattr(run_liveness, "_redis_client", lambda: broker)
    monkeypatch.setattr(
        run_liveness,
        "_postgres_started_at",
        lambda: datetime.now(timezone.utc) - timedelta(hours=1),
    )
    monkeypatch.setattr(run_liveness, "CONFIRM_DELAY_SECONDS", 0.01)

    settled = run_liveness.settle_lost_run(_task(task_id))

    assert settled.status is TaskStatus.TIMED_OUT
    assert _task(task_id).error_message == run_liveness.LOST_RUN_MESSAGE
    metadata = json.loads(
        (Path(get_paper_reader_root_dir(learner.username), document_id, "paper_reader_metadata.json")).read_text(
            encoding="utf-8"
        )
    )
    assert metadata["parse_status"] == "failed"
    assert metadata["parse_error"] == run_liveness.LOST_RUN_MESSAGE


def test_lost_paper_parse_run_restores_a_completed_paper(learner, dispatched, monkeypatch):
    from app.document_parsing import run_liveness
    from tests.document_parsing.test_run_liveness import FakeRedis

    client = learner.client()
    upload = _upload_pdf(client, "Completed Lost Paper").json()
    document_id = upload["document_id"]
    task_id = upload["task_id"]
    update_document_metadata(
        learner.username,
        document_id,
        {
            "parse_status": "completed",
            "parse_task_id": task_id,
            "parse_pages": 4,
            "pdf_file_name": "completed-lost-paper.pdf",
            "json_file_name": "paper.json",
        },
    )
    assert task_manager.update_task_status(
        task_id,
        TaskStatus.PROCESSING,
        progress=85,
        current_step="saving",
        result={"execution": {"backend": "celery", "run_id": "paper-completed-run"}},
    )
    _age_task(task_id)
    broker = FakeRedis()
    monkeypatch.setattr(run_liveness, "_redis_client", lambda: broker)
    monkeypatch.setattr(
        run_liveness,
        "_postgres_started_at",
        lambda: datetime.now(timezone.utc) - timedelta(hours=1),
    )
    monkeypatch.setattr(run_liveness, "CONFIRM_DELAY_SECONDS", 0.01)

    settled = run_liveness.settle_lost_run(_task(task_id))

    assert settled.status is TaskStatus.COMPLETED
    assert settled.result["pages"] == 4
    metadata = json.loads(
        (Path(get_paper_reader_root_dir(learner.username), document_id, "paper_reader_metadata.json")).read_text(
            encoding="utf-8"
        )
    )
    assert metadata["parse_status"] == "completed"


def _age_task(task_id: str, minutes: int = 61) -> None:
    with Session(engine) as session:
        job = session.get(TaskJob, task_id)
        assert job is not None
        job.updated_at = datetime.now(timezone.utc) - timedelta(minutes=minutes)
        session.add(job)
        session.commit()


def test_task_status_reconciles_an_abandoned_parse_task(learner, dispatched):
    client = learner.client()
    upload = _upload_pdf(client, "Stale Status Paper").json()
    document_id = upload["document_id"]
    task_id = upload["task_id"]
    _age_task(task_id)

    reader = OperationCaller(learner.current_user, frozenset({"jobs:read"}))
    job = execute_operation("job.get", {"job_id": task_id}, reader)
    assert job.status == TaskStatus.TIMED_OUT
    assert job.error_message == "Task timed out"
    assert _task(task_id).status is TaskStatus.TIMED_OUT
    metadata = json.loads(
        (Path(get_paper_reader_root_dir(learner.username), document_id, "paper_reader_metadata.json")).read_text(
            encoding="utf-8"
        )
    )
    assert metadata["parse_status"] == "failed"
    assert metadata["parse_error"] == "Task timed out"

    response = client.get(f"/api/file_parser/task/{task_id}")
    assert response.status_code == 200, response.text
    assert response.headers["Cache-Control"] == "no-cache"
    assert response.json()["status"] == "timed_out"
    assert response.json()["error_message"] == "Task timed out"
    assert _task(task_id).status is TaskStatus.TIMED_OUT


def test_retry_reconciles_an_abandoned_parse_task_and_starts_a_new_one(learner, dispatched):
    client = learner.client()
    upload = _upload_pdf(client, "Stale Retry Paper").json()
    document_id = upload["document_id"]
    old_task_id = upload["task_id"]
    _age_task(old_task_id)

    response = client.post(f"/api/paper_reader/task/{document_id}/parse/retry")
    assert response.status_code == 200, response.text
    new_task_id = response.json()["task_id"]
    assert new_task_id != old_task_id
    assert _task(old_task_id).status is TaskStatus.TIMED_OUT
    assert _task(new_task_id).status is TaskStatus.PENDING
    assert len(dispatched) == 2


def test_oversized_json_upload_is_rejected_before_writing_files(learner, dispatched, monkeypatch):
    from app.paper_reader import upload_routes

    monkeypatch.setattr(upload_routes, "MAX_PAPER_JSON_BYTES", 10)
    client = learner.client()
    response = client.post(
        "/api/paper_reader/upload",
        data={"display_name": "Big JSON Paper"},
        files={
            "pdf_file": ("paper.pdf", BytesIO(b"%PDF-1.4 fake"), "application/pdf"),
            "json_file": ("paper.json", BytesIO(json.dumps({"pdf_info": []}).encode()), "application/json"),
        },
    )
    assert response.status_code == 413
    assert dispatched == []
    assert client.get("/api/paper_reader/list").json() == []


def test_upload_reconciles_an_abandoned_parse_task_for_the_same_pdf(learner, dispatched):
    client = learner.client()
    first = _upload_pdf(client, "Stale Upload Paper").json()
    old_task_id = first["task_id"]
    _age_task(old_task_id)

    response = _upload_pdf(client, "Stale Upload Paper")
    assert response.status_code == 200, response.text
    new_task_id = response.json()["task_id"]
    assert new_task_id != old_task_id
    assert _task(old_task_id).status is TaskStatus.TIMED_OUT
    assert _task(new_task_id).status is TaskStatus.PENDING
    assert len(dispatched) == 2


def test_run_paper_parse_propagates_task_store_outage(monkeypatch):
    real_get = task_manager.get_task

    def failing(task_id_arg, *, strict=False):
        if strict:
            raise RuntimeError("task store unavailable")
        return real_get(task_id_arg)

    monkeypatch.setattr(task_manager, "get_task", failing)

    with pytest.raises(RuntimeError, match="task store unavailable"):
        parse_job.run_paper_parse("missing-task")


def test_oneoff_runner_propagates_task_store_outage(monkeypatch):
    from app.document_parsing import oneoff_runner

    def failing(task_id_arg, *, strict=False):
        if strict:
            raise RuntimeError("task store unavailable")
        return None

    monkeypatch.setattr(oneoff_runner.task_manager, "get_task", failing)

    with pytest.raises(RuntimeError, match="task store unavailable"):
        oneoff_runner.run_oneoff_task("task-id", "paper_parse")


def test_worker_mark_completed_outage_keeps_saved_parse_for_reconcile(learner, dispatched, fake_client, monkeypatch):
    client = learner.client()
    upload = _upload_pdf(client, "Mark Completed Outage Paper").json()
    document_id = upload["document_id"]
    task_id = upload["task_id"]
    real_update = task_manager.update_task_status
    failed_once = {"done": False}

    def flaky_update(task_id_arg, status, **kwargs):
        if status is TaskStatus.COMPLETED and not failed_once["done"]:
            failed_once["done"] = True
            raise RuntimeError("task store unavailable")
        return real_update(task_id_arg, status, **kwargs)

    monkeypatch.setattr(task_manager, "update_task_status", flaky_update)

    with pytest.raises(TaskStoreUnavailableError, match="task store unavailable"):
        parse_job.run_paper_parse(task_id)
    assert _task(task_id).status is TaskStatus.PROCESSING
    metadata = json.loads(
        (Path(get_paper_reader_root_dir(learner.username), document_id, "paper_reader_metadata.json")).read_text(
            encoding="utf-8"
        )
    )
    assert metadata["parse_status"] == "completed"

    monkeypatch.setattr(task_manager, "update_task_status", real_update)
    _age_task(task_id)
    assert parse_job.reconcile_stale_paper_parse_task(task_id) is True
    task = _task(task_id)
    assert task.status is TaskStatus.COMPLETED
