from __future__ import annotations

import json
import os
from contextlib import ExitStack
from hashlib import sha256
from io import BytesIO
from pathlib import Path
from unittest.mock import MagicMock, patch
from uuid import uuid4

from botocore.exceptions import ClientError
from fastapi.testclient import TestClient
from sqlmodel import Session, select

from app.auth.service import create_access_token
from app.core.config import settings
from app.core.db import engine
from app.core.db_models import AuthUser, NoteFolder, TaskJob
from app.main import app


def _create_user(username: str, clerk_user_id: str) -> None:
    with Session(engine) as session:
        existing = session.exec(select(AuthUser).where(AuthUser.clerk_user_id == clerk_user_id)).first()
        if existing is None:
            session.add(
                AuthUser(
                    clerk_user_id=clerk_user_id,
                    username=username,
                    role="user",
                    token_balance=1000.0,
                )
            )
            session.commit()


def _auth_client(username: str, clerk_user_id: str) -> TestClient:
    client = TestClient(app)
    token = create_access_token(clerk_user_id=clerk_user_id, username=username)
    client.cookies.set(settings.AUTH_COOKIE_NAME, token)
    return client


def _task_dir(root: str, username: str, task_id: str) -> str:
    return os.path.join(root, username, task_id)


def _tasks_root(root: str, username: str) -> str:
    return os.path.join(root, username)


def _write_source_note(root: str, username: str, task_id: str) -> None:
    task_dir = _task_dir(root, username, task_id)
    os.makedirs(task_dir, exist_ok=True)
    fixture_path = Path(__file__).parents[1] / "fixtures" / "citation-navigation-note.md"
    content = fixture_path.read_text(encoding="utf-8")
    content += "\n![Slide image](slides_img/page-2.png)\n\n![Video frame](frames/frame-1.png)\n"
    with open(os.path.join(task_dir, "note.md"), "w", encoding="utf-8") as handle:
        handle.write(content)


def _find_imported_markdown_file(task_dir: str) -> str:
    markdown_files = sorted(name for name in os.listdir(task_dir) if name.endswith(".md"))
    assert markdown_files, f"No markdown file found in {task_dir}"
    return os.path.join(task_dir, markdown_files[0])


def _create_imported_task(root: str, username: str, clerk_user_id: str, task_id: str) -> str:
    task_dir = _task_dir(root, username, task_id)
    os.makedirs(task_dir, exist_ok=True)
    note_path = os.path.join(task_dir, "imported.md")
    with open(note_path, "w", encoding="utf-8") as handle:
        handle.write(
            '# Imported note\n\n'
            '<span data-shared-citation-placeholder="" data-page="2" data-label="p.2">Upload a PDF.</span>\n'
        )

    with Session(engine) as session:
        session.add(
            TaskJob(
                id=task_id,
                clerk_user_id=clerk_user_id,
                type="shared_note",
                status="completed",
                short_id=task_id,
                display_name="Imported note",
                shared_source_task_id=f"source-{task_id}",
            )
        )
        session.commit()
    return note_path


def _pdf_s3() -> MagicMock:
    s3 = MagicMock()
    s3.bucket_name = "test-bucket"
    s3.get_object_metadata.return_value = {"size": 128, "last_modified": None}
    s3.s3_client.get_object.return_value = {"Body": BytesIO(b"%PDF-")}
    s3.put_object_bytes.return_value = True
    return s3


def _local_storage_patches(root: str) -> ExitStack:
    stack = ExitStack()
    stack.enter_context(patch("app.notes.share_helpers._use_object_storage", return_value=False))
    stack.enter_context(patch("app.notes.note_helpers._use_object_storage", return_value=False))
    stack.enter_context(
        patch("app.notes.share_helpers.get_user_tasks_dir", side_effect=lambda username: _tasks_root(root, username))
    )
    stack.enter_context(
        patch(
            "app.notes.share_helpers.resolve_user_task_folder",
            side_effect=lambda username, task_id: _task_dir(root, username, task_id),
        )
    )
    stack.enter_context(
        patch(
            "app.notes.note_helpers.resolve_user_task_folder",
            side_effect=lambda username, task_id: _task_dir(root, username, task_id),
        )
    )
    return stack


def test_share_title_and_public_content_use_the_same_newest_visible_note(tmp_path):
    suffix = uuid4().hex[:8]
    username = f"share_owner_{suffix}"
    clerk_user_id = f"clerk_share_owner_{suffix}"
    task_id = f"share-source-{suffix}"
    _create_user(username, clerk_user_id)
    task_dir = _task_dir(str(tmp_path), username, task_id)
    os.makedirs(task_dir, exist_ok=True)
    for file_name, content, mtime in (
        ("Older.md", "# Older\n\nolder body\n", 1000),
        (".hidden.md", "# Hidden\n\nhidden body\n", 4000),
        ("Newest.md", "# Newest\n\nnewest body\n", 3000),
    ):
        path = os.path.join(task_dir, file_name)
        with open(path, "w", encoding="utf-8") as handle:
            handle.write(content)
        os.utime(path, (mtime, mtime))
    owner_client = _auth_client(username, clerk_user_id)
    public_client = TestClient(app)

    with _local_storage_patches(str(tmp_path)):
        created = owner_client.post(f"/api/html_notes/task/{task_id}/share", json={"duration_days": 7})
        assert created.status_code == 200
        assert created.json()["title"] == "Newest"

        status = owner_client.get(f"/api/html_notes/task/{task_id}/share")
        assert status.status_code == 200
        assert status.json()["title"] == "Newest"

        public = public_client.get(f"/api/html_notes/shared/{created.json()['share_id']}")
        assert public.status_code == 200
        assert public.json()["title"] == "Newest"
        assert "newest body" in public.json()["content"]
        assert "hidden body" not in public.json()["content"]

        listed = owner_client.get("/api/html_notes/shares")
        assert listed.status_code == 200
        assert [row["title"] for row in listed.json()] == ["Newest"]


def _s3_share_mocks(objects: list[dict], contents: dict[str, str]) -> MagicMock:
    s3 = MagicMock()
    s3.bucket_name = "test-bucket"

    def list_files(prefix):
        return [obj for obj in objects if obj["name"].startswith(prefix)]

    s3.list_files.side_effect = list_files
    s3.list_files_strict.side_effect = list_files
    s3.s3_client.get_object.side_effect = lambda **kwargs: {
        "Body": BytesIO(contents[kwargs["Key"]].encode("utf-8"))
    }
    return s3


def _s3_share_patches(s3: MagicMock) -> ExitStack:
    stack = ExitStack()
    stack.enter_context(patch("app.notes.share_helpers._use_object_storage", return_value=True))
    stack.enter_context(patch("app.notes.note_helpers._use_object_storage", return_value=True))
    stack.enter_context(patch("app.notes.share_helpers.S3Service", return_value=s3))
    stack.enter_context(patch("app.notes.note_helpers.S3Service", return_value=s3))
    stack.enter_context(patch("app.notes.share_helpers.paper_document_ids", return_value=set()))
    stack.enter_context(patch("app.notes.trash.paper_document_ids", return_value=set()))
    return stack


def test_share_s3_title_and_public_content_use_only_formal_prefix():
    from datetime import datetime, timezone

    suffix = uuid4().hex[:8]
    username = f"share_owner_{suffix}"
    clerk_user_id = f"clerk_share_owner_{suffix}"
    task_id = f"share-source-{suffix}"
    _create_user(username, clerk_user_id)
    formal_prefix = f"users/{username}/tasks/{task_id}/"
    formal_key = f"{formal_prefix}B.md"
    legacy_key = f"users/{username}/task/{task_id}/Old.md"
    objects = [
        {"name": f"{formal_prefix}.hidden.md", "last_modified": datetime(2026, 7, 1, tzinfo=timezone.utc)},
        {"name": f"{formal_prefix}A.md", "last_modified": datetime(2026, 1, 1, tzinfo=timezone.utc)},
        {"name": formal_key, "last_modified": datetime(2026, 6, 1, tzinfo=timezone.utc)},
        {"name": legacy_key, "last_modified": datetime(2026, 8, 1, tzinfo=timezone.utc)},
    ]
    s3 = _s3_share_mocks(
        objects,
        {
            f"{formal_prefix}A.md": "# A\n\na body\n",
            formal_key: "# B\n\nb body\n",
            f"{formal_prefix}.hidden.md": "# Hidden\n\nhidden body\n",
            legacy_key: "# Old\n\nold body\n",
        },
    )
    owner_client = _auth_client(username, clerk_user_id)
    public_client = TestClient(app)

    with _s3_share_patches(s3):
        created = owner_client.post(f"/api/html_notes/task/{task_id}/share", json={"duration_days": 7})
        assert created.status_code == 200, created.text
        assert created.json()["title"] == "B"

        status = owner_client.get(f"/api/html_notes/task/{task_id}/share")
        assert status.status_code == 200
        assert status.json()["title"] == "B"

        public = public_client.get(f"/api/html_notes/shared/{created.json()['share_id']}")
        assert public.status_code == 200
        assert public.json()["title"] == "B"
        assert "b body" in public.json()["content"]
        assert "old body" not in public.json()["content"]
        assert "hidden body" not in public.json()["content"]

        listed = owner_client.get("/api/html_notes/shares")
        assert listed.status_code == 200
        assert [row["title"] for row in listed.json()] == ["B"]

    assert {call.kwargs.get("prefix") for call in s3.list_files_strict.call_args_list} == {
        formal_prefix,
        f"users/{username}/tasks/",
    }
    s3.s3_client.get_object.assert_called_once_with(Bucket="test-bucket", Key=formal_key)


def test_share_list_uses_one_s3_prefix_scan_and_keeps_owner_and_paper_filters():
    from datetime import datetime, timezone

    suffix = uuid4().hex[:8]
    username = f"share_owner_{suffix}"
    clerk_user_id = f"clerk_share_owner_{suffix}"
    other_username = f"share_other_{suffix}"
    other_clerk_user_id = f"clerk_share_other_{suffix}"
    first_task = f"share-first-{suffix}"
    second_task = f"share-second-{suffix}"
    paper_task = f"share-paper-{suffix}"
    other_task = f"share-other-{suffix}"
    _create_user(username, clerk_user_id)
    _create_user(other_username, other_clerk_user_id)
    first_prefix = f"users/{username}/tasks/{first_task}/"
    second_prefix = f"users/{username}/tasks/{second_task}/"
    paper_prefix = f"users/{username}/tasks/{paper_task}/"
    other_prefix = f"users/{other_username}/tasks/{other_task}/"
    objects = [
        {"name": f"{first_prefix}A.md", "last_modified": datetime(2026, 1, 1, tzinfo=timezone.utc)},
        {"name": f"{first_prefix}B.md", "last_modified": datetime(2026, 6, 1, tzinfo=timezone.utc)},
        {"name": f"{second_prefix}Second.md", "last_modified": datetime(2026, 2, 1, tzinfo=timezone.utc)},
        {"name": f"{paper_prefix}Paper.md", "last_modified": datetime(2026, 3, 1, tzinfo=timezone.utc)},
        {"name": f"{other_prefix}Other.md", "last_modified": datetime(2026, 4, 1, tzinfo=timezone.utc)},
    ]
    s3 = _s3_share_mocks(
        objects,
        {
            f"{first_prefix}A.md": "# A\n\na body\n",
            f"{first_prefix}B.md": "# B\n\nb body\n",
            f"{second_prefix}Second.md": "# Second\n\nsecond body\n",
            f"{paper_prefix}Paper.md": "# Paper\n\npaper body\n",
            f"{other_prefix}Other.md": "# Other\n\nother body\n",
        },
    )
    owner_client = _auth_client(username, clerk_user_id)
    other_client = _auth_client(other_username, other_clerk_user_id)

    with _s3_share_patches(s3):
        for task_id in (first_task, second_task, paper_task):
            assert owner_client.post(
                f"/api/html_notes/task/{task_id}/share", json={"duration_days": 7}
            ).status_code == 200
        assert other_client.post(
            f"/api/html_notes/task/{other_task}/share", json={"duration_days": 7}
        ).status_code == 200

        s3.list_files_strict.reset_mock()
        with patch("app.notes.share_helpers.paper_document_ids", return_value={paper_task}):
            listed = owner_client.get("/api/html_notes/shares")

        assert listed.status_code == 200
        assert sorted(row["title"] for row in listed.json()) == ["B", "Second"]
        assert [call.kwargs.get("prefix") for call in s3.list_files_strict.call_args_list] == [
            f"users/{username}/tasks/"
        ]


def test_share_s3_listing_timeout_returns_503_for_shares_status_and_public_read():
    from datetime import datetime, timezone

    suffix = uuid4().hex[:8]
    username = f"share_owner_{suffix}"
    clerk_user_id = f"clerk_share_owner_{suffix}"
    task_id = f"share-source-{suffix}"
    _create_user(username, clerk_user_id)
    prefix = f"users/{username}/tasks/{task_id}/"
    key = f"{prefix}Note.md"
    s3 = _s3_share_mocks(
        [{"name": key, "last_modified": datetime(2026, 1, 1, tzinfo=timezone.utc)}],
        {key: "# Note\n\nnote body\n"},
    )
    owner_client = _auth_client(username, clerk_user_id)
    public_client = TestClient(app)

    with _s3_share_patches(s3):
        created = owner_client.post(f"/api/html_notes/task/{task_id}/share", json={"duration_days": 7})
        assert created.status_code == 200
        token = created.json()["share_id"]

        s3.list_files_strict.side_effect = TimeoutError("S3 list timed out")

        listed = owner_client.get("/api/html_notes/shares")
        assert listed.status_code == 503

        status = owner_client.get(f"/api/html_notes/task/{task_id}/share")
        assert status.status_code == 503

        public = public_client.get(f"/api/html_notes/shared/{token}")
        assert public.status_code == 503

        created_again = owner_client.post(f"/api/html_notes/task/{task_id}/share", json={"duration_days": 7})
        assert created_again.status_code == 503


def test_share_creation_rejects_legacy_only_s3_prefix():
    from datetime import datetime, timezone

    suffix = uuid4().hex[:8]
    username = f"share_owner_{suffix}"
    clerk_user_id = f"clerk_share_owner_{suffix}"
    task_id = f"share-source-{suffix}"
    _create_user(username, clerk_user_id)
    formal_prefix = f"users/{username}/tasks/{task_id}/"
    legacy_key = f"users/{username}/task/{task_id}/Old.md"
    s3 = _s3_share_mocks(
        [{"name": legacy_key, "last_modified": datetime(2026, 6, 1, tzinfo=timezone.utc)}],
        {legacy_key: "# Old\n\nold body\n"},
    )
    s3.s3_client.get_object.side_effect = AssertionError("legacy prefix content must not be read")
    owner_client = _auth_client(username, clerk_user_id)

    with _s3_share_patches(s3):
        response = owner_client.post(f"/api/html_notes/task/{task_id}/share", json={"duration_days": 7})

    assert response.status_code == 404
    assert [call.kwargs.get("prefix") for call in s3.list_files_strict.call_args_list] == [formal_prefix]
    s3.s3_client.get_object.assert_not_called()


def test_share_create_and_public_read_flow(tmp_path):
    suffix = uuid4().hex[:8]
    owner_username = f"share_owner_{suffix}"
    owner_clerk = f"clerk_share_owner_{suffix}"
    source_task_id = f"share-source-{suffix}"

    _create_user(owner_username, owner_clerk)
    _write_source_note(str(tmp_path), owner_username, source_task_id)
    owner_client = _auth_client(owner_username, owner_clerk)
    public_client = TestClient(app)

    with _local_storage_patches(str(tmp_path)):
        create_response = owner_client.post(f"/api/html_notes/task/{source_task_id}/share", json={"duration_days": 7})
        assert create_response.status_code == 200
        token = create_response.json()["share_id"]
        assert create_response.json()["share_path"] == f"/shared/{token}"

        status_response = owner_client.get(f"/api/html_notes/task/{source_task_id}/share")
        assert status_response.status_code == 200
        assert status_response.json()["is_active"] is True

        public_response = public_client.get(f"/api/html_notes/shared/{token}")
        assert public_response.status_code == 200
        assert "PDF reference hidden" in public_response.json()["content"]
        assert "Locked media" in public_response.json()["content"]

        missing_response = public_client.get("/api/html_notes/shared/not-a-real-share-id")
        assert missing_response.status_code == 404


def test_share_import_requires_auth_and_creates_placeholder_note(tmp_path):
    suffix = uuid4().hex[:8]
    owner_username = f"share_owner_{suffix}"
    owner_clerk = f"clerk_share_owner_{suffix}"
    viewer_username = f"share_viewer_{suffix}"
    viewer_clerk = f"clerk_share_viewer_{suffix}"
    source_task_id = f"share-source-{suffix}"

    _create_user(owner_username, owner_clerk)
    _create_user(viewer_username, viewer_clerk)
    _write_source_note(str(tmp_path), owner_username, source_task_id)

    owner_client = _auth_client(owner_username, owner_clerk)
    viewer_client = _auth_client(viewer_username, viewer_clerk)
    public_client = TestClient(app)

    with _local_storage_patches(str(tmp_path)):
        token = owner_client.post(f"/api/html_notes/task/{source_task_id}/share", json={"duration_days": 7}).json()["share_id"]

        unauthenticated_import = public_client.post(f"/api/html_notes/shared/{token}/import")
        assert unauthenticated_import.status_code in (401, 403)

        import_response = viewer_client.post(f"/api/html_notes/shared/{token}/import")
        assert import_response.status_code == 200
        imported_task_id = import_response.json()["imported_task_id"]

        imported_note_path = _find_imported_markdown_file(_task_dir(str(tmp_path), viewer_username, imported_task_id))
        assert os.path.exists(imported_note_path)

        imported_content = open(imported_note_path, encoding="utf-8").read()
        assert "data-shared-citation-placeholder" in imported_content
        assert "data-shared-media-placeholder" in imported_content

        with Session(engine) as session:
            imported_task = session.get(TaskJob, imported_task_id)
            assert imported_task is not None
            assert imported_task.shared_source_task_id == source_task_id
            shared_folder = session.exec(
                select(NoteFolder).where(
                    NoteFolder.clerk_user_id == viewer_clerk,
                    NoteFolder.name == "Shared Notes",
                )
            ).first()
            assert shared_folder is not None


def test_share_import_does_not_reuse_a_paper_folder_with_the_shared_name(tmp_path):
    suffix = uuid4().hex[:8]
    owner_username = f"share_owner_{suffix}"
    owner_clerk = f"clerk_share_owner_{suffix}"
    viewer_username = f"share_viewer_{suffix}"
    viewer_clerk = f"clerk_share_viewer_{suffix}"
    source_task_id = f"share-source-{suffix}"

    _create_user(owner_username, owner_clerk)
    _create_user(viewer_username, viewer_clerk)
    _write_source_note(str(tmp_path), owner_username, source_task_id)
    with Session(engine) as session:
        paper_folder = NoteFolder(clerk_user_id=viewer_clerk, name="Shared Notes", kind="paper")
        session.add(paper_folder)
        session.commit()
        paper_folder_id = paper_folder.id

    owner_client = _auth_client(owner_username, owner_clerk)
    viewer_client = _auth_client(viewer_username, viewer_clerk)

    with _local_storage_patches(str(tmp_path)):
        token = owner_client.post(f"/api/html_notes/task/{source_task_id}/share", json={"duration_days": 7}).json()["share_id"]
        import_response = viewer_client.post(f"/api/html_notes/shared/{token}/import")
        assert import_response.status_code == 200
        imported_task_id = import_response.json()["imported_task_id"]

    with Session(engine) as session:
        imported_task = session.get(TaskJob, imported_task_id)
        assert imported_task is not None
        assert imported_task.folder_id != paper_folder_id
        shared_folder = session.get(NoteFolder, imported_task.folder_id)
        assert shared_folder is not None
        assert (shared_folder.name, shared_folder.kind) == ("Shared Notes", "note")


def test_share_media_rebuild_restores_references_for_imported_note(tmp_path):
    suffix = uuid4().hex[:8]
    owner_username = f"share_owner_{suffix}"
    owner_clerk = f"clerk_share_owner_{suffix}"
    viewer_username = f"share_viewer_{suffix}"
    viewer_clerk = f"clerk_share_viewer_{suffix}"
    source_task_id = f"share-source-{suffix}"

    _create_user(owner_username, owner_clerk)
    _create_user(viewer_username, viewer_clerk)
    _write_source_note(str(tmp_path), owner_username, source_task_id)

    owner_client = _auth_client(owner_username, owner_clerk)
    viewer_client = _auth_client(viewer_username, viewer_clerk)

    with _local_storage_patches(str(tmp_path)):
        token = owner_client.post(f"/api/html_notes/task/{source_task_id}/share", json={"duration_days": 7}).json()["share_id"]
        import_response = viewer_client.post(f"/api/html_notes/shared/{token}/import")
        imported_task_id = import_response.json()["imported_task_id"]

        viewer_task_dir = _task_dir(str(tmp_path), viewer_username, imported_task_id)
        os.makedirs(os.path.join(viewer_task_dir, "slides_img"), exist_ok=True)
        os.makedirs(os.path.join(viewer_task_dir, "frames"), exist_ok=True)

        with open(os.path.join(viewer_task_dir, "slides_img", "page-2.png"), "wb") as handle:
            handle.write(b"png")
        with open(os.path.join(viewer_task_dir, "frames", "frame-1.png"), "wb") as handle:
            handle.write(b"png")
        with open(os.path.join(viewer_task_dir, "pdf_manifest.json"), "w", encoding="utf-8") as handle:
            json.dump({"hash123": {"pages": 10}}, handle)

        rebuild_response = viewer_client.post(f"/api/html_notes/task/{imported_task_id}/shared-media/rebuild")
        assert rebuild_response.status_code == 200
        assert rebuild_response.json()["restored_citations"] >= 1
        assert rebuild_response.json()["restored_media"] >= 2

        imported_note_path = _find_imported_markdown_file(viewer_task_dir)
        rebuilt_content = open(imported_note_path, encoding="utf-8").read()
        assert '<span data-citation="" data-hash="hash123" data-page="2" data-label="p.2"></span>' in rebuilt_content
        assert "slides_img/page-2.png" in rebuilt_content
        assert "frames/frame-1.png" in rebuilt_content

        content_response = viewer_client.get(f"/api/html_notes/task/{imported_task_id}/content")
        assert content_response.status_code == 200
        assert content_response.json()["content"] == rebuilt_content

        denied_response = owner_client.post(f"/api/html_notes/task/{source_task_id}/shared-media/rebuild")
        assert denied_response.status_code == 404


def test_shared_note_writes_return_retryable_503_when_the_note_lock_times_out(tmp_path):
    from app.persistence.locking import NamedLockTimeout

    suffix = uuid4().hex[:8]
    owner_username = f"share_lock_owner_{suffix}"
    owner_clerk = f"clerk_share_lock_owner_{suffix}"
    viewer_username = f"share_lock_viewer_{suffix}"
    viewer_clerk = f"clerk_share_lock_viewer_{suffix}"
    source_task_id = f"share-lock-source-{suffix}"

    _create_user(owner_username, owner_clerk)
    _create_user(viewer_username, viewer_clerk)
    _write_source_note(str(tmp_path), owner_username, source_task_id)

    owner_client = _auth_client(owner_username, owner_clerk)
    viewer_client = _auth_client(viewer_username, viewer_clerk)
    busy = NamedLockTimeout("note:viewer:shared")

    with _local_storage_patches(str(tmp_path)):
        token = owner_client.post(f"/api/html_notes/task/{source_task_id}/share", json={"duration_days": 7}).json()["share_id"]
        with patch("app.notes.note_store.save_note", side_effect=busy):
            import_response = viewer_client.post(f"/api/html_notes/shared/{token}/import")
        assert import_response.status_code == 503
        assert import_response.headers["Retry-After"] == "1"

        imported_task_id = viewer_client.post(f"/api/html_notes/shared/{token}/import").json()["imported_task_id"]
        changed = ("changed content", {"citations": 0, "media": 0})
        with (
            patch("app.notes.share_routes.rebuild_shared_media_references", return_value=changed),
            patch(
                "app.notes.share_routes.attach_shared_pdf_file",
                return_value=("abc12345", "abc12345.pdf", {}),
            ),
            patch("app.notes.note_store.save_note", side_effect=busy),
        ):
            rebuild_response = viewer_client.post(f"/api/html_notes/task/{imported_task_id}/shared-media/rebuild")
            pdf_response = viewer_client.post(
                f"/api/html_notes/task/{imported_task_id}/shared-media/pdf",
                json={
                    "s3_key": f"users/{viewer_username}/tasks/{imported_task_id}/source.pdf",
                    "original_name": "source.pdf",
                },
            )
        assert rebuild_response.status_code == 503
        assert rebuild_response.headers["Retry-After"] == "1"
        assert pdf_response.status_code == 503
        assert pdf_response.headers["Retry-After"] == "1"

        with patch("app.notes.share_routes.named_lock", side_effect=busy):
            share_response = owner_client.post(
                f"/api/html_notes/task/{source_task_id}/share", json={"duration_days": 7}
            )
        assert share_response.status_code == 503
        assert share_response.headers["Retry-After"] == "1"


def test_attach_shared_pdf_creates_renderable_manifest_without_a_parse_task(tmp_path):
    suffix = uuid4().hex[:8]
    username = f"shared_pdf_{suffix}"
    clerk_user_id = f"clerk_shared_pdf_{suffix}"
    task_id = f"shared-import-{suffix}"
    original_name = "calculus source.pdf"
    expected_hash = sha256(original_name.encode("utf-8")).hexdigest()[:8]
    source_key = f"users/{username}/tasks/{task_id}/{original_name}"

    _create_user(username, clerk_user_id)
    note_path = _create_imported_task(str(tmp_path), username, clerk_user_id, task_id)
    client = _auth_client(username, clerk_user_id)
    s3 = _pdf_s3()

    with _local_storage_patches(str(tmp_path)), patch("app.notes.share_helpers.S3Service", return_value=s3):
        response = client.post(
            f"/api/html_notes/task/{task_id}/shared-media/pdf",
            json={"s3_key": source_key, "original_name": original_name},
        )

    assert response.status_code == 200
    assert response.json() == {
        "success": True,
        "pdf_hash": expected_hash,
        "original_name": original_name,
        "hash_name": f"{expected_hash}.pdf",
        "restored_citations": 1,
    }
    s3.s3_client.copy_object.assert_called_once_with(
        Bucket="test-bucket",
        CopySource={"Bucket": "test-bucket", "Key": source_key},
        Key=f"users/{username}/tasks/{task_id}/{expected_hash}.pdf",
        ContentType="application/pdf",
        MetadataDirective="REPLACE",
    )
    manifest_call = s3.put_object_bytes.call_args
    assert manifest_call.args[0] == f"users/{username}/tasks/{task_id}/pdf_manifest.json"
    assert json.loads(manifest_call.args[1]) == {
        expected_hash: {
            "original_name": original_name,
            "hash_name": f"{expected_hash}.pdf",
            "pages": 0,
        }
    }
    assert 'data-citation=""' in open(note_path, encoding="utf-8").read()

    with Session(engine) as session:
        tasks = session.exec(select(TaskJob).where(TaskJob.clerk_user_id == clerk_user_id)).all()
        assert [task.id for task in tasks] == [task_id]


def test_attach_shared_pdf_rebuilds_the_latest_note_after_an_intervening_save(tmp_path):
    suffix = uuid4().hex[:8]
    username = f"shared_pdf_concurrent_{suffix}"
    clerk_user_id = f"clerk_shared_pdf_concurrent_{suffix}"
    task_id = f"shared-import-{suffix}"
    original_name = "calculus.pdf"
    expected_hash = sha256(original_name.encode("utf-8")).hexdigest()[:8]
    source_key = f"users/{username}/tasks/{task_id}/{original_name}"

    _create_user(username, clerk_user_id)
    note_path = _create_imported_task(str(tmp_path), username, clerk_user_id, task_id)
    client = _auth_client(username, clerk_user_id)
    manifest = {
        expected_hash: {
            "original_name": original_name,
            "hash_name": f"{expected_hash}.pdf",
            "pages": 0,
        }
    }

    def attach_after_user_save(*_args):
        with open(note_path, "w", encoding="utf-8") as handle:
            handle.write(
                "# User's latest edit\n\n"
                "Keep this sentence.\n\n"
                '<span data-shared-citation-placeholder="" data-page="2" data-label="p.2">Upload a PDF.</span>\n'
            )
        return expected_hash, f"{expected_hash}.pdf", manifest

    with _local_storage_patches(str(tmp_path)), patch(
        "app.notes.share_routes.attach_shared_pdf_file",
        side_effect=attach_after_user_save,
    ):
        response = client.post(
            f"/api/html_notes/task/{task_id}/shared-media/pdf",
            json={"s3_key": source_key, "original_name": original_name},
        )

    assert response.status_code == 200
    saved_content = open(note_path, encoding="utf-8").read()
    assert "# User's latest edit" in saved_content
    assert "Keep this sentence." in saved_content
    assert 'data-citation=""' in saved_content


def test_attach_shared_pdf_rejects_video_and_cross_task_keys_before_storage(tmp_path):
    suffix = uuid4().hex[:8]
    username = f"shared_pdf_reject_{suffix}"
    clerk_user_id = f"clerk_shared_pdf_reject_{suffix}"
    task_id = f"shared-import-{suffix}"

    _create_user(username, clerk_user_id)
    _create_imported_task(str(tmp_path), username, clerk_user_id, task_id)
    client = _auth_client(username, clerk_user_id)
    s3 = _pdf_s3()

    with _local_storage_patches(str(tmp_path)), patch("app.notes.share_helpers.S3Service", return_value=s3):
        video_response = client.post(
            f"/api/html_notes/task/{task_id}/shared-media/pdf",
            json={
                "s3_key": f"users/{username}/tasks/{task_id}/lecture.mp4",
                "original_name": "lecture.mp4",
            },
        )
        cross_task_response = client.post(
            f"/api/html_notes/task/{task_id}/shared-media/pdf",
            json={
                "s3_key": f"users/{username}/tasks/another-task/calculus.pdf",
                "original_name": "calculus.pdf",
            },
        )

    assert video_response.status_code == 400
    assert "PDF" in video_response.json()["detail"]
    assert cross_task_response.status_code == 403
    s3.get_object_metadata.assert_not_called()


def test_attach_shared_pdf_does_not_mutate_note_when_manifest_write_fails(tmp_path):
    suffix = uuid4().hex[:8]
    username = f"shared_pdf_failure_{suffix}"
    clerk_user_id = f"clerk_shared_pdf_failure_{suffix}"
    task_id = f"shared-import-{suffix}"
    original_name = "calculus.pdf"
    expected_hash = sha256(original_name.encode("utf-8")).hexdigest()[:8]

    _create_user(username, clerk_user_id)
    note_path = _create_imported_task(str(tmp_path), username, clerk_user_id, task_id)
    original_note = open(note_path, encoding="utf-8").read()
    client = _auth_client(username, clerk_user_id)
    s3 = _pdf_s3()
    s3.put_object_bytes.return_value = False

    with _local_storage_patches(str(tmp_path)), patch("app.notes.share_helpers.S3Service", return_value=s3):
        response = client.post(
            f"/api/html_notes/task/{task_id}/shared-media/pdf",
            json={
                "s3_key": f"users/{username}/tasks/{task_id}/{original_name}",
                "original_name": original_name,
            },
        )

    assert response.status_code == 502
    assert open(note_path, encoding="utf-8").read() == original_note
    s3.delete_file.assert_called_once_with(f"users/{username}/tasks/{task_id}/{expected_hash}.pdf")


def test_attach_shared_pdf_rejects_spoofed_pdf_bytes_and_another_users_task(tmp_path):
    suffix = uuid4().hex[:8]
    owner_username = f"shared_pdf_owner_{suffix}"
    owner_clerk = f"clerk_shared_pdf_owner_{suffix}"
    other_username = f"shared_pdf_other_{suffix}"
    other_clerk = f"clerk_shared_pdf_other_{suffix}"
    task_id = f"shared-import-{suffix}"
    original_name = "spoofed.pdf"

    _create_user(owner_username, owner_clerk)
    _create_user(other_username, other_clerk)
    _create_imported_task(str(tmp_path), owner_username, owner_clerk, task_id)
    owner_client = _auth_client(owner_username, owner_clerk)
    other_client = _auth_client(other_username, other_clerk)
    s3 = _pdf_s3()
    s3.s3_client.get_object.return_value = {"Body": BytesIO(b"video")}

    with _local_storage_patches(str(tmp_path)), patch("app.notes.share_helpers.S3Service", return_value=s3):
        spoofed_response = owner_client.post(
            f"/api/html_notes/task/{task_id}/shared-media/pdf",
            json={
                "s3_key": f"users/{owner_username}/tasks/{task_id}/{original_name}",
                "original_name": original_name,
            },
        )
        denied_response = other_client.post(
            f"/api/html_notes/task/{task_id}/shared-media/pdf",
            json={
                "s3_key": f"users/{other_username}/tasks/{task_id}/{original_name}",
                "original_name": original_name,
            },
        )

    assert spoofed_response.status_code == 400
    assert "valid PDF" in spoofed_response.json()["detail"]
    assert denied_response.status_code == 404
    s3.s3_client.copy_object.assert_not_called()


def _rds_resuming_error() -> ClientError:
    return ClientError(
        {"Error": {"Code": "DatabaseResumingException", "Message": "Database is resuming"}},
        operation_name="BeginTransaction",
    )


class _FakeRdsDataClient:
    def __init__(self, *, share_row: dict | None = None, resuming: bool = True) -> None:
        self.resuming = resuming
        self.share_row = share_row
        self.statements: list[str] = []
        self.begin_attempts = 0
        self._transaction_id = 0

    def begin_transaction(self, **_kwargs):
        self.begin_attempts += 1
        if self.resuming:
            raise _rds_resuming_error()
        self._transaction_id += 1
        return {"transactionId": f"tx-{self._transaction_id}"}

    def commit_transaction(self, **_kwargs):
        return {}

    def rollback_transaction(self, **_kwargs):
        return {}

    def execute_statement(self, **kwargs):
        sql = str(kwargs.get("sql", ""))
        self.statements.append(sql)
        if "RETURNING visit_count" in sql:
            return {"columnMetadata": [{"name": "visit_count"}], "records": [[{"longValue": 1}]]}
        if sql.lstrip().upper().startswith("SELECT") and self.share_row is not None:
            columns = list(self.share_row)
            return {
                "columnMetadata": [{"name": name} for name in columns],
                "records": [[self.share_row[name] for name in columns]],
            }
        return {"columnMetadata": [], "records": []}


def _data_api_share_row() -> dict:
    return {
        "source_task_id": {"stringValue": "task-1"},
        "owner_clerk_user_id": {"stringValue": "clerk-owner"},
        "is_active": {"booleanValue": True},
        "expires_at": {"isNull": True},
        "created_at": {"stringValue": "2026-01-01T00:00:00+00:00"},
        "updated_at": {"stringValue": "2026-01-01T00:00:00+00:00"},
        "token": {"stringValue": "share-token"},
        "visit_count": {"longValue": 0},
        "last_visited_at": {"isNull": True},
    }


def _data_api_database(client: _FakeRdsDataClient):
    from app.persistence.data_api import DataApiDatabase

    return DataApiDatabase(
        client,
        resource_arn="arn:aws:rds:ap-southeast-1:123456789012:cluster:test",
        secret_arn="arn:aws:secretsmanager:ap-southeast-1:123456789012:secret:test",
        database="skiplec",
        sleep=lambda _: None,
    )


def test_public_read_returns_retryable_503_while_database_resumes(monkeypatch):
    from app.persistence import note_shares as data_api_note_shares

    monkeypatch.setattr(settings, "PERSISTENCE_BACKEND", "data_api")
    rds_client = _FakeRdsDataClient(resuming=True)
    database = _data_api_database(rds_client)
    monkeypatch.setattr(data_api_note_shares, "_database", lambda: database)
    public_client = TestClient(app)

    response = public_client.get("/api/html_notes/shared/share-token")

    assert response.status_code == 503
    assert response.json() == {"detail": "Database is resuming"}
    assert response.headers["Retry-After"] == "2"
    assert response.headers["Cache-Control"] == "no-store"
    assert rds_client.begin_attempts == 3
    assert not any(sql.lstrip().upper().startswith("UPDATE") for sql in rds_client.statements)


def test_public_read_retries_after_database_resumes(monkeypatch):
    from app.notes import share_routes
    from app.persistence import note_shares as data_api_note_shares

    monkeypatch.setattr(settings, "PERSISTENCE_BACKEND", "data_api")
    rds_client = _FakeRdsDataClient(share_row=_data_api_share_row(), resuming=True)
    database = _data_api_database(rds_client)
    monkeypatch.setattr(data_api_note_shares, "_database", lambda: database)
    monkeypatch.setattr(share_routes, "_require_untrashed_source", lambda share: None)
    monkeypatch.setattr(share_routes, "_data_api_owner_username", lambda clerk_user_id: "owner")
    monkeypatch.setattr(
        share_routes,
        "find_note_file",
        lambda username, task_id: ("Note.md", "markdown", "# Note\n\nnote body\n"),
    )
    public_client = TestClient(app)

    first = public_client.get("/api/html_notes/shared/share-token")
    assert first.status_code == 503
    assert first.json() == {"detail": "Database is resuming"}
    assert first.headers["Retry-After"] == "2"
    assert first.headers["Cache-Control"] == "no-store"
    assert rds_client.statements == []

    rds_client.resuming = False
    second = public_client.get("/api/html_notes/shared/share-token")

    assert second.status_code == 200
    assert second.json()["title"] == "Note"
    assert "note body" in second.json()["content"]
    updates = [sql for sql in rds_client.statements if sql.lstrip().upper().startswith("UPDATE")]
    assert len(updates) == 1
    assert "visit_count" in updates[0]


def test_shared_import_returns_retryable_503_while_database_resumes(monkeypatch):
    from app.persistence import note_shares as data_api_note_shares

    suffix = uuid4().hex[:8]
    username = f"share_import_{suffix}"
    clerk_user_id = f"clerk_share_import_{suffix}"
    _create_user(username, clerk_user_id)
    viewer_client = _auth_client(username, clerk_user_id)

    monkeypatch.setattr(settings, "PERSISTENCE_BACKEND", "data_api")
    rds_client = _FakeRdsDataClient(resuming=True)
    database = _data_api_database(rds_client)
    monkeypatch.setattr(data_api_note_shares, "_database", lambda: database)

    response = viewer_client.post("/api/html_notes/shared/share-token/import")

    assert response.status_code == 503
    assert response.json() == {"detail": "Database is resuming"}
    assert response.headers["Retry-After"] == "2"
    assert response.headers["Cache-Control"] == "no-store"
    assert rds_client.statements == []
