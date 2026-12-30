"""Knowledge operations share the caller's storage and response contract with REST."""

from __future__ import annotations

from uuid import uuid4

import pytest

from app.auth.dependencies import CurrentUser
from app.kernel.operations import OperationCaller, OperationError, describe_operations, execute_operation
from app.learning.knowledge_operations import MAX_MATCH_TEXT_CHARS
from tests.learning.test_routes import PREFIX, _client, answer, create_point


def pytest_generate_tests(metafunc):
    """Operations behave the same on both backends; the answer retry flow runs on each."""
    if "store" in metafunc.fixturenames and metafunc.function is not test_retry_and_void_preserve_a_single_answer:
        metafunc.definition.add_marker(pytest.mark.parametrize("store", ["sqlalchemy"], indirect=True))


@pytest.fixture
def operation_store(store, monkeypatch):
    monkeypatch.setattr("app.learning.knowledge_backend.get_knowledge_store", lambda: store)
    return store


@pytest.fixture
def caller(operation_store, service, change_store, answer_log, monkeypatch, users):
    monkeypatch.setattr("app.learning.knowledge_backend.get_knowledge_service", lambda: service)
    monkeypatch.setattr("app.learning.knowledge_backend.get_change_store", lambda: change_store)
    monkeypatch.setattr("app.learning.knowledge_backend.get_answer_log", lambda: answer_log)
    user = CurrentUser(clerk_user_id=users[0], username=users[0].removeprefix("clerk_"), role="user")
    return OperationCaller(user, frozenset({"knowledge:read"}))


@pytest.mark.parametrize(
    ("name", "payload"),
    [
        ("knowledge.get", {"point_id": str(uuid4())}),
        ("knowledge.list", {}),
        ("knowledge.match", {"text": "Gradient descent"}),
        ("knowledge.export", {}),
        ("knowledge.list_answers", {}),
    ],
)
def test_requires_read_scope(caller, name, payload):
    with pytest.raises(OperationError) as error:
        execute_operation(name, payload, OperationCaller(caller.user, frozenset()))
    assert (error.value.status_code, error.value.code) == (403, "forbidden")


@pytest.mark.parametrize(
    ("name", "payload"),
    [
        ("knowledge.list", {"user_id": "other"}),
        ("knowledge.match", {"text": "x" * (MAX_MATCH_TEXT_CHARS + 1)}),
    ],
)
def test_invalid_input(caller, name, payload):
    with pytest.raises(OperationError) as error:
        execute_operation(name, payload, caller)
    assert (error.value.status_code, error.value.code) == (422, "invalid_input")


def test_foreign_points_are_invisible(caller, users):
    foreign = create_point(_client(users[1]))
    for point_id in (foreign["id"], str(uuid4()), "invalid"):
        with pytest.raises(OperationError) as error:
            execute_operation("knowledge.get", {"point_id": point_id}, caller)
        assert (error.value.status_code, error.value.code, error.value.detail) == (
            404,
            "not_found",
            "Knowledge point not found",
        )

    page = execute_operation("knowledge.list", {}, caller)
    assert (page.total, page.items) == (0, [])
    result = execute_operation("knowledge.match", {"text": foreign["term"]}, caller)
    assert (result.point_count, result.matches) == (0, [])


@pytest.mark.parametrize("name", ["knowledge.get", "knowledge.list", "knowledge.match"])
def test_operation_matches_rest(caller, store, name):
    client = _client(caller.user.clerk_user_id)
    point = create_point(client, kind="procedure")
    answer(store, caller.user.clerk_user_id, point["id"])

    if name == "knowledge.get":
        payload = {"point_id": point["id"]}
        response = client.get(f"{PREFIX}/points/{point['id']}")
    elif name == "knowledge.list":
        payload = {"q": " gradient ", "kind": "procedure", "sort": "mastery", "descending": True, "limit": 1}
        response = client.get(f"{PREFIX}/points", params=payload)
    else:
        payload = {"text": "Gradient descent and gradient descent."}
        response = client.post(f"{PREFIX}/match", json={**payload, "extra": "ignored"})

    assert response.status_code == 200, response.text
    assert execute_operation(name, payload, caller).model_dump(mode="json") == response.json()


@pytest.fixture
def run(caller):
    return OperationCaller(caller.user, frozenset({"knowledge:write"}), "run", "run-1", "run-1")


def submission(point_id, **overrides):
    return {
        "submission_id": "attempt-1",
        "point_id": point_id,
        "question_type": "choice",
        "stem": "Which method follows the negative gradient?",
        "expected_answer": "B",
        "user_answer": "b",
        **overrides,
    }


def test_undo_methods():
    undo = {op["name"]: op["undo"] for op in describe_operations()}
    assert undo["knowledge.create"] == undo["knowledge.delete"] == "trash"
    assert undo["knowledge.explain"] == undo["knowledge.restore_explanation"] == "none"
    assert undo["knowledge.update"] == undo["knowledge.bulk_update"] == "change"
    assert undo["knowledge.merge"] == undo["knowledge.undo"] == "change"
    assert undo["knowledge.restore"] == undo["knowledge.export"] == undo["knowledge.list_answers"] == "none"
    assert undo["knowledge.record_answer"] == undo["knowledge.void_answer"] == "void"


def test_read_scope_cannot_write(caller):
    for name, payload in [
        ("knowledge.create", {"term": "TLB"}),
        ("knowledge.explain", {"point_id": str(uuid4()), "replaces": None}),
        ("knowledge.restore_explanation", {"point_id": str(uuid4()), "replaces": "v1"}),
        ("knowledge.update", {"point_id": str(uuid4()), "base_version": "v", "definition": "x"}),
        ("knowledge.record_answer", submission(str(uuid4()))),
        ("knowledge.bulk_update", {"ids": [str(uuid4())], "kind": "concept"}),
        ("knowledge.delete", {"ids": [str(uuid4())]}),
        ("knowledge.restore", {"ids": [str(uuid4())]}),
        ("knowledge.merge", {"point_id": str(uuid4()), "source_id": str(uuid4())}),
        ("knowledge.undo", {"change_id": str(uuid4())}),
        ("knowledge.void_answer", {"point_id": str(uuid4()), "answer_id": str(uuid4())}),
    ]:
        with pytest.raises(OperationError) as error:
            execute_operation(name, payload, caller)
        assert (error.value.status_code, error.value.code) == (403, "forbidden")


def test_create_rejects_a_blank_term_like_rest(run):
    payload = {"term": "   "}
    with pytest.raises(OperationError) as error:
        execute_operation("knowledge.create", payload, run)
    response = _client(run.user.clerk_user_id).post(f"{PREFIX}/points", json=payload)
    assert error.value.status_code == response.status_code == 422
    assert error.value.detail == response.json()["detail"] == "The term is blank"


def test_create_is_retry_safe_refuses_a_held_term_and_can_be_undone(run, caller, store):
    client = _client(run.user.clerk_user_id)
    payload = {"term": "Gradient descent", "kind": "procedure"}
    first = execute_operation("knowledge.create", payload, run)
    assert first.created is True
    point_id = first.point.id
    writer = store.get_point(run.user.clerk_user_id, point_id).writer
    assert (writer.writer_type, writer.writer_id, writer.run_id) == ("run", "run-1", "run-1")
    assert writer.group_id

    again = execute_operation("knowledge.create", payload, run)
    assert (again.created, again.point) == (False, first.point)
    response = client.post(f"{PREFIX}/points", json=payload)
    assert (response.status_code, response.json()) == (200, first.point.model_dump(mode="json"))

    with pytest.raises(OperationError) as error:
        execute_operation("knowledge.create", {"term": "gradient descent", "definition": "A method."}, run)
    assert (error.value.status_code, error.value.code) == (409, "conflict")
    assert error.value.details == {"reason": "term_exists", "point": first.point.model_dump(mode="json")}

    assert client.delete(f"{PREFIX}/points/{point_id}").status_code == 200
    with pytest.raises(OperationError) as error:
        execute_operation("knowledge.get", {"point_id": point_id}, caller)
    assert error.value.status_code == 404


def test_update_edits_the_read_version_of_an_owned_point(run, users):
    point = execute_operation("knowledge.create", {"term": "TLB"}, run).point
    payload = {"point_id": point.id, "base_version": point.version, "definition": "Translation cache"}

    updated = execute_operation("knowledge.update", payload, run)

    assert (updated.term, updated.definition) == ("TLB", "Translation cache")
    assert updated.change_id
    point_body = {key: value for key, value in updated.model_dump(mode="json").items() if key != "change_id"}
    with pytest.raises(OperationError) as error:
        execute_operation("knowledge.update", {**payload, "definition": "Other"}, run)
    assert (error.value.status_code, error.value.code) == (409, "conflict")
    assert error.value.details == {"reason": "version_changed", "point": point_body}

    foreign = create_point(_client(users[1]))
    for point_id in (foreign["id"], "invalid"):
        with pytest.raises(OperationError) as error:
            execute_operation("knowledge.update", {**payload, "point_id": point_id}, run)
        assert (error.value.status_code, error.value.detail) == (404, "Knowledge point not found")


def test_rest_create_and_patch_identify_the_user(caller, store):
    user = caller.user
    client = _client(user.clerk_user_id)
    point = create_point(client)
    created = store.get_point(user.clerk_user_id, point["id"]).writer
    response = client.patch(f"{PREFIX}/points/{point['id']}", json={"base_version": point["version"], "definition": "An optimization method."})
    assert response.status_code == 200
    edited = store.get_point(user.clerk_user_id, point["id"]).writer
    for writer in (created, edited):
        assert (writer.writer_type, writer.writer_id, writer.run_id) == ("user", user.username, None)
        assert writer.group_id
    assert created.group_id != edited.group_id


def test_import_groups_the_users_points(learner, operation_store):
    course = learner.course_with_notes("Operating systems")
    client = learner.client()
    files = {"file": ("cards.csv", b"CPU,Processor\nTLB,Translation cache\n", "text/csv")}
    preview = client.post(f"{PREFIX}/import", files=files, data={"course_id": course})
    confirmation = {"commit": "true", "import_id": "attempt-1", "plan_version": preview.json()["plan"]["plan_version"]}
    response = client.post(f"{PREFIX}/import", files=files, data={"course_id": course, **confirmation})
    assert response.status_code == 200, response.text
    first, second = operation_store.list_points(learner.clerk_user_id)
    assert first.writer == second.writer
    assert (first.writer.writer_type, first.writer.writer_id) == ("user", learner.username)
    assert first.writer.group_id


def test_answer_requires_an_owned_point(run, users):
    foreign = create_point(_client(users[1]))
    for point_id in (foreign["id"], "invalid"):
        with pytest.raises(OperationError) as error:
            execute_operation("knowledge.record_answer", submission(point_id), run)
        assert (error.value.status_code, error.value.detail) == (404, "Knowledge point not found")


def test_creation_and_explanation_require_an_owned_note(learner, other_learner, operation_store):
    owner = OperationCaller.session(learner.current_user)
    other_learner.put_note("lecture", "# Optimization")
    payload = {"term": "Gradient descent", "source_task_id": "lecture"}
    response = learner.client().post(f"{PREFIX}/points", json=payload)
    assert response.status_code == 404 and response.json()["detail"] == "Note not found"
    point = execute_operation("knowledge.create", {"term": "TLB"}, owner).point
    with pytest.raises(OperationError) as error:
        execute_operation("knowledge.explain", {"point_id": point.id, "task_id": "lecture", "replaces": None}, owner)
    assert (error.value.status_code, error.value.detail) == (404, "Note not found")
    learner.put_note("lecture", "# Gradient descent")
    created = execute_operation("knowledge.create", payload, owner).point
    assert created.source_task_id == "lecture"


def test_open_answer_requires_an_owned_note(learner, other_learner, operation_store):
    owner = OperationCaller.session(learner.current_user)
    point = execute_operation("knowledge.create", {"term": "Gradient descent"}, owner).point
    other_learner.put_note("lecture", "# Optimization")
    payload = submission(
        point.id, question_type="open", task_id="lecture", correct=False, user_answer="", error_cause="structural_gap"
    )
    with pytest.raises(OperationError) as error:
        execute_operation("knowledge.record_answer", payload, owner)
    assert (error.value.status_code, error.value.detail) == (404, "Note not found")

    learner.put_note("lecture", "# Gradient descent")
    recorded = execute_operation("knowledge.record_answer", payload, owner)
    assert recorded.answer.correct is False
    assert (recorded.answer.task_id, recorded.answer.error_cause) == ("lecture", "structural_gap")


@pytest.mark.parametrize(
    "overrides",
    [
        {"question_type": "open"},
        {"correct": False},
        {"writer_id": "another-run"},
        {"user_answer": "B\x00"},
    ],
)
def test_invalid_answer_is_rejected(run, store, overrides):
    point = create_point(_client(run.user.clerk_user_id))
    with pytest.raises(OperationError) as error:
        execute_operation("knowledge.record_answer", submission(point["id"], **overrides), run)
    assert (error.value.status_code, error.value.code) == (422, "invalid_input")
    assert store.list_answers(run.user.clerk_user_id, point["id"], 1).answers == []


def test_numeric_grading_uses_requested_precision(run):
    point = create_point(_client(run.user.clerk_user_id))
    payload = submission(
        point["id"], question_type="numeric", stem="How long?", expected_answer="1.23 s", user_answer="1234 ms", decimals=2
    )
    recorded = execute_operation("knowledge.record_answer", payload, run)
    assert recorded.answer.correct is True


def test_retry_and_void_preserve_a_single_answer(run, store):
    user_id = run.user.clerk_user_id
    client = _client(user_id)
    point = create_point(client)
    point_id = point["id"]
    payload = submission(point_id.upper())
    first = execute_operation("knowledge.record_answer", payload, run)
    assert first.created is True and first.answer.correct is True
    assert first.point.mastery > point["mastery"]
    assert first.answer.counts_toward_mastery

    again = execute_operation("knowledge.record_answer", payload, run)
    assert again.created is False
    assert again.answer == first.answer and again.point.mastery == first.point.mastery
    [answer] = store.list_answers(user_id, point_id, 2).answers
    assert answer.id == first.answer.id
    writer = answer.writer
    assert (writer.writer_type, writer.writer_id, writer.run_id) == ("run", "run-1", "run-1")
    assert writer.group_id

    for change in [{"user_answer": "A"}, {"submission_id": "attempt-2", "stem": payload["stem"].rstrip("?")}]:
        with pytest.raises(OperationError) as error:
            execute_operation("knowledge.record_answer", payload | change, run)
        assert (error.value.status_code, error.value.code) == (409, "conflict")

    voided = client.post(f"{PREFIX}/points/{point_id}/answers/{first.answer.id}/void")
    assert voided.status_code == 200, voided.text
    assert voided.json()["point"]["mastery"] == point["mastery"]
    replay = execute_operation("knowledge.record_answer", payload, run)
    assert replay.created is False and replay.point.mastery == point["mastery"]
    assert replay.answer.id == first.answer.id
    assert replay.answer.voided_at is not None and not replay.answer.counts_toward_mastery
    assert len(store.list_answers(user_id, point_id, 2).answers) == 1
