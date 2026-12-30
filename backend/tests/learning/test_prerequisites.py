"""Knowledge-point prerequisites: whole-set replacement and HTTP."""

from __future__ import annotations

import uuid

import pytest
from fastapi.testclient import TestClient

from app.learning.relation_routes import get_relation_service
from app.learning.relation_service import RelationService, StalePrerequisitesError
from app.learning.relations import RelationCycleError
from app.learning.service import KnowledgeService
from app.main import app
from tests.learning.relation_helpers import edges, replace
from tests.learning.test_routes import PREFIX, _client, create_point
from tests.learning.test_store_contract import make_answer, make_point, record, restore_point


def pytest_generate_tests(metafunc):
    """The main flow runs on both backends; `test_relations.py` covers the backend specific SQL."""
    if "store" in metafunc.fixturenames and metafunc.function is not test_replace_stores_ordered_edges_and_lists_them:
        metafunc.definition.add_marker(pytest.mark.parametrize("store", ["sqlalchemy"], indirect=True))


@pytest.fixture
def service(store, relation_store) -> RelationService:
    return RelationService(relation_store, store)


def _points(store, user, *terms):
    return [make_point(store, user, term=term)[0].id for term in terms]


# --- service over the store contract ---


def test_replace_stores_ordered_edges_and_lists_them(store, service, users):
    user, _ = users
    a, b, c = _points(store, user, "a", "b", "c")

    stored = replace(service, user, c, [b, a, b])

    assert stored == sorted([a, b])
    assert service.prerequisites_of(user, c) == sorted([a, b])
    assert service.prerequisites_of(user, a) == []
    assert edges(service, user) == {c: sorted([a, b])}


def test_a_stale_base_set_is_refused_and_writes_nothing(store, service, users):
    user, _ = users
    a, b, c = _points(store, user, "a", "b", "c")
    service.replace_prerequisites(user, c, [a], base_ids=[])

    # Another editor loaded the point before `a` was added, or still lists an edge that is gone.
    for base in ([], [b], [a, b]):
        with pytest.raises(StalePrerequisitesError):
            service.replace_prerequisites(user, c, [b], base_ids=base)

    assert edges(service, user) == {c: [a]}


def test_direct_and_transitive_cycles_are_rejected_and_keep_existing_edges(store, service, users):
    user, _ = users
    a, b, c = _points(store, user, "a", "b", "c")
    replace(service, user, b, [a])
    replace(service, user, c, [b])

    with pytest.raises(RelationCycleError):
        replace(service, user, a, [b])
    with pytest.raises(RelationCycleError):
        replace(service, user, a, [c])

    assert edges(service, user) == {b: [a], c: [b]}


def test_a_cycle_through_a_trashed_point_is_rejected(store, service, users):
    user, _ = users
    a, b, c = _points(store, user, "a", "b", "c")
    replace(service, user, a, [b])
    replace(service, user, b, [c])
    KnowledgeService(store).delete_point(user, b)

    # c requires a closes a -> b -> c -> a once b comes back, so the edges b left behind still
    # count even though the listing hides them.
    with pytest.raises(RelationCycleError):
        replace(service, user, c, [a])

    assert edges(service, user) == {}


def test_replacing_prerequisites_keeps_the_edge_to_a_trashed_point(store, service, users):
    user, _ = users
    a, b, c = _points(store, user, "a", "b", "c")
    replace(service, user, a, [b])
    KnowledgeService(store).delete_point(user, b)

    # The caller sees no prerequisite, so that is the set it starts from.
    service.replace_prerequisites(user, a, [c], base_ids=[])

    assert service.prerequisites_of(user, a) == [c]
    # The replacement writes the live edges; the relation through the trashed point waits in the
    # table for its restore.
    restore_point(store, user, "b")
    assert service.prerequisites_of(user, a) == sorted([b, c])


def test_removing_an_edge_whose_point_was_trashed_meanwhile_is_stale(store, service, users):
    user, _ = users
    a, b, c = _points(store, user, "a", "b", "c")
    kept = [c]
    replace(service, user, a, [b, *kept])
    KnowledgeService(store).delete_point(user, b)

    with pytest.raises(StalePrerequisitesError):
        service.replace_prerequisites(user, a, kept, base_ids=[b, *kept])

    restore_point(store, user, "b")
    assert service.prerequisites_of(user, a) == sorted([b, *kept])


def test_prerequisites_do_not_touch_mastery_state_or_answers(store, service, users):
    user, _ = users
    a, b = _points(store, user, "a", "b")
    record(store, user, make_answer(b, user))
    before = store.get_point(user, b)

    replace(service, user, b, [a])

    assert store.get_point(user, b) == before
    assert len(store.list_answers(user, b, limit=10).answers) == 1


# --- HTTP ---


@pytest.fixture
def api(store, service, users, monkeypatch):
    monkeypatch.setattr("app.learning.knowledge_backend.get_knowledge_store", lambda: store)
    app.dependency_overrides[get_relation_service] = lambda: service
    yield _client(users[0]), _client(users[1])
    app.dependency_overrides.pop(get_relation_service, None)


def put(client: TestClient, point_id: str, ids: list[str], base: list[str] | None = None):
    return client.put(
        f"{PREFIX}/points/{point_id}/prerequisites",
        json={"prerequisite_ids": ids, "base_prerequisite_ids": base or []},
    )


def test_prerequisite_endpoints_require_authentication(api):
    anonymous = TestClient(app)
    point_id = str(uuid.uuid4())

    assert anonymous.get(f"{PREFIX}/points/{point_id}/prerequisites").status_code == 401
    assert put(anonymous, point_id, []).status_code == 401


def test_put_then_get_round_trips_through_http(api):
    client, _ = api
    a, b = create_point(client, "Vector")["id"], create_point(client, "Matrix")["id"]

    written = put(client, b, [a])
    read = client.get(f"{PREFIX}/points/{b}/prerequisites")

    assert written.status_code == 200
    assert written.json() == {"point_id": b, "prerequisite_ids": [a], "trash_ids": []}
    assert read.json() == {"point_id": b, "prerequisite_ids": [a]}
    cleared = put(client, b, [], base=[a])
    assert (cleared.json()["prerequisite_ids"], len(cleared.json()["trash_ids"])) == ([], 1)
    replay = put(client, b, [], base=[a])
    assert replay.status_code == 200
    assert replay.json() == cleared.json()


def test_http_status_codes_for_rejected_edges(api):
    client, other = api
    a, b = create_point(client, "Vector")["id"], create_point(client, "Matrix")["id"]
    foreign = create_point(other, "Foreign")["id"]
    assert put(client, b, [a]).status_code == 200

    self_loop = put(client, a, [a])
    cycle = put(client, a, [b])
    stale = put(client, b, [], base=[])
    unknown = put(client, a, [str(uuid.uuid4())])
    foreign_edge = put(client, a, [foreign])
    foreign_point = put(client, foreign, [a])
    malformed_id = put(client, a, ["not-a-uuid"])
    malformed_base = put(client, a, [], base=["not-a-uuid"])
    malformed_point = put(client, "not-a-uuid", [a])

    assert self_loop.status_code == 422
    assert "own prerequisite" in self_loop.json()["detail"]
    assert (cycle.status_code, cycle.json()["detail"]) == (409, "These prerequisites would create a cycle")
    assert (stale.status_code, stale.json()["detail"]) == (409, "The prerequisites changed since they were loaded")
    assert (unknown.status_code, foreign_edge.status_code, foreign_point.status_code) == (404, 404, 404)
    assert (malformed_id.status_code, malformed_base.status_code, malformed_point.status_code) == (404, 404, 404)
    assert client.get(f"{PREFIX}/points/{foreign}/prerequisites").status_code == 404
    assert client.get(f"{PREFIX}/points/{a}/prerequisites").json()["prerequisite_ids"] == []
    assert client.get(f"{PREFIX}/points/{b}/prerequisites").json()["prerequisite_ids"] == [a]


def test_a_point_a_merge_left_above_the_limit_can_still_be_edited(api, monkeypatch):
    client, _ = api
    target, source, first, second = (create_point(client, term)["id"] for term in ("Target", "Source", "A", "B"))
    monkeypatch.setattr("app.learning.relation_service.MAX_PREREQUISITES_PER_POINT", 1)
    assert put(client, target, [first]).status_code == 200
    assert put(client, source, [second]).status_code == 200
    assert client.post(f"{PREFIX}/points/{target}/merge", json={"source_id": source}).status_code == 200

    trimmed = put(client, target, [first], base=[first, second])

    assert trimmed.status_code == 200, trimmed.text
    assert trimmed.json()["prerequisite_ids"] == [first]


def test_a_body_without_the_base_set_is_rejected(api):
    client, _ = api
    a = create_point(client, "Vector")["id"]

    assert client.put(f"{PREFIX}/points/{a}/prerequisites", json={"prerequisite_ids": []}).status_code == 422
