"""Study trees of notes and knowledge points on real storage."""

from __future__ import annotations

import pytest
from botocore.exceptions import ClientError
from fastapi import HTTPException
from fastapi.testclient import TestClient

from app.kernel.artifacts import FileArtifactError
from app.main import app
from app.shared.s3_service import S3Service
from app.vibe_study.artifacts import VibeArtifacts
from app.vibe_study.branches import open_tree
from app.vibe_study.schemas import BranchInput, CardAnswer, FollowInput
from tests.vibe_study.conftest import put_tree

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


def card_reply(node_id: str = "aaaaaa", **overrides) -> CardAnswer:
    fields = {
        "id": node_id,
        "answer": "About TLB.",
        "diagram": None,
        "model": "qwen3.8:27b",
        "created_at": "2026-12-10T09:00:00+00:00",
    }
    fields.update(overrides)
    return CardAnswer(**fields)


def turn_reply(turn_id: str = "turn01", **overrides) -> CardAnswer:
    fields = {key: value for key, value in follow_up(turn_id).items() if key != "question"}
    fields.update(overrides)
    return CardAnswer(**fields)


def branch(
    reply_id: str,
    *,
    text: str = "TLB",
    parent_id: str | None = None,
    source: str | None = None,
    start: int | None = None,
    turn_id: str | None = None,
    question: str | None = None,
    point_id: str | None = None,
) -> BranchInput:
    anchor: dict = {"text": text}
    for key, value in (("source", source), ("start", start), ("turn_id", turn_id)):
        if value is not None:
            anchor[key] = value
    return BranchInput(
        kind="branch", point_id=point_id, reply_id=reply_id, parent_id=parent_id, anchor=anchor, question=question
    )


def follow(reply_id: str, card_id: str, *, question: str = "When is there a miss?", point_id: str | None = None) -> FollowInput:
    return FollowInput(kind="follow", point_id=point_id, reply_id=reply_id, card_id=card_id, question=question)


def open_owner(learner, owner: str):
    folder, key = owner.split("/", 1)
    scope = "note" if folder == "notes" else "point"
    return open_tree(learner.username, learner.clerk_user_id, scope, key)


def append(learner, owner: str, request, reply: CardAnswer) -> int:
    with open_owner(learner, owner) as tree:
        tree.add_reply(request, reply)
        return tree.version


@pytest.fixture
def point_id(teacher) -> str:
    return teacher.point("TLB")


def test_each_selection_starts_a_new_card_on_the_note_and_follow_ups_stay_on_their_card(learner):
    learner.put_note("lecture", "🚀TLB and x")
    client = learner.client()
    assert client.get(NOTE_URL).json() == {"task_id": "lecture", "version": 0, "nodes": []}
    append(learner, "notes/lecture", branch("aaaaaa", text="TLB", start=2, source="note", question="How?"), card_reply())
    append(learner, "notes/lecture", follow("turn01", "aaaaaa"), turn_reply())
    append(
        learner,
        "notes/lecture",
        branch("bbbbbb", parent_id="aaaaaa", text="mapping", start=9, turn_id="turn01"),
        card_reply("bbbbbb", answer="About mapping."),
    )
    append(learner, "notes/lecture", branch("cccccc", text="x", start=10), card_reply("cccccc", answer="About x."))
    for index, source in enumerate(("explanation", "diagram", "question"), start=1):
        append(
            learner,
            "notes/lecture",
            branch(f"root0{index}", text="theory", source=source),
            card_reply(f"root0{index}", answer="About theory."),
        )

    opened = learner.client().get(NOTE_URL).json()
    assert learner.client().get(NOTE_URL).json() == opened
    assert opened["version"] == 7
    root, branch_node, second, *extra = opened["nodes"]
    assert root["anchor_start"] == 2 and root["anchor_source"] == "note"
    assert root["question"] == "How?" and root["follow_ups"] == [follow_up()]
    assert branch_node["parent_id"] == root["id"] and branch_node["anchor_turn_id"] == "turn01"
    assert second["anchor_text"] == "x" and second["parent_id"] is None
    assert [entry["anchor_source"] for entry in extra] == ["explanation", "diagram", "question"]


def test_truncated_replies_round_trip_and_old_cards_default_to_complete(learner, point_id):
    learner.put_note("lecture", "Read me")
    put_tree(learner, f"points/{point_id}", [node("old001", None, "TLB")])
    client = learner.client()
    old = client.get(f"{PREFIX}/{point_id}/tree").json()["nodes"][0]
    assert "output_truncated" not in old
    append(
        learner,
        "notes/lecture",
        branch("aaaaaa", text="Read"),
        card_reply("aaaaaa", answer="About Read.", output_truncated=True),
    )
    assert client.get(NOTE_URL).json()["nodes"][0]["output_truncated"] is True
    append(
        learner,
        f"points/{point_id}",
        branch("new001", text="Absent"),
        card_reply("new001", answer="About Absent.", output_truncated=True),
    )
    reached = client.get(f"{PREFIX}/{point_id}/tree").json()
    assert reached["nodes"][1]["output_truncated"] is True


def test_existing_point_cards_accept_follow_ups_and_child_anchors(learner, point_id):
    VibeArtifacts(learner.username).write_tree(point_id, {"version": 5, "nodes": [node("aaaaaa", None, "TLB")]})
    client = learner.client()
    path = f"{PREFIX}/{point_id}/tree"
    original = client.get(path).json()
    assert original["nodes"][0]["follow_ups"] == []
    append(learner, f"points/{point_id}", follow("turn01", "aaaaaa", point_id=point_id), turn_reply())
    append(
        learner,
        f"points/{point_id}",
        branch("bbbbbb", parent_id="aaaaaa", text="absent", turn_id="turn01", point_id=point_id),
        card_reply("bbbbbb", answer="About absent."),
    )
    reopened = client.get(path).json()
    assert reopened["version"] == 7
    assert reopened["nodes"][0]["follow_ups"] == [follow_up()]
    assert reopened["nodes"][1]["anchor_turn_id"] == "turn01"


def test_note_cards_are_scoped_to_their_owner_even_for_matching_task_ids(learner, other_learner):
    learner.put_note("lecture", "My file")
    client = learner.client()
    outsider = other_learner.client()
    append(learner, "notes/lecture", branch("aaaaaa", text="My"), card_reply("aaaaaa", answer="About My."))
    assert TestClient(app).get(NOTE_URL).status_code == 401
    assert outsider.get(NOTE_URL).status_code == 404
    with pytest.raises(HTTPException) as denied:
        append(other_learner, "notes/lecture", branch("aaaaaa", text="My"), card_reply("aaaaaa"))
    assert denied.value.status_code == 404
    other_learner.put_note("lecture", "Another file")
    assert outsider.get(NOTE_URL).json()["nodes"] == []
    append(other_learner, "notes/lecture", branch("aaaaaa", text="Theirs"), card_reply("aaaaaa", answer="About Theirs."))
    assert client.get(NOTE_URL).json()["nodes"][0]["anchor_text"] == "My"
    for invalid in ("missing", "..%2Fother", "bad%5Cname", "%20"):
        path = f"/api/vibe-study/notes/{invalid}/tree"
        assert client.get(path).status_code == 404
        with pytest.raises(HTTPException) as missing:
            append(learner, f"notes/{invalid}", branch("bbbbbb", text="x"), card_reply("bbbbbb"))
        assert missing.value.status_code == 404


def test_a_failed_write_never_loses_saved_note_branches(learner, monkeypatch):
    learner.put_note("lecture", "Read me")
    client = learner.client()
    append(learner, "notes/lecture", branch("aaaaaa", text="Read", source="note"), card_reply("aaaaaa", answer="About Read."))
    stored = client.get(NOTE_URL).json()
    assert stored["version"] == 1
    with open_owner(learner, "notes/lecture") as tree:
        with pytest.raises(HTTPException) as stale:
            tree.trash("aaaaaa", 0)
    assert stale.value.status_code == 409

    def fail(*args, **kwargs):
        raise FileArtifactError("Store unavailable")

    monkeypatch.setattr(VibeArtifacts, "_write", fail)
    with pytest.raises(HTTPException) as failed:
        append(learner, "notes/lecture", follow("turn01", "aaaaaa"), turn_reply())
    assert failed.value.status_code == 503
    assert client.get(NOTE_URL).json() == stored


def test_add_reply_is_idempotent_for_a_card_and_follow_up(learner):
    learner.put_note("lecture", "Read me")
    assert append(learner, "notes/lecture", branch("aaaaaa", text="Read"), card_reply("aaaaaa", answer="First.")) == 1
    assert append(learner, "notes/lecture", branch("aaaaaa", text="Other"), card_reply("aaaaaa", answer="Second.")) == 1
    assert append(learner, "notes/lecture", follow("turn01", "aaaaaa"), turn_reply(answer="First turn.")) == 2
    assert append(learner, "notes/lecture", follow("turn01", "aaaaaa"), turn_reply(answer="Second turn.")) == 2

    opened = learner.client().get(NOTE_URL).json()
    assert opened["version"] == 2
    assert opened["nodes"][0]["answer"] == "First."
    assert opened["nodes"][0]["follow_ups"][0]["answer"] == "First turn."


def test_add_reply_keeps_trashed_cards_and_refuses_a_hidden_parent(learner):
    learner.put_note("lecture", "Read me")
    client = learner.client()
    append(learner, "notes/lecture", branch("aaaaaa", text="Read"), card_reply("aaaaaa"))
    append(learner, "notes/lecture", branch("bbbbbb", parent_id="aaaaaa", text="mapping"), card_reply("bbbbbb"))
    assert client.delete(f"{NOTE_URL}/bbbbbb?base_version=2").status_code == 200

    with pytest.raises(HTTPException) as hidden:
        append(learner, "notes/lecture", branch("cccccc", parent_id="bbbbbb", text="deep"), card_reply("cccccc"))
    assert hidden.value.status_code == 409
    assert append(learner, "notes/lecture", branch("cccccc", text="another root"), card_reply("cccccc")) == 4
    assert append(learner, "notes/lecture", branch("bbbbbb", text="again"), card_reply("bbbbbb", answer="Again.")) == 4

    stored = VibeArtifacts(learner.username).read_tree("lecture", scope="note")
    assert [item["id"] for item in stored["nodes"]] == ["aaaaaa", "bbbbbb", "cccccc"]
    opened = client.get(NOTE_URL).json()
    assert opened["hidden_count"] == 1
    assert [item["id"] for item in opened["nodes"]] == ["aaaaaa", "cccccc"]


def test_a_full_tree_still_accepts_a_follow_up(learner):
    learner.put_note("lecture", "Read me")
    cards = [node("n00000", None, "TLB")] + [
        node(f"n{index:05d}", "n00000", f"term {index}") for index in range(1, 200)
    ]
    put_tree(learner, "notes/lecture", cards)

    with pytest.raises(HTTPException) as full:
        append(learner, "notes/lecture", branch("extra1", text="more"), card_reply("extra1"))
    assert full.value.status_code == 409
    assert append(learner, "notes/lecture", follow("turn01", "n00000"), turn_reply()) == 2
    opened = learner.client().get(NOTE_URL).json()
    assert len(opened["nodes"]) == 200
    assert opened["nodes"][0]["follow_ups"] == [follow_up()]


def test_a_branch_at_the_ninth_level_is_rejected(learner):
    learner.put_note("lecture", "Read me")
    parent = None
    for depth in range(1, 9):
        node_id = f"lvl{depth:03d}"
        version = append(
            learner,
            "notes/lecture",
            branch(node_id, parent_id=parent, text=f"level {depth}"),
            card_reply(node_id, answer=f"At {depth}."),
        )
        parent = node_id
    assert version == 8

    with pytest.raises(HTTPException) as too_deep:
        append(
            learner,
            "notes/lecture",
            branch("lvl009", parent_id="lvl008", text="level 9"),
            card_reply("lvl009"),
        )
    assert too_deep.value.status_code == 409
    assert learner.client().get(NOTE_URL).json()["version"] == 8


def test_the_21st_follow_up_is_rejected(learner):
    learner.put_note("lecture", "Read me")
    turns = [follow_up(f"turn{index:03d}") for index in range(1, 21)]
    put_tree(learner, "notes/lecture", [node("aaaaaa", None, "Read", follow_ups=turns)])

    with pytest.raises(HTTPException) as full:
        append(learner, "notes/lecture", follow("turn021", "aaaaaa"), turn_reply("turn021"))
    assert full.value.status_code == 409
    opened = learner.client().get(NOTE_URL).json()
    assert opened["version"] == 1
    assert len(opened["nodes"][0]["follow_ups"]) == 20


def test_thread_for_a_middle_follow_up_excludes_later_turns(learner):
    learner.put_note("lecture", "Read me")
    turns = [
        follow_up(f"turn{index:03d}", question=f"Question {index}", answer=f"Answer {index}")
        for index in range(1, 4)
    ]
    put_tree(
        learner,
        "notes/lecture",
        [node("aaaaaa", None, "TLB", answer="Root answer.", question="Root question?", follow_ups=turns)],
    )

    with open_owner(learner, "notes/lecture") as tree:
        thread = tree.thread_for(branch("bbbbbb", parent_id="aaaaaa", text="middle", turn_id="turn002"))

    assert thread == [
        {"anchor": "Root question?", "answer": "Root answer."},
        {"anchor": "Question 1", "answer": "Answer 1"},
        {"anchor": "Question 2", "answer": "Answer 2"},
    ]


def test_deleting_a_point_root_requires_explicit_restore_or_permanent_removal(learner, other_learner, point_id):
    client = learner.client()
    outsider = other_learner.client()
    path = f"{PREFIX}/{point_id}/tree"
    append(learner, f"points/{point_id}", branch("aaaaaa", text="TLB", point_id=point_id), card_reply("aaaaaa"))
    append(learner, f"points/{point_id}", follow("turn01", "aaaaaa", point_id=point_id), turn_reply())
    assert outsider.delete(f"{path}/aaaaaa?base_version=2").status_code == 404
    assert client.delete(f"{path}/aaaaaa?base_version=0").status_code == 409
    assert client.delete(f"{path}/aaaaaa").status_code == 422
    deleted = client.delete(f"{path}/aaaaaa?base_version=2")
    assert deleted.status_code == 200, deleted.text
    assert deleted.json()["nodes"] == [] and deleted.json()["root_trashed"] is True
    assert client.delete(f"{path}/aaaaaa?base_version=3").status_code == 404
    assert client.get(path).json() == {
        "version": 3,
        "nodes": [],
        "point_id": point_id,
        "root_trashed": True,
        "hidden_count": 1,
    }
    with pytest.raises(HTTPException) as trashed:
        append(learner, f"points/{point_id}", branch("newroot", text="again"), card_reply("newroot"))
    assert trashed.value.status_code == 409
    trash_path = f"{TRASH_URL}/study_branch/{deleted.json()['trash_id']}"
    assert outsider.post(f"{trash_path}/restore").status_code == 404
    assert outsider.delete(trash_path).status_code == 404
    assert outsider.get(f"{TRASH_URL}/").json() == []
    assert client.post(f"{trash_path}/restore").status_code == 200
    assert client.post(f"{trash_path}/restore").status_code == 404
    restored = client.get(path).json()
    assert restored["version"] == 4 and restored["nodes"][0]["follow_ups"] == [follow_up()]
    assert not restored.get("root_trashed")
    deleted = client.delete(f"{path}/aaaaaa?base_version=4").json()
    assert client.delete(f"{TRASH_URL}/study_branch/{deleted['trash_id']}").status_code == 200
    empty = client.get(path).json()
    assert empty["nodes"] == [] and empty["version"] > 0 and not empty.get("root_trashed")
    append(learner, f"points/{point_id}", branch("aaaaaa", text="TLB", point_id=point_id), card_reply("aaaaaa"))
    append(learner, f"points/{point_id}", follow("turn01", "aaaaaa", point_id=point_id), turn_reply())
    assert client.get(path).json()["nodes"][0]["follow_ups"] == [follow_up()]


def test_a_trashed_point_keeps_its_tree_and_trashed_branch_until_permanent_deletion(learner, point_id):
    client = learner.client()
    path = f"{PREFIX}/{point_id}/tree"
    append(learner, f"points/{point_id}", branch("aaaaaa", text="TLB", point_id=point_id), card_reply("aaaaaa"))
    append(
        learner,
        f"points/{point_id}",
        branch("bbbbbb", parent_id="aaaaaa", text="mapping", point_id=point_id),
        card_reply("bbbbbb", answer="About mapping."),
    )
    branch_trash_id = client.delete(f"{path}/bbbbbb?base_version=2").json()["trash_id"]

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
    assert [item["id"] for item in restored.json()["nodes"]] == ["aaaaaa"]
    assert restored.json()["hidden_count"] == 1
    assert client.post(f"{TRASH_URL}/study_branch/{branch_trash_id}/restore").status_code == 200
    assert [item["id"] for item in client.get(path).json()["nodes"]] == ["aaaaaa", "bbbbbb"]

    assert client.delete(f"/api/knowledge/points/{point_id}").status_code == 200
    assert client.delete(f"{TRASH_URL}/knowledge_point/{point_id}").status_code == 200

    assert not _stored(learner, point_id)
    assert client.get(f"{TRASH_URL}/").json() == []


def test_failed_branch_writes_leave_a_consistent_tree_and_trash(learner, monkeypatch):
    learner.put_note("lecture", "TLB")
    client = learner.client()
    append(learner, "notes/lecture", branch("aaaaaa", text="TLB"), card_reply("aaaaaa"))
    original = client.get(NOTE_URL).json()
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
    append(learner, "notes/lecture", branch("aaaaaa", text="TLB"), card_reply("aaaaaa"))
    original = client.get(NOTE_URL).json()
    marker = client.delete(f"{NOTE_URL}/aaaaaa?base_version=1").json()["trash_id"]
    item = f"{TRASH_URL}/study_branch/{marker}"
    with monkeypatch.context() as unavailable:
        unavailable.setattr(VibeArtifacts, "read_tree", lambda *a, **k: None)
        assert client.delete(item).status_code == 503
        assert client.post(f"{item}/restore").status_code == 503
        assert client.get(NOTE_URL).status_code == 503
        with pytest.raises(HTTPException) as failed:
            append(learner, "notes/lecture", branch("bbbbbb", text="new"), card_reply("bbbbbb"))
        assert failed.value.status_code == 503
        assert client.delete(f"{TRASH_URL}/").status_code == 503
    assert client.get(f"{TRASH_URL}/").json()[0]["id"] == marker
    assert client.get(NOTE_URL).json()["nodes"] == []
    assert client.post(f"{item}/restore").status_code == 200
    assert client.get(NOTE_URL).json()["nodes"] == original["nodes"]


@pytest.mark.parametrize("failure", ["access-denied", "broken-json"])
def test_unreadable_objects_do_not_fall_back_to_cache_or_accept_an_empty_overwrite(learner, monkeypatch, failure):
    learner.put_note("lecture", "TLB")
    client = learner.client()
    append(learner, "notes/lecture", branch("aaaaaa", text="TLB"), card_reply("aaaaaa"))
    original = client.get(NOTE_URL).json()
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
        with pytest.raises(HTTPException) as failed:
            append(learner, "notes/lecture", branch("bbbbbb", text="new"), card_reply("bbbbbb"))
        assert failed.value.status_code == 503
    assert client.get(NOTE_URL).json() == original


def test_endpoints_require_authentication(point_id):
    anonymous = TestClient(app)

    assert anonymous.get(f"{PREFIX}/{point_id}/tree").status_code == 401


def test_a_point_without_a_tree_reads_as_empty(learner, point_id):
    response = learner.client().get(f"{PREFIX}/{point_id}/tree")

    assert response.status_code == 200
    assert response.json() == {"point_id": point_id, "version": 0, "nodes": []}


def test_another_users_point_is_not_found(learner, other_learner, point_id):
    append(learner, f"points/{point_id}", branch("aaaaaa", text="TLB", point_id=point_id), card_reply("aaaaaa"))
    intruder = other_learner.client()

    assert intruder.get(f"{PREFIX}/{point_id}/tree").status_code == 404
    assert intruder.delete(f"{PREFIX}/{point_id}/tree/aaaaaa?base_version=1").status_code == 404
    assert learner.client().get(f"{PREFIX}/{point_id}/tree").json()["version"] == 1


def test_an_unknown_or_malformed_point_id_is_not_found(learner):
    client = learner.client()

    assert client.get(f"{PREFIX}/00000000-0000-0000-0000-000000000000/tree").status_code == 404
    assert client.get(f"{PREFIX}/not-a-uuid/tree").status_code == 404


def test_a_malformed_stored_tree_is_rejected(learner, point_id):
    VibeArtifacts(learner.username).write_tree(point_id, {"version": 1, "nodes": [node("bbbbbb", "zzzzzz", "orphan")]})

    assert learner.client().get(f"{PREFIX}/{point_id}/tree").status_code == 503


def _stored(learner, point: str) -> bool:
    return VibeArtifacts(learner.username).read_tree(point) is not None


def _grow(learner, point: str) -> None:
    append(learner, f"points/{point}", branch("aaaaaa", text="TLB", point_id=point), card_reply("aaaaaa"))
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
