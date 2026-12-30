"""A paper id names exactly one folder of the library; every paper route rejects anything else."""

from __future__ import annotations

import shutil
from pathlib import Path

import pytest
from botocore.client import BaseClient

from app.core.config import settings
from app.main import app
from app.paper_reader import storage_service
from app.paper_reader.translation_service import write_translation_store
from app.shared.path_helper import UniversalFileHandler
from app.shared.s3_service import S3Service
from app.shared.storage_utils import use_object_storage
from app.shared.user_paths import get_user_base_dir
from tests.paper_reader.conftest import upload_paper

_PREFIX = "/api/paper_reader"
_BLOCK = {"id": "p0-b1", "text": "Source."}
_GENERATE = {"file_name": "note.md", "model": "model", "blocks": [_BLOCK]}
_RETRANSLATE = {"file_name": "note.md", "model": "model", "block": _BLOCK}
_LENS_SAVE = {"base_version": 0, "paper_created_at": "", "workspace": {}}

# (method, route path, request arguments that pass schema validation)
_PAPER_ROUTES = [
    ("PATCH", "/task/{task_id}/title", {"json": {"new_title": "Title"}}),
    ("DELETE", "/task/{task_id}", {}),
    ("POST", "/task/{task_id}/parse/retry", {}),
    ("POST", "/task/{task_id}/retry", {}),
    ("GET", "/task/{task_id}/markdown/{file_name}", {}),
    ("GET", "/task/{task_id}/file/{file_path}", {}),
    ("GET", "/task/{task_id}/pdf-manifest", {}),
    ("GET", "/task/{task_id}/mineru-layout", {}),
    ("GET", "/task/{task_id}/lens-workspace", {}),
    ("PUT", "/task/{task_id}/lens-workspace", {"json": _LENS_SAVE}),
    ("POST", "/task/{task_id}/lens-workspace/undo", {"json": {"undo_group_id": "undo-1", "paper_created_at": ""}}),
    ("POST", "/task/{task_id}/lens-workspace/locate-annotations", {"json": {"annotations": []}}),
    ("GET", "/task/{task_id}/translations", {"params": {"file_name": "note.md"}}),
    ("POST", "/task/{task_id}/translations/generate", {"json": _GENERATE}),
    ("POST", "/task/{task_id}/translations/retranslate", {"json": _RETRANSLATE}),
    ("DELETE", "/task/{task_id}/translations", {"params": {"file_name": "note.md"}}),
]


@pytest.fixture
def local_disk(monkeypatch):
    """Keep files on local disk only; any request to an AWS SDK endpoint fails the test."""
    sdk_requests: list[str] = []

    def record_request(client, operation_name, api_params):
        sdk_requests.append(operation_name)
        raise ConnectionError("A local-disk test sends nothing to object storage")

    with monkeypatch.context() as storage:
        storage.setattr(settings, "S3_ENDPOINT_URL", None)
        storage.setattr(settings, "S3_BUCKET_NAME", "my-app-storage")
        # UniversalFileHandler mirrors every file that has a key, whatever the endpoint settings say.
        storage.setattr(UniversalFileHandler, "_get_s3_key_from_path", staticmethod(lambda path: None))
        storage.setattr(BaseClient, "_make_api_call", record_request)
        assert use_object_storage() is False
        yield
    assert sdk_requests == []


@pytest.fixture(params=[True, False], ids=["objects", "local"])
def paper_storage_mode(request):
    """Run a test on object storage and on local disk; returns whether objects are used."""
    if not request.param:
        request.getfixturevalue("local_disk")
    assert use_object_storage() is request.param
    return request.param


def _library_with_two_papers(learner):
    """Two papers with translations and a note, so every kind of neighbouring file can be lost."""
    client = learner.client()
    paper_ids = [upload_paper(client, name) for name in ("First Paper", "Second Paper")]
    for paper_id in paper_ids:
        write_translation_store(
            learner.username,
            paper_id,
            {"version": 1, "file_name": "note.md", "target_language": "zh-CN", "blocks": {}},
        )
    learner.put_note("lecture", "# Lecture")
    return client, paper_ids


def _stored_files(username: str, object_storage: bool) -> dict[str, bytes]:
    base = Path(get_user_base_dir(username))
    stored = {str(path.relative_to(base)): path.read_bytes() for path in base.rglob("*") if path.is_file()}
    if object_storage:
        service = S3Service()
        for item in service.list_files_strict(prefix=f"users/{username}/"):
            stored[f"object:{item['name']}"] = service.get_object_bytes(item["name"])
    return stored


@pytest.mark.parametrize(
    ("paper_storage_mode", "encoded_id"),
    [(True, "%2E%2E"), (False, "{paper}%20")],
    indirect=["paper_storage_mode"],
    ids=["objects-parent", "local-padded"],
)
def test_deleting_an_abnormal_id_answers_400_and_keeps_every_file(learner, paper_storage_mode, encoded_id):
    client, paper_ids = _library_with_two_papers(learner)
    before = _stored_files(learner.username, paper_storage_mode)

    response = client.delete(f"{_PREFIX}/task/{encoded_id.format(paper=paper_ids[0])}")

    assert response.status_code == 400, response.text
    assert _stored_files(learner.username, paper_storage_mode) == before


def test_deleting_a_paper_id_with_a_trailing_slash_answers_400_and_keeps_files_and_trash(learner):
    client, paper_ids = _library_with_two_papers(learner)
    before = _stored_files(learner.username, True)
    before_list = [item["task_id"] for item in client.get(f"{_PREFIX}/list").json()]
    assert client.get("/api/html_notes/trash/").json() == []

    response = client.delete(f"{_PREFIX}/task/{paper_ids[0]}%2F")

    assert response.status_code == 400, response.text
    assert response.json()["detail"] == "Invalid task ID"
    assert _stored_files(learner.username, True) == before
    assert [item["task_id"] for item in client.get(f"{_PREFIX}/list").json()] == before_list
    assert client.get("/api/html_notes/trash/").json() == []


def test_deleting_a_papers_translation_route_is_not_shadowed_by_the_fallback(learner):
    client, paper_ids = _library_with_two_papers(learner)
    write_translation_store(
        learner.username,
        paper_ids[0],
        {
            "version": 1,
            "file_name": "note.md",
            "target_language": "zh-CN",
            "blocks": {
                "p0-b1": {
                    "source_text": "Source.",
                    "source_hash": "hash-1",
                    "translated_text": "译文",
                }
            },
        },
    )

    response = client.delete(
        f"{_PREFIX}/task/{paper_ids[0]}/translations", params={"file_name": "note.md"}
    )

    assert response.status_code == 200, response.text
    assert response.json() == {"success": True, "trash_id": paper_ids[0]}


def test_the_route_table_covers_every_paper_route():
    registered = {
        (method.upper(), path.removeprefix(_PREFIX))
        for path, operations in app.openapi()["paths"].items()
        if path.startswith(f"{_PREFIX}/") and "{task_id}" in path
        for method in operations
    }

    assert registered == {(method, path) for method, path, _ in _PAPER_ROUTES}


@pytest.mark.parametrize(
    "method, path, arguments", _PAPER_ROUTES, ids=[f"{method} {path}" for method, path, _ in _PAPER_ROUTES]
)
def test_every_paper_route_rejects_a_dot_id(learner, method, path, arguments):
    url = _PREFIX + path.replace("{task_id}", "%2E").replace("{file_name}", "note.md").replace(
        "{file_path}", "note.md"
    )

    response = learner.client().request(method, url, **arguments)

    assert response.status_code == 400, response.text


@pytest.mark.parametrize("export_format", ["html", "pdf"])
@pytest.mark.parametrize("task_id", ["", ".", ". ", "a/b"])
def test_export_rejects_an_abnormal_id(learner, export_format, task_id):
    response = learner.client().post(
        f"{_PREFIX}/export/{export_format}", json={"task_id": task_id, "html": "<p>x</p>"}
    )

    assert response.status_code == 400, response.text


def test_only_a_direct_child_of_the_library_is_a_document_folder(learner):
    client = learner.client()
    paper_id = upload_paper(client)
    root = Path(storage_service.get_paper_reader_root_dir(learner.username)).resolve()
    (root / "itself").symlink_to(root)
    (root / "nested" / "inner").mkdir(parents=True)
    (root / "deeper").symlink_to(root / "nested" / "inner")
    (root / "sibling").symlink_to(root / paper_id)
    (root / "plain.txt").write_text("stray", encoding="utf-8")

    for document_id in (".", "itself", "deeper", "sibling", "plain.txt"):
        with pytest.raises(storage_service.PaperReaderStorageError):
            storage_service.resolve_document_dir(learner.username, document_id)
    assert storage_service.resolve_document_dir(learner.username, paper_id) == root / paper_id


def test_a_stray_library_folder_leaves_the_other_papers_listed(learner, local_disk):
    client, paper_ids = _library_with_two_papers(learner)
    for paper_id in paper_ids:
        created_at = client.get(f"{_PREFIX}/task/{paper_id}/lens-workspace").json()["paper_created_at"]
        saved = client.put(
            f"{_PREFIX}/task/{paper_id}/lens-workspace",
            json={
                "base_version": 0,
                "paper_created_at": created_at,
                "workspace": {"notes": {"p0-b1": "Mine"}},
            },
        )
        assert saved.status_code == 200, saved.text
    root = Path(storage_service.get_paper_reader_root_dir(learner.username)).resolve()
    (root / "alias").symlink_to(root / paper_ids[0])
    shutil.copytree(root / paper_ids[0], root / f"{paper_ids[0]} ")

    listed = client.get(f"{_PREFIX}/list")
    overview = client.get(f"{_PREFIX}/lens-annotations")

    assert listed.status_code == 200, listed.text
    assert sorted(item["task_id"] for item in listed.json()) == sorted(paper_ids)
    assert overview.status_code == 200, overview.text
    assert sorted(paper["task_id"] for paper in overview.json()["papers"]) == sorted(paper_ids)


def test_deleting_a_library_symlink_answers_404_and_keeps_it(learner, local_disk):
    client, paper_ids = _library_with_two_papers(learner)
    root = Path(storage_service.get_paper_reader_root_dir(learner.username)).resolve()
    (root / "alias").symlink_to(root / paper_ids[0])
    before = _stored_files(learner.username, False)

    response = client.delete(f"{_PREFIX}/task/alias")

    assert response.status_code == 404, response.text
    assert _stored_files(learner.username, False) == before
    assert (root / "alias").is_symlink()
