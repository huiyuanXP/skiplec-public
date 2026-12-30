"""End-to-end trash lifecycle of uploaded papers on real Postgres and object storage."""

from __future__ import annotations

import os
import uuid
from pathlib import Path

import pytest
from sqlalchemy import text
from sqlmodel import Session

from app.chat.attachments import save_attachment
from app.core.db import engine
from app.core.db_models import ChatMessage, TaskJob
from app.document_parsing.task_service import TaskStatus, task_manager
from app.kernel.artifact_legacy import record_note_final
from app.kernel.artifacts import get_artifact_store, workspace_for_task_folder
from app.kernel.history_usage import StoredFiles
from app.notes import trash
from app.notes.trash_store import get_trash_store
from app.paper_reader import parse_job, parse_tasks, trash_service
from app.paper_reader.lens_service import get_lens_workspace_path
from app.paper_reader.storage_service import (
    build_paper_reader_s3_prefix,
    resolve_document_dir,
)
from app.paper_reader.translation_service import (
    get_translation_store_path,
    write_translation_store,
)
from app.shared.path_helper import UniversalFileHandler
from app.shared.s3_service import S3Service
from app.shared.storage_utils import use_object_storage
from app.shared.user_paths import get_user_base_dir, resolve_user_task_folder
from tests.paper_reader.conftest import Learner, upload_paper

PAPER_PREFIX = "/api/paper_reader"
TRASH_PREFIX = "/api/html_notes/trash"
PAPER_TITLE = "TrashProbe Renamed Paper"
PAPER_NAME = "Original Paper"
CHAT_TITLE = "TrashProbe Chat"
MARKDOWN = "# Same Id Note\n\nIndependent note bytes.\n"


def _lens_workspace(annotation_id: str = "selection-1") -> dict:
    return {
        "notes": {"p1-b1": "Block note"},
        "annotations": [
            {
                "id": annotation_id,
                "anchor": {
                    "start": {
                        "blockId": "p1-b1",
                        "part": "source",
                        "offset": 0,
                        "text": "Uploaded paper paragraph.",
                    },
                    "end": {
                        "blockId": "p1-b1",
                        "part": "source",
                        "offset": 8,
                        "text": "Uploaded paper paragraph.",
                    },
                },
                "blockIds": ["p1-b1"],
                "selectedText": "Uploaded",
                "selectedHtml": "<p>Uploaded</p>",
                "noteText": "Lens note",
                "color": "yellow",
                "createdAt": 1_700_000_000_000,
            }
        ],
        "board": [
            {
                "id": "board-1",
                "blockId": "p1-b1",
                "kind": "text",
                "title": "Board title",
                "text": "Board body",
                "pageIndex": 0,
                "createdAt": 1_700_000_000_000,
            }
        ],
        "handoff": {"tags": ["tag"], "remarks": "Handoff remarks"},
    }


def _empty_lens_workspace() -> dict:
    return {"notes": {}, "annotations": [], "board": [], "handoff": {"tags": [], "remarks": ""}}


def _translation(version: int) -> dict:
    return {
        "version": 1,
        "file_name": "note.md",
        "target_language": "zh-CN",
        "blocks": {
            "p1-b1": {
                "source_text": "Uploaded paper paragraph.",
                "source_hash": f"hash-{version}",
                "translated_text": f"第{version}版译文",
            }
        },
    }


def _user_row_filter(username: str) -> tuple[str, dict]:
    sql = "workspace LIKE :p1 OR workspace LIKE :p2"
    return sql, {"p1": f"users/{username}/%", "p2": f"%/users/{username}/%"}


def _remove_user_rows(user: Learner) -> None:
    workspace_filter, params = _user_row_filter(user.username)
    with engine.begin() as connection:
        connection.execute(
            text("DELETE FROM chat_messages WHERE clerk_user_id = :user"),
            {"user": user.clerk_user_id},
        )
        connection.execute(
            text("DELETE FROM chat_conversations WHERE clerk_user_id = :user"),
            {"user": user.clerk_user_id},
        )
        connection.execute(
            text("DELETE FROM chat_note_conflicts WHERE clerk_user_id = :user"),
            {"user": user.clerk_user_id},
        )
        connection.execute(
            text("DELETE FROM artifact_trash WHERE clerk_user_id = :user"),
            {"user": user.clerk_user_id},
        )
        for table in ("artifact_heads", "artifacts", "op_records", "workspace_migrations"):
            connection.execute(text(f"DELETE FROM {table} WHERE {workspace_filter}"), params)


@pytest.fixture(autouse=True)
def _cleanup_paper_trash_rows(learners):
    yield
    for user in learners:
        _remove_user_rows(user)


@pytest.fixture
def dispatched(monkeypatch) -> list[str]:
    sent: list[str] = []
    monkeypatch.setattr(parse_tasks, "dispatch_paper_parse_task", lambda *, task_id: sent.append(task_id))
    return sent


def _stored_files(username: str) -> dict[str, bytes]:
    base = Path(get_user_base_dir(username))
    stored = {
        f"local:{path.relative_to(base)}": path.read_bytes()
        for path in base.rglob("*")
        if path.is_file()
    }
    service = S3Service()
    for item in service.list_files_strict(prefix=f"users/{username}/"):
        key = item["name"]
        data = service.get_object_bytes(key, strict=True)
        assert data is not None
        stored[f"object:{key}"] = data
    return stored


def _artifact_index_rows(username: str) -> dict[str, list[dict]]:
    workspace_filter, params = _user_row_filter(username)
    with Session(engine) as session:
        artifacts = session.execute(
            text(
                "SELECT id, workspace, kind, key, version, status FROM artifacts "
                f"WHERE {workspace_filter} ORDER BY id"
            ),
            params,
        ).mappings().all()
        heads = session.execute(
            text(
                "SELECT workspace, kind, key, artifact_id, version FROM artifact_heads "
                f"WHERE {workspace_filter} ORDER BY workspace, kind, key"
            ),
            params,
        ).mappings().all()
        records = session.execute(
            text(
                "SELECT id, workspace, artifact_kind, artifact_key, version_after FROM op_records "
                f"WHERE {workspace_filter} ORDER BY id"
            ),
            params,
        ).mappings().all()
    return {
        "artifacts": [dict(row) for row in artifacts],
        "artifact_heads": [dict(row) for row in heads],
        "op_records": [dict(row) for row in records],
    }


def _task_rows(clerk_user_id: str) -> list[dict]:
    with Session(engine) as session:
        rows = session.execute(
            text(
                "SELECT id, type, status, short_id FROM task_jobs "
                "WHERE clerk_user_id = :user ORDER BY id"
            ),
            {"user": clerk_user_id},
        ).mappings().all()
    return [dict(row) for row in rows]


def _chat_rows(clerk_user_id: str) -> dict[str, list[dict]]:
    with Session(engine) as session:
        conversations = session.execute(
            text(
                "SELECT id, title, note_id, deleted_at FROM chat_conversations "
                "WHERE clerk_user_id = :user ORDER BY id"
            ),
            {"user": clerk_user_id},
        ).mappings().all()
        messages = session.execute(
            text(
                "SELECT id, conversation_id, role, content, parent_id FROM chat_messages "
                "WHERE clerk_user_id = :user ORDER BY conversation_id, created_at, id"
            ),
            {"user": clerk_user_id},
        ).mappings().all()
    return {
        "conversations": [dict(row) for row in conversations],
        "messages": [dict(row) for row in messages],
    }


def _snapshot(user: Learner) -> dict:
    return {
        "files": _stored_files(user.username),
        "artifacts": _artifact_index_rows(user.username),
        "task_jobs": _task_rows(user.clerk_user_id),
        "chat": _chat_rows(user.clerk_user_id),
    }


def _paper_item(client, paper_id: str) -> dict:
    response = client.get(f"{PAPER_PREFIX}/list")
    assert response.status_code == 200, response.text
    return next(item for item in response.json() if item["task_id"] == paper_id)


def _paper_trash_entries(client) -> list[dict]:
    response = client.get(f"{TRASH_PREFIX}/")
    assert response.status_code == 200, response.text
    return [entry for entry in response.json() if entry["kind"] == "paper"]


def _add_task_row(
    user: Learner,
    task_type: str,
    status: str,
    short_id: str,
    original_filename: str = "slides.pdf",
) -> str:
    task_id = str(uuid.uuid4())
    with Session(engine) as session:
        session.add(
            TaskJob(
                id=task_id,
                clerk_user_id=user.clerk_user_id,
                type=task_type,
                status=status,
                short_id=short_id,
                original_filename=original_filename,
            )
        )
        session.commit()
    return task_id


def _create_conversation(
    client,
    note_id: str,
    title: str,
    user_text: str = "What is the paper about?",
    assistant_text: str = "It tests the paper trash lifecycle.",
) -> dict:
    response = client.post("/api/conversations/", json={"title": title, "note_id": note_id})
    assert response.status_code == 200, response.text
    conversation_id = response.json()["id"]
    user_message_id = uuid.uuid4().hex
    response = client.post(
        f"/api/conversations/{conversation_id}/messages",
        json={"messages": [{"id": user_message_id, "role": "user", "content": user_text}]},
    )
    assert response.status_code == 200, response.text
    assistant_message_id = uuid.uuid4().hex
    response = client.post(
        f"/api/conversations/{conversation_id}/messages",
        json={
            "messages": [
                {
                    "id": assistant_message_id,
                    "role": "assistant",
                    "parent_id": user_message_id,
                    "content": assistant_text,
                }
            ]
        },
    )
    assert response.status_code == 200, response.text
    return {
        "id": conversation_id,
        "user_message_id": user_message_id,
        "assistant_message_id": assistant_message_id,
    }


def _prepare_paper(
    user: Learner,
    *,
    name: str = PAPER_NAME,
    title: str = PAPER_TITLE,
    course_name: str = "Trash Course",
    chat_title: str = CHAT_TITLE,
) -> dict:
    client = user.client()
    paper_id = upload_paper(client, name)
    renamed = client.patch(
        f"{PAPER_PREFIX}/task/{paper_id}/title", json={"new_title": title}
    )
    assert renamed.status_code == 200, renamed.text
    course = client.post("/api/html_notes/courses/", json={"name": course_name})
    assert course.status_code == 201, course.text
    course_id = course.json()["id"]
    moved = client.post(
        f"{PAPER_PREFIX}/papers/move",
        json={"moves": [{"task_id": paper_id, "base_version": 0, "folder_id": None, "course_id": course_id}]},
    )
    assert moved.status_code == 200, moved.text
    assert moved.json()["results"][0]["ok"] is True
    created_at = client.get(f"{PAPER_PREFIX}/task/{paper_id}/lens-workspace").json()["paper_created_at"]
    saved = client.put(
        f"{PAPER_PREFIX}/task/{paper_id}/lens-workspace",
        json={"base_version": 0, "paper_created_at": created_at, "workspace": _lens_workspace()},
    )
    assert saved.status_code == 200, saved.text
    write_translation_store(user.username, paper_id, _translation(1))
    write_translation_store(user.username, paper_id, _translation(2))
    conversation = _create_conversation(client, f"paper/{paper_id}", chat_title)
    return {
        "client": client,
        "paper_id": paper_id,
        "title": title,
        "course_id": course_id,
        "conversation": conversation,
        "pdf_file_name": f"{name.lower().replace(' ', '-')}.pdf",
    }


def _upload_pdf(client, name: str = "Parsing Paper") -> dict:
    response = client.post(
        f"{PAPER_PREFIX}/upload",
        data={"display_name": name},
        files={"pdf_file": (f"{name.lower().replace(' ', '-')}.pdf", b"%PDF-1.4 fake", "application/pdf")},
    )
    assert response.status_code == 200, response.text
    return response.json()


def _artifact_versions_dir(username: str, paper_id: str, kind: str = "paper.translation") -> str:
    return os.path.join(
        resolve_user_task_folder(username, paper_id),
        ".artifacts",
        "structured",
        kind,
    )


def _object_prefix(path: str) -> str:
    key = UniversalFileHandler._get_s3_key_from_path(path)
    assert key is not None
    return key.rstrip("/") + "/"


def _assert_path_absent(path: str) -> None:
    assert not Path(path).exists()
    if use_object_storage():
        key = UniversalFileHandler._get_s3_key_from_path(path)
        assert key is not None
        assert S3Service().get_object_bytes(key, strict=True) is None


def _workspace_rows_for_id(username: str, paper_id: str) -> list[dict]:
    rows = _artifact_index_rows(username)
    return [
        row
        for table_rows in rows.values()
        for row in table_rows
        if row["workspace"].endswith(f"/{paper_id}")
    ]


def test_deleted_paper_is_hidden_and_all_files_stay_byte_identical(learner):
    state = _prepare_paper(learner)
    client, paper_id = state["client"], state["paper_id"]
    before = _snapshot(learner)

    groups_before = {
        group["type"]: group["items"]
        for group in client.get(
            "/api/search", params={"q": "TrashProbe", "types": "paper,conversation"}
        ).json()["groups"]
    }
    assert [item["id"] for item in groups_before["paper"]] == [paper_id]
    assert [
        (item["note_id"], item["note_kind"]) for item in groups_before["conversation"]
    ] == [(paper_id, "paper")]

    response = client.delete(f"{PAPER_PREFIX}/task/{paper_id}")

    assert response.status_code == 200, response.text
    assert response.json()["success"] is True
    assert response.json()["restorable"] is True
    assert response.json()["task_id"] == paper_id
    assert _snapshot(learner) == before
    assert all(item["task_id"] != paper_id for item in client.get(f"{PAPER_PREFIX}/list").json())
    groups = {
        group["type"]: group
        for group in client.get(
            "/api/search", params={"q": "TrashProbe", "types": "paper,conversation"}
        ).json()["groups"]
    }
    assert groups["paper"]["status"] == "ok" and groups["paper"]["items"] == []
    assert groups["conversation"]["status"] == "ok" and groups["conversation"]["items"] == []
    assert client.get("/api/conversations/").json() == []
    assert client.get("/api/conversations/", params={"note_id": f"paper/{paper_id}"}).json() == []

    links = (
        ("GET", f"{PAPER_PREFIX}/task/{paper_id}/markdown/note.md"),
        ("GET", f"{PAPER_PREFIX}/task/{paper_id}/file/{state['pdf_file_name']}"),
        ("GET", f"{PAPER_PREFIX}/task/{paper_id}/file/note.md"),
        ("GET", f"{PAPER_PREFIX}/task/{paper_id}/pdf-manifest"),
        ("GET", f"{PAPER_PREFIX}/task/{paper_id}/mineru-layout"),
        ("GET", f"{PAPER_PREFIX}/task/{paper_id}/lens-workspace"),
        ("GET", f"{PAPER_PREFIX}/task/{paper_id}/translations?file_name=note.md"),
    )
    for method, url in links:
        assert client.request(method, url).status_code == 404, url
    for export_url in (f"{PAPER_PREFIX}/export/html", f"{PAPER_PREFIX}/export/pdf"):
        exported = client.post(export_url, json={"task_id": paper_id, "html": "<p>x</p>"})
        assert exported.status_code == 404, export_url

    entries = _paper_trash_entries(client)
    assert len(entries) == 1
    assert entries[0]["id"] == paper_id
    assert entries[0]["name"] == PAPER_TITLE
    assert entries[0]["days_left"] == 7


def test_restored_paper_matches_its_state_before_delete(learner):
    state = _prepare_paper(learner)
    client, paper_id = state["client"], state["paper_id"]
    legacy_key = f"{paper_id}-note.md"
    legacy_before = _create_conversation(client, legacy_key, "Legacy Key Before", "old key", "old answer")
    assert (
        client.get(f"/api/conversations/{legacy_before['id']}").json()["note_id"]
        == f"paper/{paper_id}"
    )
    before_files = _stored_files(learner.username)
    before_item = _paper_item(client, paper_id)
    before_lens = client.get(f"{PAPER_PREFIX}/task/{paper_id}/lens-workspace").json()
    before_translations = client.get(
        f"{PAPER_PREFIX}/task/{paper_id}/translations", params={"file_name": "note.md"}
    ).json()
    before_conversations = client.get("/api/conversations/").json()
    before_details = {
        row["id"]: client.get(f"/api/conversations/{row['id']}").json()
        for row in before_conversations
    }
    before_rows = _artifact_index_rows(learner.username)
    before_tasks = _task_rows(learner.clerk_user_id)
    before_chat_rows = _chat_rows(learner.clerk_user_id)
    assert client.delete(f"{PAPER_PREFIX}/task/{paper_id}").status_code == 200

    restored = client.post(f"{TRASH_PREFIX}/paper/{paper_id}/restore")

    assert restored.status_code == 200, restored.text
    assert restored.json()["success"] is True
    assert _stored_files(learner.username) == before_files
    restored_item = _paper_item(client, paper_id)
    assert restored_item["display_name"] == before_item["display_name"] == PAPER_TITLE
    assert restored_item["course_id"] == before_item["course_id"] == state["course_id"]
    assert client.get(f"{PAPER_PREFIX}/task/{paper_id}/lens-workspace").json() == before_lens
    assert (
        client.get(
            f"{PAPER_PREFIX}/task/{paper_id}/translations", params={"file_name": "note.md"}
        ).json()
        == before_translations
    )
    assert client.get("/api/conversations/").json() == before_conversations
    for row in before_conversations:
        assert client.get(f"/api/conversations/{row['id']}").json() == before_details[row["id"]]
    assert _artifact_index_rows(learner.username) == before_rows
    assert _task_rows(learner.clerk_user_id) == before_tasks
    assert _chat_rows(learner.clerk_user_id) == before_chat_rows
    assert _paper_trash_entries(client) == []

    legacy_after = _create_conversation(client, legacy_key, "Legacy Key After", "old key", "new answer")
    assert (
        client.get(f"/api/conversations/{legacy_after['id']}").json()["note_id"]
        == f"paper/{paper_id}"
    )


def test_deleting_and_restoring_twice_answers_404(learner):
    state = _prepare_paper(learner)
    client, paper_id = state["client"], state["paper_id"]

    assert client.delete(f"{PAPER_PREFIX}/task/{paper_id}").status_code == 200
    assert client.delete(f"{PAPER_PREFIX}/task/{paper_id}").status_code == 404
    assert len(_paper_trash_entries(client)) == 1
    assert client.post(f"{TRASH_PREFIX}/paper/{paper_id}/restore").status_code == 200
    assert client.post(f"{TRASH_PREFIX}/paper/{paper_id}/restore").status_code == 404


def test_other_learner_cannot_delete_restore_purge_or_read_a_paper(learner, other_learner):
    state = _prepare_paper(learner)
    client, paper_id = state["client"], state["paper_id"]
    other = other_learner.client()

    assert other.delete(f"{PAPER_PREFIX}/task/{paper_id}").status_code == 404
    for url in (
        f"{PAPER_PREFIX}/task/{paper_id}/markdown/note.md",
        f"{PAPER_PREFIX}/task/{paper_id}/file/{state['pdf_file_name']}",
        f"{PAPER_PREFIX}/task/{paper_id}/pdf-manifest",
        f"{PAPER_PREFIX}/task/{paper_id}/mineru-layout",
        f"{PAPER_PREFIX}/task/{paper_id}/lens-workspace",
        f"{PAPER_PREFIX}/task/{paper_id}/translations?file_name=note.md",
    ):
        assert other.get(url).status_code == 404, url
    assert other.post(
        f"{PAPER_PREFIX}/export/html", json={"task_id": paper_id, "html": "<p>x</p>"}
    ).status_code == 404
    assert any(item["task_id"] == paper_id for item in client.get(f"{PAPER_PREFIX}/list").json())

    before_files = _stored_files(learner.username)
    assert client.delete(f"{PAPER_PREFIX}/task/{paper_id}").status_code == 200
    before_marker = _paper_trash_entries(client)

    assert other.post(f"{TRASH_PREFIX}/paper/{paper_id}/restore").status_code == 404
    assert other.delete(f"{TRASH_PREFIX}/paper/{paper_id}").status_code == 404
    assert other.get(f"{PAPER_PREFIX}/task/{paper_id}/markdown/note.md").status_code == 404
    assert all(item["task_id"] != paper_id for item in other.get(f"{PAPER_PREFIX}/list").json())
    assert _paper_trash_entries(other) == []
    assert _stored_files(learner.username) == before_files
    assert [
        (entry["kind"], entry["id"], entry["name"], entry["days_left"])
        for entry in _paper_trash_entries(client)
    ] == [
        (entry["kind"], entry["id"], entry["name"], entry["days_left"])
        for entry in before_marker
    ]
    assert get_trash_store().is_trashed(learner.clerk_user_id, "paper", paper_id) is True
    assert client.post(f"{TRASH_PREFIX}/paper/{paper_id}/restore").status_code == 200


def test_deleting_a_parsing_paper_cancels_the_task_and_restores_for_retry(
    learner, dispatched, monkeypatch
):
    client = learner.client()
    upload = _upload_pdf(client, "Parsing Delete Paper")
    paper_id, task_id = upload["document_id"], upload["task_id"]

    deleted = client.delete(f"{PAPER_PREFIX}/task/{paper_id}")

    assert deleted.status_code == 200, deleted.text
    assert deleted.json()["restorable"] is True
    task = task_manager.get_task(task_id)
    assert task is not None and task.status is TaskStatus.CANCELLED
    calls: list[object] = []

    class NeverMinerU:
        def __init__(self, *args, **kwargs) -> None:
            pass

        def parse_pdf(self, *args, **kwargs):
            calls.append((args, kwargs))
            raise AssertionError("the worker must not call MinerU for a trashed paper")

    monkeypatch.setattr(parse_job, "MinerUClient", NeverMinerU)
    parse_job.run_paper_parse(task_id)
    assert calls == []
    assert task_manager.get_task(task_id).status is TaskStatus.CANCELLED

    restored = client.post(f"{TRASH_PREFIX}/paper/{paper_id}/restore")
    assert restored.status_code == 200, restored.text
    item = next(
        item for item in client.get(f"{PAPER_PREFIX}/list").json() if item["task_id"] == paper_id
    )
    assert item["parse_status"] == "failed"
    retry = client.post(f"{PAPER_PREFIX}/task/{paper_id}/parse/retry")
    assert retry.status_code == 200, retry.text
    new_task_id = retry.json()["task_id"]
    assert new_task_id != task_id
    assert dispatched[-1] == new_task_id
    assert task_manager.get_task(new_task_id).status is TaskStatus.PENDING


def test_failure_to_write_the_trash_marker_answers_500_and_a_retry_delete_succeeds(
    learner, monkeypatch
):
    client = learner.client()
    paper_id = upload_paper(client, "Marker Failure Paper")
    before_files = _stored_files(learner.username)
    real_trash_artifact = trash.trash_artifact
    attempts = {"count": 0}

    def flaky_trash_artifact(*args, **kwargs) -> bool:
        attempts["count"] += 1
        if attempts["count"] == 1:
            raise RuntimeError("trash marker store unavailable")
        return real_trash_artifact(*args, **kwargs)

    monkeypatch.setattr(trash, "trash_artifact", flaky_trash_artifact)

    failed = client.delete(f"{PAPER_PREFIX}/task/{paper_id}")
    assert failed.status_code == 500, failed.text
    assert any(item["task_id"] == paper_id for item in client.get(f"{PAPER_PREFIX}/list").json())
    assert _stored_files(learner.username) == before_files
    assert get_trash_store().is_trashed(learner.clerk_user_id, "paper", paper_id) is False

    retry = client.delete(f"{PAPER_PREFIX}/task/{paper_id}")
    assert retry.status_code == 200, retry.text
    assert get_trash_store().is_trashed(learner.clerk_user_id, "paper", paper_id) is True
    assert all(item["task_id"] != paper_id for item in client.get(f"{PAPER_PREFIX}/list").json())


def _age_paper_row(user: Learner, paper_id: str, days: int) -> None:
    with Session(engine) as session:
        session.execute(
            text(
                "UPDATE artifact_trash SET deleted_at = CURRENT_TIMESTAMP - CAST(:days AS interval) "
                "WHERE clerk_user_id = :user AND kind = 'paper' AND item_id = :id"
            ),
            {"user": user.clerk_user_id, "id": paper_id, "days": f"{days} days"},
        )
        session.commit()


def test_expired_paper_is_purged_while_a_recent_trashed_paper_is_kept(learner):
    client = learner.client()
    expired = _prepare_paper(
        learner,
        name="Expired Paper",
        title="Expired Title",
        course_name="Expired Course",
        chat_title="Expired Chat",
    )
    recent = _prepare_paper(
        learner,
        name="Recent Paper",
        title="Recent Title",
        course_name="Recent Course",
        chat_title="Recent Chat",
    )
    expired_id = expired["paper_id"]
    recent_id = recent["paper_id"]
    expired_parse_task = _add_task_row(learner, "paper_parse", "failed", expired_id)
    recent_parse_task = _add_task_row(learner, "paper_parse", "failed", recent_id)
    assert client.delete(f"{PAPER_PREFIX}/task/{expired_id}").status_code == 200
    assert client.delete(f"{PAPER_PREFIX}/task/{recent_id}").status_code == 200
    _age_paper_row(learner, expired_id, 8)
    _age_paper_row(learner, recent_id, 6)

    outcome = trash.purge_expired(learner.clerk_user_id)

    assert (outcome.purged, outcome.failed) == (1, 0)
    _assert_path_absent(str(resolve_document_dir(learner.username, expired_id)))
    assert not Path(resolve_user_task_folder(learner.username, expired_id)).exists()
    assert not Path(_artifact_versions_dir(learner.username, expired_id)).exists()
    _assert_path_absent(get_translation_store_path(learner.username, expired_id))
    _assert_path_absent(get_lens_workspace_path(learner.username, expired_id))
    if use_object_storage():
        s3 = S3Service()
        assert s3.list_files_strict(prefix=f"users/{learner.username}/tasks/{expired_id}/") == []
        assert (
            s3.list_files_strict(prefix=build_paper_reader_s3_prefix(learner.username, expired_id) + "/")
            == []
        )
    assert _workspace_rows_for_id(learner.username, expired_id) == []
    assert task_manager.get_task(expired_parse_task) is None
    assert client.get(f"/api/conversations/{expired['conversation']['id']}").status_code == 404
    assert not get_trash_store().is_trashed(learner.clerk_user_id, "paper", expired_id)

    assert Path(resolve_document_dir(learner.username, recent_id)).is_dir()
    assert Path(_artifact_versions_dir(learner.username, recent_id)).is_dir()
    assert list(Path(_artifact_versions_dir(learner.username, recent_id)).rglob("*.json"))
    assert UniversalFileHandler.read_file(get_translation_store_path(learner.username, recent_id), strict=True)
    assert UniversalFileHandler.read_file(get_lens_workspace_path(learner.username, recent_id), strict=True)
    if use_object_storage():
        s3 = S3Service()
        assert s3.list_files_strict(prefix=build_paper_reader_s3_prefix(learner.username, recent_id) + "/")
        assert s3.list_files_strict(prefix=_object_prefix(_artifact_versions_dir(learner.username, recent_id)))
    assert _workspace_rows_for_id(learner.username, recent_id)
    assert task_manager.get_task(recent_parse_task) is not None
    assert client.get(f"/api/conversations/{recent['conversation']['id']}").status_code == 200
    entries = _paper_trash_entries(client)
    assert [(entry["id"], entry["days_left"]) for entry in entries] == [(recent_id, 1)]


_PURGE_FAILURES = ("paper-object", "task-row-delete")


def _inject_purge_failure(monkeypatch, user: Learner, paper_id: str, mode: str) -> None:
    if mode == "paper-object":
        real_delete = S3Service.delete_file
        paper_prefix = build_paper_reader_s3_prefix(user.username, paper_id) + "/"
        failed = {"once": False}

        def flaky_delete(self, key, *args, **kwargs) -> bool:
            if not failed["once"] and str(key).startswith(paper_prefix) and str(key).endswith("/note.md"):
                failed["once"] = True
                return False
            return real_delete(self, key, *args, **kwargs)

        monkeypatch.setattr(S3Service, "delete_file", flaky_delete)
        return
    real_delete_tasks = trash_service.task_manager.delete_tasks_by_folder
    failed = {"once": False}

    def flaky_delete_tasks(*args, **kwargs):
        if not failed["once"]:
            failed["once"] = True
            raise RuntimeError("task rows unavailable")
        return real_delete_tasks(*args, **kwargs)

    monkeypatch.setattr(trash_service.task_manager, "delete_tasks_by_folder", flaky_delete_tasks)


@pytest.mark.parametrize("failure", _PURGE_FAILURES)
def test_failed_permanent_delete_keeps_the_item_and_a_retry_finishes_cleanly(
    learner, monkeypatch, failure
):
    state = _prepare_paper(
        learner,
        name="Purge Target Paper",
        title="Purge Target Title",
        course_name="Purge Course",
        chat_title="Purge Chat",
    )
    client, paper_id = state["client"], state["paper_id"]
    parse_task_id = _add_task_row(learner, "paper_parse", "failed", paper_id)
    assert client.delete(f"{PAPER_PREFIX}/task/{paper_id}").status_code == 200

    _inject_purge_failure(monkeypatch, learner, paper_id, failure)

    first = client.delete(f"{TRASH_PREFIX}/paper/{paper_id}")

    assert first.status_code == 503, first.text
    assert get_trash_store().is_trashed(learner.clerk_user_id, "paper", paper_id) is True
    assert all(item["task_id"] != paper_id for item in client.get(f"{PAPER_PREFIX}/list").json())
    assert client.get(f"{PAPER_PREFIX}/task/{paper_id}/markdown/note.md").status_code == 404
    assert client.post(f"{TRASH_PREFIX}/paper/{paper_id}/restore").status_code == 404

    second = client.delete(f"{TRASH_PREFIX}/paper/{paper_id}")
    assert second.status_code == 200, second.text
    assert not get_trash_store().is_trashed(learner.clerk_user_id, "paper", paper_id)
    assert not Path(resolve_document_dir(learner.username, paper_id)).exists()
    assert not Path(resolve_user_task_folder(learner.username, paper_id)).exists()
    if use_object_storage():
        s3 = S3Service()
        assert s3.list_files_strict(prefix=build_paper_reader_s3_prefix(learner.username, paper_id) + "/") == []
        assert s3.list_files_strict(prefix=f"users/{learner.username}/tasks/{paper_id}/") == []
    _assert_path_absent(get_translation_store_path(learner.username, paper_id))
    _assert_path_absent(get_lens_workspace_path(learner.username, paper_id))
    assert not Path(_artifact_versions_dir(learner.username, paper_id)).exists()
    assert _workspace_rows_for_id(learner.username, paper_id) == []
    assert task_manager.get_task(parse_task_id) is None
    assert client.get(f"/api/conversations/{state['conversation']['id']}").status_code == 404
    assert client.get("/api/conversations/").json() == []

    new_id = upload_paper(client, "Purge Target Paper")
    assert new_id == paper_id
    fresh = _paper_item(client, paper_id)
    assert fresh["display_name"] == "Purge Target Paper"
    assert fresh["course_id"] is None
    lens = client.get(f"{PAPER_PREFIX}/task/{paper_id}/lens-workspace").json()
    assert lens["version"] == 0 and lens["workspace"] == _empty_lens_workspace()
    translations = client.get(
        f"{PAPER_PREFIX}/task/{paper_id}/translations", params={"file_name": "note.md"}
    ).json()
    assert translations["translations"] == {}
    assert client.get("/api/conversations/").json() == []
    old_key = f"{paper_id}-note.md"
    assert client.post("/api/conversations/", json={"note_id": old_key}).status_code == 409
    assert client.get("/api/html_notes/chat-note-ids").json()[old_key] is None
    assert client.post("/api/conversations/", json={"note_id": f"paper/{paper_id}"}).status_code == 200


def test_same_id_note_files_versions_and_slides_row_survive_paper_trash_lifecycle(learner):
    client = learner.client()
    paper_id = upload_paper(client, "Shared Id Paper")
    learner.put_note(paper_id, MARKDOWN)
    tasks_dir = resolve_user_task_folder(learner.username, paper_id)
    note_path = os.path.join(tasks_dir, "note.md")
    record_note_final(tasks_dir, MARKDOWN, file_name="note.md", producer="user:edit", force_new=True)
    slides_task_id = _add_task_row(learner, "slides", "failed", paper_id)
    store = get_artifact_store()
    workspace = workspace_for_task_folder(tasks_dir)
    note_bytes = Path(note_path).read_bytes()

    assert all(note["task_id"] != paper_id for note in client.get("/api/html_notes/list").json())
    assert store.head(workspace, "note.final", "note") is not None

    assert client.delete(f"{PAPER_PREFIX}/task/{paper_id}").status_code == 200
    assert Path(note_path).read_bytes() == note_bytes
    assert store.head(workspace, "note.final", "note") is not None
    assert any(row["id"] == slides_task_id for row in _task_rows(learner.clerk_user_id))

    assert client.post(f"{TRASH_PREFIX}/paper/{paper_id}/restore").status_code == 200
    assert Path(note_path).read_bytes() == note_bytes
    assert store.head(workspace, "note.final", "note") is not None
    assert any(row["id"] == slides_task_id for row in _task_rows(learner.clerk_user_id))

    assert client.delete(f"{PAPER_PREFIX}/task/{paper_id}").status_code == 200
    assert client.delete(f"{TRASH_PREFIX}/paper/{paper_id}").status_code == 200

    assert Path(note_path).read_bytes() == note_bytes
    assert Path(resolve_user_task_folder(learner.username, paper_id)).is_dir()
    assert store.head(workspace, "note.final", "note") is not None
    assert any(
        row["kind"] == "note.final"
        for row in _artifact_index_rows(learner.username)["artifacts"]
        if row["workspace"].endswith(f"/tasks/{paper_id}")
    )
    assert any(row["id"] == slides_task_id for row in _task_rows(learner.clerk_user_id))
    listed = client.get("/api/html_notes/list").json()
    assert any(note["task_id"] == paper_id for note in listed)


def test_empty_trash_removes_the_measured_paper_files_and_attachments(learner: Learner) -> None:
    state = _prepare_paper(learner)
    client, paper_id = state["client"], state["paper_id"]
    learner.put_note(paper_id, MARKDOWN)
    attachment = save_attachment(learner.username, "question.txt", b"question")
    with Session(engine) as session:
        message = session.get(ChatMessage, state["conversation"]["user_message_id"])
        assert message is not None
        message.extra_metadata = {"attachments": [{"id": attachment.id}]}
        session.add(message)
        session.commit()
    assert client.delete(f"{PAPER_PREFIX}/task/{paper_id}").status_code == 200

    def inventory() -> dict[str, int]:
        if use_object_storage():
            return {
                item["name"]: item["size"]
                for item in S3Service().list_files_strict(prefix=f"users/{learner.username}/")
            }
        root = Path(get_user_base_dir(learner.username))
        return {str(path): path.stat().st_size for path in root.rglob("*") if path.is_file()}

    before = inventory()
    measured = trash.item_files(
        StoredFiles.load(learner.username), learner.clerk_user_id, learner.username, "paper", paper_id
    )
    for kind in ("paper.translation", "paper.annotations"):
        assert sum(f"/.artifacts/structured/{kind}/" in key for key in measured) >= 2
    assert sum(f"/chat_attachments/{attachment.id}/" in key for key in measured) == 2
    assert all(not key.endswith(f"/tasks/{paper_id}/note.md") for key in measured)

    emptied = client.delete(f"{TRASH_PREFIX}/")
    assert emptied.status_code == 200, emptied.text
    assert emptied.json() == {"success": True, "purged": 1}
    after = inventory()
    assert measured == {key: size for key, size in before.items() if key not in after}
    assert not get_trash_store().is_trashed(learner.clerk_user_id, "paper", paper_id)
    assert not Path(resolve_document_dir(learner.username, paper_id)).exists()
    assert client.get(f"{PAPER_PREFIX}/list").json() == []


def test_paper_stays_readable_while_a_same_id_note_is_in_the_note_trash(learner):
    client = learner.client()
    paper_id = upload_paper(client, "Readable Paper")
    learner.put_note(paper_id, MARKDOWN)

    assert trash.trash_note(learner.username, learner.clerk_user_id, paper_id) is True

    assert get_trash_store().is_note_trashed(learner.clerk_user_id, paper_id) is True
    listed = client.get(f"{PAPER_PREFIX}/list").json()
    assert any(item["task_id"] == paper_id and item["display_name"] == "Readable Paper" for item in listed)
    markdown = client.get(f"{PAPER_PREFIX}/task/{paper_id}/markdown/note.md")
    assert markdown.status_code == 200, markdown.text
    assert "Readable Paper" in markdown.text
    assert client.get(f"{PAPER_PREFIX}/task/{paper_id}/pdf-manifest").status_code == 200
    assert client.get(f"{PAPER_PREFIX}/task/{paper_id}/mineru-layout").status_code == 200
    assert client.get(f"{PAPER_PREFIX}/task/{paper_id}/lens-workspace").status_code == 200


def test_restored_paper_accepts_a_save_with_the_original_created_at_and_version(learner):
    state = _prepare_paper(learner)
    client, paper_id = state["client"], state["paper_id"]
    before_item = _paper_item(client, paper_id)
    before_lens = client.get(f"{PAPER_PREFIX}/task/{paper_id}/lens-workspace").json()
    assert before_item["created_at"]
    assert before_lens["version"] == 1
    assert before_lens["paper_created_at"] == before_item["created_at"]
    assert client.delete(f"{PAPER_PREFIX}/task/{paper_id}").status_code == 200

    restored = client.post(f"{TRASH_PREFIX}/paper/{paper_id}/restore")

    assert restored.status_code == 200, restored.text
    assert _paper_item(client, paper_id)["created_at"] == before_item["created_at"]
    updated = {**before_lens["workspace"], "notes": {"p1-b1": "Edited after restore"}}
    saved = client.put(
        f"{PAPER_PREFIX}/task/{paper_id}/lens-workspace",
        json={
            "base_version": 1,
            "paper_created_at": before_item["created_at"],
            "workspace": updated,
        },
    )
    assert saved.status_code == 200, saved.text
    assert saved.json()["version"] == 2
    assert saved.json()["paper_created_at"] == before_item["created_at"]
    assert client.get(f"{PAPER_PREFIX}/task/{paper_id}/lens-workspace").json()["workspace"] == updated


def test_a_paper_uploaded_again_under_the_same_id_rejects_saves_from_the_old_one(learner):
    client = learner.client()
    paper_id = upload_paper(client, "Replaced Paper")
    old_created_at = _paper_item(client, paper_id)["created_at"]
    assert old_created_at
    old_saved = client.put(
        f"{PAPER_PREFIX}/task/{paper_id}/lens-workspace",
        json={
            "base_version": 0,
            "paper_created_at": old_created_at,
            "workspace": _lens_workspace("old-selection"),
        },
    )
    assert old_saved.status_code == 200, old_saved.text
    assert old_saved.json()["version"] == 1
    assert client.delete(f"{PAPER_PREFIX}/task/{paper_id}").status_code == 200
    purged = client.delete(f"{TRASH_PREFIX}/paper/{paper_id}")
    assert purged.status_code == 200, purged.text

    new_id = upload_paper(client, "Replaced Paper")
    assert new_id == paper_id
    new_created_at = _paper_item(client, paper_id)["created_at"]
    assert new_created_at and new_created_at != old_created_at
    new_saved = client.put(
        f"{PAPER_PREFIX}/task/{paper_id}/lens-workspace",
        json={
            "base_version": 0,
            "paper_created_at": new_created_at,
            "workspace": _lens_workspace("new-selection"),
        },
    )
    assert new_saved.status_code == 200, new_saved.text
    assert new_saved.json()["version"] == 1

    before = client.get(f"{PAPER_PREFIX}/task/{paper_id}/lens-workspace").json()
    stale = client.put(
        f"{PAPER_PREFIX}/task/{paper_id}/lens-workspace",
        json={
            "base_version": 1,
            "paper_created_at": old_created_at,
            "workspace": _lens_workspace("old-selection"),
        },
    )

    assert stale.status_code == 409
    assert stale.json()["detail"] == {"reason": "paper_replaced", "current_version": 1}
    after = client.get(f"{PAPER_PREFIX}/task/{paper_id}/lens-workspace").json()
    assert after == before
    assert after["version"] == 1
    assert [entry["id"] for entry in after["workspace"]["annotations"]] == ["new-selection"]
