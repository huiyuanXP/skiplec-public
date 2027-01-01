"""The same scan and suggestion contract runs on ORM tables and Data API migrations."""

from __future__ import annotations

from dataclasses import replace
from datetime import UTC, datetime, timedelta
from uuid import uuid4

import pytest
from sqlalchemy.exc import IntegrityError

from app.learning.models import KnowledgeKind
from app.learning.service import KnowledgeService
from app.learning.source_match import normalize_key
from app.learning.store import PointUpsert
from app.learning.suggestion_store import SuggestionStore
from app.learning.suggestions import (
    MAX_ALIASES,
    DefinitionSource,
    EntryLink,
    NoteScan,
    Suggestion,
    SuggestionState,
    note_meanings,
)
from app.persistence.migrations import _statements
from tests.learning.conftest import SQL_DIRECTORY, scratch_data_api_database
from tests.learning.test_store_contract import NOW, make_point

TASK = str(uuid4())
URL = "https://en.wikipedia.org/wiki/Gradient_descent"
WAITING = SuggestionState.SUGGESTED
# SuggestionStore runs one SQL text on both backends; the Data API binds parameters more strictly.
data_api_only = pytest.mark.parametrize("store", ["data_api"], indirect=True)


def suggestion(user: str, term: str = "Gradient descent") -> Suggestion:
    return Suggestion(
        id=str(uuid4()),
        clerk_user_id=user,
        term=term,
        term_key=normalize_key(term),
        kind=KnowledgeKind.CONCEPT,
        definition="An optimization method",
        aliases=("GD",),
        source_url=None,
        definition_source=DefinitionSource.NOTE,
        source_task_id=TASK,
        state=WAITING,
        created_at=NOW,
        updated_at=NOW,
    )


def settle(storage, user, *items, seen=None, order=None, meanings=None, **overrides):
    if seen is None:
        seen = {"first": {"text": dict(meanings)}} if meanings else {"first": {}}
    if order is None:
        order = list(seen)
    fields = dict(seen=seen, order=order, suggestions=items, point_aliases={}, suggestion_aliases={})
    storage.settle(user, TASK, **{**fields, **overrides})


@pytest.mark.parametrize(
    ("seen", "order", "expected"),
    [
        ({"first": {"text": {"asr": "speech"}}}, ["first"], {"asr": "speech"}),
        (
            {"first": {"text": {"asr": "speech"}}, "second": {"text": {"asr": "attack"}}},
            ["first", "second"],
            {"asr": ""},
        ),
        (
            {
                "first": {"text": {"asr": "speech"}},
                "second": {"text": {"asr": "speech"}},
                "third": {"text": {"asr": ""}},
            },
            ["first", "second", "third"],
            {"asr": "speech"},
        ),
        (
            {"first": {"text": {"asr": "speech"}}, "second": {"text": {"asr": ""}}},
            ["first", "second"],
            {"asr": ""},
        ),
        (
            {"old": {"text": {"asr": "speech"}}, "new": {"text": {"asr": "attack"}}},
            ["new"],
            {"asr": "attack"},
        ),
        (
            {
                "first": {"text": {"asr": ""}},
                "second": {"headings": {"asr": "speech"}},
                "third": {"headings": {"asr": "speech"}},
            },
            ["first", "second", "third"],
            {"asr": ""},
        ),
        ({"first": {"headings": {"asr": "attack"}}}, ["first"], {"asr": "attack"}),
        (
            {"first": {"headings": {"asr": "speech"}}, "second": {"headings": {"asr": "attack"}}},
            ["first", "second"],
            {"asr": ""},
        ),
        (
            {
                "first": {"text": {"asr": "attack"}},
                "second": {"headings": {"asr": "speech"}},
                "third": {"headings": {"asr": "speech"}},
            },
            ["first", "second", "third"],
            {"asr": "attack"},
        ),
        ({"first": {"text": {"#sat": "count"}}}, ["first"], {"#sat": "count"}),
        (
            {"first": {"text": {"#sat": "count"}}, "second": {"headings": {"sat": "decide"}}},
            ["first", "second"],
            {"#sat": "count", "sat": "decide"},
        ),
        ({"first": {}}, ["first"], {}),
    ],
)
def test_note_meanings_follow_the_current_passages(seen, order, expected):
    assert note_meanings(seen, order) == expected


def test_sql_migration_preserves_existing_points_and_cascades_with_auth_users():
    statements = _statements((SQL_DIRECTORY / "0058_knowledge_suggestions.sql").read_text(encoding="utf-8"))
    choice = _statements((SQL_DIRECTORY / "0071_note_suggestion_choice.sql").read_text(encoding="utf-8"))
    with scratch_data_api_database(SQL_DIRECTORY / "0014_knowledge_points.sql") as database:
        with database.transaction() as tx:
            tx.execute("CREATE TABLE auth_users (clerk_user_id text PRIMARY KEY)")
            tx.execute("INSERT INTO auth_users VALUES (:owner)", {"owner": "alice"})
            tx.execute(
                "INSERT INTO knowledge_points (id, clerk_user_id, term, term_key) VALUES (:id, :owner, :term, :term)",
                {"id": str(uuid4()), "owner": "alice", "term": "energy"},
            )
            for _ in range(2):
                for statement in statements:
                    tx.execute(statement)
            tx.execute(
                "INSERT INTO knowledge_note_scans (clerk_user_id, task_id, seen) VALUES (:owner, :task, :seen)",
                {"owner": "alice", "task": "old", "seen": '{"first": {}}'},
            )
            for _ in range(2):
                for statement in choice:
                    tx.execute(statement)
            assert tx.query("SELECT enabled, seen FROM knowledge_note_scans WHERE task_id = 'old'") == [
                {"enabled": True, "seen": '{"first": {}}'}
            ]
            assert tx.query("SELECT aliases, source_url, definition_source FROM knowledge_points") == [
                {"aliases": "[]", "source_url": None, "definition_source": "user"}
            ]
        storage = SuggestionStore(database.transaction)
        settle(storage, "alice", suggestion("alice"))
        with database.transaction() as tx:
            tx.execute("DELETE FROM auth_users WHERE clerk_user_id = :owner", {"owner": "alice"})
        assert storage.scan("alice", TASK) is None
        assert storage.list_suggestions("alice") == []


def test_failed_settlement_restores_pending_and_prior_scan(suggestion_store, users):
    user, _ = users
    item = suggestion(user)
    settle(suggestion_store, user, item, meanings={"gd": item.id})
    suggestion_store.save_pending(user, TASK, {"terms": ["Momentum"]})
    before = suggestion_store.scan(user, TASK)
    assert before == NoteScan(
        {"first": {"text": {"gd": item.id}}}, {"gd": item.id}, {"terms": ["Momentum"]}
    )

    # A different term taking the same id fails after the scan upsert.
    collision = replace(suggestion(user, "Momentum"), id=item.id)
    with pytest.raises(IntegrityError):
        settle(
            suggestion_store,
            user,
            suggestion(user, "Adam"),
            collision,
            seen={"second": {"text": {"gd": ""}}},
            order=["first", "second"],
        )

    assert suggestion_store.scan(user, TASK) == before
    assert suggestion_store.list_suggestions(user) == [item]


def test_repeat_settlement_merges_names_and_scan_without_changing_point_content(suggestion_store, store, users):
    user, _ = users
    point, _ = make_point(store, user, definition="Original", aliases=("GD",), source_url=URL, definition_source="note")
    item = suggestion(user, "Momentum")
    settle(suggestion_store, user, item, meanings={"gd": point.id, "m": ""})
    suggestion_store.save_pending(user, TASK, {"items": []})
    for _ in range(2):
        settle(
            suggestion_store,
            user,
            replace(item, id=str(uuid4()), definition="Replacement"),
            seen={"second": {"text": {"m": item.id}}},
            order=["first", "second"],
            point_aliases={point.id: ["ＧＤ", "Gradient   descent", "梯度下降"]},
            suggestion_aliases={item.id: ["Momentum", "M", "ｍ"]},
        )
        assert suggestion_store.scan(user, TASK) == NoteScan(
            {
                "first": {"text": {"gd": point.id, "m": ""}},
                "second": {"text": {"m": item.id}},
            },
            {"gd": point.id, "m": ""},
        )
        assert suggestion_store.meanings(user) == {TASK: {"gd": point.id, "m": ""}}
        assert suggestion_store.list_suggestions(user) == [replace(item, aliases=("GD", "M"))]
        current = store.get_point(user, point.id)
        assert current == replace(point, aliases=("GD", "梯度下降"))
        assert current.version == point.version
        assert store.list_match_points(user)[0].aliases == current.aliases
        assert store.list_points(user) == [current]


@data_api_only
def test_settled_decisions_survive_retries_and_late_links(suggestion_store, users):
    user, _ = users
    state = SuggestionState.IGNORED
    item = suggestion(user)
    settle(suggestion_store, user, item)
    assert suggestion_store.set_state(user, item.id, state, allowed=[]) is None
    decided = suggestion_store.set_state(user, item.id, state, allowed={WAITING})
    assert decided.state == state
    assert suggestion_store.set_state(user, item.id, state, allowed=[]) == decided
    assert suggestion_store.set_state(user, item.id, WAITING, allowed={WAITING}) is None
    settle(suggestion_store, user, suggestion(user), suggestion_aliases={item.id: ["Late"]})
    suggestion_store.link_entries(user, [EntryLink(item.id, URL, "Late definition")])
    assert suggestion_store.get(user, item.id) == decided
    assert suggestion_store.list_suggestions(user) == [decided]


def test_link_entries_preserve_manual_and_already_linked_definitions(suggestion_store, users):
    user, _ = users
    item = suggestion(user)
    manual = replace(suggestion(user, "Manual"), definition_source=DefinitionSource.USER)
    settle(suggestion_store, user, item, manual)
    suggestion_store.link_entries(user, [EntryLink(item.id, URL), EntryLink(manual.id, URL, "Changed")])
    linked = suggestion_store.get(user, item.id)
    assert linked.source_url == URL
    assert linked.definition == item.definition
    assert linked.definition_source == DefinitionSource.NOTE
    assert suggestion_store.get(user, manual.id) == manual
    suggestion_store.link_entries(user, [EntryLink(item.id, URL, "From Wikipedia")])
    updated = suggestion_store.get(user, item.id)
    assert updated.definition_source == DefinitionSource.WIKIPEDIA
    assert updated.definition == "From Wikipedia"
    suggestion_store.link_entries(user, [EntryLink(item.id, "other", "Newer")])
    assert suggestion_store.get(user, item.id) == updated


def test_user_isolation_includes_scans_and_alias_writes(suggestion_store, store, users):
    owner, other = users
    item = suggestion(owner)
    point, _ = make_point(store, owner)
    settle(suggestion_store, owner, item, meanings={"gd": item.id})
    assert suggestion_store.get(other, item.id) is None
    assert suggestion_store.set_state(other, item.id, SuggestionState.IGNORED, allowed=[WAITING]) is None
    assert suggestion_store.scan(other, TASK) is None
    assert suggestion_store.meanings(other) == {}
    suggestion_store.save_pending(other, TASK, {"terms": ["Different"]})
    assert suggestion_store.meanings(other) == {}
    assert suggestion_store.scan(other, TASK) == NoteScan(pending={"terms": ["Different"]})
    suggestion_store.delete_scan(other, TASK)
    assert suggestion_store.scan(other, TASK) is None
    assert suggestion_store.meanings(owner) == {TASK: {"gd": item.id}}
    with pytest.raises(ValueError):
        settle(suggestion_store, other, item)
    other_item = suggestion(other)
    settle(
        suggestion_store,
        other,
        other_item,
        point_aliases={point.id: ["Other"]},
        suggestion_aliases={item.id: ["Other"]},
    )
    suggestion_store.link_entries(other, [EntryLink(item.id, URL)])
    assert suggestion_store.list_suggestions(other) == [other_item]
    assert suggestion_store.list_suggestions(owner) == [item]
    assert store.get_point(owner, point.id) == point


def test_set_enabled_keeps_history_and_pending(suggestion_store, users):
    user, other = users
    item = suggestion(user)
    settle(suggestion_store, user, item, meanings={"gd": item.id})
    suggestion_store.save_pending(user, TASK, {"terms": ["Momentum"]})
    before = suggestion_store.scan(user, TASK)
    assert before == NoteScan(
        {"first": {"text": {"gd": item.id}}}, {"gd": item.id}, {"terms": ["Momentum"]}
    )
    assert before.enabled

    suggestion_store.set_enabled(user, TASK, False)
    disabled = suggestion_store.scan(user, TASK)
    assert disabled == replace(before, enabled=False)
    suggestion_store.set_enabled(user, TASK, False)
    assert suggestion_store.scan(user, TASK) == disabled

    suggestion_store.set_enabled(other, TASK, True)
    assert suggestion_store.scan(user, TASK) == disabled
    assert suggestion_store.scan(other, TASK) == NoteScan(pending={})

    suggestion_store.set_enabled(user, TASK, True)
    assert suggestion_store.scan(user, TASK) == replace(before, enabled=True)

    suggestion_store.set_enabled(user, "off", False)
    assert suggestion_store.scan(user, "off") == NoteScan(enabled=False)
    suggestion_store.set_enabled(user, "fresh", True)
    assert suggestion_store.scan(user, "fresh") == NoteScan(pending={})
    suggestion_store.set_enabled(user, "fresh", False)
    assert suggestion_store.scan(user, "fresh") == NoteScan(pending={}, enabled=False)


def test_pagination_across_equal_timestamps_and_uuid_terms(suggestion_store, users):
    user, _ = users
    items = [
        replace(suggestion(user, str(uuid4())), definition="字" * 2000, created_at=NOW + timedelta(seconds=index % 2))
        for index in range(180)
    ]
    settle(suggestion_store, user, *items)
    assert suggestion_store.list_suggestions(user) == sorted(items, key=lambda item: (item.created_at, item.id))


@data_api_only
def test_alias_heavy_point_lists_fit_data_api_pages(suggestion_store, store, users):
    user, _ = users
    points = [PointUpsert(str(uuid4()), str(i), str(i), "") for i in range(180)]
    store.import_points(user, points, expected=store.term_holders(user, [point.term_key for point in points]))
    aliases = tuple("名" * 254 + str(i) for i in range(MAX_ALIASES))
    settle(suggestion_store, user, point_aliases={point.id: aliases for point in points})
    expected = sorted((point.term_key, aliases) for point in points)
    assert [(p.term_key, p.aliases) for p in store.list_match_points(user)] == expected
    assert [(p.term_key, p.aliases) for p in store.list_points(user)] == expected


def test_cache_respects_language_and_freshness(suggestion_store):
    title = str(uuid4())
    before = datetime.now(UTC) - timedelta(days=1)
    after = datetime.now(UTC) + timedelta(days=1)
    suggestion_store.save_lookups("en", {title: {}, "other": {"title": "Other"}})
    assert suggestion_store.lookups([title], "en", fresh_after=before) == {title: {}}
    assert suggestion_store.lookups([title], "en", fresh_after=after) == {}
    assert suggestion_store.lookups([title], "zh", fresh_after=before) == {}
    payload = {"title": "梯度下降", "url": URL}
    suggestion_store.save_lookups("en", {title: payload})
    assert suggestion_store.lookups([title, "missing"], "en", fresh_after=before) == {title: payload}


def test_edit_changes_source_only_for_a_new_definition(store, users):
    user, _ = users
    point, _ = make_point(store, user, definition="Original", definition_source="wikipedia", source_url=URL)
    same = store.update_point(
        user,
        point.id,
        base_version=point.version,
        term=None,
        term_key=None,
        kind=KnowledgeKind.PROCEDURE,
        definition=point.definition,
    ).point
    assert same.definition_source == "wikipedia"
    edited = store.update_point(
        user, point.id, base_version=same.version, term=None, term_key=None, kind=None, definition="Mine"
    ).point
    assert edited.definition_source == "user"
    assert edited.source_url == URL


def test_merge_keeps_target_aliases_then_source_names_up_to_limit(store, users):
    user, _ = users
    target, _ = make_point(store, user, aliases=("GD",))
    source, _ = make_point(
        store, user, "Steepest descent", aliases=("ＧＤ", "Gradient Descent", "SD", "a", "b", "c", "d", "e")
    )
    KnowledgeService(store).merge_points(user, target.id, source.id)
    merged = store.get_point(user, target.id)
    assert merged.aliases == ("GD", source.term, "SD", "a", "b", "c", "d", "e")[:MAX_ALIASES]
    assert merged.version == target.version
