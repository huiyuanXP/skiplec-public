"""Physical storage shared by trash entries."""

import json
import shutil
from collections.abc import Iterator
from contextlib import contextmanager
from datetime import UTC, datetime, timedelta
from uuid import uuid4

import pytest
from sqlmodel import Session

from app.core.db import engine
from app.core.db_models import ChatConversation, ChatMessage
from app.kernel.artifacts import Artifact, get_artifact_store
from app.kernel.history_usage import StoredFiles
from app.kernel.retention import run_retention
from app.notes import trash
from app.notes.trash_store import _transaction
from app.shared.path_helper import UniversalFileHandler
from app.shared.s3_service import S3Service
from app.shared.user_paths import get_user_app_path
from app.vibe_study.artifacts import VibeArtifacts
from app.vibe_study.branches import open_tree
from app.vibe_study.schemas import BranchNode
from tests.conftest import create_user, delete_user


@contextmanager
def _account() -> Iterator[tuple[str, str]]:
    owner = f"usage_{uuid4().hex[:10]}"
    clerk = create_user(owner)
    try:
        yield owner, clerk
    finally:
        with _transaction() as tx:
            for table in (
                "chat_conversations",
                "study_branch_trash",
                "note_trash",
                "artifact_trash",
                "knowledge_points",
                "knowledge_changes",
            ):
                tx.execute(f"DELETE FROM {table} WHERE clerk_user_id = :user", {"user": clerk})
        storage = S3Service()
        for obj in storage.list_files_strict(prefix=f"users/{owner}/"):
            assert storage.delete_file(obj["name"])
        shutil.rmtree(get_user_app_path(owner), ignore_errors=True)
        delete_user(owner)


@pytest.fixture
def account() -> Iterator[tuple[str, str]]:
    with _account() as user:
        yield user


def _write(owner: str, path: str, content: str = "data") -> dict[str, int]:
    assert UniversalFileHandler.write_file(
        get_user_app_path(owner, path), content, require_s3_sync=True, sync_search_index=False
    )
    return {f"users/{owner}/{path}": len(content.encode())}


def _conversation(clerk: str, *attachments: str, note: str | None = None, deleted: bool = False) -> str:
    conversation = ChatConversation(
        clerk_user_id=clerk,
        note_id=note,
        deleted_at=datetime.now(UTC).replace(tzinfo=None) if deleted else None,
    )
    conversation_id = conversation.id
    with Session(engine) as session:
        session.add(conversation)
        session.flush()
        session.add(
            ChatMessage(
                clerk_user_id=clerk,
                conversation_id=conversation_id,
                role="user",
                extra_metadata={"attachments": [{"id": item} for item in attachments]},
            )
        )
        session.commit()
    return conversation_id


def test_note_includes_study_files_and_exclusive_attachments(account: tuple[str, str]) -> None:
    owner, clerk = account
    files = _write(owner, "tasks/task1/note.md", "# Note")
    for kind in ("explanations", "retells", "note_trees"):
        files.update(_write(owner, f"vibe_study/{kind}/task1.json", "{}"))
    files.update(_write(owner, "chat_attachments/own/data.bin"))
    files.update(_write(owner, "chat_attachments/hidden/data.bin"))
    _write(owner, "chat_attachments/live/data.bin")
    _conversation(clerk, "own", "live", note="task1")
    _conversation(clerk, "hidden", note="task1", deleted=True)
    _conversation(clerk, "live")
    for task in ("task1", "task2"):
        folder = f".trash/materials/{uuid4().hex}"
        meta = {"task_folder": task, "relative_path": "slides.pdf", "kind": "slides", "role": "slides"}
        _write(owner, f"{folder}/meta.json", json.dumps(meta))
        _write(owner, f"{folder}/slides.pdf")
    assert trash.trash_note(owner, clerk, "task1")
    assert trash.item_files(StoredFiles.load(owner), clerk, owner, "note", "task1") == files


def test_conversations_share_trash_keys_and_exclude_live_references(account: tuple[str, str]) -> None:
    owner, clerk = account
    shared = _write(owner, "chat_attachments/shared/data.bin")
    exclusive = _write(owner, "chat_attachments/own/data.bin")
    _write(owner, "chat_attachments/live/data.bin")
    first = _conversation(clerk, "shared", "live", "own", deleted=True)
    second = _conversation(clerk, "shared", deleted=True)
    _conversation(clerk, "live")

    stored = StoredFiles.load(owner)
    assert trash.item_files(stored, clerk, owner, "conversation", first) == shared | exclusive
    assert trash.item_files(stored, clerk, owner, "conversation", second) == shared


def test_row_only_kinds_and_unknown_kind(account: tuple[str, str]) -> None:
    owner, clerk = account
    stored = StoredFiles.load(owner)
    for kind in ("folder", "knowledge_relation", "course", "endpoint"):
        assert trash.item_files(stored, clerk, owner, kind, "id") == {}
    with pytest.raises(ValueError):
        trash.item_files(stored, clerk, owner, "unknown", "id")


def test_study_branch_counts_the_removed_subtree(account: tuple[str, str]) -> None:
    owner, clerk = account
    nodes = [
        {"id": "n1", "parent_id": None, "answer": "父节点"},
        {"id": "n2", "parent_id": "n1", "answer": "子节点"},
        {"id": "n3", "parent_id": None, "answer": "保留"},
    ]
    before = json.dumps({"version": 9, "nodes": nodes}, ensure_ascii=False)
    after = json.dumps({"version": 10, "nodes": nodes[2:]}, ensure_ascii=False)
    files = _write(owner, "vibe_study/note_trees/task1.json", before)
    trash_id = uuid4().hex
    with _transaction() as tx:
        tx.execute(
            """INSERT INTO study_branch_trash (id, clerk_user_id, task_id, node_id, name, deleted_at)
            VALUES (:id, :user, 'task1', 'n1', 'branch', CURRENT_TIMESTAMP)""",
            {"id": trash_id, "user": clerk},
        )
    measured = trash.item_files(StoredFiles.load(owner), clerk, owner, "study_branch", trash_id)
    key = next(iter(files))
    # json.dumps writes array elements separated by ", "; each removed node before
    # the surviving sibling owns its following separator. The removed nodes n1 and
    # n2 therefore each count their node bytes plus len(b", ").
    assert measured == {
        f"{key}#node:{node['id']}": len(json.dumps(node, ensure_ascii=False).encode()) + len(b", ")
        for node in nodes[:2]
    }
    # The only difference outside the nodes array is "9" -> "10", one extra byte.
    assert sum(measured.values()) == len(before.encode()) - len(after.encode()) + 1


@pytest.fixture
def nested_branches(account: tuple[str, str]) -> Iterator[tuple[Artifact, dict[str, str]]]:
    owner, clerk = account
    _write(owner, "tasks/task1/note.md", "# Note")
    workspace = f"users/{owner}/tasks/task1"
    store = get_artifact_store()
    try:
        draft = store.put_text(
            workspace, "test.text", "draft", "old", status="staged", created_at=datetime.now(UTC) - timedelta(days=1)
        )
        parent = BranchNode(id="parent", anchor_text="父", answer="父节点", model="test", created_at="today")
        child = BranchNode(
            id="child1", parent_id=parent.id, anchor_text="子", answer="x" * 1200, model="test", created_at="today"
        )
        VibeArtifacts(owner).write_tree(
            "task1",
            {"version": 1, "nodes": [parent.model_dump(), child.model_dump()]},
            scope="note",
        )
        with open_tree(owner, clerk, "note", "task1") as tree:
            first = tree.trash(child.id, tree.version)
            second = tree.trash(parent.id, tree.version)
        # The retention order uses whole seconds, even for deletions in one transaction.
        with _transaction() as tx:
            tx.execute(
                "UPDATE study_branch_trash SET deleted_at = deleted_at - INTERVAL '1 hour' WHERE id = :id",
                {"id": first.trash_id},
            )
        yield draft, {parent.id: second.trash_id, child.id: first.trash_id}
    finally:
        store.delete_workspaces([workspace])


def test_nested_study_branches_leave_room_for_history(
    account: tuple[str, str], nested_branches: tuple[Artifact, dict[str, str]]
) -> None:
    owner, clerk = account
    draft, markers = nested_branches
    raw = S3Service().get_object_bytes(f"users/{owner}/vibe_study/note_trees/task1.json", strict=True)
    assert raw
    stored = StoredFiles.load(owner)
    subtrees = [
        sum(trash.item_files(stored, clerk, owner, "study_branch", marker).values())
        for marker in markers.values()
    ]
    upper_bound = len(raw) + len(b"old")
    quota = upper_bound + 1
    assert quota > len(raw) + len(b"old")
    assert quota < sum(subtrees) + len(b"old")
    result = run_retention(username=owner, clerk_user_id=clerk, quota_bytes=quota)

    assert (result.pruned_versions, result.purged_trash, result.freed_bytes) == (0, 0, 0)
    assert result.remaining_bytes is not None
    assert result.remaining_bytes <= upper_bound
    # Charged bytes are the serialized nodes plus the old draft; the empty tree
    # spelling shows the JSON wrapper and version digits outside the nodes array.
    assert result.remaining_bytes == upper_bound - len(b'{"version": 3, "nodes": []}')
    assert get_artifact_store().read_text(draft) == "old"
    with open_tree(owner, clerk, "note", "task1") as tree:
        assert tree.markers == markers


def test_nested_study_branches_stop_cleanup_at_quota(
    account: tuple[str, str], nested_branches: tuple[Artifact, dict[str, str]]
) -> None:
    owner, clerk = account
    draft, markers = nested_branches
    with open_tree(owner, clerk, "note", "task1") as tree:
        parent, child = [json.dumps(node.model_dump(), ensure_ascii=False).encode() for node in tree.nodes]
    branch_bytes = len(parent) + len(b", ") + len(child)
    result = run_retention(username=owner, clerk_user_id=clerk, quota_bytes=branch_bytes)
    assert (result.pruned_versions, result.purged_trash, result.remaining_bytes) == (1, 0, branch_bytes)
    assert get_artifact_store().read_text(draft) is None

    result = run_retention(username=owner, clerk_user_id=clerk, quota_bytes=len(parent))
    assert (result.pruned_versions, result.purged_trash, result.remaining_bytes) == (0, 1, len(parent))
    with open_tree(owner, clerk, "note", "task1") as tree:
        assert tree.markers == {"parent": markers["parent"]}
        assert tree.restore("parent")
    with open_tree(owner, clerk, "note", "task1") as tree:
        assert tree.markers == {}
        assert [node.id for node in tree.visible] == ["parent"]


def test_translation_counts_only_the_trashed_layer(account: tuple[str, str]) -> None:
    owner, clerk = account
    content = json.dumps(
        {
            "file_name": "note.md",
            "blocks": {"a": {"translated_text": "current"}},
            "trashed_layers": {"1": {"blocks": {"b": {"translated_text": "已删除" * 60}}}},
            "layer": 2,
        }
    )
    files = _write(owner, "tasks/task1/paper_reader_translations.json", content)
    assert trash.trash_artifact(clerk, "translation", "task1:1", "old translation")
    measured = trash.item_files(StoredFiles.load(owner), clerk, owner, "translation", "task1:1")
    assert trash.purge_one(clerk, owner, "translation", "task1:1")
    key = next(iter(files))
    after = S3Service().get_object_bytes(key, strict=True)
    assert after and 0 < len(after) < files[key]
    assert measured == {f"{key}#translation:task1:1": files[key] - len(after)}


def test_knowledge_point_includes_tree_and_all_explanations(account: tuple[str, str]) -> None:
    from app.learning.explanations import PointExplanations
    from app.learning.knowledge_backend import get_knowledge_service

    owner, clerk = account
    view, _ = get_knowledge_service().create_point(clerk, term="entropy")
    point = view.point
    current = {"id": "new", "text": "新", "model": "model", "created_at": "today", "point_version": "v1"}
    old = {**current, "id": "old", "text": "历史", "replaced_at": "2026-01-01T00:00:00"}
    content = json.dumps({"revision": 2, "current": current, "earlier": [old]}, ensure_ascii=False)
    files = _write(owner, f"knowledge/explanations/{point.explanation_key}.json", content)
    files.update(_write(owner, f"vibe_study/trees/{point.id}.json", "{}"))
    explanations = PointExplanations(owner)
    earlier, complete = explanations.list_earlier(clerk)
    assert complete and len(earlier) == 1
    assert earlier[0].size == len(json.dumps(old, ensure_ascii=False, separators=(",", ":")).encode())
    assert trash.item_files(StoredFiles.load(owner), clerk, owner, "knowledge_point", point.id) == files


def test_knowledge_merge_lists_unreferenced_source_files(account: tuple[str, str]) -> None:
    from app.learning.knowledge_backend import get_knowledge_service

    owner, clerk = account
    service = get_knowledge_service()
    target, _ = service.create_point(clerk, term="chain rule")
    source, _ = service.create_point(clerk, term="composite derivative")
    files = _write(owner, f"knowledge/explanations/{source.point.explanation_key}.json", "{}")
    files.update(_write(owner, f"vibe_study/trees/{source.point.id}.json", "{}"))
    merged = service.merge_points(clerk, target.point.id, source.point.id)
    assert merged.change_id is not None

    assert trash.item_files(StoredFiles.load(owner), clerk, owner, "knowledge_merge", merged.change_id) == files
    assert trash.purge_one(clerk, owner, "knowledge_merge", merged.change_id)
    assert trash.item_files(StoredFiles.load(owner), clerk, owner, "knowledge_merge", merged.change_id) == {}


def test_material_files_and_purge_are_scoped_per_user(account: tuple[str, str]) -> None:
    owner, clerk = account
    item_id = uuid4().hex
    path = f".trash/materials/{item_id}/payload.bin"
    with _account() as (other, other_clerk):
        own = _write(owner, path, "x" * 31)
        foreign = _write(other, path, "y" * 47)
        for user in (clerk, other_clerk):
            assert trash.trash_artifact(user, "material", item_id, "material")
        stored = StoredFiles.load(owner)
        assert trash.item_files(stored, clerk, owner, "material", item_id) == own
        assert trash.item_files(StoredFiles.load(other), other_clerk, other, "material", item_id) == foreign
        with pytest.raises(ValueError):
            trash.item_files(stored, clerk, owner, "material", "..")

        assert trash.purge_one(clerk, owner, "material", item_id)
        assert trash.item_files(StoredFiles.load(owner), clerk, owner, "material", item_id) == {}
        assert trash.item_files(StoredFiles.load(other), other_clerk, other, "material", item_id) == foreign
        with _transaction() as tx:
            rows = tx.query(
                "SELECT clerk_user_id FROM artifact_trash WHERE kind = 'material' AND item_id = :item",
                {"item": item_id},
            )
        assert [row["clerk_user_id"] for row in rows] == [other_clerk]


def test_cheatsheet_and_explanation_list_only_their_own_files(account: tuple[str, str]) -> None:
    owner, clerk = account
    item = "20261229T123456-abc123"
    sheet = _write(owner, f"cheatsheets/{item}.md") | _write(owner, f"cheatsheets/{item}.json")
    deleted = f"{item}.0123456789ab"
    _write(owner, f"vibe_study/explanations/{item}.json")
    explanation = _write(owner, f"vibe_study/deleted_explanations/{deleted}.json")
    stored = StoredFiles.load(owner)
    assert trash.item_files(stored, clerk, owner, "cheatsheet", item) == sheet
    assert trash.item_files(stored, clerk, owner, "explanation", deleted) == explanation
