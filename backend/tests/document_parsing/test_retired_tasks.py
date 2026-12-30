"""Historical textbook task rows and artifacts stay listable, cancellable and deletable."""

from __future__ import annotations

import hashlib
import shutil
from datetime import datetime, timedelta, timezone
from pathlib import Path
from unittest.mock import patch
from uuid import uuid4

import pytest
from sqlmodel import Session

from app.core.db import engine
from app.core.db_models import TaskJob
from app.document_parsing.task_service import TaskService, TaskStatus, TaskType
from app.kernel.artifacts import (
    get_artifact_store,
    read_bytes_artifact,
    record_reference_artifact,
    workspace_for_task_folder,
)
from app.shared.user_paths import resolve_user_task_folder
from tests.conftest import (
    UNIFIED_TEST_USER,
    UNIFIED_TEST_USER_CLERK_ID,
    create_user,
    delete_user,
)


def _now() -> datetime:
    return datetime.now(timezone.utc).replace(tzinfo=None)


@pytest.fixture
def create_job():
    created: list[str] = []

    def _create(
        *,
        job_type: str = "textbook",
        status: str = TaskStatus.COMPLETED.value,
        short_id: str | None = None,
        clerk_user_id: str = UNIFIED_TEST_USER_CLERK_ID,
        created_at: datetime | None = None,
        result: dict | None = None,
    ) -> str:
        job_id = str(uuid4())
        timestamp = created_at or _now()
        with Session(engine) as session:
            session.add(
                TaskJob(
                    id=job_id,
                    clerk_user_id=clerk_user_id,
                    type=job_type,
                    status=status,
                    short_id=short_id,
                    model="gpt-6-luna",
                    original_filename="book.pdf",
                    result=result if result is not None else {"status": "parsed", "original_filename": "book.pdf"},
                    created_at=timestamp,
                    updated_at=timestamp,
                )
            )
            session.commit()
        created.append(job_id)
        return job_id

    yield _create

    with Session(engine) as session:
        for job_id in created:
            job = session.get(TaskJob, job_id)
            if job is not None:
                session.delete(job)
        session.commit()


@pytest.fixture
def task_folder():
    folder = f"retired-{uuid4().hex[:8]}"
    path = Path(resolve_user_task_folder(UNIFIED_TEST_USER, folder))
    path.mkdir(parents=True, exist_ok=True)
    workspace = workspace_for_task_folder(str(path))
    yield folder, path, workspace
    get_artifact_store().delete_workspaces([workspace])
    shutil.rmtree(path, ignore_errors=True)


def test_historical_textbook_row_lists_as_retired_and_keeps_artifact_readable(
    unified_authenticated_client, create_job, task_folder
):
    folder, path, workspace = task_folder
    pdf = b"%PDF-1.4 historical textbook"
    (path / "book.pdf").write_bytes(pdf)
    textbook_id = create_job(short_id=folder)
    slides_id = create_job(job_type="slides", short_id=folder)

    record_reference_artifact(
        str(path),
        "source.textbook",
        "book.pdf",
        "book.pdf",
        media_type="application/pdf",
        size=len(pdf),
        sha256=hashlib.sha256(pdf).hexdigest(),
        producer="user",
    )

    response = unified_authenticated_client.get("/api/file_parser/tasks")

    assert response.status_code == 200, response.text
    tasks = {item["task_id"]: item for item in response.json()["tasks"]}
    assert tasks[textbook_id]["type"] == "retired"
    assert tasks[slides_id]["type"] == "slides"
    assert tasks[textbook_id]["original_filename"] == "book.pdf"
    assert tasks[textbook_id]["short_id"] == folder
    assert (path / "book.pdf").read_bytes() == pdf

    artifact = get_artifact_store().head(workspace, "source.textbook", "book.pdf")
    assert artifact is not None
    assert artifact.schema_version == 1
    readable = read_bytes_artifact(str(path), "source.textbook", "book.pdf")
    assert readable is not None
    assert readable[1] == pdf


def test_data_api_historical_textbook_row_lists_as_retired(unified_authenticated_client, monkeypatch):
    from app.document_parsing import task_service as task_service_module

    row = {
        "id": "retired-data-api",
        "clerk_user_id": UNIFIED_TEST_USER_CLERK_ID,
        "type": "textbook",
        "status": "completed",
        "model": "gpt-6-luna",
        "original_filename": "book.pdf",
        "short_id": "data-api-folder",
        "created_at": "2026-01-01T00:00:00",
        "updated_at": "2026-01-01T00:00:00",
        "result": {"status": "parsed"},
    }
    monkeypatch.setattr(task_service_module.settings, "PERSISTENCE_BACKEND", "data_api")
    with (
        patch.object(task_service_module.data_api_tasks, "list_tasks", return_value=[row]),
        patch("app.document_parsing.task_routes.trash.visible_tasks", side_effect=lambda _user, tasks: list(tasks)),
    ):
        response = unified_authenticated_client.get("/api/file_parser/tasks")

    assert response.status_code == 200, response.text
    assert response.json()["tasks"] == [{
        "task_id": "retired-data-api",
        "type": "retired",
        "status": "completed",
        "progress": 0,
        "created_at": "2026-01-01T00:00:00",
        "updated_at": "2026-01-01T00:00:00",
        "model": "gpt-6-luna",
        "original_filename": "book.pdf",
        "short_id": "data-api-folder",
        "display_name": None,
        "result": {"status": "parsed"},
        "error_message": None,
        "current_step": None,
    }]


def test_recent_failed_historical_textbook_row_is_listed_as_active(unified_authenticated_client, create_job):
    job_id = create_job(status=TaskStatus.FAILED.value, created_at=_now() - timedelta(hours=1))

    response = unified_authenticated_client.get("/api/file_parser/tasks/active")

    assert response.status_code == 200, response.text
    tasks = {item["task_id"]: item for item in response.json()["tasks"]}
    assert tasks[job_id]["type"] == "retired"
    assert tasks[job_id]["status"] == "failed"


def test_historical_textbook_folder_is_hidden_from_unfinished_folders(
    unified_authenticated_client, create_job, tmp_path
):
    folders = {
        "retired-only": "book.pdf",
        "retired-with-slides": "book.pdf",
        "slides-only": "book.pdf",
        "orphan": "raw.pdf",
    }
    for name, filename in folders.items():
        (tmp_path / name).mkdir()
        (tmp_path / name / filename).write_bytes(b"%PDF-1.4")
    create_job(short_id="retired-only")
    create_job(short_id="retired-with-slides")
    create_job(job_type="slides", short_id="retired-with-slides")
    create_job(job_type="slides", short_id="slides-only")

    with (
        patch("app.document_parsing.unfinished_folders.get_user_app_path", return_value=str(tmp_path)),
        patch("app.document_parsing.unfinished_folders._use_object_storage", return_value=False),
    ):
        response = unified_authenticated_client.get("/api/file_parser/tasks/unfinished-folders")

    assert response.status_code == 200, response.text
    returned = {item["task_folder"] for item in response.json()["folders"]}
    assert returned == {"retired-with-slides", "slides-only", "orphan"}


def test_historical_textbook_artifact_folder_without_task_row_is_hidden(
    unified_authenticated_client, tmp_path
):
    from app.kernel.artifacts import workspace_for_path

    folders = {
        "retired-artifact-only": ["source.textbook"],
        "retired-artifact-with-slides": ["source.textbook", "source.slides"],
        "orphan": [],
        "slides-artifact": ["source.slides"],
    }
    workspaces = []
    try:
        for name, kinds in folders.items():
            path = tmp_path / name
            path.mkdir()
            workspaces.append(workspace_for_path(str(path)))
            if not kinds:
                (path / "raw.pdf").write_bytes(b"%PDF-1.4 orphan")
            for kind in kinds:
                filename = f"{kind}.pdf"
                payload = b"%PDF-1.4 " + kind.encode()
                (path / filename).write_bytes(payload)
                record_reference_artifact(
                    str(path),
                    kind,
                    filename,
                    filename,
                    media_type="application/pdf",
                    size=len(payload),
                    sha256=hashlib.sha256(payload).hexdigest(),
                    producer="user",
                )

        with (
            patch("app.document_parsing.unfinished_folders.get_user_app_path", return_value=str(tmp_path)),
            patch("app.document_parsing.unfinished_folders._use_object_storage", return_value=False),
        ):
            response = unified_authenticated_client.get("/api/file_parser/tasks/unfinished-folders")
    finally:
        get_artifact_store().delete_workspaces(workspaces)

    assert response.status_code == 200, response.text
    returned = {item["task_folder"] for item in response.json()["folders"]}
    assert returned == {"retired-artifact-with-slides", "orphan", "slides-artifact"}


def test_historical_textbook_row_deletes_normally_and_leaves_other_user_rows(
    unified_authenticated_client, create_job, task_folder
):
    folder, path, workspace = task_folder
    pdf = b"%PDF-1.4 historical textbook"
    (path / "book.pdf").write_bytes(pdf)
    record_reference_artifact(
        str(path),
        "source.textbook",
        "book.pdf",
        "book.pdf",
        media_type="application/pdf",
        size=len(pdf),
        sha256=hashlib.sha256(pdf).hexdigest(),
        producer="user",
    )
    job_id = create_job(short_id=folder)

    other_username = f"retired_other_{uuid4().hex[:8]}"
    other_clerk_id = create_user(other_username, "TestPassword123!")
    other_job_id = create_job(short_id=folder, clerk_user_id=other_clerk_id)
    other_path = Path(resolve_user_task_folder(other_username, folder))
    other_path.mkdir(parents=True, exist_ok=True)
    (other_path / "book.pdf").write_bytes(b"%PDF-1.4 other user")
    try:
        with patch("app.shared.storage_utils.use_object_storage", return_value=False):
            response = unified_authenticated_client.delete(f"/api/html_notes/task/{folder}")

        assert response.status_code == 200, response.text
        assert response.json()["success"] is True
        with Session(engine) as session:
            assert session.get(TaskJob, job_id) is None
            other_job = session.get(TaskJob, other_job_id)
            assert other_job is not None
            assert other_job.status == TaskStatus.COMPLETED.value

        assert not path.exists()
        assert get_artifact_store().head(workspace, "source.textbook", "book.pdf") is None
        assert (other_path / "book.pdf").read_bytes() == b"%PDF-1.4 other user"
    finally:
        shutil.rmtree(other_path, ignore_errors=True)
        with Session(engine) as session:
            other_job = session.get(TaskJob, other_job_id)
            if other_job is not None:
                session.delete(other_job)
                session.commit()
        delete_user(other_username)


def test_processing_historical_textbook_row_can_be_cancelled_and_is_failed_on_restart(
    unified_authenticated_client, create_job
):
    cancellable_id = create_job(status=TaskStatus.PROCESSING.value)
    with patch("app.document_parsing.job_operations.stop_dispatched_task", return_value=None):
        response = unified_authenticated_client.post(f"/api/file_parser/task/{cancellable_id}/cancel")

    assert response.status_code == 200, response.text
    with Session(engine) as session:
        assert session.get(TaskJob, cancellable_id).status == TaskStatus.CANCELLED.value

    orphaned_id = create_job(status=TaskStatus.PROCESSING.value)
    TaskService().fail_api_process_tasks()
    with Session(engine) as session:
        job = session.get(TaskJob, orphaned_id)
        assert job.status == TaskStatus.FAILED.value
        assert "server restarted" in (job.error_message or "")


def test_unknown_task_type_still_raises_value_error():
    assert TaskType("textbook") is TaskType.RETIRED
    with pytest.raises(ValueError):
        TaskType("mystery_workflow")


def test_textbook_parse_endpoint_is_gone(unified_authenticated_client):
    response = unified_authenticated_client.post(
        "/api/file_parser/textbook",
        files={"file": ("book.pdf", b"%PDF-1.4", "application/pdf")},
        data={"model": "gpt-6-luna"},
    )

    assert response.status_code == 404
