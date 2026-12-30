"""The term extraction job through the real gateway, suggestions store and task rows.

The OpenAI-compatible upstream and Wikipedia are replaced at the HTTP layer; the gateway still
authorizes, attributes, records usage and bills every call.
"""

from __future__ import annotations

import json
import logging
import re
import time
import types
from collections.abc import Callable
from typing import Any

import httpx
import pytest
from sqlalchemy import delete
from sqlalchemy.exc import OperationalError
from sqlmodel import Session, select

from app.core.db import engine
from app.core.db_models import TermLookupRow, UsageEvent
from app.document_parsing.task_service import TaskStatus, task_manager
from app.gateway import endpoints as gateway_endpoints
from app.gateway import protocols
from app.learning import encyclopedia, knowledge_backend, suggestion_job, suggestion_tasks
from app.learning.service import KnowledgeService
from app.learning.source_match import normalize_key
from app.learning.suggestion_job import run_term_extraction
from app.learning.suggestion_store import SuggestionStore
from app.learning.suggestions import DefinitionSource, SuggestionState
from app.notes import note_store
from app.persistence import outage
from tests.cheatsheet.conftest import set_balance

pytestmark = pytest.mark.usefixtures("configured_platform_provider")

FILLER = "This passage explains the idea with enough detail for an index. " * 2


def note(*paragraphs: str) -> str:
    return "# Notes\n\n" + "\n\n".join(f"{text} {FILLER}" for text in paragraphs)


def point(
    term: str, en: str | None = None, zh: str = "", short: str = "", definition: str = "A standard concept."
) -> dict:
    return {
        "term": term,
        "en": term if en is None else en,
        "zh": zh,
        "short": short,
        "kind": "concept",
        "definition": definition,
    }


def extraction_reply(*points: dict, abbreviations: dict[str, bool] | None = None) -> str:
    return json.dumps({"points": list(points), "abbreviations": abbreviations or {}})


def wiki_page(title: str, extract: str | None = None) -> dict[str, Any]:
    return {
        "title": title,
        "fullurl": f"https://en.wikipedia.org/wiki/{title.replace(' ', '_')}",
        "extract": extract or f"{title} is a standard concept.",
        "pageprops": {},
    }


def passage_in(payload: dict[str, Any]) -> str:
    text = payload["messages"][1]["content"]
    match = re.search(r"<passage>\n(.*?)\n</passage>", text, re.S)
    assert match, text
    return match.group(1)


def abbreviations_in(payload: dict[str, Any]) -> dict[str, Any]:
    text = payload["messages"][1]["content"]
    match = re.search(r"<abbreviations>\n(.*?)\n</abbreviations>", text, re.S)
    assert match, text
    return json.loads(match.group(1))


def check_items(payload: dict[str, Any]) -> list[dict[str, Any]]:
    text = payload["messages"][1]["content"]
    body = text.split("<items>\n", 1)[1].rsplit("\n</items>", 1)[0]
    return json.loads(body)


def check_all(payload: dict[str, Any]) -> dict[str, Any]:
    return {"same": [item["id"] for item in check_items(payload)]}


class GatewayUpstream:
    """Chat-completions upstream; each reply is a string, JSON object, exception, response or callable."""

    def __init__(self) -> None:
        self.responses: list[Any] = []
        self.calls: list[dict[str, Any]] = []
        self.total_tokens = 20_000
        self.during_call: Callable[[], None] | None = None

    def __call__(self, request: httpx.Request) -> httpx.Response:
        payload = json.loads(request.content)
        self.calls.append(payload)
        if self.during_call:
            self.during_call()
        assert self.responses, "Unexpected model call"
        reply = self.responses[min(len(self.calls), len(self.responses)) - 1]
        if callable(reply) and not isinstance(reply, type):
            reply = reply(payload)
        if isinstance(reply, Exception):
            raise reply
        if isinstance(reply, httpx.Response):
            return httpx.Response(reply.status_code, content=reply.content, request=request)
        content = json.dumps(reply) if isinstance(reply, (dict, list)) else reply
        return httpx.Response(
            200,
            json={
                "id": "chatcmpl-term",
                "choices": [{"message": {"role": "assistant", "content": content}, "finish_reason": "stop"}],
                "usage": {
                    "prompt_tokens": self.total_tokens - 100,
                    "completion_tokens": 100,
                    "total_tokens": self.total_tokens,
                },
            },
            request=request,
        )


class Wiki:
    """Wikipedia upstream behind the encyclopedia lookup HTTP client."""

    def __init__(self) -> None:
        self.pages: dict[str, dict[str, Any]] = {}
        self.requests: list[httpx.Request] = []
        self.error: Exception | None = None
        self.during_request: Callable[[], None] | None = None

    def __call__(self, request: httpx.Request) -> httpx.Response:
        self.requests.append(request)
        if self.during_request:
            self.during_request()
        if self.error is not None:
            raise self.error
        titles = request.url.params.get("titles", "").split("|")
        pages = []
        for title in titles:
            if title in self.pages:
                pages.append(self.pages[title])
            else:
                pages.append({"title": title, "missing": True})
        return httpx.Response(200, json={"query": {"pages": pages}}, request=request)


@pytest.fixture
def gateway(monkeypatch) -> GatewayUpstream:
    upstream = GatewayUpstream()
    real_client = httpx.Client

    def new_client(timeout: float = protocols.REQUEST_TIMEOUT_SECONDS) -> httpx.Client:
        return real_client(transport=httpx.MockTransport(upstream), timeout=timeout, follow_redirects=False)

    monkeypatch.setattr(protocols, "new_client", new_client)
    monkeypatch.setattr(gateway_endpoints, "validate_provider_base_url", lambda base_url: base_url)
    return upstream


@pytest.fixture
def wiki(monkeypatch) -> Wiki:
    upstream = Wiki()
    real_client = httpx.Client

    def make_client(*args: Any, **kwargs: Any) -> httpx.Client:
        timeout = kwargs.get("timeout", 20.0)
        return real_client(transport=httpx.MockTransport(upstream), timeout=timeout, follow_redirects=False)

    shim = types.SimpleNamespace(
        Client=make_client,
        TimeoutException=httpx.TimeoutException,
        HTTPError=httpx.HTTPError,
    )
    monkeypatch.setattr(encyclopedia, "httpx", shim)
    return upstream


@pytest.fixture
def dispatched(monkeypatch) -> list[str]:
    sent: list[str] = []
    monkeypatch.setattr(suggestion_tasks, "dispatch_term_extraction", lambda *, task_id: sent.append(task_id))
    return sent


@pytest.fixture(autouse=True)
def clear_lookup_cache():
    with Session(engine) as session:
        session.execute(delete(TermLookupRow))
        session.commit()


def start(learner, note_id: str, *, changed: bool = True) -> str:
    status = suggestion_tasks.request_scan(learner.current_user, note_id, changed=changed)
    assert status.state == "running" and status.job_id
    return status.job_id


def _wait_for(predicate, timeout: float = 5.0) -> bool:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if predicate():
            return True
        time.sleep(0.01)
    return predicate()


def _drained() -> bool:
    with outage._lock:
        return not outage._queue and (outage._worker is None or not outage._worker.is_alive())


def _outage_error() -> OperationalError:
    return OperationalError("WRITE", {}, Exception("connection lost"))


def suggestions(learner, state: SuggestionState | None = None):
    return knowledge_backend.get_suggestion_store().list_suggestions(learner.clerk_user_id, state=state)


def test_a_generated_note_creates_a_waiting_suggestion_and_names_a_wikipedia_entry(
    learner, gateway, wiki, dispatched
):
    markdown = note("Gradient descent minimizes a loss function.")
    gateway.responses = [
        extraction_reply(
            point("gradient descent", "Gradient descent", "梯度下降", "GD", "Minimizes a loss."),
        ),
        check_all,
    ]
    wiki.pages["Gradient descent"] = wiki_page(
        "Gradient descent", "Gradient descent is an optimization method."
    )

    saved = note_store.save_note(
        learner.username, "memory", markdown, source="generate", file_name="note.md"
    )
    assert saved.version >= 1 and dispatched
    task_id = dispatched[0]
    observed: list[tuple[int, str | None, int]] = []

    def during_lookup() -> None:
        running = task_manager.get_task(task_id)
        observed.append(
            (len(suggestions(learner, SuggestionState.SUGGESTED)), running.current_step, len(gateway.calls))
        )

    wiki.during_request = during_lookup
    run_term_extraction(task_id)

    assert observed == [(1, "linking", 1)]

    task = task_manager.get_task(task_id)
    assert task is not None and task.status is TaskStatus.COMPLETED
    assert {key: task.result[key] for key in ("suggested", "linked", "dropped")} == {
        "suggested": 1, "linked": 1, "dropped": 0,
    }
    with Session(engine) as session:
        usage = session.exec(select(UsageEvent).where(UsageEvent.task_id == task_id)).all()
    assert sum(event.input_tokens + event.output_tokens for event in usage) == 40_000
    assert "total_tokens" not in task.result
    (item,) = suggestions(learner)
    assert (item.term, item.definition_source, item.source_url) == (
        "Gradient descent",
        DefinitionSource.WIKIPEDIA,
        "https://en.wikipedia.org/wiki/Gradient_descent",
    )
    assert item.definition == "Gradient descent is an optimization method."
    client = learner.client()
    matched = client.post(
        "/api/knowledge/match", json={"text": "Gradient descent minimizes loss", "task_id": "memory"}
    ).json()
    assert matched["suggestions"][0]["suggestion"]["id"] == item.id
    assert matched["suggestions"][0]["occurrences"] == [{"start": 0, "end": 16}]


def test_an_encyclopedia_timeout_keeps_the_note_definition_and_still_completes(
    learner, gateway, wiki, dispatched
):
    learner.put_note("memory", note("Gradient descent minimizes a loss function."))
    task_id = start(learner, "memory")
    wiki.error = httpx.ReadTimeout("slow")
    gateway.responses = [
        extraction_reply(point("gradient descent", "Gradient descent", definition="Minimizes a loss."))
    ]

    run_term_extraction(task_id)

    task = task_manager.get_task(task_id)
    assert task is not None and task.status is TaskStatus.COMPLETED and task.result["linked"] == 0
    (item,) = suggestions(learner)
    assert (item.source_url, item.definition, item.definition_source) == (
        None,
        "Minimizes a loss.",
        DefinitionSource.NOTE,
    )
    assert len(gateway.calls) == 1


def test_a_timed_out_task_skips_the_encyclopedia_check(learner, gateway, wiki, dispatched):
    learner.put_note("memory", note("Gradient descent minimizes a loss function."))
    task_id = start(learner, "memory")
    wiki.during_request = lambda: task_manager.update_task_status(task_id, TaskStatus.TIMED_OUT)
    wiki.pages["Gradient descent"] = wiki_page("Gradient descent")
    gateway.responses = [
        extraction_reply(point("gradient descent", "Gradient descent", definition="Minimizes a loss.")),
        check_all,
    ]

    run_term_extraction(task_id)

    assert len(gateway.calls) == 1
    task = task_manager.get_task(task_id)
    assert task is not None and task.status is TaskStatus.TIMED_OUT


def test_accepting_a_suggestion_during_the_check_keeps_its_definition(learner, gateway, wiki, dispatched, knowledge):
    learner.put_note("memory", note("Gradient descent minimizes a loss function."))
    task_id = start(learner, "memory")
    wiki.pages["Gradient descent"] = wiki_page("Gradient descent", "Wikipedia defines it differently.")
    accepted: dict[str, str] = {}

    def accept_during_check() -> None:
        if len(gateway.calls) != 2:
            return
        (item,) = suggestions(learner, SuggestionState.SUGGESTED)
        accepted["id"] = item.id
        KnowledgeService(knowledge).decide_suggestion(item, SuggestionState.ACCEPTED)

    gateway.during_call = accept_during_check
    gateway.responses = [
        extraction_reply(point("gradient descent", "Gradient descent", definition="Note definition.")),
        check_all,
    ]

    run_term_extraction(task_id)

    task = task_manager.get_task(task_id)
    assert task is not None and task.status is TaskStatus.COMPLETED and task.result["linked"] == 0
    point_after = knowledge_backend.get_knowledge_store().get_point(learner.clerk_user_id, accepted["id"])
    assert point_after is not None and point_after.definition == "Note definition."
    (item,) = suggestions(learner)
    assert item.state is SuggestionState.ACCEPTED
    assert (item.definition, item.source_url, item.definition_source) == (
        "Note definition.",
        None,
        DefinitionSource.NOTE,
    )


def test_one_failed_chunk_keeps_the_others_and_a_retry_pays_only_for_the_failed_chunk(
    learner, gateway, wiki, dispatched
):
    first = "Gradient descent minimizes a loss function. " + "x" * 8000
    second = "Newton method finds roots of a function. " + "y" * 8000
    learner.put_note("memory", first + "\n\n" + second)
    failed = {"newton": True}
    wiki.pages["Gradient descent"] = wiki_page("Gradient descent")

    def reply(payload: dict[str, Any]) -> Any:
        text = passage_in(payload)
        if "Gradient descent" in text:
            return extraction_reply(point("Gradient descent", "Gradient descent", definition="Minimizes a loss."))
        assert "Newton method" in text
        if failed["newton"]:
            return httpx.Response(503, json={"error": {"message": "overloaded"}})
        return extraction_reply(point("Newton method", "Newton's method", definition="Finds roots."))

    gateway.responses = [reply, reply, check_all, reply]
    task_id = start(learner, "memory")

    run_term_extraction(task_id)

    task = task_manager.get_task(task_id)
    assert task is not None and task.status is TaskStatus.FAILED and task.error_message
    (item,) = suggestions(learner)
    assert item.term == "Gradient descent"
    assert item.source_url == wiki.pages[item.term]["fullurl"]
    assert task.result["linked"] == 1
    assert len(gateway.calls) == 3
    scan = knowledge_backend.get_suggestion_store().scan(learner.clerk_user_id, "memory")
    assert scan is not None and suggestion_tasks.failure_count(scan.pending) == 0

    failed["newton"] = False
    retry_id = start(learner, "memory", changed=False)
    run_term_extraction(retry_id)

    assert len(gateway.calls) == 4
    assert "Gradient descent" not in passage_in(gateway.calls[3])
    retried = task_manager.get_task(retry_id)
    assert retried is not None and retried.status is TaskStatus.COMPLETED
    assert sorted(item.term for item in suggestions(learner)) == ["Gradient descent", "Newton method"]


@pytest.mark.parametrize(
    ("reply", "after_three"),
    [("not json", "idle"), (httpx.Response(503, json={"error": {"message": "overloaded"}}), "running")],
)
def test_only_paid_failures_pause_a_note(learner, gateway, wiki, dispatched, reply, after_three):
    learner.put_note("memory", note("Gradient descent minimizes a loss function."))
    gateway.responses = [reply]
    run_term_extraction(start(learner, "memory"))
    for _ in range(2):
        run_term_extraction(start(learner, "memory", changed=False))

    assert suggestion_tasks.request_scan(learner.current_user, "memory", changed=False).state == after_three
    assert suggestion_tasks.request_scan(learner.current_user, "memory", changed=True).state == "running"


def test_a_read_timeout_counts_as_a_paid_failure_and_pauses_after_three_rounds(
    learner, gateway, wiki, dispatched
):
    learner.put_note("memory", note("Gradient descent minimizes a loss function."))
    gateway.responses = [httpx.ReadTimeout("slow upstream")]
    run_term_extraction(start(learner, "memory"))
    scan = knowledge_backend.get_suggestion_store().scan(learner.clerk_user_id, "memory")
    assert scan is not None and suggestion_tasks.failure_count(scan.pending) == 1

    for _ in range(2):
        run_term_extraction(start(learner, "memory", changed=False))

    assert len(gateway.calls) == 3
    assert suggestion_tasks.request_scan(learner.current_user, "memory", changed=False).state == "idle"


def test_connection_failures_do_not_pause_a_note(learner, gateway, wiki, dispatched):
    learner.put_note("memory", note("Gradient descent minimizes a loss function."))
    gateway.responses = [httpx.ConnectError("refused")]
    run_term_extraction(start(learner, "memory"))
    for _ in range(2):
        run_term_extraction(start(learner, "memory", changed=False))

    assert len(gateway.calls) == 3
    assert suggestion_tasks.request_scan(learner.current_user, "memory", changed=False).state == "running"


def test_a_reply_error_tells_the_model_why_it_must_answer_again(learner, gateway, wiki, dispatched):
    learner.put_note("memory", note("Gradient descent minimizes a loss function."))
    gateway.responses = [
        "",
        extraction_reply(point("Gradient descent", "Gradient descent", definition="Minimizes a loss.")),
    ]
    task_id = start(learner, "memory")

    run_term_extraction(task_id)

    assert len(gateway.calls) == 2
    correction = gateway.calls[1]["messages"][-1]["content"]
    assert "The model returned an empty reply" in correction
    task = task_manager.get_task(task_id)
    assert task is not None and task.status is TaskStatus.COMPLETED


def test_changing_one_paragraph_sends_only_that_paragraph(learner, gateway, wiki, dispatched):
    first = "Gradient descent minimizes a loss function. " + "x" * 500
    second = "Newton method finds roots of a function. " + "y" * 500
    learner.put_note("memory", first + "\n\n" + second)
    gateway.responses = [
        lambda payload: extraction_reply(
            point("Gradient descent", "Gradient descent", definition="Minimizes a loss.")
            if "Gradient descent" in passage_in(payload)
            else point("Newton method", "Newton's method", definition="Finds roots.")
        )
    ]
    run_term_extraction(start(learner, "memory"))
    assert len(gateway.calls) == 1

    changed = "Gradient descent with Nesterov momentum speeds convergence. " + "z" * 500
    learner.put_note("memory", changed + "\n\n" + second)
    gateway.responses.append(
        extraction_reply(point("Nesterov momentum", "Nesterov momentum", definition="Accelerates descent."))
    )
    task_id = start(learner, "memory", changed=True)

    run_term_extraction(task_id)

    assert len(gateway.calls) == 2
    text = passage_in(gateway.calls[1])
    assert "Nesterov momentum" in text and "Newton method finds roots" not in text


def test_a_failed_save_of_a_paid_reply_still_settles_the_passage(
    learner, gateway, wiki, dispatched, monkeypatch, caplog
):
    learner.put_note("memory", note("Gradient descent minimizes a loss function."))
    store = knowledge_backend.get_suggestion_store()
    store.save_pending(learner.clerk_user_id, "memory", {})
    gateway.responses = [
        extraction_reply(point("Gradient descent", "Gradient descent", definition="Minimizes a loss."))
    ]
    original = SuggestionStore.save_pending
    failures: list[str] = []

    def flaky(self, user, task_id, pending):
        if "segments" in pending and not failures:
            failures.append(task_id)
            raise RuntimeError("database unavailable")
        return original(self, user, task_id, pending)

    monkeypatch.setattr(SuggestionStore, "save_pending", flaky)
    caplog.set_level(logging.WARNING)
    task_id = start(learner, "memory")
    run_term_extraction(task_id)

    task = task_manager.get_task(task_id)
    assert task is not None and task.status is TaskStatus.COMPLETED
    assert task.result[suggestion_job.PAID_REPLIES_KEY] is None
    assert [item.term for item in suggestions(learner)] == ["Gradient descent"]
    assert failures == ["memory"]
    assert "Gradient descent" not in caplog.text
    assert suggestion_tasks.request_scan(learner.current_user, "memory", changed=False).state == "idle"
    assert len(gateway.calls) == 1


def test_a_paid_reply_survives_a_database_outage_after_the_model_call(
    learner, gateway, wiki, dispatched, monkeypatch
):
    learner.put_note("memory", note("Gradient descent minimizes a loss function."))
    gateway.responses = [
        extraction_reply(point("Gradient descent", "Gradient descent", definition="Minimizes a loss."))
    ]
    original_save = SuggestionStore.save_pending
    original_settle = SuggestionStore.settle
    original_update = task_manager.update_task_status
    blocked = {"on": False}

    def save(self, *args, **kwargs):
        if blocked["on"]:
            raise _outage_error()
        return original_save(self, *args, **kwargs)

    def settle(self, *args, **kwargs):
        if blocked["on"]:
            raise _outage_error()
        return original_settle(self, *args, **kwargs)

    def update(self, *args, **kwargs):
        if blocked["on"]:
            raise _outage_error()
        return original_update(self, *args, **kwargs)

    monkeypatch.setattr(outage, "RETRY_SECONDS", 0.05)
    first_id = start(learner, "memory")
    gateway.during_call = lambda: blocked.__setitem__("on", True)
    with monkeypatch.context() as patch:
        patch.setattr(SuggestionStore, "save_pending", save)
        patch.setattr(SuggestionStore, "settle", settle)
        patch.setattr(task_manager, "update_task_status", update)
        with pytest.raises(OperationalError):
            run_term_extraction(first_id)
    gateway.during_call = None
    blocked["on"] = False

    store = knowledge_backend.get_suggestion_store()
    assert _wait_for(
        lambda: "segments" in (store.scan(learner.clerk_user_id, "memory").pending or {})
    )
    assert _wait_for(_drained)
    assert task_manager.update_task_status(first_id, TaskStatus.FAILED, error_message="database outage")
    retry_id = start(learner, "memory", changed=False)
    run_term_extraction(retry_id)

    retried = task_manager.get_task(retry_id)
    assert retried is not None and retried.status is TaskStatus.COMPLETED
    assert len(gateway.calls) == 1
    assert [item.term for item in suggestions(learner)] == ["Gradient descent"]
    assert not store.scan(learner.clerk_user_id, "memory").pending


def test_a_queued_save_of_a_paid_reply_is_reused_and_cleared_after_the_outage(
    learner, gateway, wiki, dispatched, monkeypatch
):
    learner.put_note("memory", note("Gradient descent minimizes a loss function."))
    gateway.responses = [
        extraction_reply(point("Gradient descent", "Gradient descent", definition="Minimizes a loss."))
    ]
    monkeypatch.setattr(outage, "RETRY_SECONDS", 0.05)
    original_save = SuggestionStore.save_pending
    failed: list[str] = []

    def flaky(self, user, task_id, pending):
        if "segments" in pending and not failed:
            failed.append(task_id)
            raise _outage_error()
        return original_save(self, user, task_id, pending)

    monkeypatch.setattr(SuggestionStore, "save_pending", flaky)
    task_id = start(learner, "memory")
    run_term_extraction(task_id)

    task = task_manager.get_task(task_id)
    assert task is not None and task.status is TaskStatus.COMPLETED
    assert len(gateway.calls) == 1
    assert failed == ["memory"]
    store = knowledge_backend.get_suggestion_store()
    assert _wait_for(_drained)
    again = suggestion_tasks.request_scan(learner.current_user, "memory", changed=False)
    if again.state == "running" and again.job_id:
        run_term_extraction(again.job_id)

    assert len(gateway.calls) == 1
    scan = store.scan(learner.clerk_user_id, "memory")
    assert scan is not None and not scan.pending
    assert suggestion_tasks.request_scan(learner.current_user, "memory", changed=False).state == "idle"


def test_paid_replies_survive_an_unwritable_scan_table(
    learner, gateway, wiki, dispatched, monkeypatch
):
    learner.put_note("memory", note("Gradient descent minimizes a loss function."))
    store = knowledge_backend.get_suggestion_store()
    store.save_pending(learner.clerk_user_id, "memory", {})
    gateway.responses = [
        extraction_reply(point("Gradient descent", "Gradient descent", definition="Minimizes a loss."))
    ]
    original_save = SuggestionStore.save_pending
    original_settle = SuggestionStore.settle
    blocked = {"on": False}

    def save(self, *args, **kwargs):
        if blocked["on"]:
            raise RuntimeError("scan table unavailable")
        return original_save(self, *args, **kwargs)

    def settle(self, *args, **kwargs):
        if blocked["on"]:
            raise RuntimeError("scan table unavailable")
        return original_settle(self, *args, **kwargs)

    monkeypatch.setattr(SuggestionStore, "save_pending", save)
    monkeypatch.setattr(SuggestionStore, "settle", settle)
    first_id = start(learner, "memory")
    gateway.during_call = lambda: blocked.__setitem__("on", True)

    run_term_extraction(first_id)

    first = task_manager.get_task(first_id)
    assert first is not None and first.status is TaskStatus.FAILED
    assert first.result[suggestion_job.PAID_REPLIES_KEY]
    assert len(gateway.calls) == 1

    blocked["on"] = False
    gateway.during_call = None
    retry_id = start(learner, "memory", changed=False)
    run_term_extraction(retry_id)

    retried = task_manager.get_task(retry_id)
    assert retried is not None and retried.status is TaskStatus.COMPLETED
    assert [item.term for item in suggestions(learner)] == ["Gradient descent"]
    assert len(gateway.calls) == 1
    assert suggestion_tasks.request_scan(learner.current_user, "memory", changed=False).state == "idle"


def test_a_failed_settle_reuses_the_paid_passage_when_the_note_grows(
    learner, gateway, wiki, dispatched, monkeypatch
):
    first = "Gradient descent minimizes a loss function. " + "x" * 500
    learner.put_note("memory", note(first))
    gateway.responses = [
        extraction_reply(point("Gradient descent", "Gradient descent", definition="Minimizes a loss."))
    ]
    original = SuggestionStore.settle
    failures: list[str] = []

    def flaky(self, user, task_id, **kwargs):
        if not failures:
            failures.append(task_id)
            raise RuntimeError("database unavailable")
        return original(self, user, task_id, **kwargs)

    monkeypatch.setattr(SuggestionStore, "settle", flaky)
    first_id = start(learner, "memory")
    run_term_extraction(first_id)

    task = task_manager.get_task(first_id)
    assert task is not None and task.status is TaskStatus.FAILED
    assert suggestions(learner) == []
    assert failures == ["memory"]
    assert len(gateway.calls) == 1

    second = "Newton method finds roots of a function. " + "y" * 500
    learner.put_note("memory", note(first, second))
    gateway.responses.append(
        extraction_reply(point("Newton method", "Newton's method", definition="Finds roots."))
    )
    retry_id = start(learner, "memory", changed=True)
    run_term_extraction(retry_id)

    assert len(gateway.calls) == 2
    passage = passage_in(gateway.calls[1])
    assert "Newton method" in passage and "Gradient descent" not in passage
    assert sorted(item.term for item in suggestions(learner)) == ["Gradient descent", "Newton method"]
    retried = task_manager.get_task(retry_id)
    assert retried is not None and retried.status is TaskStatus.COMPLETED


def test_requesting_a_scan_after_restoring_an_old_version_keeps_meanings_and_costs_nothing(
    learner, gateway, wiki, dispatched
):
    first_markdown = note("Automatic speech recognition (ASR) converts speech to text.")
    second_markdown = note("Attack success rate (ASR) measures the share of successful attacks.")
    learner.put_note("memory", first_markdown)
    gateway.responses = [
        extraction_reply(
            point(
                "Automatic speech recognition",
                "Automatic speech recognition",
                "语音识别",
                "ASR",
                "Transcribes speech.",
            )
        ),
        extraction_reply(
            point("Attack success rate", "Attack success rate", "攻击成功率", "ASR", "Share of successful attacks."),
            abbreviations={"ASR": False},
        ),
    ]
    run_term_extraction(start(learner, "memory"))
    (speech,) = suggestions(learner)
    store = knowledge_backend.get_suggestion_store()
    assert store.scan(learner.clerk_user_id, "memory").meanings["asr"] == speech.id

    learner.put_note("memory", second_markdown)
    run_term_extraction(start(learner, "memory", changed=True))
    assert store.scan(learner.clerk_user_id, "memory").meanings["asr"] != speech.id

    learner.put_note("memory", first_markdown)
    assert suggestion_tasks.request_scan(learner.current_user, "memory", changed=True).state == "idle"
    assert store.scan(learner.clerk_user_id, "memory").meanings["asr"] == speech.id
    assert len(gateway.calls) == 2


def test_a_worker_started_with_a_negative_balance_fails_without_calling_the_model(
    learner, gateway, wiki, dispatched
):
    learner.put_note("memory", note("Gradient descent minimizes a loss function."))
    task_id = start(learner, "memory")
    set_balance(learner.clerk_user_id, -5)

    run_term_extraction(task_id)

    task = task_manager.get_task(task_id)
    assert task is not None and task.status is TaskStatus.FAILED
    assert "Insufficient token balance" in (task.error_message or "")
    assert gateway.calls == []
    assert suggestions(learner) == []


def test_an_ignored_term_is_not_suggested_again_when_the_note_changes(learner, gateway, wiki, dispatched):
    learner.put_note("memory", note("Gradient descent minimizes a loss function."))
    gateway.responses = [
        extraction_reply(point("gradient descent", "Gradient descent", definition="Minimizes a loss."))
    ]
    run_term_extraction(start(learner, "memory"))
    (ignored,) = suggestions(learner, SuggestionState.SUGGESTED)
    KnowledgeService(knowledge_backend.get_knowledge_store()).decide_suggestion(
        ignored, SuggestionState.IGNORED
    )

    learner.put_note(
        "memory",
        note("Gradient descent minimizes a smooth loss function.", "Newton method finds roots of a function."),
    )
    gateway.responses.append(
        extraction_reply(
            point("Gradient descent", "Gradient descent", definition="Minimizes a loss."),
            point("Newton method", "Newton's method", definition="Finds roots."),
        )
    )

    task_id = start(learner, "memory", changed=True)
    run_term_extraction(task_id)

    waiting = suggestions(learner, SuggestionState.SUGGESTED)
    assert [item.term for item in waiting] == ["Newton method"]
    assert any(item.state is SuggestionState.IGNORED for item in suggestions(learner))
    task = task_manager.get_task(task_id)
    assert task is not None and task.result["dropped"] == 1


def test_a_second_note_adds_its_chinese_name_and_abbreviation_as_aliases(learner, gateway, wiki, dispatched):
    learner.put_note("first", note("gradient descent finds a minimum."))
    gateway.responses = [
        extraction_reply(point("gradient descent", "", "", "", "Minimizes a loss.")),
    ]
    run_term_extraction(start(learner, "first"))
    (item,) = suggestions(learner)
    assert item.term == "gradient descent" and item.aliases == ()

    learner.put_note("second", note("梯度下降（GD）沿着负梯度方向更新参数，英文名为 Gradient descent。"))
    gateway.responses.append(
        extraction_reply(point("梯度下降", "Gradient descent", "梯度下降", "GD", "一种优化方法。"))
    )
    run_term_extraction(start(learner, "second"))

    (updated,) = suggestions(learner)
    assert updated.id == item.id
    assert set(updated.aliases) == {"梯度下降", "GD"}


def test_an_abbreviation_can_mean_something_else_in_another_note(learner, gateway, wiki, dispatched):
    learner.put_note("speech", note("Automatic speech recognition converts speech to text. ASR is common."))
    learner.put_note("attack", note("Attack success rate measures attacks. ASR appears in papers."))
    gateway.responses = [
        lambda payload: extraction_reply(
            point("Automatic speech recognition", "Automatic speech recognition", "语音识别", "ASR", "Transcribes speech."),
        ),
        lambda payload: extraction_reply(
            point("Attack success rate", "Attack success rate", "攻击成功率", "ASR", "Share of successful attacks."),
            abbreviations={"ASR": False},
        ),
    ]
    run_term_extraction(start(learner, "speech"))
    run_term_extraction(start(learner, "attack"))

    speech, attack = suggestions(learner)
    assert speech.term == "Automatic speech recognition"
    assert attack.term == "Attack success rate"
    assert abbreviations_in(gateway.calls[1]) == {"ASR": "Transcribes speech."}
    scan_store = knowledge_backend.get_suggestion_store()
    assert scan_store.scan(learner.clerk_user_id, "speech").meanings["asr"] == speech.id
    assert scan_store.scan(learner.clerk_user_id, "attack").meanings["asr"] == attack.id
    client = learner.client()
    for note_id, expected in (("speech", speech.id), ("attack", attack.id)):
        matches = client.post(
            "/api/knowledge/match", json={"text": "ASR", "task_id": note_id}
        ).json()
        assert matches["suggestions"][0]["suggestion"]["id"] == expected


def test_a_users_own_point_keeps_its_definition_and_mastery_when_an_abbreviation_is_confirmed(
    learner, teacher, knowledge, gateway, wiki, dispatched
):
    point_id = teacher.point("UCB1", definition="My own definition")
    KnowledgeService(knowledge).mark_mastered(learner.clerk_user_id, point_id)
    before = knowledge_backend.get_knowledge_store().get_point(learner.clerk_user_id, point_id)
    learner.put_note("memory", note("UCB1 selects the best arm in a bandit problem."))
    gateway.responses = [
        extraction_reply(
            point("UCB1", "Upper Confidence Bound", "上置信界", "UCB1", "A bandit algorithm."),
            abbreviations={"UCB1": True},
        )
    ]

    run_term_extraction(start(learner, "memory"))

    after = knowledge_backend.get_knowledge_store().get_point(learner.clerk_user_id, point_id)
    assert after is not None and before is not None
    assert (after.term, after.definition, after.mastery) == ("UCB1", "My own definition", before.mastery)
    assert after.mastery == 100
    assert set(after.aliases) == {"Upper Confidence Bound", "上置信界"}
    assert suggestions(learner) == []


def test_logs_do_not_contain_note_body_or_terms(learner, gateway, wiki, dispatched, caplog):
    secret = "SecretZetaTerm"
    learner.put_note("memory", note(f"{secret} is a secret concept that appears in this note body."))
    gateway.responses = [httpx.Response(503, json={"error": {"message": "overloaded"}})]
    task_id = start(learner, "memory")
    caplog.set_level(logging.WARNING)

    run_term_extraction(task_id)

    assert secret not in caplog.text
    task = task_manager.get_task(task_id)
    assert task is not None and task.status is TaskStatus.FAILED


def test_passages_that_disagree_about_an_abbreviation_leave_it_unmarked(
    learner, knowledge, gateway, wiki, dispatched
):
    knowledge.create_point(
        learner.clerk_user_id,
        term="Attack success rate",
        term_key="attack success rate",
        definition="Share of successful attacks.",
        kind=None,
        aliases=("ASR",),
    )
    first = "ASR is introduced in the first passage. " + "a" * 8000
    second = "ASR is used again in the second passage. " + "b" * 8000
    learner.put_note("memory", first + "\n\n" + second)
    gateway.responses = [
        lambda payload: extraction_reply(abbreviations={"ASR": True})
        if "first passage" in passage_in(payload)
        else extraction_reply(abbreviations={"ASR": False})
    ]
    task_id = start(learner, "memory")

    run_term_extraction(task_id)

    task = task_manager.get_task(task_id)
    assert task is not None and task.status is TaskStatus.COMPLETED
    assert len(gateway.calls) == 2
    scan = knowledge_backend.get_suggestion_store().scan(learner.clerk_user_id, "memory")
    assert scan.meanings == {"asr": ""}


def test_a_heading_meaning_does_not_outvote_a_paragraph_that_defines_the_name(
    learner, gateway, wiki, dispatched
):
    heading = "## ASR"
    first_body = (
        "Automatic speech recognition (ASR) converts speech to text by training a model on "
        "recordings and their transcriptions."
    )
    same_test = "Use the same test set for every model."
    per_dataset = "Report results separately for each dataset."
    first_markdown = f"{heading}\n\n{first_body}\n\n{same_test}\n\n{per_dataset}"
    second_body = (
        "ASR measures how often a crafted input changes a model's prediction to the attacker's "
        "chosen label on the test set."
    )
    second_markdown = f"{heading}\n\n{second_body}\n\n{same_test}\n\n{per_dataset}"
    learner.put_note("memory", first_markdown)
    gateway.responses = [
        extraction_reply(
            point(
                "Automatic speech recognition",
                "Automatic speech recognition",
                "语音识别",
                "ASR",
                "Transcribes speech.",
            )
        ),
        extraction_reply(abbreviations={"ASR": False}),
    ]
    run_term_extraction(start(learner, "memory"))
    (speech,) = suggestions(learner)
    store = knowledge_backend.get_suggestion_store()
    assert store.scan(learner.clerk_user_id, "memory").meanings == {"asr": speech.id}

    learner.put_note("memory", second_markdown)
    run_term_extraction(start(learner, "memory", changed=True))
    assert suggestion_tasks.request_scan(learner.current_user, "memory", changed=False).state == "idle"
    matched = learner.client().post(
        "/api/knowledge/match", json={"text": second_markdown, "task_id": "memory"}
    ).json()
    hits = {hit["suggestion"]["id"] for hit in matched["suggestions"]} | {
        hit["point"]["id"] for hit in matched["matches"]
    }
    assert speech.id not in hits
    assert matched["suggestions"] == [] and matched["matches"] == []
    assert store.scan(learner.clerk_user_id, "memory").meanings == {"asr": ""}

    learner.put_note("memory", first_markdown)
    assert suggestion_tasks.request_scan(learner.current_user, "memory", changed=True).state == "idle"
    assert store.scan(learner.clerk_user_id, "memory").meanings == {"asr": speech.id}
    assert len(gateway.calls) == 2


def test_a_name_starting_with_a_hash_keeps_its_own_meaning(learner, knowledge, gateway, wiki, dispatched):
    definition = "Count the assignments that satisfy a Boolean formula."
    point, _ = knowledge.create_point(
        learner.clerk_user_id, term="#SAT", term_key="#sat", definition=definition, kind=None, aliases=()
    )
    body = (
        "SAT asks whether a Boolean formula is satisfiable. "
        "The #SAT problem asks how many assignments satisfy the formula."
    )
    learner.put_note("memory", body)
    gateway.responses = [extraction_reply(abbreviations={"#SAT": True})]
    run_term_extraction(start(learner, "memory"))
    store = knowledge_backend.get_suggestion_store()
    assert store.scan(learner.clerk_user_id, "memory").meanings == {"#sat": point.id}
    for _ in range(2):
        assert suggestion_tasks.request_scan(learner.current_user, "memory", changed=False).state == "idle"
    assert store.scan(learner.clerk_user_id, "memory").meanings == {"#sat": point.id}
    request = {"text": body, "task_id": "memory"}
    (match,) = learner.client().post("/api/knowledge/match", json=request).json()["matches"]
    assert match["point"]["id"] == point.id
    assert match["occurrences"] == [{"start": 55, "end": 59}]
    assert len(gateway.calls) == 1


@pytest.mark.parametrize(
    ("name", "body"),
    [
        (
            "#SAT",
            "SAT asks whether a Boolean formula is satisfiable. "
            "The #SAT problem asks how many assignments satisfy the formula.",
        ),
        (
            "C#",
            "C is a small systems language. "
            "C# adds classes and garbage collection to managed programs on its runtime.",
        ),
        (
            "C++",
            "C is a procedural systems language. "
            "C++ adds classes and generic programming to programs that run on its runtime.",
        ),
        (
            ".NET",
            "NET names a mesh of connected sites. "
            ".NET runs managed programs on a common runtime with a large class library.",
        ),
        (
            "TCP/IP",
            "TCPIP routes packets between hosts. "
            "TCP/IP carries reliable byte streams across networks with addressing.",
        ),
        (
            "A/B",
            "AB testing compares two variants. "
            "A/B testing assigns users to a control group or a treatment group.",
        ),
        (
            "P:NP",
            "PNP names a class of decision problems. "
            "P:NP asks whether two complexity classes coincide.",
        ),
    ],
)
def test_a_name_with_symbols_records_only_its_normalized_key(
    learner, knowledge, gateway, wiki, dispatched, name, body
):
    definition = f"A definition of {name}."
    point, _ = knowledge.create_point(
        learner.clerk_user_id,
        term=name,
        term_key=normalize_key(name),
        definition=definition,
        kind=None,
        aliases=(),
    )
    learner.put_note("memory", body)
    gateway.responses = [
        lambda payload: extraction_reply(
            abbreviations={asked: True for asked in abbreviations_in(payload)}
        )
    ]
    run_term_extraction(start(learner, "memory"))

    store = knowledge_backend.get_suggestion_store()
    scan = store.scan(learner.clerk_user_id, "memory")
    assert scan is not None
    keys = {
        key
        for passage in scan.seen.values()
        for key in passage.get("text", {})
    }
    assert keys <= {normalize_key(name)}
    assert suggestion_tasks.request_scan(learner.current_user, "memory", changed=False).state == "idle"
    response = learner.client().post(
        "/api/knowledge/match", json={"text": body, "task_id": "memory"}
    ).json()
    (match,) = response["matches"]
    index = body.index(name)
    assert match["point"]["id"] == point.id
    assert match["occurrences"] == [{"start": index, "end": index + len(name)}]


def test_an_abbreviation_only_in_a_heading_takes_the_meaning_from_its_body(
    learner, knowledge, gateway, wiki, dispatched
):
    knowledge.create_point(
        learner.clerk_user_id,
        term="ASR",
        term_key="asr",
        definition="Automatic speech recognition transcribes speech into text.",
        kind=None,
        aliases=(),
    )
    markdown = (
        "## ASR\n\n"
        "Attack success rate is the fraction of crafted inputs that cause a model to produce the targeted output."
    )
    learner.put_note("memory", markdown)
    gateway.responses = [
        extraction_reply(
            point(
                "Attack success rate",
                "Attack success rate",
                "攻击成功率",
                "ASR",
                "Share of successful attacks.",
            ),
            abbreviations={"ASR": False},
        )
    ]

    run_term_extraction(start(learner, "memory"))

    (attack,) = suggestions(learner)
    assert attack.term == "Attack success rate"
    store = knowledge_backend.get_suggestion_store()
    assert store.scan(learner.clerk_user_id, "memory").meanings["asr"] == attack.id
    assert suggestion_tasks.request_scan(learner.current_user, "memory", changed=False).state == "idle"
    client = learner.client()
    heading_match = client.post(
        "/api/knowledge/match", json={"text": "ASR", "task_id": "memory"}
    ).json()
    assert heading_match["suggestions"][0]["suggestion"]["id"] == attack.id
    body_match = client.post(
        "/api/knowledge/match", json={"text": "Attack success rate", "task_id": "memory"}
    ).json()
    assert body_match["suggestions"][0]["suggestion"]["id"] == attack.id


def test_an_abbreviation_in_a_heading_takes_its_meaning_through_nested_headings(
    learner, knowledge, gateway, wiki, dispatched
):
    knowledge.create_point(
        learner.clerk_user_id,
        term="ASR",
        term_key="asr",
        definition="Automatic speech recognition transcribes speech into text.",
        kind=None,
        aliases=(),
    )
    markdown = (
        "## ASR\n\n"
        "### Details\n\n"
        "Attack success rate is the fraction of crafted inputs that cause a model to produce the targeted output."
    )
    learner.put_note("memory", markdown)
    gateway.responses = [
        extraction_reply(
            point(
                "Attack success rate",
                "Attack success rate",
                "攻击成功率",
                "ASR",
                "Share of successful attacks.",
            ),
            abbreviations={"ASR": False},
        )
    ]

    run_term_extraction(start(learner, "memory"))

    (attack,) = suggestions(learner)
    store = knowledge_backend.get_suggestion_store()
    assert store.scan(learner.clerk_user_id, "memory").meanings["asr"] == attack.id
    heading_match = learner.client().post(
        "/api/knowledge/match", json={"text": "ASR", "task_id": "memory"}
    ).json()
    assert heading_match["suggestions"][0]["suggestion"]["id"] == attack.id


def test_cancelling_during_a_call_stops_later_calls(learner, gateway, wiki, dispatched):
    first = "Gradient descent minimizes a loss function. " + "x" * 8000
    second = "Newton method finds roots of a function. " + "y" * 8000
    learner.put_note("memory", first + "\n\n" + second)
    task_id = start(learner, "memory")

    def cancel() -> None:
        task_manager.update_task_status(task_id, TaskStatus.CANCELLED)

    gateway.during_call = cancel
    gateway.responses = [
        extraction_reply(point("Gradient descent", "Gradient descent", definition="Minimizes a loss."))
    ]

    run_term_extraction(task_id)

    assert len(gateway.calls) == 1
    task = task_manager.get_task(task_id)
    assert task is not None and task.status is TaskStatus.CANCELLED
    assert suggestions(learner) == []


def test_cancelling_after_an_invalid_reply_sends_no_correction(learner, gateway, wiki, dispatched):
    learner.put_note("memory", note("Gradient descent minimizes a loss function."))
    task_id = start(learner, "memory")

    def cancel() -> None:
        task_manager.update_task_status(task_id, TaskStatus.CANCELLED)

    gateway.during_call = cancel
    gateway.responses = ["not json"]

    run_term_extraction(task_id)

    assert len(gateway.calls) == 1
    task = task_manager.get_task(task_id)
    assert task is not None and task.status is TaskStatus.CANCELLED


def test_a_timed_out_task_stops_before_the_correction(learner, gateway, wiki, dispatched):
    learner.put_note("memory", note("Gradient descent minimizes a loss function."))
    task_id = start(learner, "memory")

    def time_out() -> None:
        task_manager.update_task_status(task_id, TaskStatus.TIMED_OUT)

    gateway.during_call = time_out
    gateway.responses = ["not json"]

    run_term_extraction(task_id)

    assert len(gateway.calls) == 1
    task = task_manager.get_task(task_id)
    assert task is not None and task.status is TaskStatus.TIMED_OUT


def test_checks_use_short_ids_and_isolate_failed_batches(learner, gateway, wiki, dispatched):
    terms = [f"Concept {i}" for i in range(41)]
    paragraphs = []
    for start_at in range(0, len(terms), 20):
        group = terms[start_at : start_at + 20]
        paragraphs.append(", ".join(group) + ". " + "x" * 8000)
        gateway.responses.append(extraction_reply(*(point(term) for term in group)))
    wiki.pages = {term: wiki_page(term) for term in terms}
    learner.put_note("memory", "\n\n".join(paragraphs))
    gateway.responses.extend(["invalid", {"same": [1, 2]}])
    task_id = start(learner, "memory")
    run_term_extraction(task_id)

    checks = gateway.calls[3:]
    assert [[item["id"] for item in check_items(call)] for call in checks] == [list(range(1, 41)), [1]]
    assert [call["max_tokens"] for call in checks] == [6000, 6000]
    assert [item.term for item in suggestions(learner) if item.source_url] == [terms[-1]]
    task = task_manager.get_task(task_id)
    assert task.status is TaskStatus.COMPLETED and task.result["linked"] == 1
