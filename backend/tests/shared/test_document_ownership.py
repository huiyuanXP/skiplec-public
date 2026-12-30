"""Document ownership batches storage lookups and reports storage failures."""

from __future__ import annotations

import pytest
from fastapi import HTTPException

from app.shared import document_ownership as ownership
from app.shared import path_helper


@pytest.mark.parametrize("document_id", ["paper-1", ".week", "a.b", "论文-笔记-0123456789ab"])
def test_a_single_folder_name_is_a_document_id(document_id):
    assert ownership.is_valid_document_id(document_id)


@pytest.mark.parametrize(
    "document_id", ["", " ", ".", ". ", " .", "..", "a..b", "a/b", "a\\b", " paper-1", "paper-1\n"]
)
def test_an_id_that_can_name_another_folder_is_rejected(document_id):
    assert not ownership.is_valid_document_id(document_id)


def test_paper_document_ids_caches_listing_hits(monkeypatch):
    ownership.clear_paper_document_ids_cache()
    created = []

    class FakeS3:
        def __init__(self):
            self.calls = 0
            created.append(self)

        def list_files_strict(self, prefix=None):
            self.calls += 1
            username = prefix.split("/")[1]
            return [{"name": f"users/{username}/PaperReader/paper-1/paper_reader_metadata.json"}]

    monkeypatch.setattr(ownership, "use_object_storage", lambda: True)
    monkeypatch.setattr(ownership, "S3Service", FakeS3)

    assert ownership.paper_document_ids("cache-owner") == {"paper-1"}
    assert ownership.paper_document_ids("cache-owner") == {"paper-1"}
    assert len(created) == 1
    assert created[0].calls == 1


def test_paper_document_ids_raises_when_listing_fails(monkeypatch):
    ownership.clear_paper_document_ids_cache()

    class BrokenS3:
        def __init__(self):
            pass

        def list_files_strict(self, prefix=None):
            raise RuntimeError("s3 listing unavailable")

    monkeypatch.setattr(ownership, "use_object_storage", lambda: True)
    monkeypatch.setattr(ownership, "S3Service", BrokenS3)

    with pytest.raises(ownership.DocumentOwnershipStorageError, match="list"):
        ownership.paper_document_ids("failure-owner")


def test_note_route_returns_503_when_paper_listing_fails(authenticated_client, created_test_user, monkeypatch):
    ownership.clear_paper_document_ids_cache()

    class BrokenS3:
        def __init__(self):
            pass

        def list_files_strict(self, prefix=None):
            raise RuntimeError("s3 listing unavailable")

    monkeypatch.setattr(ownership, "use_object_storage", lambda: True)
    monkeypatch.setattr(ownership, "S3Service", BrokenS3)

    response = authenticated_client.get(f"/api/html_notes/task/{created_test_user}/content")

    assert response.status_code == 503


def test_require_note_owned_uses_batched_paper_ids(monkeypatch):
    from app.auth.dependencies import CurrentUser
    from app.notes import trash

    class RequestStub:
        path_params = {"task_id": "paper-x"}

    seen = []

    def fake_paper_ids(username):
        seen.append(username)
        return {"paper-x"}

    monkeypatch.setattr(trash, "paper_document_ids", fake_paper_ids)
    user = CurrentUser(clerk_user_id="clerk-user", username="user", role="user")

    with pytest.raises(HTTPException) as exc_info:
        trash.require_note_owned(RequestStub(), user)

    assert exc_info.value.status_code == 404
    assert seen == ["user"]


def test_ownership_checks_reuse_one_s3_service_per_request(monkeypatch):
    ownership.clear_paper_document_ids_cache()
    created = []

    class FakeS3:
        def __init__(self):
            created.append(self)

        def list_files_strict(self, prefix=None):
            return []

    monkeypatch.setattr(ownership, "use_object_storage", lambda: True)
    monkeypatch.setattr(ownership, "S3Service", FakeS3)

    with ownership.document_ownership_request_scope():
        assert ownership.paper_document_ids("reuse-owner") == set()
        assert ownership._s3_service() is created[0]

    assert len(created) == 1


def test_paper_document_exists_uses_remote_metadata_when_object_storage_is_active(tmp_path):
    marker = tmp_path / "stale-paper" / "paper_reader_metadata.json"
    marker.parent.mkdir(parents=True)
    marker.write_text("{}", encoding="utf-8")

    assert (
        ownership.paper_document_exists(
            document_dir=marker.parent,
            use_s3=True,
            read_remote_metadata=lambda: None,
        )
        is False
    )
    assert (
        ownership.paper_document_exists(
            document_dir=marker.parent,
            use_s3=False,
            read_remote_metadata=lambda: None,
        )
        is True
    )


def test_paper_document_ids_ignores_local_cache_when_object_storage_is_active(tmp_path, monkeypatch):
    ownership.clear_paper_document_ids_cache()
    marker = tmp_path / "stale-paper" / "paper_reader_metadata.json"
    marker.parent.mkdir(parents=True)
    marker.write_text("{}", encoding="utf-8")

    class EmptyS3:
        def list_files_strict(self, prefix=None):
            return []

    monkeypatch.setattr(ownership, "paper_reader_root_dir", lambda username: tmp_path)
    monkeypatch.setattr(ownership, "use_object_storage", lambda: True)
    monkeypatch.setattr(ownership, "S3Service", EmptyS3)

    assert ownership.paper_document_ids("remote-owner") == set()


def test_local_ownership_checks_leave_the_disk_untouched(tmp_path, monkeypatch):
    monkeypatch.setattr(path_helper, "_DEV_DATA_DIR", str(tmp_path))
    monkeypatch.setattr(ownership, "use_object_storage", lambda: False)

    assert ownership.paper_document_ids("new-owner") == set()
    assert list(tmp_path.iterdir()) == []

    marker = tmp_path / "users/new-owner/PaperReader/paper-1/paper_reader_metadata.json"
    marker.parent.mkdir(parents=True)
    marker.write_text("{}", encoding="utf-8")
    assert ownership.paper_document_ids("new-owner") == {"paper-1"}
