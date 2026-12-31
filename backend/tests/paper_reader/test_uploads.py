import asyncio
import json
import threading
from contextlib import contextmanager
from datetime import datetime, timezone
from io import BytesIO
from pathlib import Path, PurePosixPath
from unittest.mock import MagicMock, patch

import pytest

from app.kernel.artifacts import get_artifact_store, read_json_artifact, workspace_for_task_folder
from tests.pdf_factory import Page, make_pdf


@contextmanager
def _remote_upload(root: Path, username: str, uploaded: dict[str, bytes], *, succeed: bool = True):
    """Wire UniversalFileHandler uploads to an in-memory key map for remote-storage tests."""
    from app.paper_reader.storage_service import build_paper_reader_s3_key
    from app.shared.path_helper import UniversalFileHandler

    def key_for(path: str) -> str:
        relative = Path(path).relative_to(root)
        return build_paper_reader_s3_key(
            username,
            relative.parts[0],
            PurePosixPath(*relative.parts[1:]).as_posix(),
        )

    def upload(path: str, content_type: str | None = None) -> bool:
        if not succeed:
            return False
        uploaded[key_for(path)] = Path(path).read_bytes()
        return True

    s3 = MagicMock()

    def read_object(key, *_args, **_kwargs):
        return uploaded.get(key)

    def object_metadata(key, *_args, **_kwargs):
        data = uploaded.get(key)
        if data is None:
            return None
        return {"size": len(data), "last_modified": None}

    s3.get_object_bytes.side_effect = read_object
    s3.get_object_metadata.side_effect = object_metadata

    with (
        patch.object(UniversalFileHandler, "_get_s3_key_from_path", side_effect=key_for),
        patch.object(UniversalFileHandler, "upload_file", side_effect=upload),
        patch("app.paper_reader.storage_service.S3Service", return_value=s3),
    ):
        yield


def _mineru_payload(text: str = "Uploaded paper paragraph.") -> dict:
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


def test_upload_paper_reader_pair_creates_document_folder(authenticated_client, test_data_dir):
    with (
        patch("app.paper_reader.storage_service.get_paper_reader_root_dir", return_value=str(test_data_dir)),
        patch("app.paper_reader.storage_service.use_object_storage", return_value=False),
    ):
        response = authenticated_client.post(
            "/api/paper_reader/upload",
            data={"display_name": "My LLM Paper"},
            files={
                "pdf_file": ("llm-paper.pdf", BytesIO(b"%PDF-1.4 fake"), "application/pdf"),
                "json_file": (
                    "llm-paper.json",
                    BytesIO(json.dumps(_mineru_payload()).encode("utf-8")),
                    "application/json",
                ),
            },
        )

    assert response.status_code == 200
    data = response.json()
    assert data["display_name"] == "My LLM Paper"
    assert data["file_name"] == "note.md"
    assert data["task_id"].startswith("my-llm-paper-")
    assert data["storage_prefix"].startswith("users/testuser")
    assert data["storage_prefix"].endswith(f"/PaperReader/{data['task_id']}")
    assert data["pdf_file_name"] == "llm-paper.pdf"
    assert data["json_file_name"] == "llm-paper.json"

    document_dir = test_data_dir / data["task_id"]
    assert (document_dir / "llm-paper.pdf").read_bytes() == b"%PDF-1.4 fake"
    stored_json = json.loads((document_dir / "llm-paper.json").read_text(encoding="utf-8"))
    assert stored_json["pdf_info"][0]["para_blocks"][0]["content"] == "Uploaded paper paragraph."
    assert (document_dir / "note.md").read_text(encoding="utf-8").startswith("# My LLM Paper")
    manifest = json.loads((document_dir / "pdf_manifest.json").read_text(encoding="utf-8"))
    pdf_hash = next(iter(manifest))
    assert manifest[pdf_hash]["original_name"] == "llm-paper.pdf"
    metadata = json.loads((document_dir / "paper_reader_metadata.json").read_text(encoding="utf-8"))
    assert metadata["storage_prefix"] == data["storage_prefix"]

    store = get_artifact_store()
    workspace = workspace_for_task_folder(str(document_dir))
    assert store.head(workspace, "source.paper", "llm-paper.pdf") is not None
    assert store.head(workspace, "source.paper_json", "llm-paper.json") is not None
    layout, layout_payload = read_json_artifact(str(document_dir), "paper.layout", "llm-paper.json")
    assert layout.status == "accepted"
    assert layout_payload["pages"][0]["blocks"][0]["text"] == "Uploaded paper paragraph."
    inputs = {entry["kind"] for entry in layout.input_lineage["inputs"]}
    assert inputs == {"source.paper", "source.paper_json"}


def test_upload_rejects_reserved_internal_json_file_name(authenticated_client, test_data_dir):
    with (
        patch("app.paper_reader.storage_service.get_paper_reader_root_dir", return_value=str(test_data_dir)),
        patch("app.paper_reader.storage_service.use_object_storage", return_value=False),
    ):
        response = authenticated_client.post(
            "/api/paper_reader/upload",
            data={"display_name": "Reserved JSON"},
            files={
                "pdf_file": ("reserved.pdf", BytesIO(b"%PDF-1.4 fake"), "application/pdf"),
                "json_file": (
                    "Paper_Reader_Metadata.JSON",
                    BytesIO(json.dumps(_mineru_payload()).encode("utf-8")),
                    "application/json",
                ),
            },
        )

    assert response.status_code == 400
    assert response.json()["detail"] == "Reserved JSON file name"
    assert not list(test_data_dir.iterdir())


def test_upload_rejects_pdf_whose_derived_json_name_is_reserved(authenticated_client, test_data_dir):
    with (
        patch("app.paper_reader.storage_service.get_paper_reader_root_dir", return_value=str(test_data_dir)),
        patch("app.paper_reader.storage_service.use_object_storage", return_value=False),
    ):
        response = authenticated_client.post(
            "/api/paper_reader/upload",
            files={"pdf_file": ("pdf_manifest.PDF", BytesIO(b"%PDF-1.4 fake"), "application/pdf")},
        )

    assert response.status_code == 422
    assert response.json()["detail"] == "Reserved PDF file name"
    assert not list(test_data_dir.iterdir())


def test_upload_paper_reader_pair_requires_display_name_for_mismatched_files(authenticated_client, test_data_dir):
    with (
        patch("app.paper_reader.storage_service.get_paper_reader_root_dir", return_value=str(test_data_dir)),
        patch("app.paper_reader.storage_service.use_object_storage", return_value=False),
    ):
        response = authenticated_client.post(
            "/api/paper_reader/upload",
            files={
                "pdf_file": ("paper-a.pdf", BytesIO(b"%PDF-1.4 fake"), "application/pdf"),
                "json_file": (
                    "paper-b.json",
                    BytesIO(json.dumps(_mineru_payload()).encode("utf-8")),
                    "application/json",
                ),
            },
        )

    assert response.status_code == 409
    detail = response.json()["detail"]
    assert detail["reason"] == "file_name_mismatch"
    assert detail["suggestions"] == ["paper-a", "paper-b"]


def test_uploaded_paper_reader_document_can_be_listed_and_read(authenticated_client, test_data_dir):
    with (
        patch("app.paper_reader.storage_service.get_paper_reader_root_dir", return_value=str(test_data_dir)),
        patch("app.paper_reader.storage_service.use_object_storage", return_value=False),
    ):
        upload = authenticated_client.post(
            "/api/paper_reader/upload",
            data={"display_name": "Stored Paper"},
            files={
                "pdf_file": ("stored.pdf", BytesIO(b"%PDF-1.4 fake"), "application/pdf"),
                "json_file": (
                    "stored.json",
                    BytesIO(json.dumps(_mineru_payload("Stored block text.")).encode("utf-8")),
                    "application/json",
                ),
            },
        )
        task_id = upload.json()["task_id"]

        list_response = authenticated_client.get("/api/paper_reader/list")
        markdown_response = authenticated_client.get(f"/api/paper_reader/task/{task_id}/markdown/note.md")
        manifest_response = authenticated_client.get(f"/api/paper_reader/task/{task_id}/pdf-manifest")
        layout_response = authenticated_client.get(f"/api/paper_reader/task/{task_id}/mineru-layout")

    assert list_response.status_code == 200
    assert any(item["task_id"] == task_id and item["display_name"] == "Stored Paper" for item in list_response.json())
    assert markdown_response.status_code == 200
    assert "Stored block text." in markdown_response.text
    assert manifest_response.status_code == 200
    assert next(iter(manifest_response.json().values()))["original_name"] == "stored.pdf"
    assert layout_response.status_code == 200
    assert layout_response.json()["pages"][0]["blocks"][0]["text"] == "Stored block text."


def test_uploaded_paper_reader_document_moves_to_trash_and_is_purged_for_good(
    authenticated_client, test_data_dir
):
    translation_path = test_data_dir / "paper_reader_translations.json"
    translation_path.write_text('{"blocks": {"block-1": {}}}', encoding="utf-8")
    with (
        patch("app.paper_reader.storage_service.get_paper_reader_root_dir", return_value=str(test_data_dir)),
        patch(
            "app.paper_reader.translation_service.get_translation_store_path",
            return_value=str(translation_path),
        ),
        patch("app.paper_reader.storage_service.use_object_storage", return_value=False),
        patch("app.paper_reader.trash_service.use_object_storage", return_value=False),
        patch("app.shared.document_ownership.use_object_storage", return_value=False),
        patch("app.shared.storage_utils.use_object_storage", return_value=False),
        patch("app.shared.path_helper.use_object_storage", return_value=False),
    ):
        upload = authenticated_client.post(
            "/api/paper_reader/upload",
            data={"display_name": "Disposable Paper"},
            files={
                "pdf_file": ("disposable.pdf", BytesIO(b"%PDF-1.4 fake"), "application/pdf"),
                "json_file": (
                    "disposable.json",
                    BytesIO(json.dumps(_mineru_payload()).encode("utf-8")),
                    "application/json",
                ),
            },
        )
        task_id = upload.json()["task_id"]
        document_dir = test_data_dir / task_id

        response = authenticated_client.delete(f"/api/paper_reader/task/{task_id}")
        list_after_trash = authenticated_client.get("/api/paper_reader/list")
        trash_entries = authenticated_client.get("/api/html_notes/trash/")

        assert response.status_code == 200
        assert response.json() == {
            "success": True,
            "message": f"Paper {task_id} moved to trash",
            "task_id": task_id,
            "restorable": True,
        }
        assert document_dir.exists()
        assert translation_path.exists()
        assert all(item["task_id"] != task_id for item in list_after_trash.json())
        paper_entries = [entry for entry in trash_entries.json() if entry["kind"] == "paper"]
        assert [(entry["id"], entry["name"]) for entry in paper_entries] == [(task_id, "Disposable Paper")]

        purged = authenticated_client.delete(f"/api/html_notes/trash/paper/{task_id}")

    assert purged.status_code == 200, purged.text
    assert not document_dir.exists()
    assert not translation_path.exists()
    from app.kernel.artifacts import get_artifact_store, workspace_for_task_folder

    workspace = workspace_for_task_folder(str(document_dir))
    assert get_artifact_store().list_heads(workspace) == []


def test_deleting_a_non_paper_document_is_not_found(authenticated_client):
    with (
        patch("app.paper_reader.document_routes.is_paper_reader_document", return_value=False),
        patch("app.paper_reader.document_routes.trash_paper") as mock_trash,
    ):
        response = authenticated_client.delete("/api/paper_reader/task/legacy-paper")

    assert response.status_code == 404
    mock_trash.assert_not_called()


def test_deleting_a_paper_runs_blocking_storage_work_outside_the_event_loop(authenticated_client):
    seen: dict[str, bool] = {}

    def check() -> bool:
        try:
            asyncio.get_running_loop()
            return True
        except RuntimeError:
            return False

    def fake_check(_username: str, _task_id: str) -> None:
        seen["check"] = check()

    def fake_trash(_username: str, _clerk_user_id: str, _task_id: str) -> bool:
        seen["trash"] = check()
        return True

    with (
        patch("app.paper_reader.document_routes.require_paper", side_effect=fake_check),
        patch("app.paper_reader.document_routes.trash_paper", side_effect=fake_trash),
    ):
        response = authenticated_client.delete("/api/paper_reader/task/task-blocking-delete")

    assert response.status_code == 200
    assert seen == {"check": False, "trash": False}


def test_upload_paper_reader_pair_writes_remote_keys_when_object_storage_is_enabled(
    authenticated_client_with_user, test_data_dir
):
    authenticated_client, username = authenticated_client_with_user
    uploaded: dict[str, bytes] = {}

    with (
        patch("app.paper_reader.storage_service.get_paper_reader_root_dir", return_value=str(test_data_dir)),
        patch("app.paper_reader.storage_service.use_object_storage", return_value=True),
        _remote_upload(test_data_dir, username, uploaded),
    ):
        response = authenticated_client.post(
            "/api/paper_reader/upload",
            data={"display_name": "Remote Paper"},
            files={
                "pdf_file": ("remote.pdf", BytesIO(b"%PDF-1.4 fake"), "application/pdf"),
                "json_file": (
                    "remote.json",
                    BytesIO(json.dumps(_mineru_payload()).encode("utf-8")),
                    "application/json",
                ),
            },
        )

    assert response.status_code == 200
    storage_prefix = response.json()["storage_prefix"]
    uploaded_keys = list(uploaded)
    assert f"{storage_prefix}/remote.pdf" in uploaded_keys
    assert f"{storage_prefix}/remote.json" in uploaded_keys
    assert f"{storage_prefix}/note.md" in uploaded_keys
    assert f"{storage_prefix}/pdf_manifest.json" in uploaded_keys
    assert f"{storage_prefix}/paper_reader_metadata.json" in uploaded_keys


def test_upload_reports_local_persistence_failure_as_500(authenticated_client, test_data_dir):
    from app.shared.path_helper import UniversalFileHandler

    with (
        patch("app.paper_reader.storage_service.get_paper_reader_root_dir", return_value=str(test_data_dir)),
        patch("app.paper_reader.storage_service.use_object_storage", return_value=False),
        patch.object(UniversalFileHandler, "write_bytes", return_value=False),
    ):
        response = authenticated_client.post(
            "/api/paper_reader/upload",
            data={"display_name": "Not Written"},
            files={
                "pdf_file": ("not-written.pdf", BytesIO(b"%PDF-1.4 fake"), "application/pdf"),
                "json_file": (
                    "not-written.json",
                    BytesIO(json.dumps(_mineru_payload()).encode("utf-8")),
                    "application/json",
                ),
            },
        )

    assert response.status_code == 500
    assert response.json()["detail"] == "Paper could not be persisted"


def test_upload_reports_unavailable_when_remote_persistence_fails(authenticated_client, test_data_dir):
    with (
        patch("app.paper_reader.storage_service.get_paper_reader_root_dir", return_value=str(test_data_dir)),
        patch("app.paper_reader.storage_service.use_object_storage", return_value=True),
        _remote_upload(test_data_dir, "testuser", {}, succeed=False),
    ):
        response = authenticated_client.post(
            "/api/paper_reader/upload",
            data={"display_name": "Not Durable Yet"},
            files={
                "pdf_file": ("not-durable.pdf", BytesIO(b"%PDF-1.4 fake"), "application/pdf"),
                "json_file": (
                    "not-durable.json",
                    BytesIO(json.dumps(_mineru_payload()).encode("utf-8")),
                    "application/json",
                ),
            },
        )

    assert response.status_code == 503
    assert response.json()["detail"] == "Paper could not be persisted to object storage"


def test_deleting_a_paper_leaves_remote_keys_until_it_is_purged(authenticated_client_with_user, test_data_dir):
    authenticated_client, username = authenticated_client_with_user
    uploaded: dict[str, bytes] = {}
    mock_s3 = MagicMock()
    mock_s3.delete_file.return_value = True
    mock_s3.get_object_bytes.side_effect = lambda key, *_args, **_kwargs: uploaded.get(key)

    with (
        _remote_upload(test_data_dir, username, uploaded),
        patch("app.paper_reader.storage_service.get_paper_reader_root_dir", return_value=str(test_data_dir)),
        patch("app.paper_reader.storage_service.use_object_storage", return_value=True),
        patch("app.paper_reader.trash_service.use_object_storage", return_value=True),
        patch("app.shared.document_ownership.use_object_storage", return_value=True),
        patch("app.shared.storage_utils.use_object_storage", return_value=True),
        patch("app.shared.path_helper.use_object_storage", return_value=True),
        patch("app.shared.path_helper.UniversalFileHandler.remove", return_value=True),
        patch("app.paper_reader.storage_service.S3Service", return_value=mock_s3),
        patch("app.paper_reader.trash_service.S3Service", return_value=mock_s3),
        patch("app.paper_reader.trash_service.purge_artifact_kind"),
    ):
        upload = authenticated_client.post(
            "/api/paper_reader/upload",
            data={"display_name": "Remote Disposable Paper"},
            files={
                "pdf_file": ("remote-disposable.pdf", BytesIO(b"%PDF-1.4 fake"), "application/pdf"),
                "json_file": (
                    "remote-disposable.json",
                    BytesIO(json.dumps(_mineru_payload()).encode("utf-8")),
                    "application/json",
                ),
            },
        )
        task_id = upload.json()["task_id"]
        prefix = f"{upload.json()['storage_prefix']}/"
        metadata_key = f"{prefix}paper_reader_metadata.json"
        remaining_keys = [
            f"{prefix}remote-disposable.pdf",
            f"{prefix}remote-disposable.json",
            f"{prefix}note.md",
            f"{prefix}pdf_manifest.json",
        ]
        mock_s3.list_files_strict.return_value = [
            {"name": metadata_key},
            *({"name": key} for key in remaining_keys),
        ]

        trashed = authenticated_client.delete(f"/api/paper_reader/task/{task_id}")
        assert trashed.status_code == 200
        mock_s3.delete_file.assert_not_called()

        response = authenticated_client.delete(f"/api/html_notes/trash/paper/{task_id}")

    assert response.status_code == 200, response.text
    deleted_keys = [call.args[0] for call in mock_s3.delete_file.call_args_list]
    assert deleted_keys[-1] == metadata_key
    assert sorted(deleted_keys[:-1]) == sorted(remaining_keys)


MINERU_CDN_IMAGE = "https://cdn-mineru.openxlab.org.cn/result/2026-06-15/run/abc123.jpg"
FIGURE_BBOX = [100, 200, 244, 272]


def _mineru_payload_with_figure(image_path: str = MINERU_CDN_IMAGE) -> dict:
    image_block = {
        "index": 2,
        "type": "image",
        "bbox": FIGURE_BBOX,
        "blocks": [
            {
                "type": "image_body",
                "bbox": FIGURE_BBOX,
                "lines": [
                    {"bbox": FIGURE_BBOX, "spans": [{"type": "image", "bbox": FIGURE_BBOX, "image_path": image_path}]}
                ],
            }
        ],
    }
    payload = _mineru_payload()
    payload["pdf_info"][0]["para_blocks"].append(image_block)
    payload["pdf_info"][0]["preproc_blocks"] = [image_block]
    return payload


def _upload_figure_paper(client, name: str = "figure-paper"):
    pdf = make_pdf([Page(size=(612, 792), rects=[(tuple(FIGURE_BBOX), (1, 0, 0))])])
    return client.post(
        "/api/paper_reader/upload",
        files={
            "pdf_file": (f"{name}.pdf", BytesIO(pdf), "application/pdf"),
            "json_file": (
                f"{name}.json",
                BytesIO(json.dumps(_mineru_payload_with_figure()).encode("utf-8")),
                "application/json",
            ),
        },
    )


def test_upload_does_not_store_cropped_figures_or_rewrite_json(authenticated_client_with_user, test_data_dir):
    authenticated_client, username = authenticated_client_with_user
    uploaded: dict[str, bytes] = {}

    with (
        patch("app.paper_reader.storage_service.get_paper_reader_root_dir", return_value=str(test_data_dir)),
        patch("app.paper_reader.storage_service.use_object_storage", return_value=True),
        _remote_upload(test_data_dir, username, uploaded),
    ):
        upload = _upload_figure_paper(authenticated_client)
        task_id = upload.json()["task_id"]
        layout = authenticated_client.get(f"/api/paper_reader/task/{task_id}/mineru-layout").json()

    assert upload.status_code == 200
    assert not (test_data_dir / task_id / "images").exists()
    storage_prefix = upload.json()["storage_prefix"]
    uploaded_keys = list(uploaded)
    assert not any(key.startswith(f"{storage_prefix}/images/") for key in uploaded_keys)
    assert layout["pages"][0]["blocks"][1]["imagePath"] == MINERU_CDN_IMAGE
    assert layout["pages"][0]["blocks"][1]["bbox"] == FIGURE_BBOX


def test_read_document_pdf_bytes_falls_back_to_object_storage(authenticated_client_with_user, test_data_dir):
    import shutil

    from app.paper_reader.storage_service import read_document_pdf_bytes

    authenticated_client, username = authenticated_client_with_user
    mock_s3 = MagicMock()
    stored: dict[str, bytes] = {}
    mock_s3.get_object_bytes.side_effect = lambda key, strict=False: stored.get(key)

    with (
        patch("app.paper_reader.storage_service.get_paper_reader_root_dir", return_value=str(test_data_dir)),
        patch("app.paper_reader.storage_service.use_object_storage", return_value=True),
        _remote_upload(test_data_dir, username, stored),
        patch("app.paper_reader.storage_service.S3Service", return_value=mock_s3),
    ):
        upload = _upload_figure_paper(authenticated_client, "lambda-figure")
        task_id = upload.json()["task_id"]
        username = upload.json()["storage_prefix"].split("/")[1]
        shutil.rmtree(test_data_dir / task_id)
        pdf_bytes = read_document_pdf_bytes(username, task_id)

    assert pdf_bytes.startswith(b"%PDF")


def test_remote_listing_falls_back_to_metadata_updated_at_when_object_timestamp_is_missing(monkeypatch):
    from app.paper_reader import storage_service

    metadata = {
        "document_id": "paper-1",
        "display_name": "Timestamp Fallback",
        "pdf_file_name": "paper-1.pdf",
        "json_file_name": "paper-1.json",
        "parse_status": "completed",
        "updated_at": "2026-12-20T08:00:00Z",
    }
    expected_mtime = datetime(2026, 12, 20, 8, 0, tzinfo=timezone.utc).timestamp()
    mock_s3 = MagicMock()
    mock_s3.list_files_strict.return_value = [
        {"name": "users/testuser/PaperReader/paper-1/note.md", "size": 12, "last_modified": None},
        {"name": "users/testuser/PaperReader/paper-1/paper_reader_metadata.json", "size": 120, "last_modified": None},
    ]
    monkeypatch.setattr(storage_service, "use_object_storage", lambda: True)
    monkeypatch.setattr(storage_service, "S3Service", lambda: mock_s3)
    monkeypatch.setattr(
        storage_service,
        "read_remote_metadata",
        lambda username, document_id, *, strict=False: metadata,
    )

    items = storage_service.list_paper_reader_documents("testuser")

    assert len(items) == 1
    assert items[0].task_id == "paper-1"
    assert items[0].size == 12
    assert items[0].mtime == expected_mtime


def test_remote_document_item_falls_back_to_metadata_updated_at_when_object_timestamp_is_missing(monkeypatch):
    from app.paper_reader import storage_service

    metadata = {
        "document_id": "paper-1",
        "display_name": "Timestamp Fallback",
        "pdf_file_name": "paper-1.pdf",
        "parse_status": "completed",
        "updated_at": "2026-12-20T08:00:00Z",
    }
    expected_mtime = datetime(2026, 12, 20, 8, 0, tzinfo=timezone.utc).timestamp()
    mock_s3 = MagicMock()
    mock_s3.get_object_metadata.return_value = {"size": 42, "last_modified": None}
    monkeypatch.setattr(storage_service, "use_object_storage", lambda: True)
    monkeypatch.setattr(storage_service, "S3Service", lambda: mock_s3)
    monkeypatch.setattr(
        storage_service,
        "read_remote_metadata",
        lambda username, document_id, *, strict=False: metadata,
    )

    item = storage_service.build_document_item("testuser", "paper-1")

    assert item.task_id == "paper-1"
    assert item.size == 42
    assert item.mtime == expected_mtime


@pytest.mark.parametrize("stored_status", [None, "", "unexpected"])
def test_document_item_normalizes_unknown_parse_status_to_completed(stored_status):
    from app.paper_reader.storage_service import build_document_item_from_metadata

    item = build_document_item_from_metadata(
        username="testuser",
        document_id="paper-1",
        metadata={"display_name": "Paper", "parse_status": stored_status},
        size=1,
        mtime=0.0,
    )

    assert item.parse_status == "completed"


def test_build_paper_reader_s3_key_keeps_subpaths_and_rejects_traversal():
    from app.paper_reader.storage_service import PaperReaderStorageError, build_paper_reader_s3_key

    assert build_paper_reader_s3_key("alice", "doc-1", "images/fig.jpg") == "users/alice/PaperReader/doc-1/images/fig.jpg"
    with pytest.raises(PaperReaderStorageError):
        build_paper_reader_s3_key("alice", "doc-1", "../secret.pdf")
    with pytest.raises(PaperReaderStorageError):
        build_paper_reader_s3_key("alice", "doc-1", "/etc/passwd")

def test_purging_a_paper_deletes_metadata_last_and_workspace_after_releasing_translation_lock(
    papers, learner
):
    from contextlib import contextmanager

    from app.paper_reader import storage_service, trash_service
    from app.paper_reader.storage_service import build_paper_reader_s3_key
    from app.paper_reader.translation_service import get_translation_store_path, write_translation_store
    from app.paper_reader.translation_service import locked_translation as real_locked_translation
    from app.shared.document_ownership import invalidate_paper_document_ids
    from app.shared.path_helper import UniversalFileHandler
    from app.shared.s3_service import S3Service

    client, task_id = papers
    write_translation_store(
        learner.username,
        task_id,
        {
            "version": 1,
            "file_name": "paper.md",
            "target_language": "zh-CN",
            "blocks": {
                "p0-b1": {
                    "source_text": "First paragraph.",
                    "source_hash": "hash-one",
                    "translated_text": "第一段译文",
                }
            },
        },
    )
    created_at = client.get(f"/api/paper_reader/task/{task_id}/lens-workspace").json()["paper_created_at"]
    saved_lens = client.put(
        f"/api/paper_reader/task/{task_id}/lens-workspace",
        json={
            "base_version": 0,
            "paper_created_at": created_at,
            "workspace": {"notes": {"p1-b1": "saved"}, "annotations": [], "board": [], "handoff": {"tags": [], "remarks": ""}},
        },
    )
    assert saved_lens.status_code == 200, saved_lens.text
    assert client.delete(f"/api/paper_reader/task/{task_id}").status_code == 200

    invalidate_paper_document_ids(learner.username)
    events: list[tuple[str, str, bool]] = []
    lock_held = False

    @contextmanager
    def tracked_lock(username: str, paper_id: str):
        nonlocal lock_held
        with real_locked_translation(username, paper_id):
            lock_held = True
            events.append(("enter", paper_id, True))
            try:
                yield
            finally:
                lock_held = False
        events.append(("exit", paper_id, False))

    real_delete = S3Service.delete_file

    def tracked_delete(self, key, *args, **kwargs):
        events.append(("delete", str(key), lock_held))
        return real_delete(self, key, *args, **kwargs)

    real_list = S3Service.list_files_strict

    def tracked_list(self, prefix=None, *args, **kwargs):
        events.append(("list", str(prefix or ""), lock_held))
        return real_list(self, prefix, *args, **kwargs)

    real_rmtree = trash_service.shutil.rmtree

    def tracked_rmtree(path, *args, **kwargs):
        events.append(("rmtree", str(path), lock_held))
        return real_rmtree(path, *args, **kwargs)

    with (
        patch.object(trash_service, "locked_translation", tracked_lock),
        patch.object(S3Service, "delete_file", tracked_delete),
        patch.object(S3Service, "list_files_strict", tracked_list),
        patch.object(trash_service.shutil, "rmtree", tracked_rmtree),
    ):
        response = client.delete(f"/api/html_notes/trash/paper/{task_id}")

    assert response.status_code == 200, response.text
    translation_key = UniversalFileHandler._get_s3_key_from_path(
        get_translation_store_path(learner.username, task_id)
    )
    metadata_key = build_paper_reader_s3_key(learner.username, task_id, "paper_reader_metadata.json")
    markdown_key = build_paper_reader_s3_key(learner.username, task_id, "note.md")
    lens_key = f"users/{learner.username}/tasks/{task_id}/paper_reader_lens_workspace.json"

    entered = events.index(("enter", task_id, True))
    released = events.index(("exit", task_id, False))
    assert entered < released
    assert event_deleted(events, translation_key, held=True)
    assert event_deleted(events, lens_key, held=False)
    paper_prefix = storage_service.build_paper_reader_s3_prefix(learner.username, task_id) + "/"
    after_release = events[released + 1 :]
    sweeps = [event for event in after_release if event[0] == "list" and event[1] == paper_prefix]
    assert sweeps == [("list", paper_prefix, False)]
    paper_deletes = [
        name for kind, name, _held in after_release if kind == "delete" and name.startswith(paper_prefix)
    ]
    assert paper_deletes[-1] == metadata_key
    assert markdown_key in paper_deletes
    assert any(kind == "rmtree" and not held for kind, _, held in events)
    assert all(not held for kind, name, held in events if kind == "delete" and name.startswith(paper_prefix))


def event_deleted(events: list[tuple[str, str, bool]], key: str, *, held: bool) -> bool:
    return any(kind == "delete" and name == key and is_held is held for kind, name, is_held in events)


def test_purging_a_local_paper_removes_its_folder_after_releasing_the_translation_lock(
    authenticated_client, test_data_dir
):
    from contextlib import contextmanager

    from app.paper_reader import trash_service
    from app.paper_reader.translation_service import locked_translation as real_locked_translation

    events: list[bool] = []
    lock_held = False

    @contextmanager
    def tracked_lock(username: str, paper_id: str):
        nonlocal lock_held
        with real_locked_translation(username, paper_id):
            lock_held = True
            try:
                yield
            finally:
                lock_held = False

    real_rmtree = trash_service.shutil.rmtree

    def tracked_rmtree(path, *args, **kwargs):
        if Path(path) == test_data_dir / task_id:
            events.append(lock_held)
        return real_rmtree(path, *args, **kwargs)

    with (
        patch("app.paper_reader.storage_service.get_paper_reader_root_dir", return_value=str(test_data_dir)),
        patch("app.paper_reader.storage_service.use_object_storage", return_value=False),
        patch("app.paper_reader.trash_service.use_object_storage", return_value=False),
        patch("app.shared.document_ownership.use_object_storage", return_value=False),
        patch("app.shared.storage_utils.use_object_storage", return_value=False),
        patch("app.shared.path_helper.use_object_storage", return_value=False),
        patch.object(trash_service, "locked_translation", tracked_lock),
        patch.object(trash_service.shutil, "rmtree", tracked_rmtree),
    ):
        upload = authenticated_client.post(
            "/api/paper_reader/upload",
            data={"display_name": "Lock Split Paper"},
            files={
                "pdf_file": ("lock-split.pdf", BytesIO(b"%PDF-1.4 fake"), "application/pdf"),
                "json_file": (
                    "lock-split.json",
                    BytesIO(json.dumps(_mineru_payload()).encode("utf-8")),
                    "application/json",
                ),
            },
        )
        task_id = upload.json()["task_id"]
        trashed = authenticated_client.delete(f"/api/paper_reader/task/{task_id}")
        assert trashed.status_code == 200
        assert events == []
        assert (test_data_dir / task_id).exists()
        response = authenticated_client.delete(f"/api/html_notes/trash/paper/{task_id}")

    assert response.status_code == 200, response.text
    assert events == [False]
    assert not (test_data_dir / task_id).exists()


def test_purging_a_paper_takes_the_translation_lock_for_its_owner(papers, learner):
    from contextlib import contextmanager

    from app.paper_reader import trash_service
    from app.paper_reader.translation_service import locked_translation as real_locked_translation

    client, task_id = papers
    assert client.delete(f"/api/paper_reader/task/{task_id}").status_code == 200
    events: list[tuple[str, str, bool]] = []
    lock_held = False

    @contextmanager
    def tracked_lock(username: str, paper_id: str):
        nonlocal lock_held
        events.append((username, paper_id, lock_held))
        with real_locked_translation(username, paper_id):
            lock_held = True
            try:
                yield
            finally:
                lock_held = False

    with patch.object(trash_service, "locked_translation", tracked_lock):
        response = client.delete(f"/api/html_notes/trash/paper/{task_id}")

    assert response.status_code == 200, response.text
    assert events == [(learner.username, task_id, False)]


@pytest.mark.parametrize("residue", ["objects", "local"])
def test_purge_again_cleans_files_left_after_a_failed_delete(papers, learner, monkeypatch, residue):
    import shutil

    from app.notes.trash_store import get_trash_store
    from app.paper_reader.storage_service import resolve_document_dir
    from app.shared.s3_service import S3Service

    client, task_id = papers
    assert client.delete(f"/api/paper_reader/task/{task_id}").status_code == 200
    document_dir = resolve_document_dir(learner.username, task_id)
    prefix = f"users/{learner.username}/PaperReader/{task_id}/"
    real_delete = S3Service.delete_file
    failed = False

    def fail_once_on_markdown(self, key, *args, **kwargs):
        nonlocal failed
        if not failed and key == f"{prefix}note.md":
            failed = True
            return False
        return real_delete(self, key, *args, **kwargs)

    monkeypatch.setattr(S3Service, "delete_file", fail_once_on_markdown)
    first = client.delete(f"/api/html_notes/trash/paper/{task_id}")
    assert first.status_code == 503, first.text
    assert get_trash_store().is_trashed(learner.clerk_user_id, "paper", task_id)
    assert (document_dir / "paper_reader_metadata.json").exists()
    alias = {"note_id": f"{task_id}-note.md", "title": "late upload"}
    assert client.post("/api/conversations/", json=alias).status_code == 409
    if residue == "objects":
        shutil.rmtree(document_dir)
        assert S3Service().list_files_strict(prefix=prefix)
    else:
        for obj in S3Service().list_files_strict(prefix=prefix):
            assert real_delete(S3Service(), obj["name"])
        assert document_dir.exists()
    monkeypatch.setattr(S3Service, "delete_file", real_delete)

    retry = client.delete(f"/api/html_notes/trash/paper/{task_id}")

    assert retry.status_code == 200, retry.text
    assert client.post("/api/conversations/", json=alias).status_code == 409
    assert S3Service().list_files_strict(prefix=prefix) == []
    assert not document_dir.exists()
    assert not get_trash_store().is_trashed(learner.clerk_user_id, "paper", task_id)


def test_purging_a_paper_clears_an_ownership_cache_entry_written_during_cleanup(
    learner, papers, monkeypatch
):
    import time

    from app.shared import document_ownership as ownership
    from app.shared.s3_service import S3Service

    client, task_id = papers
    assert client.delete(f"/api/paper_reader/task/{task_id}").status_code == 200
    real_delete = S3Service.delete_file
    poisoned = []

    def poison_cache_before_markdown_delete(self, key, *args, **kwargs):
        if not poisoned and key.endswith("/note.md"):
            with ownership._REMOTE_CACHE_LOCK:
                ownership._REMOTE_CACHE[learner.username] = (
                    time.monotonic() + 60,
                    frozenset({task_id}),
                )
            poisoned.append(True)
        return real_delete(self, key, *args, **kwargs)

    monkeypatch.setattr(S3Service, "delete_file", poison_cache_before_markdown_delete)
    response = client.delete(f"/api/html_notes/trash/paper/{task_id}")

    assert poisoned
    assert response.status_code == 200, response.text
    assert task_id not in ownership.paper_document_ids(learner.username)


def test_two_concurrent_permanent_deletes_serialize_and_one_succeeds(learner, papers, monkeypatch):
    import threading

    from app.paper_reader import storage_service, trash_service
    from app.shared.s3_service import S3Service

    client, task_id = papers
    assert client.delete(f"/api/paper_reader/task/{task_id}").status_code == 200
    document_dir = storage_service.resolve_document_dir(learner.username, task_id)
    barrier = threading.Barrier(2)
    real_migrate = trash_service.migrate_chat_note_ids

    def synchronized_migrate(username: str, clerk_user_id: str, *, retiring_key: str | None = None):
        result = real_migrate(username, clerk_user_id, retiring_key=retiring_key)
        barrier.wait(timeout=10)
        return result

    monkeypatch.setattr(trash_service, "migrate_chat_note_ids", synchronized_migrate)

    statuses = []
    errors = []

    def purge() -> None:
        try:
            statuses.append(
                learner.client().delete(f"/api/html_notes/trash/paper/{task_id}").status_code
            )
        except BaseException as exc:
            errors.append(exc)

    threads = [threading.Thread(target=purge) for _ in range(2)]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join(timeout=30)

    assert not any(thread.is_alive() for thread in threads)
    assert errors == []
    assert sorted(statuses) == [200, 404]
    assert not document_dir.exists()
    prefix = f"users/{learner.username}/PaperReader/{task_id}/"
    assert S3Service().list_files_strict(prefix=prefix) == []
    assert not document_dir.exists()
    assert S3Service().list_files_strict(prefix=prefix) == []


CONCURRENT_UPLOADS = 14


def test_fourteen_concurrent_uploads_finish_with_complete_documents(
    authenticated_client, test_data_dir, monkeypatch
):
    from app.core.db import engine
    from app.paper_reader import storage_service

    monkeypatch.setattr(engine.pool, "_timeout", 3.0)
    monkeypatch.setattr(storage_service, "get_paper_reader_root_dir", lambda username: str(test_data_dir))
    monkeypatch.setattr(storage_service, "use_object_storage", lambda: False)

    original_store = storage_service.store_document_files
    rendezvous = threading.Barrier(8, timeout=3.0)

    def synchronized_store(*args, **kwargs):
        try:
            rendezvous.wait()
        except threading.BrokenBarrierError:
            pass
        return original_store(*args, **kwargs)

    monkeypatch.setattr(storage_service, "store_document_files", synchronized_store)
    start = threading.Barrier(CONCURRENT_UPLOADS)
    responses: list = [None] * CONCURRENT_UPLOADS
    errors: list[BaseException] = []

    def upload(index: int) -> None:
        try:
            start.wait(timeout=10)
            responses[index] = authenticated_client.post(
                "/api/paper_reader/upload",
                data={"display_name": f"Concurrent Paper {index}"},
                files={
                    "pdf_file": (f"concurrent-{index}.pdf", BytesIO(b"%PDF-1.4 fake"), "application/pdf"),
                    "json_file": (
                        f"concurrent-{index}.json",
                        BytesIO(json.dumps(_mineru_payload(f"Concurrent block {index}.")).encode("utf-8")),
                        "application/json",
                    ),
                },
            )
        except BaseException as exc:
            errors.append(exc)

    threads = [threading.Thread(target=upload, args=(index,)) for index in range(CONCURRENT_UPLOADS)]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join(timeout=30)

    assert not any(thread.is_alive() for thread in threads), "uploads did not finish"
    assert errors == []
    for response in responses:
        assert response.status_code == 200, response.text

    document_ids = [response.json()["document_id"] for response in responses]
    assert len(set(document_ids)) == CONCURRENT_UPLOADS
    store = get_artifact_store()
    for index, document_id in enumerate(document_ids):
        document_dir = test_data_dir / document_id
        metadata = json.loads((document_dir / "paper_reader_metadata.json").read_text(encoding="utf-8"))
        assert metadata["document_id"] == document_id
        assert metadata["pdf_file_name"] == f"concurrent-{index}.pdf"
        markdown = (document_dir / "note.md").read_text(encoding="utf-8")
        assert f"Concurrent block {index}." in markdown
        workspace = workspace_for_task_folder(str(document_dir))
        assert store.head(workspace, "source.paper", f"concurrent-{index}.pdf") is not None
        assert store.head(workspace, "paper.layout", f"concurrent-{index}.json") is not None


def test_four_concurrent_uploads_of_one_paper_share_its_document_folder(
    authenticated_client, test_data_dir, monkeypatch
):
    from app.paper_reader import storage_service

    monkeypatch.setattr(storage_service, "get_paper_reader_root_dir", lambda username: str(test_data_dir))
    monkeypatch.setattr(storage_service, "use_object_storage", lambda: False)

    start = threading.Barrier(4)
    responses: list = [None] * 4
    errors: list[BaseException] = []

    def upload(index: int) -> None:
        try:
            start.wait(timeout=10)
            responses[index] = authenticated_client.post(
                "/api/paper_reader/upload",
                data={"display_name": "Repeated Paper"},
                files={
                    "pdf_file": ("repeated-paper.pdf", BytesIO(b"%PDF-1.4 fake"), "application/pdf"),
                    "json_file": (
                        "repeated-paper.json",
                        BytesIO(json.dumps(_mineru_payload("Shared block.")).encode("utf-8")),
                        "application/json",
                    ),
                },
            )
        except BaseException as exc:
            errors.append(exc)

    threads = [threading.Thread(target=upload, args=(index,)) for index in range(4)]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join(timeout=30)

    assert not any(thread.is_alive() for thread in threads), "uploads did not finish"
    assert errors == []
    for response in responses:
        assert response.status_code == 200, response.text
    document_ids = {response.json()["document_id"] for response in responses}
    assert len(document_ids) == 1
    assert sorted(path.name for path in test_data_dir.iterdir()) == [next(iter(document_ids))]


def _assert_storage_unavailable(response) -> None:
    assert response.status_code == 503, response.text
    assert response.headers["retry-after"] == "2"
    assert response.json()["detail"] == "Paper storage is temporarily unavailable"


def test_upload_reports_503_when_the_connection_pool_times_out(authenticated_client, test_data_dir, monkeypatch):
    from sqlalchemy.exc import TimeoutError as PoolTimeoutError

    from app.paper_reader import storage_service, upload_routes

    monkeypatch.setattr(storage_service, "get_paper_reader_root_dir", lambda username: str(test_data_dir))
    monkeypatch.setattr(storage_service, "use_object_storage", lambda: False)

    def exhausted(*args, **kwargs):
        raise PoolTimeoutError("connection pool timed out")

    monkeypatch.setattr(upload_routes, "upload_slot", exhausted)
    response = authenticated_client.post(
        "/api/paper_reader/upload",
        data={"display_name": "Busy Pool"},
        files={
            "pdf_file": ("busy-pool.pdf", BytesIO(b"%PDF-1.4 fake"), "application/pdf"),
            "json_file": (
                "busy-pool.json",
                BytesIO(json.dumps(_mineru_payload()).encode("utf-8")),
                "application/json",
            ),
        },
    )

    _assert_storage_unavailable(response)
    assert list(test_data_dir.iterdir()) == []


def test_pdf_only_upload_reports_503_when_the_connection_pool_times_out(
    authenticated_client, test_data_dir, monkeypatch
):
    from sqlalchemy.exc import TimeoutError as PoolTimeoutError

    from app.paper_reader import storage_service, upload_routes

    monkeypatch.setattr(storage_service, "get_paper_reader_root_dir", lambda username: str(test_data_dir))
    monkeypatch.setattr(storage_service, "use_object_storage", lambda: False)

    def exhausted(*args, **kwargs):
        raise PoolTimeoutError("connection pool timed out")

    monkeypatch.setattr(upload_routes, "start_paper_parse_upload", exhausted)
    response = authenticated_client.post(
        "/api/paper_reader/upload",
        files={"pdf_file": ("busy-pool.pdf", BytesIO(b"%PDF-1.4 fake"), "application/pdf")},
    )

    _assert_storage_unavailable(response)
    assert list(test_data_dir.iterdir()) == []
