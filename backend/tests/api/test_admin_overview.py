from __future__ import annotations

from datetime import datetime
from unittest.mock import MagicMock
from uuid import uuid4

import pytest
from sqlmodel import Session

from app.auth.service import create_access_token
from app.core.config import settings
from app.core.db import engine
from app.core.db_models import AuthUser, TaskJob, UsageEvent


def _seed_user(*, username: str, role: str = "user", token_balance: float = 1000.0) -> str:
    clerk_user_id = f"clerk_{username}"
    with Session(engine) as session:
        existing = session.get(AuthUser, clerk_user_id)
        if existing is None:
            session.add(
                AuthUser(
                    clerk_user_id=clerk_user_id,
                    username=username,
                    role=role,
                    token_balance=token_balance,
                )
            )
            session.commit()
    return clerk_user_id


def _seed_task(
    *,
    task_id: str,
    clerk_user_id: str,
    short_id: str,
    task_type: str,
    status: str,
    model: str,
    created_at: datetime,
    updated_at: datetime,
    original_filename: str = "",
    error_message: str | None = None,
) -> None:
    with Session(engine) as session:
        session.add(
            TaskJob(
                id=task_id,
                clerk_user_id=clerk_user_id,
                short_id=short_id,
                type=task_type,
                status=status,
                model=model,
                original_filename=original_filename,
                created_at=created_at,
                updated_at=updated_at,
                error_message=error_message,
            )
        )
        session.commit()


def _seed_usage(
    *,
    task_id: str | None,
    clerk_user_id: str,
    amount: float,
    purpose: str,
    model: str,
    input_tokens: int | None = None,
    output_tokens: int | None = None,
    cache_read_tokens: int | None = None,
    cache_write_tokens: int | None = None,
    created_at: datetime,
) -> None:
    known = [v for v in (input_tokens, output_tokens, cache_read_tokens, cache_write_tokens) if v is not None]
    with Session(engine) as session:
        session.add(
            UsageEvent(
                call_id=f"call_{uuid4().hex}",
                clerk_user_id=clerk_user_id,
                purpose=purpose,
                task_id=task_id,
                model=model,
                quantity=sum(known),
                input_tokens=input_tokens,
                output_tokens=output_tokens,
                cache_read_tokens=cache_read_tokens,
                cache_write_tokens=cache_write_tokens,
                amount=amount,
                status="success",
                created_at=created_at,
            )
        )
        session.commit()


@pytest.fixture
def admin_client(client):
    username = "adminstats"
    clerk_user_id = _seed_user(username=username, role="admin")
    token = create_access_token(clerk_user_id=clerk_user_id, username=username)
    client.cookies.set(settings.AUTH_COOKIE_NAME, token)
    return client


def test_admin_daily_overview_groups_by_short_id_and_matches_token_usage(admin_client, monkeypatch):
    alice_id = _seed_user(username="aliceadmin")
    bob_id = _seed_user(username="bobadmin")

    workflow_success = "26-04-02-11-00-aa0001"
    workflow_failed = "26-04-02-12-00-bb0002"
    workflow_running = "26-04-02-13-00-cc0003"

    _seed_task(
        task_id="task-slides-1",
        clerk_user_id=alice_id,
        short_id=workflow_success,
        task_type="slides",
        status="completed",
        model="slides-model-a",
        original_filename="week1.pdf",
        created_at=datetime(2026, 4, 2, 14, 0, 0),
        updated_at=datetime(2026, 4, 2, 14, 5, 0),
    )
    _seed_task(
        task_id="task-recording-1",
        clerk_user_id=alice_id,
        short_id=workflow_success,
        task_type="recording",
        status="completed",
        model="recording-model-a",
        original_filename="week1.mp4",
        created_at=datetime(2026, 4, 2, 14, 0, 30),
        updated_at=datetime(2026, 4, 2, 14, 10, 0),
    )
    _seed_task(
        task_id="task-note-1",
        clerk_user_id=alice_id,
        short_id=workflow_success,
        task_type="note_generation",
        status="completed",
        model="note-model-a",
        original_filename="week1 note",
        created_at=datetime(2026, 4, 2, 14, 1, 0),
        updated_at=datetime(2026, 4, 2, 14, 15, 0),
    )

    _seed_task(
        task_id="task-slides-2",
        clerk_user_id=alice_id,
        short_id=workflow_failed,
        task_type="slides",
        status="completed",
        model="slides-model-b",
        original_filename="week2.pdf",
        created_at=datetime(2026, 4, 2, 16, 0, 0),
        updated_at=datetime(2026, 4, 2, 16, 3, 0),
    )
    _seed_task(
        task_id="task-note-2",
        clerk_user_id=alice_id,
        short_id=workflow_failed,
        task_type="note_generation",
        status="failed",
        model="note-model-b",
        original_filename="week2 note",
        created_at=datetime(2026, 4, 2, 16, 1, 0),
        updated_at=datetime(2026, 4, 2, 16, 8, 0),
        error_message="LLM timeout",
    )

    _seed_task(
        task_id="task-slides-3",
        clerk_user_id=bob_id,
        short_id=workflow_running,
        task_type="slides",
        status="processing",
        model="slides-model-c",
        original_filename="week3.pdf",
        created_at=datetime(2026, 4, 2, 17, 0, 0),
        updated_at=datetime(2026, 4, 2, 17, 1, 0),
    )

    _seed_usage(
        task_id="task-slides-1",
        clerk_user_id=alice_id,
        amount=1.0,
        purpose="slides_parse",
        model="slides-model-a",
        input_tokens=100,
        created_at=datetime(2026, 4, 2, 14, 4, 0),
    )
    _seed_usage(
        task_id="task-slides-1",
        clerk_user_id=alice_id,
        amount=0.25,
        purpose="slides_parse",
        model="slides-model-a",
        input_tokens=20,
        created_at=datetime(2026, 4, 2, 14, 5, 30),
    )
    _seed_usage(
        task_id="task-recording-1",
        clerk_user_id=alice_id,
        amount=0.75,
        purpose="recording_parse",
        model="recording-model-a",
        input_tokens=80,
        created_at=datetime(2026, 4, 2, 14, 10, 30),
    )
    _seed_usage(
        task_id="task-note-1",
        clerk_user_id=alice_id,
        amount=2.5,
        purpose="note_generation",
        model="note-model-a",
        input_tokens=200,
        created_at=datetime(2026, 4, 2, 14, 15, 30),
    )
    _seed_usage(
        task_id="task-slides-2",
        clerk_user_id=alice_id,
        amount=0.95,
        purpose="slides_parse",
        model="slides-model-b",
        input_tokens=95,
        created_at=datetime(2026, 4, 2, 16, 3, 30),
    )

    mock_s3 = MagicMock()

    def list_files(prefix: str):
        if prefix == f"users/aliceadmin/tasks/{workflow_success}/":
            return [
                {
                    "name": f"users/aliceadmin/tasks/{workflow_success}/Calculus-Week-1.md",
                    "size": 512,
                    "last_modified": datetime(2026, 4, 2, 14, 16, 0),
                },
                {
                    "name": f"users/aliceadmin/tasks/{workflow_success}/note_with_images.md",
                    "size": 2048,
                    "last_modified": datetime(2026, 4, 2, 14, 17, 0),
                },
            ]
        return []

    mock_s3.list_files.side_effect = list_files
    monkeypatch.setattr("app.admin.routes.S3Service", lambda: mock_s3)

    response = admin_client.get(
        "/api/admin/overview/daily",
        params={"start": "2026-04-02T00:00", "end": "2026-04-02T23:59", "utc_offset": -240},
    )

    assert response.status_code == 200
    payload = response.json()

    assert payload["summary"] == {
        "total_workflows": 3,
        "successful_workflows": 1,
        "failed_workflows": 1,
        "in_progress_workflows": 1,
        "cancelled_workflows": 0,
        "workflow_success_rate": pytest.approx(33.33, abs=0.01),
        "total_db_tasks": 6,
        "total_token_spend": 5.45,
    }

    assert payload["status_breakdown"] == [
        {"status": "completed", "count": 1},
        {"status": "failed", "count": 1},
        {"status": "in_progress", "count": 1},
    ]

    assert payload["token_breakdown"] == [
        {"task_type": "note_generation", "total_cost": 2.5, "total_tokens": 200, "task_count": 1},
        {"task_type": "slides", "total_cost": 2.2, "total_tokens": 215, "task_count": 2},
        {"task_type": "recording", "total_cost": 0.75, "total_tokens": 80, "task_count": 1},
    ]

    assert payload["active_users"] == [
        {
            "username": "aliceadmin",
            "workflow_count": 2,
            "successful_workflows": 1,
            "failed_workflows": 1,
            "in_progress_workflows": 0,
            "cancelled_workflows": 0,
            "total_token_spend": 5.45,
        },
        {
            "username": "bobadmin",
            "workflow_count": 1,
            "successful_workflows": 0,
            "failed_workflows": 0,
            "in_progress_workflows": 1,
            "cancelled_workflows": 0,
            "total_token_spend": 0.0,
        },
    ]

    workflows = payload["workflows"]
    assert [item["short_id"] for item in workflows] == [workflow_running, workflow_failed, workflow_success]

    success_workflow = workflows[2]
    assert success_workflow["username"] == "aliceadmin"
    assert success_workflow["status"] == "completed"
    assert success_workflow["note_files"] == ["Calculus-Week-1.md"]
    assert success_workflow["has_markdown_note"] is True
    assert success_workflow["all_tasks_completed"] is True
    assert success_workflow["total_token_spend"] == 4.5
    assert success_workflow["total_tokens"] == 400
    assert [task["task_id"] for task in success_workflow["tasks"]] == [
        "task-slides-1",
        "task-recording-1",
        "task-note-1",
    ]
    assert success_workflow["tasks"][0]["token_usage"] == {
        "matched": True,
        "transaction_type": "slides_parse",
        "cost": 1.25,
        "prompt_tokens": 120,
        "completion_tokens": None,
        "total_tokens": 120,
        "model": "slides-model-a",
        "created_at": "2026-04-02T14:05:30",
    }
    assert success_workflow["tasks"][2]["token_usage"]["transaction_type"] == "note_generation"
    assert success_workflow["tasks"][2]["token_usage"]["cost"] == 2.5

    failed_workflow = workflows[1]
    assert failed_workflow["status"] == "failed"
    assert failed_workflow["has_markdown_note"] is False
    assert failed_workflow["all_tasks_completed"] is False
    assert failed_workflow["tasks"][0]["token_usage"]["cost"] == 0.95
    assert failed_workflow["tasks"][1]["token_usage"]["matched"] is False


def test_admin_task_usage_keeps_unknown_tokens_null_and_skips_them_in_sums(admin_client, monkeypatch):
    alice_id = _seed_user(username="unknownusageadmin")
    workflow = "26-04-05-12-00-aa0010"
    unknown_workflow = "26-04-05-13-00-bb0011"

    for task_id, task_type, created_at, updated_at in (
        ("task-unknown-known", "slides", datetime(2026, 4, 5, 12, 0), datetime(2026, 4, 5, 12, 1)),
        ("task-unknown-none", "note_generation", datetime(2026, 4, 5, 12, 1), datetime(2026, 4, 5, 12, 2)),
        ("task-unknown-zero", "recording", datetime(2026, 4, 5, 12, 2), datetime(2026, 4, 5, 12, 3)),
        ("task-unknown-order", "note_generation", datetime(2026, 4, 5, 12, 3), datetime(2026, 4, 5, 12, 4)),
    ):
        _seed_task(
            task_id=task_id,
            clerk_user_id=alice_id,
            short_id=workflow,
            task_type=task_type,
            status="completed",
            model=f"{task_type}-model",
            original_filename="unknown.pdf",
            created_at=created_at,
            updated_at=updated_at,
        )
    _seed_task(
        task_id="task-only-unknown",
        clerk_user_id=alice_id,
        short_id=unknown_workflow,
        task_type="note_generation",
        status="completed",
        model="agent-model",
        original_filename="only-unknown.md",
        created_at=datetime(2026, 4, 5, 13, 0),
        updated_at=datetime(2026, 4, 5, 13, 1),
    )

    _seed_usage(
        task_id="task-unknown-known",
        clerk_user_id=alice_id,
        amount=1.0,
        purpose="slides_parse",
        model="model-known",
        input_tokens=10,
        cache_read_tokens=5,
        created_at=datetime(2026, 4, 5, 12, 0, 30),
    )
    _seed_usage(
        task_id="task-unknown-none",
        clerk_user_id=alice_id,
        amount=0,
        purpose="note_generation",
        model="model-unknown",
        created_at=datetime(2026, 4, 5, 12, 1, 30),
    )
    _seed_usage(
        task_id="task-unknown-zero",
        clerk_user_id=alice_id,
        amount=0,
        purpose="recording_parse",
        model="model-zero",
        input_tokens=0,
        output_tokens=0,
        cache_read_tokens=0,
        cache_write_tokens=0,
        created_at=datetime(2026, 4, 5, 12, 2, 30),
    )
    _seed_usage(
        task_id="task-unknown-order",
        clerk_user_id=alice_id,
        amount=0,
        purpose="note_generation",
        model="model-unknown-first",
        created_at=datetime(2026, 4, 5, 12, 3, 10),
    )
    _seed_usage(
        task_id="task-unknown-order",
        clerk_user_id=alice_id,
        amount=0,
        purpose="note_generation",
        model="model-used",
        input_tokens=7,
        output_tokens=3,
        created_at=datetime(2026, 4, 5, 12, 3, 20),
    )
    _seed_usage(
        task_id="task-only-unknown",
        clerk_user_id=alice_id,
        amount=0,
        purpose="note_generation",
        model="agent-model",
        created_at=datetime(2026, 4, 5, 13, 0, 30),
    )

    monkeypatch.setattr("app.admin.routes.S3Service", lambda: MagicMock(list_files=lambda prefix: []))
    response = admin_client.get(
        "/api/admin/overview/daily",
        params={"start": "2026-04-05T00:00", "end": "2026-04-05T23:59", "utc_offset": 0},
    )

    assert response.status_code == 200, response.text
    workflows = {item["short_id"]: item for item in response.json()["workflows"]}
    tasks = {task["task_id"]: task["token_usage"] for task in workflows[workflow]["tasks"]}

    assert tasks["task-unknown-known"]["prompt_tokens"] == 15
    assert tasks["task-unknown-known"]["completion_tokens"] is None
    assert tasks["task-unknown-known"]["total_tokens"] == 15
    assert tasks["task-unknown-known"]["model"] == "model-known"
    assert tasks["task-unknown-none"]["prompt_tokens"] is None
    assert tasks["task-unknown-none"]["completion_tokens"] is None
    assert tasks["task-unknown-none"]["total_tokens"] is None
    assert tasks["task-unknown-zero"]["prompt_tokens"] == 0
    assert tasks["task-unknown-zero"]["completion_tokens"] == 0
    assert tasks["task-unknown-zero"]["total_tokens"] == 0
    assert tasks["task-unknown-order"]["total_tokens"] == 10
    assert tasks["task-unknown-order"]["model"] == "model-used"
    assert workflows[workflow]["total_tokens"] == 25

    only_unknown = workflows[unknown_workflow]
    assert only_unknown["tasks"][0]["token_usage"]["total_tokens"] is None
    assert only_unknown["total_tokens"] is None


def test_admin_daily_overview_uses_short_id_for_unnamed_note_generation(admin_client, monkeypatch):
    short_id = "26-04-04-12-00-ff0006"
    _seed_task(
        task_id="task-note-unnamed",
        clerk_user_id=_seed_user(username="unnamednote"),
        short_id=short_id,
        task_type="note_generation",
        status="processing",
        model="note-model-a",
        original_filename="",
        created_at=datetime(2026, 4, 4, 12, 0),
        updated_at=datetime(2026, 4, 4, 12, 1),
    )
    monkeypatch.setattr("app.admin.routes.S3Service", lambda: MagicMock(list_files=lambda prefix: []))

    response = admin_client.get(
        "/api/admin/overview/daily",
        params={"start": "2026-04-04T00:00", "end": "2026-04-04T23:59", "utc_offset": 0},
    )

    assert response.status_code == 200
    workflow = next(item for item in response.json()["workflows"] if item["short_id"] == short_id)
    assert workflow["title"] == short_id


def test_admin_daily_overview_marks_workflow_completed_when_markdown_note_exists_even_after_cancelled_retry(
    admin_client, monkeypatch
):
    alice_id = _seed_user(username="alice_retry_admin")
    workflow_retry = "26-04-02-19-00-ee0005"

    _seed_task(
        task_id="task-slides-retry-1",
        clerk_user_id=alice_id,
        short_id=workflow_retry,
        task_type="slides",
        status="completed",
        model="slides-model-r1",
        original_filename="retry.pdf",
        created_at=datetime(2026, 4, 2, 19, 0, 0),
        updated_at=datetime(2026, 4, 2, 19, 3, 0),
    )
    _seed_task(
        task_id="task-note-retry-1",
        clerk_user_id=alice_id,
        short_id=workflow_retry,
        task_type="note_generation",
        status="completed",
        model="note-model-r1",
        original_filename="retry note",
        created_at=datetime(2026, 4, 2, 19, 1, 0),
        updated_at=datetime(2026, 4, 2, 19, 5, 0),
    )
    _seed_task(
        task_id="task-note-retry-2",
        clerk_user_id=alice_id,
        short_id=workflow_retry,
        task_type="note_generation",
        status="cancelled",
        model="note-model-r2",
        original_filename="retry note retry",
        created_at=datetime(2026, 4, 2, 19, 6, 0),
        updated_at=datetime(2026, 4, 2, 19, 7, 0),
    )

    mock_s3 = MagicMock()
    mock_s3.list_files.return_value = [
        {
            "name": f"users/alice_retry_admin/tasks/{workflow_retry}/Retry-Note.md",
            "size": 256,
            "last_modified": datetime(2026, 4, 2, 19, 5, 30),
        }
    ]
    monkeypatch.setattr("app.admin.routes.S3Service", lambda: mock_s3)

    response = admin_client.get(
        "/api/admin/overview/daily",
        params={"start": "2026-04-02T00:00", "end": "2026-04-02T23:59", "utc_offset": -240},
    )

    assert response.status_code == 200
    payload = response.json()

    assert payload["summary"]["successful_workflows"] >= 1
    workflow = next(item for item in payload["workflows"] if item["short_id"] == workflow_retry)
    assert workflow["status"] == "completed"
    assert workflow["has_markdown_note"] is True
    assert any(item["status"] == "completed" for item in payload["status_breakdown"])


def test_admin_materials_use_admin_file_urls_and_relative_names(admin_client, monkeypatch):
    user_id = _seed_user(username="fileadmin")
    short_id = "26-04-02-18-00-dd0004"
    _seed_task(
        task_id="task-file-1",
        clerk_user_id=user_id,
        short_id=short_id,
        task_type="note_generation",
        status="completed",
        model="note-model-file",
        original_filename="demo",
        created_at=datetime(2026, 4, 2, 18, 0, 0),
        updated_at=datetime(2026, 4, 2, 18, 5, 0),
    )

    mock_s3 = MagicMock()
    mock_s3.list_files.return_value = [
        {
            "name": f"users/fileadmin/tasks/{short_id}/Renamed Note.md",
            "size": 321,
            "last_modified": datetime(2026, 4, 2, 18, 5, 30),
        },
        {
            "name": f"users/fileadmin/tasks/{short_id}/note_with_images.md",
            "size": 2048,
            "last_modified": datetime(2026, 4, 2, 18, 6, 0),
        },
        {
            "name": f"users/fileadmin/tasks/{short_id}/slides/week1.pdf",
            "size": 1024,
            "last_modified": datetime(2026, 4, 2, 18, 0, 0),
        },
        {
            "name": f"users/fileadmin/tasks/{short_id}/frames/frame_00_01.jpg",
            "size": 128,
            "last_modified": datetime(2026, 4, 2, 18, 1, 0),
        },
    ]

    def get_object_bytes(key: str):
        if key.endswith("/Renamed Note.md"):
            return b"# Title\n\nhello"
        if key.endswith("/note_with_images.md"):
            return b"# Sidecar\n\nnot the note"
        return None

    mock_s3.get_object_bytes.side_effect = get_object_bytes
    monkeypatch.setattr("app.admin.routes.S3Service", lambda: mock_s3)

    content_response = admin_client.get(f"/api/admin/notes/fileadmin/{short_id}/content")
    assert content_response.status_code == 200
    assert content_response.json() == {
        "content": "# Title\n\nhello",
        "format": "markdown",
    }

    materials_response = admin_client.get(f"/api/admin/notes/fileadmin/{short_id}/materials")
    assert materials_response.status_code == 200
    assert materials_response.json() == {
        "materials": [
            {
                "name": "slides/week1.pdf",
                "size": 1024,
                "last_modified": "2026-04-02T18:00:00",
                "url": "/api/admin/notes/fileadmin/26-04-02-18-00-dd0004/file/slides/week1.pdf",
            },
            {
                "name": "frames/frame_00_01.jpg",
                "size": 128,
                "last_modified": "2026-04-02T18:01:00",
                "url": "/api/admin/notes/fileadmin/26-04-02-18-00-dd0004/file/frames/frame_00_01.jpg",
            },
        ]
    }


def test_workflow_status_treats_a_paused_outline_review_as_in_progress() -> None:
    from app.admin.routes import _workflow_status

    assert _workflow_status(False, ["completed", "awaiting_outline_review"]) == "in_progress"
    assert _workflow_status(False, ["failed"]) == "failed"


def test_admin_daily_overview_includes_unpriced_paper_parse_tasks(admin_client, monkeypatch):
    alice_id = _seed_user(username="paperparseadmin")
    workflow_id = "paper-doc-1"
    _seed_task(
        task_id="task-paper-parse-1",
        clerk_user_id=alice_id,
        short_id=workflow_id,
        task_type="paper_parse",
        status="completed",
        model="mineru",
        original_filename="paper.pdf",
        created_at=datetime(2026, 4, 3, 12, 0, 0),
        updated_at=datetime(2026, 4, 3, 12, 1, 0),
    )
    _seed_usage(
        task_id="task-paper-parse-1",
        clerk_user_id=alice_id,
        amount=0,
        purpose="paper_parse",
        model="vlm",
        input_tokens=0,
        created_at=datetime(2026, 4, 3, 12, 1, 30),
    )
    mock_s3 = MagicMock()
    paper_prefix = f"users/paperparseadmin/PaperReader/{workflow_id}/"
    paper_note_key = f"{paper_prefix}note.md"

    def list_files(prefix: str = ""):
        if prefix == paper_prefix:
            return [{"name": paper_note_key, "size": 18, "last_modified": datetime(2026, 4, 3, 12, 2, 0)}]
        return []

    def get_object_bytes(key: str):
        if key == paper_note_key:
            return b"# Attention\n\nbody"
        return None

    mock_s3.list_files.side_effect = list_files
    mock_s3.get_object_bytes.side_effect = get_object_bytes
    monkeypatch.setattr("app.admin.routes.S3Service", lambda: mock_s3)

    response = admin_client.get(
        "/api/admin/overview/daily",
        params={"start": "2026-04-03T00:00", "end": "2026-04-03T23:59", "utc_offset": 0},
    )

    assert response.status_code == 200
    payload = response.json()
    workflow = next(item for item in payload["workflows"] if item["short_id"] == workflow_id)
    assert workflow["tasks"][0]["task_type"] == "paper_parse"
    assert workflow["tasks"][0]["token_usage"]["matched"] is True
    assert workflow["total_token_spend"] == 0.0
    assert workflow["status"] == "completed"
    assert workflow["has_markdown_note"] is True
    assert workflow["note_files"] == ["note.md"]
    assert payload["summary"]["failed_workflows"] == 0
    assert payload["token_breakdown"] == [
        {"task_type": "paper_parse", "total_cost": 0.0, "total_tokens": 0, "task_count": 1}
    ]
    content_response = admin_client.get(f"/api/admin/notes/paperparseadmin/{workflow_id}/content")
    assert content_response.status_code == 200
    assert content_response.json() == {"content": "# Attention\n\nbody", "format": "markdown"}


@pytest.mark.parametrize("username", ["管理员", "a", "-foo", "users", "a" * 33])
def test_admin_rejects_invalid_usernames_before_path_helpers(admin_client, username):
    from urllib.parse import quote

    response = admin_client.get(f"/api/admin/notes/{quote(username, safe='')}/task-1/content")

    assert response.status_code == 400
    assert response.json() == {"detail": "Invalid username or task_id"}


def test_admin_rejects_non_ascii_username_with_bad_request(admin_client):
    from urllib.parse import quote

    response = admin_client.get(f"/api/admin/users/{quote('管理员', safe='')}/transactions")

    assert response.status_code == 400
    assert response.json() == {"detail": "Invalid username"}


def test_admin_reads_paper_content_for_unicode_document_id(admin_client, monkeypatch):
    from urllib.parse import quote

    alice_id = _seed_user(username="unicodeadmin")
    workflow_id = "论文-2026"
    _seed_task(
        task_id="task-paper-unicode-1",
        clerk_user_id=alice_id,
        short_id=workflow_id,
        task_type="paper_parse",
        status="completed",
        model="mineru",
        original_filename="论文.pdf",
        created_at=datetime(2026, 4, 3, 12, 0, 0),
        updated_at=datetime(2026, 4, 3, 12, 1, 0),
    )
    mock_s3 = MagicMock()
    paper_prefix = f"users/unicodeadmin/PaperReader/{workflow_id}/"
    note_key = f"{paper_prefix}note.md"
    mock_s3.list_files.return_value = [
        {"name": note_key, "size": 12, "last_modified": datetime(2026, 4, 3, 12, 2, 0)}
    ]
    mock_s3.get_object_bytes.return_value = b"# Unicode"
    monkeypatch.setattr("app.admin.routes.S3Service", lambda: mock_s3)

    response = admin_client.get(f"/api/admin/notes/unicodeadmin/{quote(workflow_id)}/content")

    assert response.status_code == 200, response.text
    assert response.json() == {"content": "# Unicode", "format": "markdown"}


def test_admin_daily_overview_counts_charges_without_a_task_id(admin_client, monkeypatch):
    """Charges backfilled from the ledger carry no task id: they make up the totals and count no task."""
    carol_id = _seed_user(username="caroladmin")
    _seed_task(
        task_id="task-history-1",
        clerk_user_id=carol_id,
        short_id="26-03-01-10-00-dd0004",
        task_type="slides",
        status="completed",
        model="history-model",
        created_at=datetime(2026, 3, 1, 10, 0, 0),
        updated_at=datetime(2026, 3, 1, 10, 5, 0),
    )
    for purpose, amount in (("slides_parse", 3.0), ("slides_parse", 4.0), ("chat", 9.0)):
        _seed_usage(
            task_id=None,
            clerk_user_id=carol_id,
            amount=amount,
            purpose=purpose,
            model="history-model",
            input_tokens=10,
            created_at=datetime(2026, 3, 1, 10, 4, 0),
        )
    monkeypatch.setattr("app.admin.routes.S3Service", lambda: MagicMock(list_files=lambda prefix: []))

    payload = admin_client.get(
        "/api/admin/overview/daily",
        params={"start": "2026-03-01T00:00", "end": "2026-03-01T23:59", "utc_offset": 0},
    ).json()

    assert payload["summary"]["total_token_spend"] == 7.0
    assert payload["token_breakdown"] == [
        {"task_type": "slides", "total_cost": 7.0, "total_tokens": 20, "task_count": 0}
    ]
    assert payload["model_breakdown"] == [
        {"model": "history-model", "total_cost": 7.0, "total_tokens": 20, "task_count": 0}
    ]
    assert payload["active_users"][0]["total_token_spend"] == 7.0
    assert payload["workflows"][0]["tasks"][0]["token_usage"]["matched"] is False
