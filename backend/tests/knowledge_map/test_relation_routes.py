"""Relation search end to end: HTTP contract, worker, real gateway, storage and token ledger.

The upstream chat-completions HTTP call and the runtime dispatch are the replaced boundaries;
the gateway itself runs for real, so authorization, attribution, usage events and the token
ledger are produced by production code. `run_relation_extraction` is what each runtime runs.
"""

from __future__ import annotations

import json
import uuid
from collections.abc import Callable
from concurrent.futures import ThreadPoolExecutor
from threading import Barrier
from typing import Any

import httpx
import pytest
from fastapi.testclient import TestClient
from sqlalchemy import text
from sqlmodel import Session, select

from app.auth.local_mode import ensure_local_user
from app.billing.token_service import TokenService
from app.core.config import settings
from app.core.db import engine
from app.core.db_models import UsageEvent
from app.document_parsing.task_service import TaskStatus, TaskType, task_manager
from app.gateway import endpoints as gateway_endpoints
from app.gateway import protocols
from app.gateway.billing import CallAttribution
from app.gateway.capabilities import Capability
from app.knowledge_map import relation_job, relation_routes, relation_search, relation_tasks
from app.knowledge_map.relation_job import run_relation_extraction
from app.learning.relation_routes import get_relation_service
from app.main import app
from tests.cheatsheet.conftest import Learner, Teacher, set_balance

pytestmark = pytest.mark.usefixtures("configured_platform_provider")

SEARCHES = "/api/knowledge-map/relation-searches"
SUGGESTIONS = "/api/knowledge-map/relation-suggestions"
DECISIONS = "/api/knowledge/relations/decisions"
TASK_STATUS = "/api/file_parser/task"

CACHE_QUOTE = "A TLB is a cache for translations."
PART_QUOTE = "A page table contains page entries."
ALIKE_QUOTE = "The TLB and the cache behave alike."
NOTE = f"# Memory\n\n{CACHE_QUOTE}\n\n{PART_QUOTE}\n\n{ALIKE_QUOTE}\n"
SECOND_QUOTE = "Paging needs a page table."
SECOND_NOTE = f"# Paging\n\n{SECOND_QUOTE}\n"


def relation(kind: str, start: str, end: str, quote: str, confidence: int = 80) -> dict[str, Any]:
    """A proposal named by terms; the upstream double translates them into prompt labels."""
    return {"kind": kind, "from": start, "to": end, "quote": quote, "confidence": confidence}


class FakeUpstream:
    """Stands in for the chat-completions endpoint behind the real model gateway."""

    def __init__(self) -> None:
        # One entry per call, the last one repeating: a proposal list, raw text, a response or an exception.
        self.replies: list[Any] = [[]]
        self.opened: list[tuple[str, str, str]] = []
        self.attributions: list[CallAttribution] = []
        self.calls: list[dict[str, Any]] = []
        self.timeouts: list[float] = []
        self.finish_reasons: list[str] = []
        self.total_tokens = 20_000
        self.during_call: Callable[[], None] | None = None

    def __call__(self, request: httpx.Request) -> httpx.Response:
        payload = json.loads(request.content)
        self.calls.append(payload)
        reply = self.replies[min(len(self.calls), len(self.replies)) - 1]
        if self.during_call:
            self.during_call()
        if isinstance(reply, Exception):
            raise reply
        if isinstance(reply, httpx.Response):
            return httpx.Response(reply.status_code, content=reply.content, request=request)
        if isinstance(reply, list):
            reply = self._labelled(reply, payload["messages"][1]["content"])
        finish = self.finish_reasons.pop(0) if self.finish_reasons else "stop"
        return httpx.Response(
            200,
            json={
                "id": "chatcmpl-relation",
                "choices": [{"message": {"role": "assistant", "content": reply}, "finish_reason": finish}],
                "usage": self.usage(),
            },
            request=request,
        )

    def usage(self) -> dict[str, int]:
        completion = min(100, self.total_tokens)
        return {
            "prompt_tokens": self.total_tokens - completion,
            "completion_tokens": completion,
            "total_tokens": self.total_tokens,
        }

    @staticmethod
    def _labelled(proposals: list[dict[str, Any]], user_message: str) -> str:
        data = json.loads(user_message.split("\n", 1)[1])
        points = {item["term"]: item["id"] for item in data["points"]}
        labelled = []
        for proposal in proposals:
            note = next((n["id"] for n in data["notes"] if proposal["quote"] in n["text"]), "N1")
            labelled.append(
                {
                    **proposal,
                    "from": points.get(proposal["from"], proposal["from"]),
                    "to": points.get(proposal["to"], proposal["to"]),
                    "note": note,
                }
            )
        return json.dumps({"relations": labelled})


@pytest.fixture
def gateway(monkeypatch) -> FakeUpstream:
    upstream = FakeUpstream()

    def new_client(timeout: float = protocols.REQUEST_TIMEOUT_SECONDS) -> httpx.Client:
        upstream.timeouts.append(timeout)
        return httpx.Client(
            transport=httpx.MockTransport(upstream), timeout=timeout, follow_redirects=False
        )

    monkeypatch.setattr(protocols, "new_client", new_client)
    monkeypatch.setattr(
        gateway_endpoints, "validate_provider_base_url", lambda base_url: base_url
    )
    real_get_chat_service = relation_job.get_chat_service

    def attributed(
        clerk_user_id: str,
        provider: str | None,
        model: str | None,
        capability: Capability = Capability.CHAT,
        *,
        attribution: CallAttribution,
    ) -> Any:
        assert attribution.purpose == relation_job.PURPOSE
        assert attribution.plugin == ""
        assert isinstance(attribution.task_id, str) and attribution.task_id
        upstream.opened.append((clerk_user_id, provider or "", model or ""))
        upstream.attributions.append(attribution)
        return real_get_chat_service(
            clerk_user_id, provider, model, capability, attribution=attribution
        )

    monkeypatch.setattr(relation_job, "get_chat_service", attributed)
    original_record = TokenService.record_usage

    def checked_record(self: TokenService, record: Any, **kwargs: Any) -> Any:
        assert record.purpose == relation_job.PURPOSE
        assert isinstance(record.task_id, str) and record.task_id
        if record.status == "success" and not settings.is_local_mode:
            assert record.amount > 0, f"relation call recorded no charge: {record}"
        return original_record(self, record, **kwargs)

    monkeypatch.setattr(TokenService, "record_usage", checked_record)
    return upstream


def assert_gateway_billing(
    clerk_user_id: str,
    before_balance: float,
    *,
    usage_count: int,
    ledger_count: int,
    statuses: list[str],
) -> tuple[list[UsageEvent], list[tuple[str, str, float]]]:
    """Each real call has a usage event; a charge has one ledger row keyed by its call id."""
    events = usage_events(clerk_user_id)[-usage_count:] if usage_count else []
    rows = ledger_rows(clerk_user_id)[-ledger_count:] if ledger_count else []
    assert [event.status for event in events] == statuses
    assert all(event.purpose == relation_job.PURPOSE and event.task_id for event in events)
    charged_events = [event for event in events if float(event.amount) > 0]
    assert len(charged_events) == ledger_count
    assert [row[1] for row in rows] == [f"gateway:{event.call_id}" for event in charged_events]
    assert all(row[0] == relation_job.PURPOSE for row in rows)
    for row, event in zip(rows, charged_events, strict=True):
        assert row[2] == pytest.approx(-float(event.amount))
    charged = sum(float(event.amount) for event in events)
    assert before_balance - balance(clerk_user_id) == pytest.approx(charged)
    return events, rows


@pytest.fixture(autouse=True)
def dispatched(monkeypatch) -> list[str]:
    sent: list[str] = []
    monkeypatch.setattr(relation_tasks, "dispatch_relation_extraction", lambda *, task_id: sent.append(task_id))
    return sent


@pytest.fixture
def points(learner, teacher) -> dict[str, str]:
    learner.put_note("memory", NOTE)
    return {term: teacher.point(term) for term in ("TLB", "cache", "page table", "page entries")}


def search(client: TestClient, scope_type: str = "note", scope_id: str = "memory"):
    return client.post(SEARCHES, json={"scope_type": scope_type, "scope_id": scope_id})


def run_search(client: TestClient, scope_type: str = "note", scope_id: str = "memory") -> dict[str, Any]:
    """Queue a search, run its worker and return the task as the client polls it."""
    response = search(client, scope_type, scope_id)
    assert response.status_code == 202, response.text
    run_relation_extraction(response.json()["task_id"])
    return client.get(f"{TASK_STATUS}/{response.json()['task_id']}").json()


def suggestions(client: TestClient, scope_type: str = "note", scope_id: str = "memory") -> dict[str, Any]:
    response = client.get(SUGGESTIONS, params={"scope_type": scope_type, "scope_id": scope_id})
    assert response.status_code == 200, response.text
    return response.json()


def pending(client: TestClient, **scope: str) -> list[tuple[str, str, str]]:
    return [
        (item["kind"], item["from"]["term"], item["to"]["term"]) for item in suggestions(client, **scope)["suggestions"]
    ]


def decision(suggestion: dict[str, Any]) -> dict[str, Any]:
    """A listed suggestion as the client names it in a decision."""
    return {
        "kind": suggestion["kind"],
        "from_id": suggestion["from"]["id"],
        "to_id": suggestion["to"]["id"],
        "version": suggestion["version"],
    }


def usage_events(clerk_user_id: str) -> list[UsageEvent]:
    with Session(engine) as session:
        return list(
            session.exec(
                select(UsageEvent)
                .where(UsageEvent.clerk_user_id == clerk_user_id)
                .order_by(UsageEvent.created_at, UsageEvent.call_id)
            ).all()
        )


def ledger_rows(clerk_user_id: str) -> list[tuple[str, str, float]]:
    with Session(engine) as session:
        rows = session.execute(
            text(
                "SELECT transaction_type, idempotency_key, amount FROM token_transactions "
                "WHERE clerk_user_id = :user ORDER BY id"
            ),
            {"user": clerk_user_id},
        ).all()
        return [(row[0], row[1], float(row[2])) for row in rows]


def balance(clerk_user_id: str) -> float:
    with Session(engine) as session:
        row = session.execute(
            text("SELECT token_balance FROM auth_users WHERE clerk_user_id = :user"),
            {"user": clerk_user_id},
        ).one()
        return float(row[0])


THREE_KINDS = [
    relation("prerequisite", "cache", "TLB", CACHE_QUOTE, 90),
    relation("contains", "page table", "page entries", PART_QUOTE, 70),
    relation("similar", "TLB", "cache", ALIKE_QUOTE, 50),
]


def test_endpoints_require_authentication(learner):
    anonymous = TestClient(app)

    assert search(anonymous).status_code == 401
    assert anonymous.get(SUGGESTIONS, params={"scope_type": "note", "scope_id": "x"}).status_code == 401


def test_a_note_search_stores_billed_suggestions_the_client_can_read(learner, points, gateway, dispatched):
    client = learner.client()
    gateway.replies = [[*THREE_KINDS, relation("similar", "P99", "cache", ALIKE_QUOTE)]]
    before = balance(learner.clerk_user_id)

    response = search(client)

    assert response.status_code == 202, response.text
    body = response.json()
    assert (body["status"], body["existing"]) == ("pending", False)
    assert dispatched == [body["task_id"]] and gateway.calls == []
    assert suggestions(client)["running_task_id"] == body["task_id"]

    run_relation_extraction(body["task_id"])

    status = client.get(f"{TASK_STATUS}/{body['task_id']}").json()
    assert (status["status"], status["progress"], status["current_step"]) == ("completed", 100, "completed")
    expected = {
        "scope_type": "note",
        "scope_id": "memory",
        "suggested": 3,
        "dropped": 1,
        "already_decided": 0,
        "point_count": 4,
        "note_count": 1,
        "sources_truncated": False,
        "total_tokens": 20_000,
    }
    assert {key: status["result"][key] for key in expected} == expected
    listed = suggestions(client)
    assert listed["running_task_id"] is None
    first, second, third = listed["suggestions"]
    assert first.pop("version")
    assert first == {
        "kind": "prerequisite",
        "from": {"id": points["cache"], "term": "cache"},
        "to": {"id": points["TLB"], "term": "TLB"},
        "confidence": 90,
        "quote": CACHE_QUOTE,
        "note": {"task_id": "memory", "title": "Memory"},
        "blocked_reason": None,
    }
    assert (second["kind"], second["confidence"], third["kind"]) == ("contains", 70, "similar")
    assert third["from"]["id"] < third["to"]["id"]
    events, rows = assert_gateway_billing(
        learner.clerk_user_id, before, usage_count=1, ledger_count=1, statuses=["success"]
    )
    assert events[0].task_id == body["task_id"]
    assert events[0].endpoint == "builtin"
    assert float(events[0].amount) > 0
    assert rows[0][1] == f"gateway:{events[0].call_id}"
    assert gateway.attributions[0].task_id == body["task_id"]
    assert status["result"]["paid_reply"] is None


def test_the_call_goes_through_the_gateway_with_the_note_generation_default(learner, points, gateway):
    client = learner.client()
    saved = client.put(
        "/api/settings/model-defaults/note_generation", json={"endpoint_id": "builtin", "model": "claude-opus-5-5"}
    )
    assert saved.status_code == 200, saved.text

    status = run_search(client)

    assert status["status"] == "completed", status
    assert gateway.opened == [(learner.clerk_user_id, "builtin", "claude-opus-5-5")]
    call = gateway.calls[0]
    assert call["model"] == "claude-opus-5-5"
    assert gateway.timeouts == [relation_job.MODEL_TIMEOUT_SECONDS]
    assert call["max_tokens"] == relation_job.MAX_OUTPUT_TOKENS
    assert call["response_format"]["type"] == "json_schema"
    assert gateway.attributions[0].task_id == status["task_id"]
    task = task_manager.get_task(status["task_id"])
    assert task is not None and task.type is TaskType.RELATION_EXTRACTION and task.short_id is None


def test_a_course_search_reads_every_note_of_the_course(learner, points, gateway):
    learner.put_note("paging", SECOND_NOTE)
    course_id = learner.course_with_notes("Operating systems", "memory", "paging")
    client = learner.client()
    gateway.replies = [[THREE_KINDS[0], relation("contains", "page table", "page entries", SECOND_QUOTE, 60)]]

    status = run_search(client, "course", course_id)

    assert status["status"] == "completed", status
    assert (status["result"]["note_count"], status["result"]["suggested"]) == (2, 2)
    listed = suggestions(client, "course", course_id)["suggestions"]
    assert [(item["note"]["task_id"], item["note"]["title"]) for item in listed] == [
        ("memory", "Memory"),
        ("paging", "Paging"),
    ]
    # The same suggestions show on the note they are quoted from, and only there.
    assert [item["quote"] for item in suggestions(client, "note", "paging")["suggestions"]] == [SECOND_QUOTE]


def test_accepting_a_suggestion_a_newer_search_replaced_is_stale(learner, points, gateway):
    client = learner.client()
    gateway.replies = [[THREE_KINDS[0]], [relation("prerequisite", "cache", "TLB", ALIKE_QUOTE, 10)]]
    run_search(client)
    seen = suggestions(client)["suggestions"][0]
    run_search(client)

    answer = client.post(DECISIONS, json={"accept": [decision(seen)], "reject": []}).json()

    assert (answer["accepted"], len(answer["stale"])) == ([], 1)
    assert client.get(f"/api/knowledge/points/{points['cache']}/relations").json()["relations"] == []
    now = suggestions(client)["suggestions"][0]
    assert (now["quote"], now["confidence"]) == (ALIKE_QUOTE, 10)
    assert client.post(DECISIONS, json={"accept": [decision(now)], "reject": []}).json()["stale"] == []


def test_a_note_the_prompt_cut_short_keeps_its_suggestions(learner, points, gateway, monkeypatch):
    learner.put_note("paging", f"# Paging\n\n{'A page table has page entries. ' * 20}\n\n{SECOND_QUOTE}\n")
    course_id = learner.course_with_notes("Operating systems", "memory", "paging")
    client = learner.client()
    gateway.replies = [
        [relation("contains", "page table", "page entries", SECOND_QUOTE, 60)],
        [THREE_KINDS[0]],
    ]
    run_search(client, "note", "paging")
    monkeypatch.setattr(relation_search, "MAX_NOTE_CHARS", 200)

    status = run_search(client, "course", course_id)

    assert (status["status"], status["result"]["sources_truncated"]) == ("completed", True)
    assert SECOND_QUOTE not in gateway.calls[1]["messages"][1]["content"]
    assert pending(client, scope_id="paging") == [("contains", "page table", "page entries")]
    assert pending(client) == [("prerequisite", "cache", "TLB")]


def test_a_note_that_cannot_be_read_ends_the_search_and_changes_nothing(learner, points, gateway, unreadable):
    learner.put_note("paging", f"{SECOND_NOTE}\nIt lists page entries.\n")
    course_id = learner.course_with_notes("Operating systems", "memory", "paging")
    client = learner.client()
    gateway.replies = [[relation("contains", "page table", "page entries", SECOND_QUOTE, 60)], []]
    run_search(client, "note", "paging")
    before = balance(learner.clerk_user_id)
    before_events, before_ledger = len(usage_events(learner.clerk_user_id)), len(ledger_rows(learner.clerk_user_id))
    task_id = search(client, "course", course_id).json()["task_id"]
    with unreadable("GetObject", "/paging/"):
        run_relation_extraction(task_id)

    status = client.get(f"{TASK_STATUS}/{task_id}").json()
    assert (status["status"], status["error_message"]) == ("failed", relation_job.NOTES_UNREADABLE)
    assert len(gateway.calls) == 1
    assert balance(learner.clerk_user_id) == before
    assert (len(usage_events(learner.clerk_user_id)), len(ledger_rows(learner.clerk_user_id))) == (
        before_events,
        before_ledger,
    )
    assert len(get_relation_service().suggestions(learner.clerk_user_id, ["paging"])) == 1


def test_an_unreadable_note_answers_503_and_a_missing_one_404(learner, points, gateway, unreadable, dispatched):
    client = learner.client()
    with unreadable("GetObject", "/memory/"):
        assert search(client).status_code == 503
        assert client.get(SUGGESTIONS, params={"scope_type": "note", "scope_id": "memory"}).status_code == 503
    assert search(client, "note", "missing").status_code == 404
    assert dispatched == []


def test_a_deleted_relation_can_be_undone_through_the_trash(learner, points, gateway):
    client = learner.client()
    gateway.replies = [[THREE_KINDS[0]]]
    run_search(client)
    client.post(DECISIONS, json={"accept": [decision(suggestions(client)["suggestions"][0])], "reject": []})
    path = f"/api/knowledge/points/{points['TLB']}/relations"
    before = client.get(path).json()
    assert before["relations"][0]["quote"] == CACHE_QUOTE

    deleted = client.delete(f"/api/knowledge/relations/prerequisite/{points['cache']}/{points['TLB']}").json()
    assert client.get(path).json()["relations"] == []
    restored = client.post(f"/api/html_notes/trash/knowledge_relation/{deleted['trash_id']}/restore")

    assert restored.status_code == 200, restored.text
    assert client.get(path).json() == before


def test_an_empty_answer_is_charged_and_clears_the_pending_suggestions(learner, points, gateway):
    client = learner.client()
    gateway.replies = [THREE_KINDS, []]
    run_search(client)
    before = balance(learner.clerk_user_id)
    before_events, before_ledger = len(usage_events(learner.clerk_user_id)), len(ledger_rows(learner.clerk_user_id))

    status = run_search(client)

    assert (status["status"], status["result"]["suggested"]) == ("completed", 0)
    assert pending(client) == []
    events = usage_events(learner.clerk_user_id)[before_events:]
    rows = ledger_rows(learner.clerk_user_id)[before_ledger:]
    assert [event.status for event in events] == ["success"]
    assert len(rows) == 1 and rows[0][1] == f"gateway:{events[0].call_id}"
    assert before - balance(learner.clerk_user_id) == pytest.approx(float(events[0].amount))


def test_a_rejected_suggestion_stays_rejected_on_the_next_search(learner, points, gateway):
    client = learner.client()
    gateway.replies = [THREE_KINDS]
    run_search(client)
    rejected = decision(suggestions(client)["suggestions"][0])
    decided = client.post(DECISIONS, json={"accept": [], "reject": [rejected]})
    assert decided.status_code == 200, decided.text

    status = run_search(client)

    assert (status["result"]["suggested"], status["result"]["already_decided"]) == (2, 1)
    assert [kind for kind, _, _ in pending(client)] == ["contains", "similar"]


FAILURES = [
    pytest.param(
        httpx.ReadTimeout("timed out"),
        "did not answer in time",
        1,
        "interrupted",
        1,
        1,
        id="timeout",
    ),
    pytest.param("Here are the relations.", "not valid JSON", 2, "success", 2, 2, id="not json"),
]


@pytest.mark.parametrize(("reply", "reason", "calls", "status", "event_count", "ledger_count"), FAILURES)
def test_a_failed_search_keeps_its_old_suggestions_and_each_call_is_metered(
    learner, points, gateway, reply, reason, calls, status, event_count, ledger_count
):
    client = learner.client()
    gateway.replies = [[THREE_KINDS[0]]]
    run_search(client)
    before = balance(learner.clerk_user_id)
    before_events, before_ledger = len(usage_events(learner.clerk_user_id)), len(ledger_rows(learner.clerk_user_id))
    gateway.replies, gateway.calls = [reply], []

    outcome = run_search(client)

    assert outcome["status"] == "failed"
    assert reason in outcome["error_message"]
    # A reply that is unusable as a whole is asked for once more; a failed call is not.
    assert len(gateway.calls) == calls
    assert pending(client) == [("prerequisite", "cache", "TLB")]
    events = usage_events(learner.clerk_user_id)[before_events:]
    rows = ledger_rows(learner.clerk_user_id)[before_ledger:]
    assert [event.status for event in events] == [status] * event_count
    assert len(rows) == ledger_count
    charged = sum(float(event.amount) for event in events)
    assert all(float(event.amount) > 0 for event in events)
    if status == "interrupted":
        assert events[0].estimated is True
    assert before - balance(learner.clerk_user_id) == pytest.approx(charged)


def test_a_corrected_second_reply_is_stored_and_both_calls_are_billed(learner, points, gateway):
    client = learner.client()
    gateway.replies = ["not json", [THREE_KINDS[0]]]
    before = balance(learner.clerk_user_id)

    status = run_search(client)

    assert status["status"] == "completed", status
    assert (status["result"]["suggested"], status["result"]["total_tokens"]) == (1, 40_000)
    assert "rejected" in gateway.calls[1]["messages"][-1]["content"]
    events, rows = assert_gateway_billing(
        learner.clerk_user_id, before, usage_count=2, ledger_count=2, statuses=["success", "success"]
    )
    assert len({event.call_id for event in events}) == 2
    assert [row[1] for row in rows] == [f"gateway:{event.call_id}" for event in events]


def test_a_task_cancelled_while_the_model_runs_writes_nothing_but_still_pays(learner, points, gateway):
    client = learner.client()
    task_id = search(client).json()["task_id"]
    gateway.replies = [THREE_KINDS]
    gateway.during_call = lambda: task_manager.update_task_status(task_id, TaskStatus.CANCELLED)
    before = balance(learner.clerk_user_id)

    run_relation_extraction(task_id)

    task = task_manager.get_task(task_id)
    assert task is not None and task.status is TaskStatus.CANCELLED
    assert pending(client) == []
    events, rows = assert_gateway_billing(
        learner.clerk_user_id, before, usage_count=1, ledger_count=1, statuses=["success"]
    )
    assert events[0].task_id == task_id
    assert rows[0][1] == f"gateway:{events[0].call_id}"


def test_fewer_than_two_points_completes_without_a_model_call(learner, teacher, gateway):
    learner.put_note("memory", NOTE)
    teacher.point("TLB")
    before = balance(learner.clerk_user_id)

    status = run_search(learner.client())

    assert status["status"] == "completed", status
    assert (status["result"]["point_count"], status["result"]["suggested"], status["result"]["total_tokens"]) == (1, 0, 0)
    assert gateway.opened == []
    assert usage_events(learner.clerk_user_id) == []
    assert ledger_rows(learner.clerk_user_id) == []
    assert balance(learner.clerk_user_id) == before


def age_search(task_id: str, hours: int = 1) -> None:
    with Session(engine) as session:
        session.execute(
            text(
                "UPDATE task_jobs SET created_at = created_at - :hours * INTERVAL '1 hour', "
                "updated_at = updated_at - :hours * INTERVAL '1 hour' WHERE id = :id"
            ),
            {"id": task_id, "hours": hours},
        )
        session.commit()


def test_polling_a_search_queued_beyond_the_recovery_window_times_it_out(learner, points):
    client = learner.client()
    task_id = search(client).json()["task_id"]
    age_search(task_id, hours=25)

    assert client.get(f"{TASK_STATUS}/{task_id}").json()["status"] == "timed_out"


def test_cancelling_a_queued_search_skips_the_model_and_allows_a_new_search(learner, points, gateway, dispatched):
    client = learner.client()
    task_id = search(client).json()["task_id"]
    assert client.post(f"{TASK_STATUS}/{task_id}/cancel").status_code == 200
    assert client.get(f"{TASK_STATUS}/{task_id}").json()["status"] == "cancelled"

    run_relation_extraction(task_id)

    assert gateway.calls == []
    assert usage_events(learner.clerk_user_id) == []
    assert ledger_rows(learner.clerk_user_id) == []
    assert suggestions(client)["running_task_id"] is None
    retry = search(client).json()
    assert retry["task_id"] != task_id and retry["existing"] is False
    assert dispatched == [task_id, retry["task_id"]]


def lose_worker(task_id: str) -> None:
    assert task_manager.update_task_status(task_id, TaskStatus.PROCESSING)
    age_search(task_id)


def test_a_client_following_a_search_whose_worker_is_gone_learns_that(learner, points):
    client = learner.client()
    task_id = search(client).json()["task_id"]
    lose_worker(task_id)

    status = client.get(f"{TASK_STATUS}/{task_id}").json()

    assert status["status"] == "timed_out"
    assert status["error_message"] == relation_tasks.LOST_MESSAGE
    assert suggestions(client)["running_task_id"] is None


def test_two_requests_at_once_start_one_search(learner, points, dispatched, monkeypatch):
    # Both have looked for a running search and found none before either creates one.
    both_looked = Barrier(2)
    resolve = relation_routes.require_model_default

    def wait_for_the_other(*args: Any, **kwargs: Any) -> Any:
        both_looked.wait(10)
        return resolve(*args, **kwargs)

    monkeypatch.setattr(relation_routes, "require_model_default", wait_for_the_other)
    clients = [learner.client(), learner.client()]
    with ThreadPoolExecutor(2) as pool:
        answers = [response.json() for response in pool.map(search, clients)]

    assert len(dispatched) == 1
    assert [answer["task_id"] for answer in answers] == dispatched * 2
    assert sorted(answer["existing"] for answer in answers) == [False, True]


def test_missing_model_answers_422_without_creating_a_task(
    learner, dispatched, self_hosted_edition, monkeypatch
):
    from app.auth.dependencies import get_current_user

    monkeypatch.setitem(app.dependency_overrides, get_current_user, lambda: learner.current_user)
    learner.put_note("memory", NOTE)

    response = search(learner.client())

    assert response.status_code == 422, response.text
    assert response.json()["detail"]["code"] == "model_not_configured"
    assert dispatched == []
    assert task_manager.get_active_tasks(learner.clerk_user_id) == {}


def test_negative_balance_answers_402_before_a_task_exists(learner, points, dispatched):
    set_balance(learner.clerk_user_id, -5)

    response = search(learner.client())

    assert response.status_code == 402
    assert response.json()["detail"]["type"] == "insufficient_balance"
    assert dispatched == [] and task_manager.get_active_tasks(learner.clerk_user_id) == {}


def test_another_users_note_and_course_answer_404(learner, other_learner, dispatched):
    other_learner.put_note("theirs", NOTE)
    their_course = other_learner.course_with_notes("Theirs", "theirs")
    client = learner.client()

    scopes = [("note", "theirs"), ("note", "missing"), ("note", "../theirs")]
    scopes += [("course", their_course), ("course", str(uuid.uuid4())), ("course", "not-a-uuid")]
    for scope_type, scope_id in scopes:
        assert search(client, scope_type, scope_id).status_code == 404, (scope_type, scope_id)
        listed = client.get(SUGGESTIONS, params={"scope_type": scope_type, "scope_id": scope_id})
        assert listed.status_code == 404, (scope_type, scope_id)
    assert dispatched == []


def test_requests_are_validated(learner):
    client = learner.client()

    assert search(client, "folder", "x").status_code == 422
    assert search(client, "note", "").status_code == 422
    assert client.get(SUGGESTIONS, params={"scope_type": "note"}).status_code == 422


def test_a_dispatch_failure_answers_500_and_fails_the_task(learner, points, monkeypatch):
    def unreachable(*, task_id: str) -> None:
        raise RuntimeError("REDIS_URL is not configured")

    monkeypatch.setattr(relation_tasks, "dispatch_relation_extraction", unreachable)
    client = learner.client()

    response = search(client)

    assert response.status_code == 500
    failed = next(iter(task_manager.get_active_tasks(learner.clerk_user_id).values()))
    assert failed.status is TaskStatus.FAILED and "REDIS_URL" in (failed.error_message or "")
    assert suggestions(client)["running_task_id"] is None


def test_the_worker_runs_a_finished_task_once_and_refuses_other_types(learner, points, gateway):
    status = run_search(learner.client())

    run_relation_extraction(status["task_id"])

    assert len(gateway.calls) == 1
    assert len(usage_events(learner.clerk_user_id)) == 1
    assert len(ledger_rows(learner.clerk_user_id)) == 1
    other = task_manager.create_task(
        task_type=TaskType.NOTE_ENRICHMENT, model="m", original_filename="x", clerk_user_id=learner.clerk_user_id
    )
    with pytest.raises(RuntimeError, match="not a relation search task"):
        run_relation_extraction(other.id)


def test_self_hosted_edition_records_zero_amount_usage_without_a_ledger(monkeypatch, gateway, knowledge, store_endpoint):
    monkeypatch.setattr(settings, "APP_MODE", "local")
    ensure_local_user()
    user = settings.LOCAL_USER_CLERK_ID
    store_endpoint(user, "local", is_active=True, model_ids=["gpt-4o-mini"], base_url="https://platform.example/v1")
    local = Learner(settings.LOCAL_USER_USERNAME, user)
    local.put_note("memory", NOTE)
    teacher = Teacher(knowledge, user)
    for term in ("TLB", "cache", "page table", "page entries"):
        teacher.point(term)
    client = TestClient(app)
    gateway.replies = [THREE_KINDS]
    before = balance(user)

    status = run_search(client)

    assert status["status"] == "completed", status
    assert status["result"]["suggested"] == 3
    events = usage_events(user)
    assert len(events) == 1
    assert (events[0].purpose, events[0].task_id, events[0].status) == (
        relation_job.PURPOSE,
        status["task_id"],
        "success",
    )
    assert float(events[0].amount) == 0
    assert ledger_rows(user) == []
    assert balance(user) == before
