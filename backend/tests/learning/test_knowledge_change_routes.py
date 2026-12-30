"""HTTP contract of knowledge point changes, undo, export and answers on both persistence backends."""

from __future__ import annotations

import re
import uuid
from datetime import UTC, datetime, timedelta

import pytest
from sqlalchemy import text

from app.auth.dependencies import CurrentUser
from app.core.db import engine
from app.kernel.operations import OperationCaller, execute_operation
from app.learning.answer_log import MAX_PAGE
from app.notes.course_store import SqlCourseStore
from app.persistence.access_tokens import AccessToken, insert, revoke
from tests.learning.test_routes import PREFIX, _client, answer, create_point

MISSING_CHANGE = "This change was already undone or is older than 7 days"


@pytest.fixture
def api(store, service, change_store, answer_log, users, monkeypatch):
    monkeypatch.setattr("app.learning.knowledge_backend.get_knowledge_store", lambda: store)
    monkeypatch.setattr("app.learning.knowledge_backend.get_knowledge_service", lambda: service)
    monkeypatch.setattr("app.learning.knowledge_backend.get_change_store", lambda: change_store)
    monkeypatch.setattr("app.learning.knowledge_backend.get_answer_log", lambda: answer_log)
    return _client(users[0]), _client(users[1])


@pytest.fixture
def course(users):
    created = SqlCourseStore().create_course(users[0], "Operating systems")
    yield created.id
    with engine.begin() as connection:
        connection.execute(
            text("DELETE FROM courses WHERE clerk_user_id IN (:a, :b)"),
            {"a": users[0], "b": users[1]},
        )


def test_course_listing_and_create_roundtrip(api, course, users):
    client, other = api
    foreign = SqlCourseStore().create_course(users[1], "Other").id
    in_course = create_point(client, "TLB", course_id=course)
    without_course = create_point(client, "Cache")

    assert in_course["course_id"] == course
    assert without_course["course_id"] is None
    listed = client.get(f"{PREFIX}/points", params={"course_id": course}).json()
    assert [item["id"] for item in listed["items"]] == [in_course["id"]]
    assert listed["items"][0]["course_id"] == course
    outside = client.get(f"{PREFIX}/points", params={"course_id": "none"}).json()
    assert [item["id"] for item in outside["items"]] == [without_course["id"]]
    assert client.get(f"{PREFIX}/points", params={"course_id": foreign}).status_code == 404
    assert client.get(f"{PREFIX}/points", params={"course_id": "not-a-uuid"}).status_code == 404
    assert client.post(f"{PREFIX}/points", json={"term": "Missing", "course_id": foreign}).status_code == 404
    assert client.post(f"{PREFIX}/points", json={"term": "Bad", "course_id": "not-a-uuid"}).status_code == 404
    cleared = client.post(f"{PREFIX}/points", json={"term": "Plain", "course_id": None})
    assert cleared.status_code == 201 and cleared.json()["course_id"] is None


def test_update_returns_change_id_and_get_reports_undoable_changes(api):
    client, _ = api
    point = create_point(client, "TLB", definition="First")
    edited = client.patch(
        f"{PREFIX}/points/{point['id']}",
        json={"base_version": point["version"], "definition": "Second", "course_id": None},
    )

    assert edited.status_code == 200, edited.text
    change_id = edited.json()["change_id"]
    assert change_id
    detail = client.get(f"{PREFIX}/points/{point['id']}").json()
    assert len(detail["changes"]) == 1
    change = detail["changes"][0]
    assert change["change_id"] == change_id
    assert change["by_user"] is True
    assert change["writer_label"] is None
    assert change["after"]["definition"] == "Second"
    assert change["before"]["definition"] == "First"
    assert change["point_count"] == 1

    repeated = client.patch(
        f"{PREFIX}/points/{point['id']}",
        json={"base_version": point["version"], "definition": "Second", "course_id": None},
    )
    assert repeated.status_code == 200
    assert repeated.json()["change_id"] is None


def test_update_conflicts_trash_foreign_and_validation(api, users):
    client, other = api
    point = create_point(client, "Cost", definition="Price")
    foreign = create_point(other, "Theirs")
    url = f"{PREFIX}/points/{point['id']}"

    stale = client.patch(url, json={"base_version": point["version"], "definition": "New"})
    assert stale.status_code == 200
    current = stale.json()
    point_body = {key: value for key, value in current.items() if key != "change_id"}
    assert client.patch(url, json={"base_version": point["version"], "definition": "Older"}).json() == {
        "detail": {
            "message": "This knowledge point changed since it was loaded",
            "reason": "version_changed",
            "point": point_body,
        }
    }

    held = create_point(client, "Loss")
    renamed = client.patch(url, json={"base_version": current["version"], "term": "loss"})
    assert renamed.status_code == 409
    assert renamed.json()["detail"]["reason"] == "term_exists"
    assert renamed.json()["detail"]["point"]["id"] == held["id"]

    assert client.patch(url, json={"base_version": current["version"], "term": " "}).status_code == 422
    assert client.patch(url, json={"base_version": current["version"], "kind": "unknown"}).status_code == 422
    assert client.patch(url, json={"base_version": current["version"], "course_id": "bad"}).status_code == 404
    for point_id in (foreign["id"], str(uuid.uuid4()), "not-a-uuid"):
        response = client.patch(
            f"{PREFIX}/points/{point_id}", json={"base_version": current["version"], "definition": "x"}
        )
        assert response.status_code == 404, point_id
    assert client.patch(url, json={"definition": "x"}).status_code == 422

    assert client.delete(url).status_code == 200
    trashed = client.patch(url, json={"base_version": current["version"], "definition": "x"})
    assert trashed.status_code == 409
    assert trashed.json()["detail"] == {
        "message": "This knowledge point is in the trash",
        "reason": "in_trash",
        "point": point_body,
    }


def test_change_summary_names_the_personal_token_writer(api, users):
    client, _ = api
    point = create_point(client, "TLB")
    token = AccessToken(
        id=uuid.uuid4().hex,
        clerk_user_id=users[0],
        kind="personal",
        name="Reader",
        write_tier="auto",
        scopes=["knowledge:write"],
        created_at=datetime.now(UTC).replace(tzinfo=None),
        expires_at=datetime.now(UTC).replace(tzinfo=None) + timedelta(days=1),
    )
    insert(token, token.id)
    try:
        user = CurrentUser(users[0], users[0].removeprefix("clerk_"), role="user")
        caller = OperationCaller(
            user,
            frozenset({"knowledge:write"}),
            writer_type="user",
            writer_id=f"token:{token.id}",
        )
        execute_operation(
            "knowledge.update",
            {"point_id": point["id"], "base_version": point["version"], "definition": "By agent"},
            caller,
        )
        change = client.get(f"{PREFIX}/points/{point['id']}").json()["changes"][0]
        assert (change["by_user"], change["writer_label"]) == (False, "Reader")
    finally:
        revoke(users[0], token.id)


def test_get_lists_agent_and_user_changes_and_undo_keeps_the_course(api, course, users):
    client, _ = api
    point = create_point(client, "TLB", definition="X")
    token = AccessToken(
        id=uuid.uuid4().hex,
        clerk_user_id=users[0],
        kind="personal",
        name="Writer",
        write_tier="auto",
        scopes=["knowledge:write"],
        created_at=datetime.now(UTC).replace(tzinfo=None),
        expires_at=datetime.now(UTC).replace(tzinfo=None) + timedelta(days=1),
    )
    insert(token, token.id)
    try:
        user = CurrentUser(users[0], users[0].removeprefix("clerk_"), role="user")
        caller = OperationCaller(
            user,
            frozenset({"knowledge:write"}),
            writer_type="user",
            writer_id=f"token:{token.id}",
        )
        edited = execute_operation(
            "knowledge.update",
            {"point_id": point["id"], "base_version": point["version"], "definition": "Y"},
            caller,
        )
        moved = client.post(f"{PREFIX}/points/bulk-update", json={"ids": [point["id"]], "course_id": course})
        assert moved.status_code == 200, moved.text
        moved_change = moved.json()["change_id"]

        changes = client.get(f"{PREFIX}/points/{point['id']}").json()["changes"]

        assert [change["change_id"] for change in changes] == [moved_change, edited.change_id]
        assert changes[0]["by_user"] is True
        assert (changes[1]["by_user"], changes[1]["writer_label"]) == (False, "Writer")

        undone = client.post(f"{PREFIX}/changes/{edited.change_id}/undo")
        assert undone.status_code == 200, undone.text
        detail = client.get(f"{PREFIX}/points/{point['id']}").json()
        assert (detail["definition"], detail["course_id"]) == ("X", course)
    finally:
        revoke(users[0], token.id)


def test_change_summary_marks_chat_session_writes_as_agents(api, users):
    client, _ = api
    point = create_point(client, "TLB")
    user = CurrentUser(users[0], users[0].removeprefix("clerk_"), role="user")
    caller = OperationCaller(
        user,
        frozenset({"knowledge:write"}),
        writer_type="user",
        writer_id="session:turn-1",
    )
    execute_operation(
        "knowledge.update",
        {"point_id": point["id"], "base_version": point["version"], "definition": "By chat"},
        caller,
    )

    change = client.get(f"{PREFIX}/points/{point['id']}").json()["changes"][0]
    assert (change["by_user"], change["writer_label"]) == (False, None)


def test_bulk_update_kind_and_course_reports_missing_and_undo(api, course, users):
    client, other = api
    first = create_point(client, "Alpha")
    second = create_point(client, "Beta")
    foreign = create_point(other, "Gamma")
    payload = {
        "ids": [first["id"], second["id"], foreign["id"], "not-a-uuid", second["id"]],
        "kind": "memory",
        "course_id": course,
    }

    updated = client.post(f"{PREFIX}/points/bulk-update", json=payload)
    assert updated.status_code == 200, updated.text
    body = updated.json()
    assert (body["updated"], body["missing"]) == ([first["id"], second["id"]], [foreign["id"], "not-a-uuid"])
    assert body["change_id"]
    assert client.get(f"{PREFIX}/points/{first['id']}").json()["changes"][0]["point_count"] == 2
    assert [item["id"] for item in client.get(f"{PREFIX}/points", params={"course_id": course}).json()["items"]] == [
        first["id"],
        second["id"],
    ]

    repeated = client.post(f"{PREFIX}/points/bulk-update", json=payload)
    assert repeated.status_code == 200
    assert repeated.json() == {
        "change_id": None,
        "updated": [],
        "missing": [foreign["id"], "not-a-uuid"],
    }

    undone = client.post(f"{PREFIX}/changes/{body['change_id']}/undo")
    assert undone.status_code == 200, undone.text
    assert undone.json()["kind"] == "edit"
    assert set(undone.json()["restored"]) == {first["id"], second["id"]}
    assert undone.json()["change_id"]
    restored = client.get(f"{PREFIX}/points/{first['id']}").json()
    assert (restored["kind"], restored["course_id"]) == (first["kind"], None)

    cleared = client.post(f"{PREFIX}/points/bulk-update", json={"ids": [first["id"]], "course_id": None})
    assert cleared.status_code == 200
    assert client.post(f"{PREFIX}/points/bulk-update", json={"ids": [first["id"]]}).status_code == 422
    assert (
        client.post(f"{PREFIX}/points/bulk-update", json={"ids": [first["id"]], "course_id": "bad"}).status_code == 404
    )
    assert client.post(f"{PREFIX}/points/bulk-update", json={"ids": [], "kind": "memory"}).status_code == 422
    assert client.post(f"{PREFIX}/points/bulk-update", json={"ids": [first["id"]], "kind": "nope"}).status_code == 422
    too_many = [str(uuid.uuid4()) for _ in range(2001)]
    assert client.post(f"{PREFIX}/points/bulk-update", json={"ids": too_many, "kind": "memory"}).status_code == 422


def test_delete_and_restore_routes(api):
    client, other = api
    first = create_point(client, "Alpha")
    second = create_point(client, "Beta")
    foreign = create_point(other, "Gamma")
    missing = str(uuid.uuid4())

    single = client.delete(f"{PREFIX}/points/{first['id']}")
    assert single.status_code == 200
    assert single.json() == {
        "success": True,
        "message": "Knowledge point moved to Trash",
        "restorable": True,
        "point_id": first["id"],
    }
    for point_id in (foreign["id"], missing, "not-a-uuid"):
        assert client.delete(f"{PREFIX}/points/{point_id}").status_code == 404

    deleted = client.post(
        f"{PREFIX}/points/bulk-delete", json={"ids": [second["id"], foreign["id"], missing, "not-a-uuid"]}
    )
    assert deleted.status_code == 200
    assert deleted.json() == {
        "deleted": [second["id"]],
        "missing": [foreign["id"], missing, "not-a-uuid"],
    }
    again = client.post(f"{PREFIX}/points/bulk-delete", json={"ids": [second["id"]]})
    assert again.json() == {"deleted": [], "missing": [second["id"]]}

    restored = client.post(
        f"{PREFIX}/points/bulk-restore",
        json={"ids": [first["id"], second["id"], missing, "not-a-uuid", first["id"]]},
    )
    assert restored.status_code == 200, restored.text
    assert restored.json() == {
        "restored": [first["id"], second["id"]],
        "missing": [missing, "not-a-uuid"],
    }
    again = client.post(f"{PREFIX}/points/bulk-restore", json={"ids": [first["id"]]})
    assert again.json() == {"restored": [], "missing": [first["id"]]}
    for route in ("bulk-delete", "bulk-restore"):
        assert client.post(f"{PREFIX}/points/{route}", json={"ids": []}).status_code == 422
        too_many = [str(uuid.uuid4()) for _ in range(2001)]
        assert client.post(f"{PREFIX}/points/{route}", json={"ids": too_many}).status_code == 422


def test_merge_returns_change_id_and_undo_restores_both_points(api, store, users):
    client, other = api
    target = create_point(client, "Target")
    source = create_point(client, "Source")
    foreign = create_point(other, "Foreign")
    answer(store, users[0], source["id"])

    merged = client.post(f"{PREFIX}/points/{target['id']}/merge", json={"source_id": source["id"]})
    assert merged.status_code == 200, merged.text
    assert merged.json()["id"] == target["id"]
    assert merged.json()["change_id"]
    assert client.get(f"{PREFIX}/points/{source['id']}").status_code == 404
    assert len(client.get(f"{PREFIX}/points/{target['id']}").json()["answers"]) == 1

    undone = client.post(f"{PREFIX}/changes/{merged.json()['change_id']}/undo")
    assert undone.status_code == 200, undone.text
    assert undone.json() == {
        "kind": "merge",
        "change_id": None,
        "restored": [source["id"], target["id"]],
        "changed": [],
        "missing": [],
    }
    assert len(client.get(f"{PREFIX}/points/{source['id']}").json()["answers"]) == 1

    url = f"{PREFIX}/points/{target['id']}/merge"
    assert client.post(url, json={"source_id": target["id"]}).status_code == 422
    for source_id in (foreign["id"], str(uuid.uuid4()), "not-a-uuid"):
        assert client.post(url, json={"source_id": source_id}).status_code == 404, source_id
    assert client.post(f"{PREFIX}/points/not-a-uuid/merge", json={"source_id": source["id"]}).status_code == 404


def test_merge_undo_reports_a_later_merge_conflict(api):
    client, _ = api
    first = create_point(client, "First")
    second = create_point(client, "Second")
    third = create_point(client, "Third")
    first_merge = client.post(f"{PREFIX}/points/{second['id']}/merge", json={"source_id": first["id"]})
    assert first_merge.status_code == 200
    second_merge = client.post(f"{PREFIX}/points/{second['id']}/merge", json={"source_id": third["id"]})
    assert second_merge.status_code == 200

    refused = client.post(f"{PREFIX}/changes/{first_merge.json()['change_id']}/undo")

    assert refused.status_code == 409
    assert refused.json()["detail"] == {
        "message": "These points were merged again later. Undo the later merge first.",
        "reason": "merged_again",
    }


def test_undo_edit_conflict_foreign_and_repeated_change(api):
    client, other = api
    alpha = create_point(client, "Alpha")
    edited = client.patch(
        f"{PREFIX}/points/{alpha['id']}",
        json={"base_version": alpha["version"], "term": "Gamma"},
    )
    assert edited.status_code == 200
    change_id = edited.json()["change_id"]
    create_point(client, "Alpha")

    conflict = client.post(f"{PREFIX}/changes/{change_id}/undo")
    assert conflict.status_code == 409
    assert conflict.json()["detail"]["reason"] == "term_taken"
    assert conflict.json()["detail"]["message"]

    second = client.patch(
        f"{PREFIX}/points/{alpha['id']}",
        json={"base_version": edited.json()["version"], "term": "Delta"},
    )
    own_change = second.json()["change_id"]
    foreign_change = create_point(other, "Foreign")
    foreign_edit = other.patch(
        f"{PREFIX}/points/{foreign_change['id']}",
        json={"base_version": foreign_change["version"], "definition": "Theirs"},
    )
    foreign_id = foreign_edit.json()["change_id"]

    for owner, change in ((client, foreign_id), (other, "not-a-uuid"), (other, str(uuid.uuid4()))):
        response = owner.post(f"{PREFIX}/changes/{change}/undo")
        assert response.status_code == 404
        assert response.json()["detail"] == MISSING_CHANGE
    assert other.post(f"{PREFIX}/changes/{own_change}/undo").status_code == 404
    assert other.post(f"{PREFIX}/changes/{own_change}/undo").json()["detail"] == MISSING_CHANGE


def test_export_all_selected_and_missing(api, course, users):
    client, other = api
    in_course = create_point(client, "TLB", definition="Caches translations", course_id=course)
    plain = create_point(client, "Cache", definition="Fast storage")
    foreign = create_point(other, "Foreign")
    missing = str(uuid.uuid4())

    everything = client.post(f"{PREFIX}/export", json={})
    assert everything.status_code == 200, everything.text
    body = everything.json()
    assert re.fullmatch(r"knowledge-points-\d{8}\.csv", body["filename"])
    assert body["count"] == 2 and body["missing"] == []
    assert body["content"].startswith("#separator:Comma\n#html:false\n#columns:front,back,tags,kind,course,course_id\n")
    assert '"TLB","Caches translations","","concept","Operating systems","' + course + '"\n' in body["content"]
    assert '"Cache","Fast storage"' in body["content"]

    selected = client.post(
        f"{PREFIX}/export", json={"ids": [plain["id"], foreign["id"], missing, "not-a-uuid"]}
    )
    assert selected.status_code == 200
    assert selected.json()["count"] == 1
    assert selected.json()["missing"] == [foreign["id"], missing, "not-a-uuid"]
    assert '"TLB"' not in selected.json()["content"]
    assert client.post(f"{PREFIX}/export", json={"ids": []}).status_code == 422
    too_many = [str(uuid.uuid4()) for _ in range(2001)]
    assert client.post(f"{PREFIX}/export", json={"ids": too_many}).status_code == 422


def test_list_answers_filters_pages_and_includes_voided(api, store, users):
    client, other = api
    point = create_point(client, "Gradient")
    second = create_point(client, "Softmax")
    foreign = create_point(other, "Foreign")
    right = answer(store, users[0], point["id"], stem="Which method follows the gradient?")
    wrong = answer(store, users[0], point["id"], stem="Which method is random?", user_answer="A")
    other_wrong = answer(store, users[0], second["id"], user_answer="A")
    answer(store, users[1], foreign["id"], user_answer="A")
    assert client.post(f"{PREFIX}/points/{point['id']}/answers/{wrong}/void").status_code == 200

    default = client.get(f"{PREFIX}/answers")
    assert default.status_code == 200, default.text
    body = default.json()
    assert body["total"] == 2
    assert {item["id"] for item in body["items"]} == {other_wrong, wrong}
    assert {(item["point_id"], item["term"]) for item in body["items"]} == {
        (point["id"], "Gradient"),
        (second["id"], "Softmax"),
    }
    voided = next(item for item in body["items"] if item["id"] == wrong)
    assert voided["voided_at"] is not None and voided["counts_toward_mastery"] is False
    assert next(item for item in body["items"] if item["id"] == other_wrong)["counts_toward_mastery"] is True

    everything = client.get(f"{PREFIX}/answers", params={"point_id": point["id"], "wrong_only": "false"}).json()
    assert everything["total"] == 2
    assert {item["id"] for item in everything["items"]} == {right, wrong}
    page = client.get(f"{PREFIX}/answers", params={"wrong_only": "false", "limit": 1, "offset": 1}).json()
    assert (len(page["items"]), page["total"]) == (1, 3)
    for point_id in (foreign["id"], str(uuid.uuid4()), "not-a-uuid"):
        hidden = client.get(f"{PREFIX}/answers", params={"point_id": point_id}).json()
        assert (hidden["items"], hidden["total"]) == ([], 0)
    assert client.get(f"{PREFIX}/answers", params={"limit": 0}).status_code == 422
    assert client.get(f"{PREFIX}/answers", params={"limit": MAX_PAGE + 1}).status_code == 422


def test_void_answer_route_voids_restores_and_rejects_unknown(api, store, users):
    client, other = api
    point = create_point(client, "Gradient")
    foreign = create_point(other, "Foreign")
    answer_id = answer(store, users[0], point["id"])

    voided = client.post(f"{PREFIX}/points/{point['id']}/answers/{answer_id}/void")
    assert voided.status_code == 200, voided.text
    assert voided.json()["voided"] is True
    assert voided.json()["point"]["mastery"] == 0
    repeated = client.post(f"{PREFIX}/points/{point['id']}/answers/{answer_id}/void", json={})
    assert repeated.status_code == 200
    assert repeated.json()["voided"] is True
    restored = client.post(f"{PREFIX}/points/{point['id']}/answers/{answer_id}/void", json={"voided": False})
    assert restored.status_code == 200
    assert restored.json()["voided"] is False
    assert restored.json()["point"]["mastery"] > 0
    assert (
        client.post(
            f"{PREFIX}/points/{point['id']}/answers/{answer_id}/void", json={"voided": "sometimes"}
        ).status_code
        == 422
    )

    for point_id, answer_value, detail in (
        (foreign["id"], answer_id, "Knowledge point not found"),
        (point["id"], str(uuid.uuid4()), "Knowledge point not found"),
        (point["id"], "not-a-uuid", "Answer not found"),
        ("not-a-uuid", answer_id, "Knowledge point not found"),
    ):
        response = client.post(f"{PREFIX}/points/{point_id}/answers/{answer_value}/void")
        assert response.status_code == 404, (point_id, answer_value)
        assert response.json()["detail"] == detail
