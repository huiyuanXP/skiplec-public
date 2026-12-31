"""HTTP contract of note and knowledge-point study trees on real storage."""

from __future__ import annotations

import pytest
from botocore.exceptions import ClientError
from fastapi.testclient import TestClient

from app.kernel.artifacts import FileArtifactError
from app.main import app
from app.shared.s3_service import S3Service
from app.vibe_study.artifacts import VibeArtifacts

PREFIX = "/api/vibe-study/points"
NOTE_URL = "/api/vibe-study/notes/lecture/tree"
TRASH_URL = "/api/html_notes/trash"


def node(node_id: str, parent: str | None, anchor: str, **extra):
    body = {
        "id": node_id,
        "parent_id": parent,
        "anchor_text": anchor,
        "answer": f"About {anchor}.",
        "diagram": None,
        "model": "qwen3.8:27b",
        "created_at": "2026-12-10T09:00:00+00:00",
    }
    body.update(extra)
    return body


def tree(*nodes, base_version: int = 0):
    return {"base_version": base_version, "nodes": list(nodes)}


def follow_up(turn_id: str = "turn01", **extra):
    return {
        "id": turn_id,
        "question": "When is there a miss?",
        "answer": "When the mapping is absent.",
        "diagram": {"title": "Miss", "alt": "Absent entry", "svg": "<svg></svg>"},
        "model": "test-model",
        "created_at": "2026-12-10T09:01:00+00:00",
        **extra,
    }


@pytest.fixture
def point_id(teacher) -> str:
    return teacher.point("TLB")


def test_each_selection_starts_a_new_card_on_the_note_and_follow_ups_stay_on_their_card(learner):
    learner.put_note("lecture", "🚀TLB and x")
    client = learner.client()
    assert client.get(NOTE_URL).json() == {"task_id": "lecture", "version": 0, "nodes": []}
    first = node("aaaaaa", None, "TLB", anchor_start=2, anchor_source="note", question="How?", follow_ups=[follow_up()])
    child = node("bbbbbb", "aaaaaa", "mapping", anchor_start=9, anchor_turn_id="turn01")
    other = node("cccccc", None, "x", anchor_start=10)
    roots = [
        node(f"root0{i}", None, "theory", anchor_source=source)
        for i, source in enumerate(("explanation", "diagram", "question"))
    ]
    saved = client.put(NOTE_URL, json=tree(first, child, other, *roots))
    assert saved.status_code == 200, saved.text

    opened = learner.client().get(NOTE_URL).json()
    assert opened == saved.json()
    assert opened["version"] == 1
    root, branch, second, *extra = opened["nodes"]
    assert root["anchor_start"] == 2 and root["anchor_source"] == "note"
    assert root["question"] == "How?" and root["follow_ups"] == [follow_up()]
    assert branch["parent_id"] == root["id"] and branch["anchor_turn_id"] == "turn01"
    assert second["anchor_text"] == "x" and second["parent_id"] is None
    assert [entry["anchor_source"] for entry in extra] == ["explanation", "diagram", "question"]


def test_truncated_replies_round_trip_and_old_cards_default_to_complete(learner, point_id):
    learner.put_note("lecture", "Read me")
    client = learner.client()
    VibeArtifacts(learner.username).write_tree(point_id, {"version": 1, "nodes": [node("old001", None, "TLB")]})
    old = client.get(f"{PREFIX}/{point_id}/tree").json()["nodes"][0]
    assert "output_truncated" not in old
    truncated = node("aaaaaa", None, "Read", output_truncated=True)
    saved = client.put(NOTE_URL, json=tree(truncated))
    assert saved.status_code == 200, saved.text
    assert saved.json()["nodes"][0]["output_truncated"] is True
    reached = client.put(
        f"{PREFIX}/{point_id}/tree",
        json=tree(node("old001", None, "TLB", output_truncated=True), base_version=1),
    )
    assert reached.status_code == 200, reached.text
    assert reached.json()["nodes"][0]["output_truncated"] is True


def test_existing_point_cards_accept_follow_ups_and_child_anchors(learner, point_id):
    root = node("aaaaaa", None, "TLB")
    VibeArtifacts(learner.username).write_tree(point_id, {"version": 5, "nodes": [root]})
    client = learner.client()
    path = f"{PREFIX}/{point_id}/tree"
    original = client.get(path).json()
    assert original["nodes"][0]["follow_ups"] == []
    original["nodes"][0]["follow_ups"] = [follow_up()]
    child = node("bbbbbb", "aaaaaa", "absent", anchor_turn_id="turn01")
    saved = client.put(path, json=tree(*original["nodes"], child, base_version=5))
    assert saved.status_code == 200, saved.text
    reopened = client.get(path).json()
    assert reopened["version"] == 6
    assert reopened["nodes"][0]["follow_ups"] == [follow_up()]
    assert reopened["nodes"][1]["anchor_turn_id"] == "turn01"


def test_note_cards_are_scoped_to_their_owner_even_for_matching_task_ids(learner, other_learner):
    learner.put_note("lecture", "My file")
    client = learner.client()
    outsider = other_learner.client()
    body = tree(node("aaaaaa", None, "My"))
    assert client.put(NOTE_URL, json=body).status_code == 200
    for actor, status in ((TestClient(app), 401), (outsider, 404)):
        assert actor.get(NOTE_URL).status_code == status
        assert actor.put(NOTE_URL, json=body).status_code == status
    other_learner.put_note("lecture", "Another file")
    assert outsider.get(NOTE_URL).json()["nodes"] == []
    assert outsider.put(NOTE_URL, json=tree()).status_code == 200
    assert client.get(NOTE_URL).json()["nodes"][0]["anchor_text"] == "My"
    for invalid in ("missing", "..%2Fother", "bad%5Cname", "%20"):
        path = f"/api/vibe-study/notes/{invalid}/tree"
        assert client.get(path).status_code == 404
        assert client.put(path, json=body).status_code == 404


def test_a_stale_update_or_failed_write_never_loses_saved_note_branches(learner, monkeypatch):
    learner.put_note("lecture", "Read me")
    client = learner.client()
    stored = client.put(NOTE_URL, json=tree(node("aaaaaa", None, "Read")))
    assert stored.status_code == 200, stored.text
    assert client.put(NOTE_URL, json=tree()).status_code == 409

    def fail(*args, **kwargs):
        raise FileArtifactError("Store unavailable")

    monkeypatch.setattr(VibeArtifacts, "_write", fail)
    updated = node("aaaaaa", None, "Read", follow_ups=[follow_up()])
    assert client.put(NOTE_URL, json=tree(updated, base_version=1)).status_code == 503
    assert client.get(NOTE_URL).json() == stored.json()


def test_an_invalid_follow_up_is_not_persisted(learner):
    learner.put_note("lecture", "Read me")
    client = learner.client()
    body = tree(node("aaaaaa", None, "Read", follow_ups=[follow_up("bad/id")]))
    assert client.put(NOTE_URL, json=body).status_code == 422
    assert client.get(NOTE_URL).json()["version"] == 0


def test_deleting_a_point_root_requires_explicit_restore_or_permanent_removal(learner, other_learner, point_id):
    client = learner.client()
    outsider = other_learner.client()
    path = f"{PREFIX}/{point_id}/tree"
    root = node("aaaaaa", None, "TLB", follow_ups=[follow_up()])
    assert client.put(path, json=tree(root)).status_code == 200
    assert outsider.delete(f"{path}/aaaaaa?base_version=1").status_code == 404
    assert client.delete(f"{path}/aaaaaa?base_version=0").status_code == 409
    assert client.delete(f"{path}/aaaaaa").status_code == 422
    deleted = client.delete(f"{path}/aaaaaa?base_version=1")
    assert deleted.status_code == 200, deleted.text
    assert deleted.json()["nodes"] == [] and deleted.json()["root_trashed"] is True
    assert client.delete(f"{path}/aaaaaa?base_version=2").status_code == 404
    assert client.get(path).json() == {
        "version": 2,
        "nodes": [],
        "point_id": point_id,
        "root_trashed": True,
        "hidden_count": 1,
    }
    assert client.put(path, json=tree(node("newroot", None, "again"), base_version=2)).status_code == 409
    trash_path = f"{TRASH_URL}/study_branch/{deleted.json()['trash_id']}"
    assert outsider.post(f"{trash_path}/restore").status_code == 404
    assert outsider.delete(trash_path).status_code == 404
    assert outsider.get(f"{TRASH_URL}/").json() == []
    assert client.post(f"{trash_path}/restore").status_code == 200
    assert client.post(f"{trash_path}/restore").status_code == 404
    restored = client.get(path).json()
    assert restored["version"] == 3 and restored["nodes"][0]["follow_ups"] == [follow_up()]
    assert not restored.get("root_trashed")
    deleted = client.delete(f"{path}/aaaaaa?base_version=3").json()
    assert client.delete(f"{TRASH_URL}/study_branch/{deleted['trash_id']}").status_code == 200
    empty = client.get(path).json()
    assert empty["nodes"] == [] and empty["version"] > 0 and not empty.get("root_trashed")
    assert client.put(path, json=tree(root, base_version=empty["version"])).status_code == 200


def test_a_trashed_point_keeps_its_tree_and_trashed_branch_until_permanent_deletion(learner, point_id):
    client = learner.client()
    path = f"{PREFIX}/{point_id}/tree"
    root = node("aaaaaa", None, "TLB")
    child = node("bbbbbb", "aaaaaa", "mapping")
    assert client.put(path, json=tree(root, child)).status_code == 200
    branch_trash_id = client.delete(f"{path}/bbbbbb?base_version=1").json()["trash_id"]

    assert client.delete(f"/api/knowledge/points/{point_id}").status_code == 200

    assert _stored(learner, point_id)
    assert {(entry["kind"], entry["id"]) for entry in client.get(f"{TRASH_URL}/").json()} == {
        ("knowledge_point", point_id),
        ("study_branch", branch_trash_id),
    }
    assert client.get(path).status_code == 404

    assert client.post(f"{TRASH_URL}/knowledge_point/{point_id}/restore").status_code == 200
    restored = client.get(path)
    assert restored.status_code == 200
    assert [node["id"] for node in restored.json()["nodes"]] == ["aaaaaa"]
    assert restored.json()["hidden_count"] == 1
    assert client.post(f"{TRASH_URL}/study_branch/{branch_trash_id}/restore").status_code == 200
    assert [node["id"] for node in client.get(path).json()["nodes"]] == ["aaaaaa", "bbbbbb"]

    assert client.delete(f"/api/knowledge/points/{point_id}").status_code == 200
    assert client.delete(f"{TRASH_URL}/knowledge_point/{point_id}").status_code == 200

    assert not _stored(learner, point_id)
    assert client.get(f"{TRASH_URL}/").json() == []


def test_failed_branch_writes_leave_a_consistent_tree_and_trash(learner, monkeypatch):
    learner.put_note("lecture", "TLB")
    client = learner.client()
    original = client.put(NOTE_URL, json=tree(node("aaaaaa", None, "TLB"))).json()
    path = f"{NOTE_URL}/aaaaaa?base_version=1"

    def fail(*args, **kwargs):
        raise FileArtifactError("Storage failed")

    with monkeypatch.context() as failed:
        failed.setattr(VibeArtifacts, "write_tree", fail)
        assert client.delete(path).status_code == 503
    assert client.get(f"{TRASH_URL}/").json() == []
    assert client.get(NOTE_URL).json() == original
    deleted = client.delete(path).json()
    trash_path = f"{TRASH_URL}/study_branch/{deleted['trash_id']}"
    with monkeypatch.context() as failed:
        failed.setattr(VibeArtifacts, "write_tree", fail)
        assert client.post(f"{trash_path}/restore").status_code == 503
        assert client.delete(trash_path).status_code == 503
    assert client.get(NOTE_URL).json()["nodes"] == []
    assert client.post(f"{trash_path}/restore").status_code == 200
    assert client.get(NOTE_URL).json()["nodes"] == original["nodes"]


def test_a_missing_tree_never_drops_the_trash_marker(learner, monkeypatch):
    learner.put_note("lecture", "TLB")
    client = learner.client()
    original = client.put(NOTE_URL, json=tree(node("aaaaaa", None, "TLB"))).json()
    marker = client.delete(f"{NOTE_URL}/aaaaaa?base_version=1").json()["trash_id"]
    item = f"{TRASH_URL}/study_branch/{marker}"
    with monkeypatch.context() as unavailable:
        unavailable.setattr(VibeArtifacts, "read_tree", lambda *a, **k: None)
        assert client.delete(item).status_code == 503
        assert client.post(f"{item}/restore").status_code == 503
        assert client.get(NOTE_URL).status_code == 503
        assert client.put(NOTE_URL, json=tree()).status_code == 503
        assert client.delete(f"{TRASH_URL}/").status_code == 503
    assert client.get(f"{TRASH_URL}/").json()[0]["id"] == marker
    assert client.get(NOTE_URL).json()["nodes"] == []
    assert client.post(f"{item}/restore").status_code == 200
    assert client.get(NOTE_URL).json()["nodes"] == original["nodes"]


@pytest.mark.parametrize("failure", ["access-denied", "broken-json"])
def test_unreadable_objects_do_not_fall_back_to_cache_or_accept_an_empty_overwrite(learner, monkeypatch, failure):
    learner.put_note("lecture", "TLB")
    client = learner.client()
    original = client.put(NOTE_URL, json=tree(node("aaaaaa", None, "TLB"))).json()
    real_get = S3Service.get_object_bytes

    def faulty_get(self, key, *args, **kwargs):
        if "/note_trees/" not in key:
            return real_get(self, key, *args, **kwargs)
        if failure == "access-denied":
            def denied(**request):
                raise ClientError({"Error": {"Code": "AccessDenied"}}, "GetObject")

            self.s3_client.get_object = denied
            return real_get(self, key, *args, **kwargs)
        return b"{"

    with monkeypatch.context() as unavailable:
        unavailable.setattr(S3Service, "get_object_bytes", faulty_get)
        assert client.get(NOTE_URL).status_code == 503
        assert client.put(NOTE_URL, json=tree()).status_code == 503
    assert client.get(NOTE_URL).json() == original


def test_endpoints_require_authentication(point_id):
    anonymous = TestClient(app)

    assert anonymous.get(f"{PREFIX}/{point_id}/tree").status_code == 401
    assert anonymous.put(f"{PREFIX}/{point_id}/tree", json=tree()).status_code == 401


def test_a_point_without_a_tree_reads_as_empty(learner, point_id):
    response = learner.client().get(f"{PREFIX}/{point_id}/tree")

    assert response.status_code == 200
    assert response.json() == {"point_id": point_id, "version": 0, "nodes": []}


def test_another_users_point_is_not_found(learner, other_learner, point_id):
    learner.client().put(f"{PREFIX}/{point_id}/tree", json=tree(node("aaaaaa", None, "TLB")))
    intruder = other_learner.client()

    assert intruder.get(f"{PREFIX}/{point_id}/tree").status_code == 404
    assert intruder.put(f"{PREFIX}/{point_id}/tree", json=tree(node("aaaaaa", None, "x"))).status_code == 404
    assert learner.client().get(f"{PREFIX}/{point_id}/tree").json()["version"] == 1


def test_an_unknown_or_malformed_point_id_is_not_found(learner):
    client = learner.client()

    assert client.get(f"{PREFIX}/00000000-0000-0000-0000-000000000000/tree").status_code == 404
    assert client.get(f"{PREFIX}/not-a-uuid/tree").status_code == 404
    assert client.put(f"{PREFIX}/not-a-uuid/tree", json=tree()).status_code == 404


@pytest.mark.parametrize(
    "nodes",
    [
        [node("aaaaaa", None, "TLB"), node("bbbbbb", "zzzzzz", "orphan")],
        [node("aaaaaa", None, "TLB", diagram={"title": "t", "alt": "a", "svg": "<p>not svg</p>"})],
        [node("a/../b", None, "TLB")],
    ],
)
def test_malformed_trees_are_rejected(learner, point_id, nodes):
    client = learner.client()

    assert client.put(f"{PREFIX}/{point_id}/tree", json=tree(*nodes)).status_code == 422
    assert client.get(f"{PREFIX}/{point_id}/tree").json()["version"] == 0


def test_a_tree_nested_too_deep_is_rejected(learner, point_id):
    ids = [f"n{i:05d}" for i in range(12)]
    chain = [node(ids[0], None, "TLB")] + [node(ids[i], ids[i - 1], f"deeper {i}") for i in range(1, 12)]

    assert learner.client().put(f"{PREFIX}/{point_id}/tree", json=tree(*chain)).status_code == 422


def _stored(learner, point: str) -> bool:
    return VibeArtifacts(learner.username).read_tree(point) is not None


def _grow(learner, point: str) -> None:
    saved = learner.client().put(f"{PREFIX}/{point}/tree", json=tree(node("aaaaaa", None, "TLB")))
    assert saved.status_code == 200, saved.text
    assert _stored(learner, point)


def test_bulk_delete_keeps_every_listed_tree_until_restored_or_permanently_deleted(learner, teacher, point_id):
    second = teacher.point("Page table")
    keep = teacher.point("Cache")
    for point in (point_id, second, keep):
        _grow(learner, point)
    client = learner.client()

    gone = client.post("/api/knowledge/points/bulk-delete", json={"ids": [point_id, second]})

    assert gone.status_code == 200
    assert (_stored(learner, point_id), _stored(learner, second), _stored(learner, keep)) == (True, True, True)
    assert {(entry["kind"], entry["id"]) for entry in client.get(f"{TRASH_URL}/").json()} == {
        ("knowledge_point", point_id),
        ("knowledge_point", second),
    }

    assert client.post(f"{TRASH_URL}/knowledge_point/{point_id}/restore").status_code == 200
    assert client.get(f"{PREFIX}/{point_id}/tree").json()["nodes"][0]["anchor_text"] == "TLB"
    assert client.delete(f"{TRASH_URL}/knowledge_point/{second}").status_code == 200
    assert (_stored(learner, point_id), _stored(learner, second), _stored(learner, keep)) == (True, False, True)
    assert client.get(f"{TRASH_URL}/").json() == []


def test_a_merge_keeps_both_trees_until_the_merge_record_is_permanently_deleted(learner, teacher, point_id):
    duplicate = teacher.point("Translation lookaside buffer")
    _grow(learner, point_id)
    _grow(learner, duplicate)
    client = learner.client()

    merged = client.post(f"/api/knowledge/points/{point_id}/merge", json={"source_id": duplicate})

    assert merged.status_code == 200
    change_id = merged.json()["change_id"]
    assert (_stored(learner, point_id), _stored(learner, duplicate)) == (True, True)
    assert ("knowledge_merge", change_id) in {
        (entry["kind"], entry["id"]) for entry in client.get(f"{TRASH_URL}/").json()
    }
    assert client.delete(f"{TRASH_URL}/knowledge_merge/{change_id}").status_code == 200
    assert (_stored(learner, point_id), _stored(learner, duplicate)) == (True, False)


def test_undoing_a_merge_restores_the_source_tree(learner, teacher, point_id):
    duplicate = teacher.point("Translation lookaside buffer")
    _grow(learner, point_id)
    _grow(learner, duplicate)
    client = learner.client()
    original = client.get(f"{PREFIX}/{duplicate}/tree").json()

    merged = client.post(f"/api/knowledge/points/{point_id}/merge", json={"source_id": duplicate})

    assert merged.status_code == 200
    assert client.get(f"{PREFIX}/{duplicate}/tree").status_code == 404
    undone = client.post(f"/api/knowledge/changes/{merged.json()['change_id']}/undo")
    assert undone.status_code == 200, undone.text
    assert client.get(f"{PREFIX}/{duplicate}/tree").json() == original
