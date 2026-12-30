"""Relations between knowledge points: suggestions, decisions, merge and HTTP."""

from __future__ import annotations

import asyncio
import uuid
from concurrent.futures import ThreadPoolExecutor
from concurrent.futures import TimeoutError as FutureTimeoutError
from contextlib import contextmanager
from dataclasses import replace as replace_fields
from functools import partial
from itertools import combinations
from threading import Event

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import create_engine
from sqlmodel import Session

from app.core.db import engine
from app.learning.relation_routes import get_relation_service
from app.learning.relation_service import (
    RelationNotFoundError,
    RelationService,
    RestoreRefusedError,
)
from app.learning.relations import (
    Relation,
    RelationChange,
    RelationCycleError,
    RelationKey,
    RelationKind,
    RelationSource,
    RelationState,
)
from app.learning.service import InvalidInputError, KnowledgeService, PointNotFoundError
from app.learning.sqlalchemy_relations import SqlAlchemyRelationStore
from app.learning.store import KnowledgeStoreError
from app.main import app
from app.persistence.data_api import DataApiError, DataApiResponseTooLargeError
from app.persistence.knowledge_relations import DataApiRelationStore
from app.persistence.sql_transaction import SqlTransaction
from tests.learning.relation_helpers import decide as choose
from tests.learning.relation_helpers import edges, replace
from tests.learning.test_routes import PREFIX, _client, create_point
from tests.learning.test_store_contract import make_point, restore_point

PREREQUISITE, CONTAINS, SIMILAR = RelationKind.PREREQUISITE, RelationKind.CONTAINS, RelationKind.SIMILAR
SUGGESTED, ACCEPTED, REJECTED = RelationState.SUGGESTED, RelationState.ACCEPTED, RelationState.REJECTED


def pytest_generate_tests(metafunc):
    """Rules run on SQLAlchemy; tests that reach backend specific SQL or transactions run on both."""
    both = (
        test_suggestions_are_accepted_one_by_one_or_all_at_once,
        test_concurrent_accepts_of_two_cyclic_edges_write_only_one,
        test_the_later_of_two_concurrent_decisions_on_one_suggestion_is_stale,
        test_another_users_relations_and_points_are_out_of_reach,
        test_a_deleted_relation_is_restored_whole_and_once,
        test_prerequisites_removed_by_an_edit_can_be_restored,
        test_a_merge_takes_the_deleted_relations_of_the_source_along,
        test_a_trashed_end_hides_its_relations_until_the_restore,
        test_a_failing_confirm_stores_nothing_and_raises_its_own_error,
        test_merging_moves_relations_of_every_kind_and_state_to_the_target,
        test_a_merge_that_closes_a_cycle_keeps_every_relation,
        test_reads_and_writes_span_several_pages,
    )
    if "store" not in metafunc.fixturenames or metafunc.function in both:
        return
    metafunc.definition.add_marker(pytest.mark.parametrize("store", ["sqlalchemy"], indirect=True))


@pytest.fixture
def service(store, relation_store) -> RelationService:
    return RelationService(relation_store, store)


def _points(store, user, *terms):
    return [make_point(store, user, term=term)[0].id for term in terms]


def key(from_id: str, to_id: str, kind: RelationKind = PREREQUISITE) -> RelationKey:
    return RelationKey.of(kind, from_id, to_id)


def suggestion(relation_key: RelationKey, confidence: int = 80, task: str = "note-1") -> Relation:
    return Relation(
        relation_key,
        SUGGESTED,
        RelationSource.MODEL,
        confidence=confidence,
        quote_task_id=task,
        quote=f"Sentence of {task} at {confidence}.",
    )


def save(service: RelationService, user: str, *found: Relation, searched=("note-1",)):
    return service.save_suggestions(user, list(found), searched_task_ids=searched)


def put(relation_store, user: str, relation_key: RelationKey, state: RelationState, source=RelationSource.MANUAL):
    """Store one row as given, past the rules."""
    model = source is RelationSource.MODEL
    relation = Relation(
        relation_key,
        state,
        source,
        confidence=70 if model else None,
        quote_task_id="note-1" if model else None,
        quote="Quoted." if model else None,
    )
    relation_store.update(user, lambda _locked: (RelationChange(insert=[relation]), None))


def stored(relation_store, user: str) -> dict[RelationKey, RelationState]:
    """Every row of the user, those at trashed points included."""
    return relation_store.update(user, lambda locked: (RelationChange(), {row.key: row.state for row in locked.rows}))


def pending(service: RelationService, user: str, tasks=("note-1",)) -> list[RelationKey]:
    return [item.relation.key for item in service.suggestions(user, tasks)]


# --- deciding ---


def test_suggestions_are_accepted_one_by_one_or_all_at_once(store, relation_store, service, users):
    user, _ = users
    a, b, c = _points(store, user, "a", "b", "c")
    keys = [key(a, b), key(a, c, CONTAINS), key(b, c, SIMILAR)]
    save(service, user, *(suggestion(item, confidence) for item, confidence in zip(keys, (90, 80, 70), strict=True)))

    first = choose(service, user, accept=[keys[1]], reject=[])

    assert (first.accepted, first.rejected, first.blocked, first.stale) == ([keys[1]], [], [], [])
    assert pending(service, user) == [keys[0], keys[2]]
    rest = choose(service, user, accept=[keys[0], keys[2]], reject=[])
    assert rest.accepted == [keys[0], keys[2]]
    assert pending(service, user) == []
    accepted = relation_store.list_relations(user, ACCEPTED)
    assert {item.key for item in accepted} == set(keys)
    assert {(item.source, item.quote_task_id) for item in accepted} == {(RelationSource.MODEL, "note-1")}
    assert {item.quote for item in accepted} == {f"Sentence of note-1 at {value}." for value in (90, 80, 70)}


def test_pending_suggestions_come_most_confident_first_from_the_named_notes(store, service, users):
    user, _ = users
    a, b, c = _points(store, user, "a", "b", "c")
    save(
        service,
        user,
        suggestion(key(a, b), 20),
        suggestion(key(a, c), 90, task="note-2"),
        suggestion(key(b, c), 50),
        searched=("note-1", "note-2"),
    )

    assert pending(service, user, ["note-1", "note-2"]) == [key(a, c), key(b, c), key(a, b)]
    assert pending(service, user, ["note-2"]) == [key(a, c)]
    assert pending(service, user, []) == []


def test_a_rejected_suggestion_does_not_come_back(store, relation_store, service, users):
    user, _ = users
    a, b, c = _points(store, user, "a", "b", "c")
    save(service, user, suggestion(key(a, b)), suggestion(key(a, c)))
    choose(service, user, accept=[key(a, c)], reject=[key(a, b)])

    again = save(service, user, suggestion(key(a, b), 99), suggestion(key(a, c), 99))

    assert (again.saved, again.already_decided) == (0, 2)
    assert pending(service, user) == []
    assert stored(relation_store, user) == {key(a, b): REJECTED, key(a, c): ACCEPTED}


def test_an_edge_that_would_close_a_cycle_is_blocked_and_the_rest_are_written(store, relation_store, service, users):
    user, _ = users
    a, b, c = _points(store, user, "a", "b", "c")
    replace(service, user, b, [a])
    save(service, user, suggestion(key(b, a), 95), suggestion(key(b, c), 90), suggestion(key(c, a), 85))

    decisions = choose(service, user, accept=[key(b, a), key(b, c), key(c, a)], reject=[])

    assert decisions.accepted == [key(b, c)]
    assert decisions.blocked == [(key(b, a), "cycle"), (key(c, a), "cycle")]
    assert [(item.relation.key, item.blocked_reason) for item in service.suggestions(user, ["note-1"])] == [
        (key(b, a), "cycle"),
        (key(c, a), "cycle"),
    ]
    assert stored(relation_store, user) == {
        key(a, b): ACCEPTED,
        key(b, c): ACCEPTED,
        key(b, a): SUGGESTED,
        key(c, a): SUGGESTED,
    }


def test_contains_has_its_own_graph_without_cycles(store, relation_store, service, users):
    user, _ = users
    a, b, c = _points(store, user, "a", "b", "c")
    save(
        service,
        user,
        suggestion(key(a, b, CONTAINS), 90),
        suggestion(key(b, c, CONTAINS), 80),
        suggestion(key(c, a, CONTAINS), 70),
        suggestion(key(b, a), 60),
    )

    decisions = choose(
        service, user, accept=[key(a, b, CONTAINS), key(b, c, CONTAINS), key(c, a, CONTAINS), key(b, a)], reject=[]
    )

    # A whole may require its part: the prerequisite is checked against prerequisites alone.
    assert decisions.accepted == [key(a, b, CONTAINS), key(b, c, CONTAINS), key(b, a)]
    assert decisions.blocked == [(key(c, a, CONTAINS), "cycle")]
    assert [item.blocked_reason for item in service.suggestions(user, ["note-1"])] == ["cycle"]
    before = stored(relation_store, user)
    with pytest.raises(RelationCycleError):
        KnowledgeService(store).merge_points(user, a, c)
    assert stored(relation_store, user) == before


def test_a_point_at_its_prerequisite_limit_blocks_further_ones(store, service, users, monkeypatch):
    user, _ = users
    a, b, c = _points(store, user, "a", "b", "c")
    monkeypatch.setattr("app.learning.relation_service.MAX_PREREQUISITES_PER_POINT", 1)
    replace(service, user, c, [a])
    save(service, user, suggestion(key(b, c)), suggestion(key(b, c, CONTAINS)))

    reasons = {item.relation.key: item.blocked_reason for item in service.suggestions(user, ["note-1"])}
    decisions = choose(service, user, accept=[key(b, c), key(b, c, CONTAINS)], reject=[])

    assert reasons == {key(b, c): "too_many_prerequisites", key(b, c, CONTAINS): None}
    assert decisions.blocked == [(key(b, c), "too_many_prerequisites")]
    assert decisions.accepted == [key(b, c, CONTAINS)]


def test_of_two_edges_that_close_a_cycle_together_the_more_confident_one_is_written(store, service, users):
    user, _ = users
    a, b = _points(store, user, "a", "b")
    save(service, user, suggestion(key(a, b), 60), suggestion(key(b, a), 90))

    decisions = choose(service, user, accept=[key(a, b), key(b, a)], reject=[])

    assert (decisions.accepted, decisions.blocked) == ([key(b, a)], [(key(a, b), "cycle")])


class _HeldStore:
    """Takes a write up to its commit and waits there, so a second write meets its lock."""

    def __init__(self, inner):
        self._inner = inner
        self.written = Event()
        self.release = Event()

    def update(self, clerk_user_id, decide, confirm=None, **kwargs):
        def hold(_transaction, _result):
            self.written.set()
            assert self.release.wait(10)

        return self._inner.update(clerk_user_id, decide, hold, **kwargs)

    def __getattr__(self, name):
        return getattr(self._inner, name)


def _race(store, relation_store, first, second):
    """Run `second` while `first` holds the lock with its rows written, then commit both."""
    held = _HeldStore(relation_store)
    with ThreadPoolExecutor(max_workers=2) as pool:
        try:
            winner = pool.submit(first, RelationService(held, store))
            assert held.written.wait(10)
            loser = pool.submit(second, RelationService(relation_store, store))
            with pytest.raises(FutureTimeoutError):
                loser.result(timeout=0.2)
        finally:
            held.release.set()
        return winner.result(timeout=10), loser.result(timeout=10)


def test_concurrent_accepts_of_two_cyclic_edges_write_only_one(store, relation_store, service, users):
    user, _ = users
    a, b = _points(store, user, "a", "b")
    save(service, user, suggestion(key(a, b)), suggestion(key(b, a)))

    first, second = _race(
        store,
        relation_store,
        lambda one: choose(one, user, accept=[key(a, b)], reject=[]),
        lambda other: choose(other, user, accept=[key(b, a)], reject=[]),
    )

    assert first.accepted == [key(a, b)]
    assert (second.accepted, second.blocked) == ([], [(key(b, a), "cycle")])
    assert stored(relation_store, user) == {key(a, b): ACCEPTED, key(b, a): SUGGESTED}


def test_the_later_of_two_concurrent_decisions_on_one_suggestion_is_stale(store, relation_store, service, users):
    user, _ = users
    a, b = _points(store, user, "a", "b")
    save(service, user, suggestion(key(a, b)))

    _, second = _race(
        store,
        relation_store,
        lambda one: choose(one, user, accept=[key(a, b)], reject=[]),
        lambda other: choose(other, user, accept=[], reject=[key(a, b)]),
    )

    assert (second.accepted, second.rejected, second.stale) == ([], [], [key(a, b)])
    assert stored(relation_store, user) == {key(a, b): ACCEPTED}


def _seen(relation_store, user) -> dict[RelationKey, str]:
    return {row.key: row.version for row in relation_store.list_rows(user, SUGGESTED)}


def test_a_suggestion_replaced_after_it_was_listed_is_stale(store, relation_store, service, users):
    user, _ = users
    a, b = _points(store, user, "a", "b")
    save(service, user, suggestion(key(a, b)))
    seen = _seen(relation_store, user)
    save(service, user, replace_fields(suggestion(key(a, b)), quote="Another sentence."))

    decisions = service.decide(user, accept=seen, reject={})

    assert (decisions.accepted, decisions.rejected, decisions.stale) == ([], [], [key(a, b)])
    assert stored(relation_store, user) == {key(a, b): SUGGESTED}
    # What is listed now can be decided on.
    fresh = service.decide(user, accept=_seen(relation_store, user), reject={})
    assert fresh.stale == []


def test_a_suggestion_found_again_unchanged_keeps_its_version(store, relation_store, service, users):
    user, _ = users
    a, b = _points(store, user, "a", "b")
    save(service, user, suggestion(key(a, b)))
    seen = _seen(relation_store, user)

    save(service, user, suggestion(key(a, b)))

    assert [item.relation.version for item in service.suggestions(user, ["note-1"])] == list(seen.values())
    assert service.decide(user, accept=seen, reject={}).accepted == [key(a, b)]


def test_another_users_relations_and_points_are_out_of_reach(store, relation_store, service, users):
    mine, theirs = users
    (own,) = _points(store, mine, "own")
    a, b, c = _points(store, theirs, "a", "b", "c")
    save(service, theirs, suggestion(key(a, b)))
    replace(service, theirs, c, [a])

    decisions = choose(service, mine, accept=[key(a, b)], reject=[])
    rejected = choose(service, mine, accept=[], reject=[key(a, b)])
    saved = save(service, mine, suggestion(key(own, a)), suggestion(key(b, c)))

    assert decisions.stale == rejected.stale == [key(a, b)]
    assert saved.saved == 0
    assert pending(service, mine) == []
    assert relation_store.list_rows(mine, ACCEPTED) == []
    with pytest.raises(RelationNotFoundError):
        service.delete_relation(mine, key(a, c))
    with pytest.raises(PointNotFoundError):
        service.relations_of(mine, a)
    assert stored(relation_store, theirs) == {key(a, b): SUGGESTED, key(a, c): ACCEPTED}


# --- drawing and deleting by hand ---


def test_replacing_prerequisites_keeps_the_model_source_and_quote_of_the_edges_that_stay(
    store, relation_store, service, users
):
    user, _ = users
    a, b, c = _points(store, user, "a", "b", "c")
    save(service, user, suggestion(key(a, c), 88))
    choose(service, user, accept=[key(a, c)], reject=[])

    replace(service, user, c, [a, b])

    rows = {item.key: item for item in relation_store.list_relations(user, ACCEPTED)}
    assert (rows[key(a, c)].source, rows[key(a, c)].confidence) == (RelationSource.MODEL, 88)
    assert rows[key(a, c)].quote == "Sentence of note-1 at 88."
    assert (rows[key(b, c)].source, rows[key(b, c)].confidence, rows[key(b, c)].quote) == (
        RelationSource.MANUAL,
        None,
        None,
    )


def test_an_edge_drawn_by_hand_overrides_a_pending_or_rejected_suggestion(store, relation_store, service, users):
    user, _ = users
    a, b, c = _points(store, user, "a", "b", "c")
    save(service, user, suggestion(key(a, c)), suggestion(key(b, c)))
    choose(service, user, accept=[], reject=[key(a, c)])

    replace(service, user, c, [a, b])

    rows = relation_store.list_relations(user, ACCEPTED)
    assert {item.key for item in rows} == {key(a, c), key(b, c)}
    assert {(item.source, item.confidence, item.quote, item.quote_task_id) for item in rows} == {
        (RelationSource.MANUAL, None, None, None)
    }
    assert pending(service, user) == []


def _whole(relation_store, user) -> dict[RelationKey, tuple]:
    """Accepted relations with everything a restore has to bring back."""
    return {
        item.key: (item.source, item.confidence, item.quote_task_id, item.quote)
        for item in relation_store.list_relations(user, ACCEPTED)
    }


def test_a_deleted_relation_is_restored_whole_and_once(store, relation_store, service, users):
    mine, theirs = users
    kind, source = CONTAINS, RelationSource.MODEL
    a, b = _points(store, mine, "a", "b")
    put(relation_store, mine, key(a, b, kind), ACCEPTED, source)
    before = _whole(relation_store, mine)

    trash_id = service.delete_relation(mine, key(a, b, kind))

    assert stored(relation_store, mine) == {}
    with pytest.raises(RelationNotFoundError):
        service.restore_relation(theirs, trash_id)
    service.restore_relation(mine, trash_id)
    assert _whole(relation_store, mine) == before
    with pytest.raises(RelationNotFoundError):
        service.restore_relation(mine, trash_id)


def test_prerequisites_removed_by_an_edit_can_be_restored(store, relation_store, service, users):
    user, _ = users
    a, b, c = _points(store, user, "a", "b", "c")
    put(relation_store, user, key(a, c), ACCEPTED, RelationSource.MODEL)
    put(relation_store, user, key(b, c), ACCEPTED)
    before = _whole(relation_store, user)

    replaced = service.replace_prerequisites(user, c, [], base_ids=[a, b])

    assert replaced.prerequisite_ids == [] and len(replaced.trash_ids) == 2
    assert stored(relation_store, user) == {}
    assert set(_trash_entries(relation_store, user)) == set(replaced.trash_ids)

    replay = service.replace_prerequisites(user, c, [], base_ids=[a, b])

    assert replay == replaced
    assert stored(relation_store, user) == {}
    assert set(_trash_entries(relation_store, user)) == set(replaced.trash_ids)
    for trash_id in replay.trash_ids:
        service.restore_relation(user, trash_id)
    assert _whole(relation_store, user) == before


def test_a_deleted_relation_can_be_suggested_again_and_the_restore_replaces_that(
    store, relation_store, service, users
):
    user, _ = users
    a, b = _points(store, user, "a", "b")
    put(relation_store, user, key(a, b), ACCEPTED, RelationSource.MODEL)
    before = _whole(relation_store, user)
    trash_id = service.delete_relation(user, key(a, b))

    # Deleted is not rejected.
    assert save(service, user, suggestion(key(a, b), 99)).saved == 1
    service.restore_relation(user, trash_id)

    assert stored(relation_store, user) == {key(a, b): ACCEPTED}
    assert _whole(relation_store, user) == before


def test_a_restore_that_no_longer_fits_is_refused_and_can_be_tried_again(
    store, relation_store, service, users, monkeypatch
):
    user, _ = users
    a, b, c, d = _points(store, user, "a", "b", "c", "d")
    replace(service, user, b, [a])
    trash_id = service.delete_relation(user, key(a, b))

    def refused(reason: str) -> None:
        before = stored(relation_store, user)
        with pytest.raises(RestoreRefusedError, match=reason):
            service.restore_relation(user, trash_id)
        assert stored(relation_store, user) == before

    replace(service, user, a, [b])
    refused("cycle")
    replace(service, user, a, [])
    replace(service, user, b, [a])
    refused("already exists")
    replace(service, user, b, [c])
    with monkeypatch.context() as limits:
        limits.setattr("app.learning.relation_service.MAX_PREREQUISITES_PER_POINT", 1)
        refused("prerequisites")
    with monkeypatch.context() as limits:
        limits.setattr("app.learning.relation_service.MAX_RELATIONS_PER_USER", 1)
        refused("at most 1 relations")
    KnowledgeService(store).delete_point(user, a)
    refused("knowledge points")
    restore_point(store, user, "a")

    service.restore_relation(user, trash_id)

    assert edges(service, user) == {b: sorted([a, c])}


def _trash_entries(relation_store, user: str) -> dict[str, str]:
    sql = "SELECT id, name FROM knowledge_relation_trash WHERE clerk_user_id = :user"
    if isinstance(relation_store, SqlAlchemyRelationStore):
        with engine.begin() as connection:
            rows = SqlTransaction(connection).query(sql, {"user": user})
    else:
        with relation_store._database.transaction() as transaction:
            rows = transaction.query(sql, {"user": user})
    return {row["id"]: row["name"] for row in rows}


def test_a_merge_takes_the_deleted_relations_of_the_source_along(store, relation_store, service, users):
    user, _ = users
    target, source, x, y = _points(store, user, "target", "source", "x", "y")
    keys = [key(source, x), key(y, source, SIMILAR), key(x, source, CONTAINS), key(source, target)]
    for item in keys:
        put(relation_store, user, item, ACCEPTED, RelationSource.MODEL)
    trash_ids = [service.delete_relation(user, item) for item in keys]

    KnowledgeService(store).merge_points(user, target, source)
    # Trash lists them by the points they now connect; `similar` reads the same both ways.
    names = {name.replace("target ↔ y", "y ↔ target") for name in _trash_entries(relation_store, user).values()}
    assert names == {"target → x", "y ↔ target", "x ⊃ target"}
    for trash_id in trash_ids[:3]:
        service.restore_relation(user, trash_id)

    assert set(_whole(relation_store, user)) == {key(target, x), key(y, target, SIMILAR), key(x, target, CONTAINS)}
    # Between the two merged points there is nothing left to relate.
    with pytest.raises(RelationNotFoundError):
        service.restore_relation(user, trash_ids[3])


def test_only_accepted_relations_can_be_deleted(store, relation_store, service, users):
    user, _ = users
    state = SUGGESTED
    a, b = _points(store, user, "a", "b")
    put(relation_store, user, key(a, b), state)

    with pytest.raises(RelationNotFoundError):
        service.delete_relation(user, key(a, b))

    assert stored(relation_store, user) == {key(a, b): state}


def test_relations_of_a_point_lists_both_ends(store, relation_store, service, users):
    user, _ = users
    a, b, c = _points(store, user, "a", "b", "c")
    put(relation_store, user, key(a, b), ACCEPTED)
    put(relation_store, user, key(b, c, CONTAINS), ACCEPTED)
    put(relation_store, user, key(a, c, SIMILAR), ACCEPTED)
    put(relation_store, user, key(b, c), SUGGESTED)

    assert [item.key for item in service.relations_of(user, b)] == sorted([key(a, b), key(b, c, CONTAINS)])


def test_a_trashed_end_hides_its_relations_until_the_restore(store, relation_store, service, users):
    user, _ = users
    a, b, c = _points(store, user, "a", "b", "c")
    put(relation_store, user, key(a, b), ACCEPTED)
    save(service, user, suggestion(key(a, c)), suggestion(key(b, c)))
    KnowledgeService(store).delete_point(user, a)

    assert relation_store.list_rows(user, ACCEPTED) == []
    assert relation_store.list_relations(user, ACCEPTED, point_id=b) == []
    assert pending(service, user) == [key(b, c)]
    assert choose(service, user, accept=[key(a, c)], reject=[]).stale == [key(a, c)]
    with pytest.raises(RelationNotFoundError):
        service.delete_relation(user, key(a, b))

    restore_point(store, user, "a")

    assert [row.key for row in relation_store.list_rows(user, ACCEPTED)] == [key(a, b)]
    assert sorted(pending(service, user)) == sorted([key(a, c), key(b, c)])


def test_a_cycle_through_a_trashed_point_is_marked_blocked_and_refused(store, relation_store, service, users):
    user, _ = users
    a, b, c = _points(store, user, "a", "b", "c")
    replace(service, user, b, [a])
    replace(service, user, c, [b])
    save(service, user, suggestion(key(c, a)))
    KnowledgeService(store).delete_point(user, b)

    listed = service.suggestions(user, ["note-1"])
    decisions = choose(service, user, accept=[key(c, a)], reject=[])

    assert [(item.relation.key, item.blocked_reason) for item in listed] == [(key(c, a), "cycle")]
    assert (decisions.accepted, decisions.blocked) == ([], [(key(c, a), "cycle")])
    assert stored(relation_store, user)[key(c, a)] is SUGGESTED


def test_prerequisites_in_the_trash_count_towards_the_limit(store, service, users, monkeypatch):
    user, _ = users
    a, b, c = _points(store, user, "a", "b", "c")
    monkeypatch.setattr("app.learning.relation_service.MAX_PREREQUISITES_PER_POINT", 1)
    replace(service, user, c, [a])
    save(service, user, suggestion(key(b, c)))
    KnowledgeService(store).delete_point(user, a)

    assert [item.blocked_reason for item in service.suggestions(user, ["note-1"])] == ["too_many_prerequisites"]
    assert choose(service, user, accept=[key(b, c)], reject=[]).blocked == [(key(b, c), "too_many_prerequisites")]


def test_every_stored_row_counts_towards_the_per_user_limit(store, relation_store, service, users, monkeypatch):
    user, _ = users
    a, b, c, d = _points(store, user, "a", "b", "c", "d")
    similar = [key(*pair, SIMILAR) for pair in combinations([a, b, c, d], 2)]
    save(service, user, *(suggestion(item) for item in similar[:3]))
    choose(service, user, accept=[], reject=similar[:1])
    monkeypatch.setattr("app.learning.relation_service.MAX_RELATIONS_PER_USER", 3)

    # One rejected and two pending rows fill it.
    with pytest.raises(InvalidInputError, match="at most 3 relations"):
        replace(service, user, a, [b])
    # A row that takes the place of another one is no growth.
    save(service, user, suggestion(key(b, a)), suggestion(similar[1]))
    assert replace(service, user, a, [b]) == [b]
    assert len(stored(relation_store, user)) == 3


def test_similar_has_one_orientation(store, relation_store, service, users):
    user, _ = users
    a, b = _points(store, user, "a", "b")
    forward, backward = key(a, b, SIMILAR), key(b, a, SIMILAR)

    saved = save(service, user, suggestion(forward, 60), suggestion(backward, 90))

    assert forward == backward and forward.from_id == min(a, b)
    assert saved.saved == 1
    assert [item.relation.confidence for item in service.suggestions(user, ["note-1"])] == [90]


# --- saving what a search found ---


def test_saving_replaces_the_pending_suggestions_of_the_searched_notes_only(store, relation_store, service, users):
    user, _ = users
    a, b, c, d = _points(store, user, "a", "b", "c", "d")
    save(
        service,
        user,
        suggestion(key(a, b)),
        suggestion(key(a, c)),
        suggestion(key(b, c), task="note-2"),
        suggestion(key(c, d), task="note-2"),
        searched=("note-1", "note-2"),
    )
    choose(service, user, accept=[key(a, c)], reject=[])

    result = save(service, user, suggestion(key(a, d)), suggestion(key(c, d), 99))

    assert (result.saved, result.already_decided) == (2, 0)
    assert stored(relation_store, user) == {
        key(a, c): ACCEPTED,
        key(b, c): SUGGESTED,
        key(a, d): SUGGESTED,
        key(c, d): SUGGESTED,
    }
    # Found again in a searched note, the suggestion now quotes that note.
    assert sorted(pending(service, user, ["note-1"])) == sorted([key(a, d), key(c, d)])
    assert pending(service, user, ["note-2"]) == [key(b, c)]


def test_a_note_the_search_did_not_read_whole_keeps_its_suggestions(store, relation_store, service, users):
    user, _ = users
    a, b, c = _points(store, user, "a", "b", "c")
    save(service, user, suggestion(key(a, b)), suggestion(key(a, c), 30))

    save(service, user, suggestion(key(a, c), 90), searched=())

    pairs = [(item.relation.key, item.relation.confidence) for item in service.suggestions(user, ["note-1"])]
    assert pairs == [(key(a, c), 90), (key(a, b), 80)]


def test_a_point_deleted_while_the_search_ran_drops_its_suggestions(store, service, users):
    user, _ = users
    a, b, c = _points(store, user, "a", "b", "c")
    KnowledgeService(store).delete_point(user, a)

    assert save(service, user, suggestion(key(a, b)), suggestion(key(b, c))).saved == 1
    assert pending(service, user) == [key(b, c)]


def test_the_per_user_cap_keeps_the_most_confident_suggestions(store, relation_store, service, users, monkeypatch):
    user, _ = users
    a, b, c, d = _points(store, user, "a", "b", "c", "d")
    put(relation_store, user, key(a, b), REJECTED)
    monkeypatch.setattr("app.learning.relation_service.MAX_RELATIONS_PER_USER", 3)

    saved = save(service, user, suggestion(key(a, c), 10), suggestion(key(a, d), 90), suggestion(key(b, c), 50))

    assert saved.saved == 2
    assert pending(service, user) == [key(a, d), key(b, c)]


@pytest.mark.parametrize(
    "error",
    [
        RuntimeError("billing failed"),
        asyncio.CancelledError(),
    ],
    ids=lambda error: type(error).__name__,
)
def test_a_failing_confirm_stores_nothing_and_raises_its_own_error(store, relation_store, service, users, error):
    user, _ = users
    a, b, c = _points(store, user, "a", "b", "c")
    save(service, user, suggestion(key(a, b)))

    def confirm(_transaction, _saved):
        raise error

    with pytest.raises(type(error)) as raised:
        service.save_suggestions(user, [suggestion(key(a, c))], searched_task_ids=["note-1"], confirm=confirm)

    assert raised.value is error
    assert stored(relation_store, user) == {key(a, b): SUGGESTED}


@pytest.mark.parametrize(
    ("kind", "swapped", "source", "confidence", "quote_task_id", "quote"),
    [
        (PREREQUISITE, False, RelationSource.MODEL, 101, "n", "q"),
        (PREREQUISITE, False, RelationSource.MODEL, -1, "n", "q"),
        (PREREQUISITE, False, RelationSource.MODEL, 50, "n", ""),
        (PREREQUISITE, False, RelationSource.MODEL, 50, "n", "q" * 501),
        (PREREQUISITE, False, RelationSource.MODEL, None, "n", "q"),
        (PREREQUISITE, False, RelationSource.MODEL, 50, None, "q"),
        (PREREQUISITE, False, RelationSource.MODEL, 50, "n", None),
        (PREREQUISITE, False, RelationSource.MANUAL, 50, None, None),
        (PREREQUISITE, False, RelationSource.MANUAL, None, None, "q"),
        (SIMILAR, True, RelationSource.MANUAL, None, None, None),
    ],
)
def test_the_table_refuses_a_malformed_row(
    store, relation_store, users, kind, swapped, source, confidence, quote_task_id, quote
):
    user, _ = users
    low, high = sorted(_points(store, user, "a", "b"))
    # Built directly: `RelationKey.of` would turn a swapped `similar` the right way round.
    relation_key = RelationKey(high, low, kind) if swapped else RelationKey(low, high, kind)
    row = Relation(relation_key, ACCEPTED, source, confidence, quote_task_id, quote)

    with pytest.raises(KnowledgeStoreError):
        relation_store.update(user, lambda _locked: (RelationChange(insert=[row]), None))

    assert stored(relation_store, user) == {}


def test_the_table_refuses_a_self_loop_and_a_missing_point(store, relation_store, users):
    user, _ = users
    (a,) = _points(store, user, "a")

    for to_id in (a, str(uuid.uuid4())):
        with pytest.raises(KnowledgeStoreError):
            put(relation_store, user, RelationKey(a, to_id, PREREQUISITE), ACCEPTED)


# --- merge ---


def test_merging_moves_relations_of_every_kind_and_state_to_the_target(store, relation_store, users):
    user, _ = users
    target, source, x, y, z, w = _points(store, user, "target", "source", "x", "y", "z", "w")
    model = RelationSource.MODEL
    # Moved as they are.
    put(relation_store, user, key(source, x), SUGGESTED, model)
    put(relation_store, user, key(x, source, CONTAINS), ACCEPTED, model)
    put(relation_store, user, key(source, y, SIMILAR), REJECTED)
    # An edge between the two vanishes.
    put(relation_store, user, key(target, source, CONTAINS), ACCEPTED)
    # The higher rank survives: accepted over rejected, rejected over suggested.
    put(relation_store, user, key(target, z, SIMILAR), REJECTED)
    put(relation_store, user, key(source, z, SIMILAR), ACCEPTED, model)
    put(relation_store, user, key(z, target), REJECTED)
    put(relation_store, user, key(z, source), SUGGESTED, model)
    # At equal rank the target's row stays.
    put(relation_store, user, key(target, w, CONTAINS), ACCEPTED)
    put(relation_store, user, key(source, w, CONTAINS), ACCEPTED, model)
    before = {item.key: item for item in relation_store.list_relations(user, SUGGESTED)}

    KnowledgeService(store).merge_points(user, target, source)

    assert stored(relation_store, user) == {
        key(target, x): SUGGESTED,
        key(x, target, CONTAINS): ACCEPTED,
        key(target, y, SIMILAR): REJECTED,
        key(target, z, SIMILAR): ACCEPTED,
        key(z, target): REJECTED,
        key(target, w, CONTAINS): ACCEPTED,
    }
    accepted = {item.key: item for item in relation_store.list_relations(user, ACCEPTED)}
    assert accepted[key(target, z, SIMILAR)].source is model
    assert accepted[key(target, w, CONTAINS)].source is RelationSource.MANUAL
    moved = relation_store.list_relations(user, SUGGESTED)[0]
    assert (moved.confidence, moved.quote_task_id, moved.quote) == (
        before[key(source, x)].confidence,
        "note-1",
        "Quoted.",
    )


def test_a_merge_that_closes_a_cycle_keeps_every_relation(store, relation_store, service, users):
    user, _ = users
    target, source, middle = _points(store, user, "target", "source", "middle")
    replace(service, user, target, [middle])
    replace(service, user, middle, [source])
    put(relation_store, user, key(source, middle, SIMILAR), SUGGESTED)
    before = stored(relation_store, user)

    with pytest.raises(RelationCycleError):
        KnowledgeService(store).merge_points(user, target, source)

    assert stored(relation_store, user) == before


def test_reads_and_writes_span_several_pages(store, relation_store, service, users, monkeypatch):
    for name, size in (("_ROW_PAGE", 2), ("_QUOTE_PAGE", 2), ("_WRITE_BATCH", 2)):
        monkeypatch.setattr(f"app.persistence.knowledge_relations.{name}", size)
    user, _ = users
    hub, merged, *others = _points(store, user, "hub", "merged", "a", "b", "c", "d", "e")
    keys = sorted(key(merged, other) for other in others)

    assert save(service, user, *(suggestion(item) for item in keys)).saved == 5
    assert [item.key for item in relation_store.list_relations(user, SUGGESTED)] == keys
    assert choose(service, user, accept=keys[:3], reject=keys[3:]).accepted == keys[:3]
    assert [row.key for row in relation_store.list_rows(user, ACCEPTED)] == keys[:3]
    KnowledgeService(store).merge_points(user, hub, merged)
    assert sorted(stored(relation_store, user)) == sorted(key(hub, other) for other in others)


# --- storage failures ---


def _broken_sqlalchemy_store():
    # A database without the tables: every statement fails.
    engine = create_engine("sqlite://")
    return SqlAlchemyRelationStore(lambda: Session(engine))


class _BrokenDataApi:
    def __init__(self, error):
        self._error = error

    @contextmanager
    def transaction(self):
        raise self._error
        yield  # pragma: no cover


@pytest.mark.parametrize(
    "relation_store",
    [_broken_sqlalchemy_store(), DataApiRelationStore(_BrokenDataApi(DataApiError("down")))],
    ids=["sqlalchemy", "data_api"],
)
def test_a_database_failure_is_the_store_error(relation_store):
    with pytest.raises(KnowledgeStoreError):
        relation_store.list_rows("nobody", ACCEPTED)
    with pytest.raises(KnowledgeStoreError):
        relation_store.list_relations("nobody", ACCEPTED)
    with pytest.raises(KnowledgeStoreError):
        relation_store.update("nobody", lambda _locked: (RelationChange(), None))


def test_an_oversized_data_api_response_says_so():
    relation_store = DataApiRelationStore(_BrokenDataApi(DataApiResponseTooLargeError("big")))

    with pytest.raises(KnowledgeStoreError, match="too large"):
        relation_store.list_rows("nobody", ACCEPTED)


# --- HTTP ---


@pytest.fixture
def api(store, service, users, monkeypatch):
    monkeypatch.setattr("app.learning.knowledge_backend.get_knowledge_store", lambda: store)
    app.dependency_overrides[get_relation_service] = lambda: service
    yield _client(users[0]), _client(users[1])
    app.dependency_overrides.pop(get_relation_service, None)


def ref(from_id: str, to_id: str, kind: str = "prerequisite") -> dict[str, str]:
    return {"kind": kind, "from_id": from_id, "to_id": to_id}


def listed(service: RelationService, user: str, from_id: str, to_id: str, kind: str = "prerequisite") -> dict[str, str]:
    """The pending suggestion as a client that has just listed it names it."""
    held = {row.key: row.version for row in service._relations.list_rows(user, SUGGESTED)}
    return {**ref(from_id, to_id, kind), "version": held[key(from_id, to_id, RelationKind(kind))]}


def decide(client: TestClient, accept=(), reject=()):
    return client.post(f"{PREFIX}/relations/decisions", json={"accept": list(accept), "reject": list(reject)})


def test_relation_endpoints_require_authentication(api):
    anonymous = TestClient(app)
    a, b = str(uuid.uuid4()), str(uuid.uuid4())

    assert decide(anonymous, [{**ref(a, b), "version": "v"}]).status_code == 401
    assert anonymous.get(f"{PREFIX}/points/{a}/relations").status_code == 401
    assert anonymous.delete(f"{PREFIX}/relations/prerequisite/{a}/{b}").status_code == 401


def test_decisions_over_http(api, service, users):
    client, _ = api
    user = users[0]
    a, b, c = (create_point(client, term)["id"] for term in ("Vector", "Matrix", "Tensor"))
    save(
        service,
        user,
        suggestion(key(a, b), 90),
        suggestion(key(b, a), 80),
        suggestion(key(a, c, CONTAINS)),
        suggestion(key(b, c, SIMILAR)),
    )
    of = partial(listed, service, user)
    reversed_similar = {**of(b, c, "similar"), **ref(max(b, c).upper(), min(b, c), "similar")}
    unknown = ref("not-a-uuid", a)

    response = decide(
        client,
        accept=[of(a, b), of(b, a), reversed_similar, {**unknown, "version": "v"}],
        reject=[of(a, c, "contains")],
    )

    assert response.status_code == 200, response.text
    similar = key(b, c, SIMILAR)
    body = response.json()
    assert sorted(body["accepted"], key=lambda item: item["kind"]) == [
        ref(a, b),
        ref(similar.from_id, similar.to_id, "similar"),
    ]
    assert body["rejected"] == [ref(a, c, "contains")]
    assert body["blocked"] == [{**ref(b, a), "reason": "cycle"}]
    assert body["stale"] == [unknown]


def sent(*args: str) -> dict[str, str]:
    return {**ref(*args), "version": "v"}


@pytest.mark.parametrize(
    "body",
    [
        {"accept": [sent("a", "b", "similar")], "reject": [sent("b", "a", "similar")]},
        {"accept": [sent("a", "b")] * 201, "reject": []},
        {"accept": [ref("a", "b")], "reject": []},
    ],
    ids=["both-reversed", "too-many-accepts", "no-version"],
)
def test_a_malformed_decision_request_is_rejected(api, body):
    client, _ = api

    assert client.post(f"{PREFIX}/relations/decisions", json=body).status_code == 422


def test_point_relations_and_deletion_over_http(api, service, users):
    client, other = api
    user = users[0]
    a, b = create_point(client, "Vector")["id"], create_point(client, "Matrix")["id"]
    save(service, user, suggestion(key(a, b, CONTAINS), 75))
    assert decide(client, [listed(service, user, a, b, "contains")]).status_code == 200

    shown = client.get(f"{PREFIX}/points/{b}/relations")

    assert shown.status_code == 200, shown.text
    assert shown.json() == {
        "point_id": b,
        "relations": [
            {
                "kind": "contains",
                "from": {"id": a, "term": "Vector"},
                "to": {"id": b, "term": "Matrix"},
                "source": "model",
                "confidence": 75,
                "quote": "Sentence of note-1 at 75.",
                "quote_task_id": "note-1",
            }
        ],
    }
    assert other.get(f"{PREFIX}/points/{b}/relations").status_code == 404
    assert client.get(f"{PREFIX}/points/{uuid.uuid4()}/relations").status_code == 404
    assert client.get(f"{PREFIX}/points/not-a-uuid/relations").status_code == 404
    path = f"{PREFIX}/relations/contains/{a}/{b}"
    assert other.delete(path).status_code == 404
    assert client.delete(f"{PREFIX}/relations/prerequisite/{a}/{b}").status_code == 404
    assert client.delete(f"{PREFIX}/relations/contains/{a}/not-a-uuid").status_code == 404
    assert client.delete(f"{PREFIX}/relations/friend/{a}/{b}").status_code == 422
    deleted = client.delete(path)
    assert (deleted.status_code, deleted.json()["deleted"]) == (200, True)
    assert deleted.json()["trash_id"]
    assert client.delete(path).status_code == 404
    assert client.get(f"{PREFIX}/points/{b}/relations").json()["relations"] == []


def test_a_storage_failure_answers_503(api):
    client, _ = api
    broken = DataApiRelationStore(_BrokenDataApi(DataApiError("down")))
    app.dependency_overrides[get_relation_service] = lambda: RelationService(broken, None)  # type: ignore[arg-type]

    response = decide(client, [sent(str(uuid.uuid4()), str(uuid.uuid4()))])

    assert response.status_code == 503
    assert "down" not in response.text
