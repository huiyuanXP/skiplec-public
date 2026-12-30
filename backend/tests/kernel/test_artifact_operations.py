"""Contracts for the four read-only artifact operations."""

import hashlib
import shutil
from dataclasses import replace
from pathlib import Path
from unittest.mock import Mock
from uuid import uuid4

import pytest

from app.auth.dependencies import CurrentUser
from app.core.config import settings
from app.core.db import engine
from app.kernel.artifact_operations import MAX_DIFF_BYTES, MAX_INLINE_BYTES
from app.kernel.artifacts import ReferenceArtifact, get_artifact_store
from app.kernel.operations import OperationCaller, OperationError, execute_operation
from app.shared.path_helper import get_app_dir
from app.shared.s3_service import S3Service
from app.shared.storage_utils import use_object_storage

CALLER = OperationCaller(
    CurrentUser(clerk_user_id="clerk_alice", username="alice", role="user"), frozenset({"artifacts:read"})
)
CHAPTER = {"kind": "note.chapter", "key": "intro"}


@pytest.fixture
def workspace(monkeypatch):
    if engine.dialect.name != "postgresql":
        pytest.skip("artifact operations run on PostgreSQL")
    monkeypatch.setattr(settings, "PERSISTENCE_BACKEND", "sqlalchemy")
    ws = f"users/alice/tasks/task-{uuid4().hex}"
    folder = get_app_dir(ws)
    yield ws
    get_artifact_store().delete_workspaces([ws])
    if use_object_storage():
        service = S3Service()
        for obj in service.list_files_strict(prefix=f"{ws}/"):
            service.delete_file(obj["name"])
    shutil.rmtree(folder)


def _call(name, workspace, **payload):
    return execute_operation(f"artifact.{name}", {"workspace": workspace, **payload}, CALLER)


@pytest.mark.parametrize(
    ("name", "payload"),
    [("list", {}), ("get", CHAPTER), ("history", CHAPTER), ("diff", {**CHAPTER, "from_version": 1})],
)
def test_requires_scope_and_owned_workspace(name, payload):
    request = {"workspace": "users/alice2/tasks/t", **payload}
    with pytest.raises(OperationError, match="Missing scope: artifacts:read") as forbidden:
        execute_operation(f"artifact.{name}", request, replace(CALLER, scopes=frozenset()))
    assert (forbidden.value.status_code, forbidden.value.code) == (403, "forbidden")
    with pytest.raises(OperationError, match="Workspace not found") as missing:
        execute_operation(f"artifact.{name}", request, CALLER)
    assert (missing.value.status_code, missing.value.code) == (404, "not_found")


@pytest.mark.parametrize(
    ("name", "payload"),
    [
        ("list", {"workspace": ""}),
        ("list", {"workspace": "x" * 1025}),
        ("list", {"limit": 1001}),
        ("list", {"offset": -1}),
        ("get", {**CHAPTER, "version": 0}),
        ("history", {**CHAPTER, "limit": 201}),
        ("diff", {**CHAPTER, "from_version": 1, "to_version": 0}),
    ],
)
def test_invalid_parameters(name, payload):
    with pytest.raises(OperationError) as invalid:
        execute_operation(f"artifact.{name}", {"workspace": "users/alice/tasks/t", **payload}, CALLER)
    assert (invalid.value.status_code, invalid.value.code) == (422, "invalid_input")


def test_list_filters_heads_before_paging_and_exposes_only_public_metadata(workspace):
    store = get_artifact_store()
    store.put_text(workspace, "note.final", "note", "body")
    store.put_text(workspace, "note.chapter", "a", "chapter")
    store.put_text(workspace, "note.chapter", "b", "draft")
    head = store.put_text(workspace, "note.chapter", "b", "final", producer="recipe")
    assert _call("list", workspace).total == 3
    page = _call("list", workspace, kind="note.chapter", limit=1, offset=1)
    assert page.total == 2
    assert page.model_dump()["artifacts"] == [
        {
            "id": head.id,
            "workspace": workspace,
            "kind": "note.chapter",
            "key": "b",
            "version": 2,
            "status": "accepted",
            "schema_version": 1,
            "producer": "recipe",
            "media_type": "text/plain; charset=utf-8",
            "size": 5,
            "sha256": head.content_ref["sha256"],
            "created_at": head.created_at.isoformat(),
            "acceptance": None,
        }
    ]


def test_get_text_by_version_and_history_pagination(workspace):
    store = get_artifact_store()
    assert _call("history", workspace, **CHAPTER).model_dump() == {"versions": [], "has_more": False}
    for text in ("first", "second", "third"):
        store.put_text(workspace, **CHAPTER, content=text)
    first = _call("history", workspace, **CHAPTER, limit=2)
    assert [item.version for item in first.versions] == [3, 2] and first.has_more
    last = _call("history", workspace, **CHAPTER, limit=1, offset=2)
    assert [item.version for item in last.versions] == [1] and not last.has_more
    current = _call("get", workspace, **CHAPTER)
    assert current.artifact == first.versions[0]
    assert (current.encoding, current.content, current.content_omitted) == ("text", "third", False)
    assert _call("get", workspace, **CHAPTER, version=1).content == "first"
    with pytest.raises(OperationError, match="Artifact not found") as missing:
        _call("get", workspace, **CHAPTER, version=4)
    assert missing.value.status_code == 404


def test_get_and_diff_migrate_json_in_memory_only(workspace):
    store = get_artifact_store()
    key = {"kind": "slides.page_analysis", "key": "all_pages"}
    store.put_json(workspace, **key, payload={"pages": {"p": "初稿"}}, schema_version=0)
    old = _call("get", workspace, **key)
    assert old.encoding == "json" and old.artifact.schema_version == 0
    assert old.content == {"p": {"detailed_markdown": "初稿"}}
    assert len(store.history(workspace, **key)) == len(store.list_op_records([workspace])) == 1
    store.put_json(workspace, **key, payload={"p": "终稿"})
    patch = _call("diff", workspace, **key, from_version=1)
    assert patch.changed
    assert '-    "detailed_markdown": "初稿"\n+    "detailed_markdown": "终稿"' in patch.diff
    assert len(store.history(workspace, **key)) == len(store.list_op_records([workspace])) == 2


def test_diff_ignores_json_formatting_and_key_order(workspace):
    store = get_artifact_store()
    key = {"kind": "note.outline", "key": "outline"}
    store.put_text(workspace, **key, content='{"z":1,"a":2}', media_type="application/vnd.example+json")
    store.put_json(workspace, **key, payload={"a": 2, "z": 1})
    result = _call("diff", workspace, **key, from_version=1)
    assert not result.changed and result.diff == ""


def test_get_binary_and_reject_binary_diff(workspace):
    store = get_artifact_store()
    key = {"kind": "slides.pages", "key": "page"}
    store.put_bytes(workspace, **key, data=b"\x00\xff")
    result = _call("get", workspace, **key)
    assert (result.encoding, result.content, result.content_omitted) == ("base64", "AP8=", False)
    store.put_bytes(workspace, **key, data=b"new")
    with pytest.raises(OperationError, match="Binary") as invalid:
        _call("diff", workspace, **key, from_version=1)
    assert (invalid.value.status_code, invalid.value.code) == (422, "invalid_input")


@pytest.mark.parametrize("size", [None, MAX_INLINE_BYTES + 1])
def test_get_omits_content_before_reading(workspace, monkeypatch, size):
    store = get_artifact_store()
    ref = ReferenceArtifact("source.recording", "lecture", "video.mp4", size=size)
    store.put_references(workspace, [ref])
    read = Mock(side_effect=AssertionError("unexpected read"))
    monkeypatch.setattr(store, "read_bytes", read)
    result = _call("get", workspace, kind=ref.kind, key=ref.key)
    assert result.artifact.size == size and result.encoding == "base64"
    assert result.content is None and result.content_omitted
    read.assert_not_called()


@pytest.mark.parametrize("changed", [False, True])
def test_missing_or_changed_reference_reports_conflict(workspace, changed):
    ref = ReferenceArtifact("source.slides", "slides", "deck.pdf", size=20)
    get_artifact_store().put_references(workspace, [ref])
    if changed:
        Path(get_app_dir(workspace), ref.path).write_bytes(b"replaced")
    with pytest.raises(OperationError, match="no longer available") as error:
        _call("get", workspace, kind=ref.kind, key=ref.key)
    assert (error.value.status_code, error.value.code) == (409, "conflict")


def test_same_size_replacement_conflicts_for_old_version_and_returns_new_content(workspace):
    store = get_artifact_store()
    folder = Path(get_app_dir(workspace))
    old_bytes, new_bytes = b"old-deck", b"new-deck"
    (folder / "deck.pdf").write_bytes(old_bytes)
    ref = ReferenceArtifact(
        "source.slides",
        "slides",
        "deck.pdf",
        media_type="text/plain",
        size=len(old_bytes),
        sha256=hashlib.sha256(old_bytes).hexdigest(),
    )
    old = store.put_references(workspace, [ref])[0]
    (folder / "deck.pdf").write_bytes(new_bytes)
    new = store.put_references(
        workspace,
        [replace(ref, size=len(new_bytes), sha256=hashlib.sha256(new_bytes).hexdigest())],
    )[0]

    with pytest.raises(OperationError, match="no longer available") as error:
        _call("get", workspace, kind=ref.kind, key=ref.key, version=old.version)
    assert (error.value.status_code, error.value.code) == (409, "conflict")
    assert _call("get", workspace, kind=ref.kind, key=ref.key, version=new.version).content == "new-deck"


def test_reference_without_sha256_conflicts_only_for_superseded_versions(workspace):
    store = get_artifact_store()
    folder = Path(get_app_dir(workspace))
    old_bytes, new_bytes = b"old-deck", b"new-deck"
    (folder / "deck.pdf").write_bytes(old_bytes)
    ref = ReferenceArtifact("source.slides", "slides", "deck.pdf", media_type="text/plain", size=len(old_bytes))
    old = store.put_references(workspace, [ref])[0]
    assert _call("get", workspace, kind=ref.kind, key=ref.key).content == "old-deck"

    (folder / "deck.pdf").write_bytes(new_bytes)
    new = store.put_references(workspace, [replace(ref, size=len(new_bytes))])[0]
    with pytest.raises(OperationError, match="no longer available") as error:
        _call("get", workspace, kind=ref.kind, key=ref.key, version=old.version)
    assert (error.value.status_code, error.value.code) == (409, "conflict")
    assert _call("get", workspace, kind=ref.kind, key=ref.key, version=new.version).content == "new-deck"


def test_unchanged_reference_old_version_stays_readable(workspace):
    store = get_artifact_store()
    folder = Path(get_app_dir(workspace))
    deck = "unchanged"
    (folder / "deck.pdf").write_text(deck, encoding="utf-8")
    ref = ReferenceArtifact(
        "source.slides",
        "slides",
        "deck.pdf",
        media_type="text/plain",
        size=len(deck.encode("utf-8")),
        sha256=hashlib.sha256(deck.encode("utf-8")).hexdigest(),
    )
    old, _new = store.put_references(workspace, [ref, ref])

    assert _call("get", workspace, kind=ref.kind, key=ref.key, version=old.version).content == deck


def test_diff_text_and_skip_identical_hashes(workspace, monkeypatch):
    store = get_artifact_store()
    for text in ("line\nold", "line\nnew", "line\nold"):
        store.put_text(workspace, **CHAPTER, content=text)
    patch = _call("diff", workspace, **CHAPTER, from_version=1, to_version=2)
    assert patch.model_dump() == {
        **CHAPTER,
        "from_version": 1,
        "to_version": 2,
        "changed": True,
        "diff": "--- note.chapter/intro@v1\n+++ note.chapter/intro@v2\n@@ -1,2 +1,2 @@\n line\n-old\n+new",
    }
    monkeypatch.setattr(type(store), "read_text", Mock(side_effect=AssertionError("unexpected read")))
    identical = _call("diff", workspace, **CHAPTER, from_version=1)
    assert identical.to_version == 3 and not identical.changed and identical.diff == ""


@pytest.mark.parametrize("sizes", [(1, MAX_DIFF_BYTES + 1), (MAX_DIFF_BYTES + 1, 1), (1, None)])
def test_diff_checks_both_sizes_before_reading(workspace, sizes):
    store = get_artifact_store()
    for size in sizes:
        store.put_references(
            workspace, [ReferenceArtifact(**CHAPTER, path="intro.txt", media_type="text/plain", size=size)]
        )
    with pytest.raises(OperationError, match="1 MiB") as invalid:
        _call("diff", workspace, **CHAPTER, from_version=1)
    assert (invalid.value.status_code, invalid.value.code) == (422, "invalid_input")


def test_artifact_operations_expose_acceptance_from_validation_report(workspace):
    store = get_artifact_store()
    report = {"passed": False, "issues": [{"code": "invalid_image", "severity": "error", "message": "Bad."}]}
    head = store.put_text(
        workspace,
        "note.chapter",
        "intro",
        "chapter",
        validation_report={"file_name": "note.md", "acceptance": report},
    )
    assert _call("list", workspace).artifacts[0].acceptance == report
    assert _call("get", workspace, **CHAPTER).artifact.acceptance == report
    assert _call("history", workspace, **CHAPTER).versions[0].acceptance == report
    assert _call("list", workspace).artifacts[0].id == head.id
