"""Suggestion decisions and note-local matching through the public knowledge APIs."""

from dataclasses import replace
from unittest.mock import patch
from uuid import uuid4

import pytest

from app.auth.dependencies import CurrentUser
from app.kernel.operations import OperationCaller, OperationError, execute_operation
from app.learning import knowledge_backend
from app.learning.models import KnowledgeKind
from app.learning.service import KnowledgeService
from app.learning.source_match import TermSpec, find_terms
from app.learning.store import KnowledgeStoreError
from app.learning.suggestion_job import _settle_chunk
from app.learning.suggestions import DefinitionSource, SuggestionState
from app.learning.term_extraction import Block, Chunk
from tests.learning.test_knowledge_operations import submission
from tests.learning.test_routes import PREFIX, _client, create_point
from tests.learning.test_store_contract import answers_of, make_answer, record
from tests.learning.test_suggestion_store import TASK, URL, settle, suggestion

# Suggestion SQL keeps Data API coverage in the store tests; these pin service and route behavior.
sqlalchemy_only = pytest.mark.parametrize("store", ["sqlalchemy"], indirect=True)


@pytest.fixture
def item(users, store, suggestion_store, monkeypatch):
    monkeypatch.setattr(knowledge_backend, "get_knowledge_store", lambda: store)
    monkeypatch.setattr(knowledge_backend, "get_suggestion_store", lambda: suggestion_store)
    user = users[0]
    proposed = replace(
        suggestion(user),
        aliases=("梯度下降", "GD"),
        kind=KnowledgeKind.PROCEDURE,
        source_url=URL,
        definition_source=DefinitionSource.WIKIPEDIA,
    )
    settle(suggestion_store, user, proposed, suggestion(user, "Unrelated"), meanings={"gd": proposed.id})
    return proposed


@pytest.fixture
def caller(item):
    user = CurrentUser(clerk_user_id=item.clerk_user_id, username="learner", role="user")
    return OperationCaller.session(user)


def decide(client, item, decision="accept"):
    return client.post(f"{PREFIX}/suggestions/{item.id}/decision", json={"decision": decision})


def match(client, text, task_id=None):
    result = client.post(f"{PREFIX}/match", json={"text": text, "task_id": task_id})
    assert result.status_code == 200, result.text
    return result.json()


@sqlalchemy_only
def test_common_names_follow_extraction_in_each_note(item, store, suggestion_store):
    user = item.clerk_user_id
    service = KnowledgeService(store)
    reply = {"points": [{
        "term": "exploitation", "zh": "利用", "kind": "concept", "definition": "Choose the best known arm.",
    }]}
    for note in ("bandits", "second"):
        chunk = Chunk((note,), "exploitation 利用")
        _settle_chunk(user, note, chunk, reply, suggestion_store, [Block(note, chunk.text)])
        [hit] = service.match_text(user, chunk.text, note).suggestions
        assert hit.occurrences == [(0, 12), (13, 15)]
        assert suggestion_store.scan(user, note).meanings == {"exploitation": hit.suggestion.id, "利用": hit.suggestion.id}
    assert hit.suggestion.source_task_id == "bandits"
    assert service.match_text(user, "利用最小二乘", "linear").suggestions == []
    assert service.match_text(user, "exploitation 利用", "linear").suggestions == []
    assert service.match_text(user, "exploitation 利用").suggestions[0].occurrences == [(0, 12)]
    service.decide_suggestion(hit.suggestion, SuggestionState.ACCEPTED)
    assert service.match_text(user, "利用最小二乘", "linear").matches == []
    assert service.match_text(user, "利用", "second").matches[0].view.point.id == hit.suggestion.id
    assert service.match_text(user, "exploitation 利用").matches[0].occurrences == [(0, 12)]


@sqlalchemy_only
def test_abbreviation_only_suggestion_needs_a_note_meaning(item, store, suggestion_store):
    user = item.clerk_user_id
    service = KnowledgeService(store)
    reply = {"points": [{"term": "BERT", "kind": "concept", "definition": "A language model."}]}
    chunk = Chunk(("bert",), "BERT")
    _settle_chunk(user, TASK, chunk, reply, suggestion_store, [Block("bert", chunk.text)])
    assert service.match_text(user, "BERT", TASK).suggestions[0].suggestion.term == "BERT"
    assert service.match_text(user, "BERT", "elsewhere").suggestions == []
    assert match(_client(user), "BERT")["suggestions"][0]["suggestion"]["term"] == "BERT"


@sqlalchemy_only
def test_manual_common_primary_name_matches_everywhere(item):
    client = _client(item.clerk_user_id)
    point = create_point(client, "利用")
    for note in (TASK, "other", None):
        assert match(client, "利用最小二乘", note)["matches"][0]["point"]["id"] == point["id"]
        assert len(match(client, "gradient descent 梯度下降", note)["suggestions"][0]["occurrences"]) == 2


@sqlalchemy_only
def test_merge_moves_note_meanings_to_the_target(item, store, suggestion_store, users):
    user, other = users
    service = KnowledgeService(store)
    source = service.decide_suggestion(item, SuggestionState.ACCEPTED).point
    target, _ = service.create_point(user, term="Optimization method")
    settle(suggestion_store, other, meanings={"gd": source.id})
    settle(
        suggestion_store,
        user,
        seen={"second": {"headings": {"asr": source.id}}},
        order=["first", "second"],
    )
    service.merge_points(user, target.point.id, source.id)
    scan = suggestion_store.scan(user, TASK)
    assert scan.meanings == {"gd": target.point.id, "asr": target.point.id}
    assert scan.seen == {
        "first": {"text": {"gd": target.point.id}},
        "second": {"headings": {"asr": target.point.id}},
    }
    assert service.match_text(user, "GD", TASK).matches[0].view.point.id == target.point.id
    assert suggestion_store.scan(other, TASK).meanings == {"gd": source.id}


def test_merge_rolls_back_when_note_meanings_cannot_be_repointed(
    item, store, suggestion_store, monkeypatch
):
    user = item.clerk_user_id
    service = KnowledgeService(store)
    source = service.decide_suggestion(item, SuggestionState.ACCEPTED).point
    target, _ = service.create_point(user, term="Optimization method")
    answer = make_answer(source.id, user)
    record(store, user, answer)
    assert suggestion_store.scan(user, TASK).meanings == {"gd": source.id}

    def fail(*_args, **_kwargs):
        raise KnowledgeStoreError("repoint failed")

    with monkeypatch.context() as patched:
        patched.setattr("app.learning.sqlalchemy_store.repoint_meanings", fail)
        patched.setattr("app.persistence.knowledge_points.repoint_meanings", fail)
        with pytest.raises(KnowledgeStoreError):
            service.merge_points(user, target.point.id, source.id)

    assert store.get_point(user, source.id).id == source.id
    assert [item.id for item in answers_of(store, user, source.id)] == [answer.id]
    assert suggestion_store.scan(user, TASK).meanings == {"gd": source.id}

    service.merge_points(user, target.point.id, source.id)
    assert store.get_point(user, source.id) is None
    assert suggestion_store.scan(user, TASK).meanings == {"gd": target.point.id}


@sqlalchemy_only
def test_manual_point_takes_over_meanings_of_ignored_suggestion(item, store, suggestion_store):
    user = item.clerk_user_id
    service = KnowledgeService(store)
    ignored = replace(suggestion(user, "TLB"), aliases=())
    settle(
        suggestion_store,
        user,
        ignored,
        seen={"second": {"text": {"tlb": ignored.id}}},
        order=["first", "second"],
    )
    service.decide_suggestion(ignored, SuggestionState.IGNORED)
    created, _ = service.create_point(user, term="tlb")
    assert suggestion_store.scan(user, TASK).meanings["tlb"] == created.point.id
    assert suggestion_store.scan(user, TASK).seen["second"]["text"]["tlb"] == created.point.id
    assert service.match_text(user, "TLB", TASK).matches[0].view.point.id == created.point.id
    assert suggestion_store.get(user, ignored.id).state == SuggestionState.IGNORED
    assert created.point.definition != ignored.definition
    settle(
        suggestion_store,
        user,
        seen={"second": {"text": {"tlb": ignored.id}}},
        order=["first", "second"],
    )
    assert suggestion_store.scan(user, TASK).meanings["tlb"] == created.point.id


@sqlalchemy_only
def test_match_preserves_boundaries_and_offsets_without_aliases(item):
    client = _client(item.clerk_user_id)
    point = create_point(client, "page table")
    text = "page tables, PAGE\nTABLE 页表 page table"
    expected = find_terms(text, [TermSpec(point["id"], point["term"])])
    result = match(client, text)
    assert result["matches"][0]["occurrences"] == [{"start": hit.start, "end": hit.end} for hit in expected]
    for task_id in ("", "x" * 257):
        assert client.post(f"{PREFIX}/match", json={"text": text, "task_id": task_id}).status_code == 422


@sqlalchemy_only
def test_match_separates_waiting_suggestions_and_ignore_is_reversible(item):
    client = _client(item.clerk_user_id)
    text = "😀 GD 梯度下降"
    first = match(client, text, TASK)
    assert first == {
        "matches": [],
        "point_count": 0,
        "suggestions": [
            {
                "suggestion": {
                    "id": item.id,
                    "term": item.term,
                    "aliases": list(item.aliases),
                    "kind": "procedure",
                    "definition": item.definition,
                    "source_url": URL,
                    "definition_source": "wikipedia",
                },
                "occurrences": [{"start": 3, "end": 5}, {"start": 6, "end": 10}],
            }
        ],
        "suggestion_count": 2,
    }
    for _ in range(2):
        assert decide(client, item, "ignore").json() == {"suggestion_id": item.id, "state": "ignored", "point": None}
    assert match(client, text, TASK) == {"matches": [], "point_count": 0, "suggestions": [], "suggestion_count": 1}
    assert decide(client, item).status_code == 409
    assert decide(client, item, "restore").json() == {"suggestion_id": item.id, "state": "suggested", "point": None}
    assert match(client, text, TASK) == first


def test_match_returns_definitions_for_waiting_suggestions_beyond_the_first_page(
    users, service, suggestion_store
):
    user = users[0]
    items = [suggestion(user, f"Term {index:03d}") for index in range(257)]
    first = min(items, key=lambda item: item.id)
    beyond = max(items, key=lambda item: item.id)
    items = [
        replace(item, definition="Last definition") if item.id == beyond.id else item for item in items
    ]
    settle(suggestion_store, user, *items)

    result = service.match_text(user, f"{first.term} {beyond.term}")

    assert result.suggestion_count == len(items)
    found = {match.suggestion.term: match for match in result.suggestions}
    assert set(found) == {first.term, beyond.term}
    assert found[first.term].suggestion.definition == first.definition
    assert found[beyond.term].suggestion.definition == "Last definition"


def test_accept_carries_names_and_source_and_keeps_the_same_mastery(item, caller, suggestion_store):
    user = item.clerk_user_id
    client = _client(user)
    result = decide(client, item)
    assert result.status_code == 200, result.text
    point = result.json()["point"]
    assert result.json() == {"suggestion_id": item.id, "state": "accepted", "point": point}
    assert (point["id"], point["mastery"], point["kind"]) == (item.id, 0, "procedure")
    assert (point["definition"], point["source_url"], point["definition_source"]) == (item.definition, URL, "wikipedia")
    assert point["aliases"] == list(item.aliases)
    recorded = execute_operation("knowledge.record_answer", submission(item.id), caller)
    assert recorded.point.mastery > 0
    repeated = execute_operation("knowledge.decide_suggestion", {"suggestion_id": item.id, "decision": "accept"}, caller)
    assert repeated.point == recorded.point
    assert decide(client, item, "ignore").status_code == 409
    assert decide(client, item, "restore").status_code == 409
    duplicate = client.post(f"{PREFIX}/points", json={"term": item.term, "kind": item.kind, "definition": item.definition})
    assert duplicate.status_code == 409

    for task, meaning in [("second", item.id), ("other", "")]:
        suggestion_store.settle(
            user,
            task,
            seen={"first": {"text": {"gd": meaning}}},
            order=["first"],
            suggestions=[],
            point_aliases={},
            suggestion_aliases={},
        )
    for text in ("梯度下降", "GD", item.term):
        result = match(client, text, "second")
        assert (result["point_count"], result["suggestion_count"], result["suggestions"]) == (1, 1, [])
        hit = result["matches"][0]["point"]
        assert (hit["id"], hit["mastery"]) == (item.id, recorded.point.mastery)
    assert match(client, "GD", "other")["matches"] == []


@sqlalchemy_only
def test_accept_recovers_after_point_creation(item, store, suggestion_store):
    client = _client(item.clerk_user_id)
    with patch.object(suggestion_store, "set_state", side_effect=RuntimeError("interrupted")):
        with pytest.raises(RuntimeError, match="interrupted"):
            decide(client, item)
    assert store.get_point(item.clerk_user_id, item.id)
    assert suggestion_store.get(item.clerk_user_id, item.id).state == SuggestionState.SUGGESTED
    assert match(client, item.term)["suggestions"] == []
    assert decide(client, item, "ignore").status_code == 409
    assert decide(client, item).json()["point"]["id"] == item.id
    assert suggestion_store.get(item.clerk_user_id, item.id).state == SuggestionState.ACCEPTED
    assert len(store.list_points(item.clerk_user_id)) == 1


@sqlalchemy_only
def test_confirmed_names_win_and_accept_reports_the_holder(item, store, suggestion_store):
    holder, _ = store.create_point(
        item.clerk_user_id, term=item.term, term_key=item.term_key, definition="Mine", kind=None, aliases=("梯度下降",)
    )
    client = _client(item.clerk_user_id)
    result = match(client, "Gradient descent 梯度下降")
    assert result["suggestions"] == []
    assert len(result["matches"][0]["occurrences"]) == 2
    conflict = decide(client, item)
    assert conflict.status_code == 409
    detail = conflict.json()["detail"]
    assert (detail["reason"], detail["point"]["id"]) == ("term_exists", holder.id)
    assert suggestion_store.get(item.clerk_user_id, item.id).state == SuggestionState.SUGGESTED


@sqlalchemy_only
def test_accept_checks_limit_before_changing_state(item, monkeypatch, suggestion_store):
    client = _client(item.clerk_user_id)
    monkeypatch.setattr("app.learning.service.MAX_POINTS_PER_USER", 1)
    create_point(client, "Taken")
    assert decide(client, item).status_code == 422
    assert suggestion_store.get(item.clerk_user_id, item.id).state == SuggestionState.SUGGESTED


@sqlalchemy_only
def test_decision_requires_write_scope_and_ownership(item, users, caller):
    other = _client(users[1])
    assert decide(other, item).status_code == 404
    assert decide(other, replace(item, id=str(uuid4()))).status_code == 404
    assert match(other, item.term, TASK)["suggestion_count"] == 0
    with pytest.raises(OperationError) as exc:
        execute_operation(
            "knowledge.decide_suggestion",
            {"suggestion_id": item.id, "decision": "accept"},
            OperationCaller(caller.user, frozenset({"knowledge:read"})),
        )
    assert exc.value.status_code == 403


@sqlalchemy_only
@pytest.mark.parametrize("definition", ["Mine", None])
def test_manual_creation_settles_the_same_term_and_preserves_user_content(item, suggestion_store, definition):
    client = _client(item.clerk_user_id)
    payload = {"term": "gradient  DESCENT", "kind": "memory", "definition": definition, "submission_id": "A"}
    suggestion_store.save_pending(item.clerk_user_id, TASK, {"reply": "later"})
    suggestion_store.settle(
        item.clerk_user_id,
        "another",
        seen={"first": {"text": {"gd": item.id, "unrelated": ""}}},
        order=["first"],
        suggestions=[], point_aliases={}, suggestion_aliases={},
    )
    point = create_point(client, **payload)
    assert (point["term"], point["kind"], point["aliases"]) == ("gradient DESCENT", "memory", list(item.aliases))
    assert point["definition"] == (definition or item.definition)
    assert point["definition_source"] == ("user" if definition else "wikipedia")
    if not definition:
        assert point["source_url"] == URL
    assert suggestion_store.get(item.clerk_user_id, item.id).state == SuggestionState.ACCEPTED
    assert match(client, "GD", TASK)["matches"][0]["point"]["id"] == point["id"]
    scan = suggestion_store.scan(item.clerk_user_id, TASK)
    assert scan.meanings["gd"] == point["id"]
    assert scan.pending == {"reply": "later"}
    assert suggestion_store.scan(item.clerk_user_id, "another").meanings == {"gd": point["id"], "unrelated": ""}
    retry = client.post(f"{PREFIX}/points", json=payload)
    assert retry.status_code == 200 and retry.json() == point
    assert client.post(f"{PREFIX}/points", json={**payload, "submission_id": "B"}).status_code == 409
    assert client.post(f"{PREFIX}/points", json={**payload, "definition": "Changed"}).status_code == 409


@sqlalchemy_only
def test_scan_started_before_manual_creation_keeps_the_new_target(item, suggestion_store):
    client = _client(item.clerk_user_id)
    point = create_point(client, item.term, submission_id="manual")

    settle(suggestion_store, item.clerk_user_id, meanings={"gd": item.id}, suggestion_aliases={item.id: ["最速下降"]})

    assert suggestion_store.scan(item.clerk_user_id, TASK).meanings["gd"] == point["id"]
    for spelling in ("GD", "最速下降"):
        assert match(client, spelling, TASK)["matches"][0]["point"]["id"] == point["id"]
