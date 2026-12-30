"""Share a paid result across overlapping recipe runs, including process failures."""

from __future__ import annotations

import asyncio
import os
import select
import subprocess
import sys
import threading
import time
import uuid
from concurrent.futures import ThreadPoolExecutor
from contextlib import ExitStack, contextmanager
from dataclasses import replace
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock

import pytest
from fastapi import HTTPException
from sqlalchemy import create_engine

from app.kernel import recipe_runner as runner
from app.kernel import recipes
from app.kernel.recipe_runner import (
    CallFailed,
    Outcome,
    RunOptions,
    SavedResult,
    SharedCall,
    StepCall,
    StepFailed,
    recipe_run,
)
from app.kernel.recipes import Recipe, RecipeDeclarationError, Step
from app.persistence import locking, paid_attempts
from app.persistence.locking import NamedLockTimeout

STEP = Step("answer", "Answer", "Ask", ("source",), "result", attempts=1, max_tokens=None, plan=lambda run: run.inputs)
RECIPE = Recipe("test.share", "Test", "test_generation", (STEP,), exclusive=False)
INTERRUPTED = "The earlier request ended without a result. Please try again"


class Checkpoint:
    def __init__(self, saved=SavedResult()):
        self.saved = saved
        self.writes = []

    def read(self):
        return self.saved

    def save(self, outcome):
        self.writes.append(outcome)
        self.saved = SavedResult(outcome.value, "v2")


def _messages(key):
    return [{"role": "user", "content": key}]


def _call(key="item", *, saved=SavedResult(), replace=False):
    scope = f"test-shared:{uuid.uuid4().hex}"
    return SharedCall(
        key, key, scope, f"{scope}:input", lambda ask: ask(_messages(key), str), Checkpoint(saved), replace
    )


def _start(**options):
    return recipe_run(RECIPE.name, "same-folder", RunOptions(retry_wait=0, **options))


def _execute(call, **options):
    with _start(**options) as run:
        return run.execute([call])


def _reply(text):
    return {"choices": [{"message": {"content": text}}], "usage": {"prompt_tokens": 2}}


@pytest.fixture
def model(monkeypatch):
    monkeypatch.setattr(recipes, "_recipes", {RECIPE.name: RECIPE})
    generate = Mock(return_value=_reply("new"))
    monkeypatch.setattr(runner.gpt_handler, "generate_response", generate)
    return generate


@contextmanager
def _metered(metered):
    yield SimpleNamespace(metered=metered)


@pytest.fixture
def tracked_metering(monkeypatch):
    observers = []

    @contextmanager
    def observe():
        observer = SimpleNamespace(metered=False)
        observers.append(observer)
        yield observer

    monkeypatch.setattr(runner, "observe_usage", observe)
    return observers


@contextmanager
def _overlap(call, model, response, **options):
    """Hold the first turn until the waiter has taken its arrival snapshot."""
    entered = threading.Event()
    reading = threading.Event()
    release = threading.Event()

    def read():
        snapshot = call.checkpoint.read()
        reading.set()
        return snapshot

    def respond(*args, **kwargs):
        if model.call_count == 1:
            entered.set()
            assert release.wait(10)
            if isinstance(response, Exception):
                raise response
            return response
        return _reply("takeover")

    model.side_effect = respond
    waiter = replace(call, checkpoint=SimpleNamespace(read=read, save=call.checkpoint.save))
    with ThreadPoolExecutor(max_workers=2) as pool:
        first = pool.submit(_execute, call, **options)
        try:
            assert entered.wait(10)
            second = pool.submit(_execute, waiter, **options)
            assert reading.wait(10)
            model.assert_called_once()
            assert not first.done() and not second.done()
        finally:
            release.set()
        yield first, second


def test_two_callers_in_one_scope_pay_once_and_get_the_same_result(model):
    call = _call()
    with _overlap(call, model, _reply("译文")) as (first, second):
        assert first.result(timeout=10) == second.result(timeout=10) == "译文"
    model.assert_called_once()
    assert len(call.checkpoint.writes) == 1


def test_different_scopes_in_one_folder_pay_at_the_same_time(model):
    pair = threading.Barrier(2, timeout=10)

    def respond(messages, **kwargs):
        pair.wait()
        return _reply(messages[0]["content"])

    model.side_effect = respond
    with ThreadPoolExecutor(max_workers=2) as pool:
        results = [pool.submit(_execute, _call(key)) for key in ("a", "b")]
        assert [f.result(timeout=15) for f in results] == ["a", "b"]
    assert model.call_count == 2


def test_first_pay_error_reaches_only_its_caller_and_the_waiter_pays(model):
    error = RuntimeError("model failed")
    with _overlap(_call(), model, error) as (first, second):
        with pytest.raises(CallFailed, match="^model failed$") as caught:
            first.result(timeout=10)
        assert caught.value.__cause__ is error
        assert second.result(timeout=10) == "takeover"
    assert model.call_count == 2


def test_killed_holder_process_releases_the_scope_lock(model):
    call = _call()
    backend_directory = Path(__file__).resolve().parents[2]
    script = (
        "import os, time\n"
        "from app.persistence.locking import held_lock\n"
        "from app.persistence.paid_attempts import start_attempt\n"
        "with held_lock(os.environ['HELD_LOCK_NAME']):\n"
        "    start_attempt(os.environ['ATTEMPT'])\n"
        "    os.write(1, b'acquired\\n')\n"
        "    time.sleep(60)\n"
    )
    environment = os.environ.copy()
    environment["ATTEMPT"] = call.attempt
    environment["HELD_LOCK_NAME"] = f"paid-call:{call.scope}"
    environment["PERSISTENCE_BACKEND"] = "sqlalchemy"
    existing_path = environment.get("PYTHONPATH")
    environment["PYTHONPATH"] = (
        f"{backend_directory}{os.pathsep}{existing_path}" if existing_path else str(backend_directory)
    )
    reading = threading.Event()

    def read():
        reading.set()
        return call.checkpoint.saved

    call.checkpoint.read = read
    model.return_value = _reply("from parent")
    with ThreadPoolExecutor(max_workers=1) as pool, subprocess.Popen(
        [sys.executable, "-u", "-c", script],
        cwd=str(backend_directory),
        env=environment,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
    ) as child:
        try:
            ready, _, _ = select.select([child.stdout], [], [], 15)
            assert ready, "child did not acquire the lock in time"
            assert child.stdout.readline().strip() == b"acquired"
            parent = pool.submit(_execute, call)
            assert reading.wait(10)
            model.assert_not_called()
        finally:
            child.kill()
            child.wait(10)
        with pytest.raises(CallFailed) as caught:
            parent.result(timeout=10)
        assert str(caught.value) == INTERRUPTED
        model.assert_not_called()
    assert _execute(call) == "from parent"
    model.assert_called_once()


def test_waiting_past_the_limit_raises_named_lock_timeout_without_paying(monkeypatch, model):
    call = _call()
    name = f"paid-call:{call.scope}"
    monkeypatch.setattr(runner, "SHARED_CALL_WAIT_SECONDS", 0.2)
    monkeypatch.setattr(locking, "HELD_LOCK_POLL_SECONDS", 0.2)
    with locking.held_lock(name), pytest.raises(NamedLockTimeout) as raised:
        _execute(call)
    assert raised.value.name == name
    model.assert_not_called()


@pytest.mark.parametrize("backend", ["postgresql", "sqlite", "data_api"])
def test_interrupted_attempt_probe_does_not_wait_for_the_holder(backend, monkeypatch, model):
    from app.persistence import task_jobs
    from tests.learning.conftest import SQL_DIRECTORY, scratch_data_api_database

    call = _call(saved=SavedResult("ready", "v1"))
    name = f"paid-call:{call.scope}"
    with ExitStack() as stack:
        if backend == "data_api":
            database = stack.enter_context(scratch_data_api_database(SQL_DIRECTORY / "0050_translation_attempts.sql"))
            monkeypatch.setattr(task_jobs, "_database", lambda: database)
            monkeypatch.setattr(paid_attempts, "_database", lambda: database)
            monkeypatch.setattr(locking.settings, "PERSISTENCE_BACKEND", "data_api")
        elif backend == "sqlite":
            monkeypatch.setattr(locking, "engine", create_engine("sqlite://"))
        paid_attempts.start_attempt(call.attempt)
        with ThreadPoolExecutor(max_workers=1) as pool, locking.held_lock(name):
            started = time.monotonic()
            with pytest.raises(NamedLockTimeout), locking.held_lock(name, wait=False):
                pytest.fail("two holders acquired the same lock")
            assert time.monotonic() - started < 1
            assert pool.submit(_execute, call).result(timeout=1) == "ready"
        with locking.held_lock(name, wait=False):
            pass
    model.assert_not_called()


@pytest.mark.parametrize("replacing", [False, True])
def test_a_waiter_arriving_while_the_paid_reply_is_saved_does_not_pay_again(model, replacing):
    call = _call(saved=SavedResult("old", "v1") if replacing else SavedResult(), replace=replacing)
    document = threading.Lock()
    arrived = threading.Event()
    second = None

    def read_second():
        arrived.set()
        with document:
            return call.checkpoint.read()

    def save(result):
        nonlocal second
        with document:
            waiter = replace(call, checkpoint=SimpleNamespace(read=read_second, save=call.checkpoint.save))
            second = pool.submit(_execute, waiter)
            assert arrived.wait(10)
            call.checkpoint.saved = SavedResult(result.value, "v2")

    call.checkpoint.save = save
    with ThreadPoolExecutor(max_workers=1) as pool:
        assert _execute(call) == "new"
        assert second.result(timeout=10) == "new"
    model.assert_called_once()


def test_overlapping_call_record_outage_preserves_the_original_result(monkeypatch, model):
    record = Mock(side_effect=paid_attempts.PaidAttemptError("outage"))
    monkeypatch.setattr(paid_attempts, "record_outcome", record)
    monkeypatch.setattr(runner, "observe_usage", lambda: _metered(True))
    assert _execute(_call()) == "new"
    assert record.call_count == 3
    model.assert_called_once()


def test_overlapping_call_during_backfill_shares_the_paid_replacement(model):
    call = _call(saved=SavedResult("old", "v1", "new", "v1"), replace=True)
    reading = threading.Event()
    saved = threading.Event()
    waiter = None

    def blocked_read():
        reading.set()
        assert saved.wait(10)
        return call.checkpoint.saved

    def save(result):
        nonlocal waiter
        assert result.reused and result.value == "new"
        waiter = pool.submit(_execute, replace(call, checkpoint=SimpleNamespace(read=blocked_read, save=save)))
        assert reading.wait(10)
        call.checkpoint.saved = SavedResult(result.value, "v2")
        saved.set()

    call.checkpoint.save = Mock(side_effect=save)
    with ThreadPoolExecutor(max_workers=1) as pool:
        assert _execute(call) == "new"
        assert waiter is not None
        assert waiter.result(timeout=10) == "new"
    call.checkpoint.save.assert_called_once()
    model.assert_not_called()


def test_replace_reuses_a_paid_reply_whose_save_failed(model):
    call = _call(saved=SavedResult("old", "v1", "new", "v1"), replace=True)
    assert _execute(call) == "new"
    assert call.checkpoint.writes == [Outcome("item", "item", "new", reused=True)]
    model.assert_not_called()


def test_replace_ignores_a_paid_first_result_whose_save_failed(model):
    call = _call(saved=SavedResult(paid="first"), replace=True)
    assert _execute(call) == "new"
    assert not call.checkpoint.writes[0].reused
    model.assert_called_once()


def test_normal_call_reuses_a_paid_first_result_whose_save_failed(model):
    call = _call(saved=SavedResult(paid="first"))
    assert _execute(call) == "first"
    assert call.checkpoint.writes == [Outcome("item", "item", "first", reused=True)]
    model.assert_not_called()


def test_normal_call_ignores_a_pending_replacement_reply(model):
    stored = _call(saved=SavedResult("old", "v1", "new", "v1"))
    assert _execute(stored) == "old"
    assert stored.checkpoint.writes == []
    model.assert_not_called()
    missing = _call(saved=SavedResult(paid="replacement", paid_replaces="v1"))
    assert _execute(missing) == "new"
    assert not missing.checkpoint.writes[0].reused
    model.assert_called_once()


def test_a_metered_failure_is_shared_with_a_waiter_and_an_explicit_retry_pays(monkeypatch, model):
    call = _call()
    monkeypatch.setattr(runner, "observe_usage", lambda: _metered(True))
    truncated = {"choices": [{"message": {"content": "half"}, "finish_reason": "length"}]}
    with _overlap(call, model, truncated) as pair:
        for future in pair:
            with pytest.raises(StepFailed) as caught:
                future.result(timeout=10)
            assert str(caught.value) == "item: Reply truncated (length)"
    model.assert_called_once()
    assert call.checkpoint.writes == []
    assert _execute(call) == "takeover"
    assert model.call_count == 2


def test_an_unmetered_failure_is_cleared_so_the_waiter_pays(monkeypatch, model):
    call = _call()
    monkeypatch.setattr(runner, "observe_usage", lambda: _metered(False))
    clear = Mock(wraps=paid_attempts.clear_attempt)
    monkeypatch.setattr(paid_attempts, "clear_attempt", clear)
    with _overlap(call, model, RuntimeError("provider down")) as (first, second):
        with pytest.raises(CallFailed, match="^provider down$"):
            first.result(timeout=10)
        assert second.result(timeout=10) == "takeover"
    clear.assert_called_once()
    assert clear.call_args.args[0] == call.attempt
    assert model.call_count == 2


def test_a_http_exception_failure_is_recorded_by_its_detail(monkeypatch, model):
    call = _call()
    error = HTTPException(status_code=502, detail="Upstream failed")
    monkeypatch.setattr(runner, "observe_usage", lambda: _metered(True))
    model.side_effect = error
    with pytest.raises(CallFailed) as caught:
        _execute(call)
    assert caught.value.__cause__ is error
    recorded = paid_attempts.read_attempt(call.attempt)
    assert (recorded.failure, recorded.outcome) == ("Upstream failed", "failed")
    model.assert_called_once()


def test_rejected_reply_only_fails_its_own_call(model):
    calls = [_call(key) for key in "abc"]
    model.side_effect = [_reply("A"), _reply(" "), _reply("C")]
    with _start(concurrency=1) as run:
        with pytest.raises(StepFailed, match="b: Empty reply"):
            run.execute(calls)
        first, rejected, last = run.outcomes["answer"]
        assert (first.value, last.value) == ("A", "C")
        assert (rejected.status, rejected.rejected, rejected.replies) == ("failed", True, 1)
        assert run.usage.input_tokens == 6
    assert calls[1].checkpoint.writes == []
    assert model.call_count == 3


@pytest.mark.parametrize("failure", ["call", "read", "save"])
def test_fatal_failure_stops_the_queue(model, failure):
    calls = [_call(key) for key in "abc"]
    error = ValueError("broken")
    if failure == "call":
        model.side_effect = [_reply("A"), error]
    else:
        setattr(calls[1].checkpoint, failure, Mock(side_effect=error))
    with _start(concurrency=1) as run, pytest.raises(CallFailed if failure == "call" else ValueError) as caught:
        run.execute(calls)
    assert (caught.value.__cause__ if failure == "call" else caught.value) is error
    assert len(calls[0].checkpoint.writes) == 1
    assert calls[2].checkpoint.writes == []
    assert model.call_count == (1 if failure == "read" else 2)
    record = paid_attempts.read_attempt(calls[1].attempt)
    if failure == "save":
        assert (record.outcome, record.failure) == ("failed", "broken")
    else:
        assert record is None


def test_cancel_keeps_completed_results_and_resumes_only_remaining_calls(model):
    calls = [_call(key) for key in "abc"]
    stop = threading.Event()

    def answer(messages, **kwargs):
        stop.set()
        return _reply(messages[0]["content"])

    model.side_effect = answer
    with _start(concurrency=1, should_stop=stop.is_set) as run, pytest.raises(asyncio.CancelledError):
        run.execute(calls)
    model.assert_called_once()
    assert [len(call.checkpoint.writes) for call in calls] == [1, 0, 0]
    with _start(concurrency=1) as run:
        assert run.execute(calls) == ["a", "b", "c"]
        assert [o.reused for o in run.outcomes["answer"]] == [True, False, False]
    assert [c.kwargs["messages"] for c in model.call_args_list] == [_messages(k) for k in "abc"]


def test_cancel_while_waiting_for_the_scope_lock(model, monkeypatch):
    call = _call()
    monkeypatch.setattr(locking, "HELD_LOCK_POLL_SECONDS", 0.2)
    stop = threading.Event()
    reading = threading.Event()

    def read():
        reading.set()
        return SavedResult()

    call.checkpoint.read = read
    with ThreadPoolExecutor(max_workers=1) as pool, locking.held_lock(f"paid-call:{call.scope}"):
        future = pool.submit(_execute, call, should_stop=stop.is_set)
        assert reading.wait(10)
        stop.set()
        with pytest.raises(asyncio.CancelledError):
            future.result(timeout=5)
    model.assert_not_called()


@pytest.mark.parametrize("source", ["agent:claude", "agent:codex"])
def test_external_agent_rejection_is_shared_through_the_gateway(model, source):
    call = _call()
    with _overlap(call, model, _reply(" "), endpoint=source) as pair:
        for future in pair:
            with pytest.raises(StepFailed, match="item: Empty reply"):
                future.result(timeout=10)
    assert paid_attempts.read_attempt(call.attempt).outcome == "rejected"
    model.assert_called_once()
    assert model.call_args.kwargs["provider_id"] == source


def _two_questions(ask):
    return ask(_messages("first"), str) + ask(_messages("second"), str)


def test_a_no_reply_second_question_keeps_the_first_reply(model):
    def work(ask):
        first = ask(_messages("first"), str)
        try:
            second = ask(_messages("second"), str)
        except CallFailed as exc:
            raise runner.ReplyRejected(runner.EMPTY) from exc
        return first + second

    call = replace(_call(), work=work)
    model.side_effect = [_reply("A"), {}]
    with pytest.raises(StepFailed, match="Empty reply"):
        _execute(call)
    assert model.call_count == 2
    assert list(paid_attempts.read_replies(call.attempt).values()) == ["A"]

    def second_only(messages, **kwargs):
        assert messages == _messages("second")
        return _reply("B")

    model.side_effect = second_only
    assert _execute(call) == "AB"
    assert model.call_count == 3
    assert paid_attempts.read_replies(call.attempt) == {}


def test_a_failed_first_reply_write_recovers_and_keeps_the_first_two_questions(monkeypatch, model):
    failures = {"left": 1}
    real_keep = paid_attempts.keep_reply

    def keep_once_failing(*args):
        if failures["left"]:
            failures["left"] -= 1
            raise paid_attempts.PaidAttemptError("write failed")
        return real_keep(*args)

    monkeypatch.setattr(paid_attempts, "keep_reply", keep_once_failing)

    def work(ask):
        return (
            ask(_messages("first"), str)
            + ask(_messages("second"), str)
            + ask(_messages("third"), str)
        )

    call = replace(_call(), work=work)
    error = TimeoutError("offline")
    model.side_effect = [_reply("A"), _reply("B"), error]
    with pytest.raises(CallFailed) as caught:
        _execute(call)
    assert caught.value.paid is False
    assert caught.value.__cause__ is error
    assert paid_attempts.read_attempt(call.attempt) is None
    assert sorted(paid_attempts.read_replies(call.attempt).values()) == ["A", "B"]

    def third_only(messages, **kwargs):
        assert messages == _messages("third")
        return _reply("C")

    model.side_effect = third_only
    assert _execute(call) == "ABC"
    assert model.call_count == 4
    assert paid_attempts.read_replies(call.attempt) == {}


def test_second_question_fails_after_a_paid_reply(model, tracked_metering):
    call = replace(_call(), work=_two_questions)
    error = TimeoutError("offline")

    def respond(messages, **kwargs):
        if messages[0]["content"] == "second":
            tracked_metering[-1].metered = True
            raise error
        return _reply("A")

    model.side_effect = respond
    with _start() as run, pytest.raises(CallFailed) as caught:
        run.execute([call])
    assert caught.value.paid is True
    assert caught.value.__cause__ is error
    assert run.usage.input_tokens == 2
    assert call.checkpoint.writes == []
    record = paid_attempts.read_attempt(call.attempt)
    assert (record.outcome, record.failure) == ("failed", "offline")

    def second_only(messages, **kwargs):
        assert messages == _messages("second")
        return _reply("B")

    model.side_effect = second_only
    assert _execute(call) == "AB"
    assert model.call_count == 3
    assert paid_attempts.read_replies(call.attempt) == {}


def test_an_unmetered_second_question_failure_clears_the_attempt_and_retries_only_it(model, tracked_metering):
    call = replace(_call(), work=_two_questions)
    error = TimeoutError("offline")
    model.side_effect = [_reply("A"), error]
    with _start() as run, pytest.raises(CallFailed) as caught:
        run.execute([call])
    assert caught.value.paid is False
    assert caught.value.__cause__ is error
    assert run.usage.input_tokens == 2
    assert paid_attempts.read_attempt(call.attempt) is None
    assert list(paid_attempts.read_replies(call.attempt).values()) == ["A"]

    def second_only(messages, **kwargs):
        assert messages == _messages("second")
        return _reply("B")

    model.side_effect = second_only
    assert _execute(call) == "AB"
    assert model.call_count == 3
    assert paid_attempts.read_replies(call.attempt) == {}


def test_an_unmetered_second_question_failure_lets_a_waiter_take_over_with_the_first_reply(model, tracked_metering):
    call = replace(_call(), work=_two_questions)
    entered = threading.Event()
    release = threading.Event()
    reading = threading.Event()

    def read():
        snapshot = call.checkpoint.read()
        reading.set()
        return snapshot

    def respond(messages, **kwargs):
        content = messages[0]["content"]
        if content == "first":
            return _reply("A")
        if model.call_count == 2:
            entered.set()
            assert release.wait(10)
            raise TimeoutError("offline")
        return _reply("B")

    model.side_effect = respond
    waiter = replace(call, checkpoint=SimpleNamespace(read=read, save=call.checkpoint.save))
    with ThreadPoolExecutor(max_workers=2) as pool:
        first = pool.submit(_execute, call)
        try:
            assert entered.wait(10)
            second = pool.submit(_execute, waiter)
            assert reading.wait(10)
            assert not first.done() and not second.done()
        finally:
            release.set()
        with pytest.raises(CallFailed) as caught:
            first.result(timeout=10)
        assert caught.value.paid is False
        assert second.result(timeout=10) == "AB"
    assert [call.kwargs["messages"] for call in model.call_args_list] == [
        _messages("first"),
        _messages("second"),
        _messages("second"),
    ]
    assert paid_attempts.read_attempt(call.attempt).outcome == "succeeded"
    assert paid_attempts.read_replies(call.attempt) == {}


def test_a_post_ask_rejection_forgets_kept_replies_and_retries_every_question(model, tracked_metering):
    runs = {"work": 0}

    def work(ask):
        first = ask(_messages("first"), str)
        second = ask(_messages("second"), str)
        runs["work"] += 1
        if runs["work"] == 1:
            raise ValueError("formula mismatch")
        return first + second

    call = replace(_call(), work=work)
    model.side_effect = [_reply("A"), _reply("B")]
    with pytest.raises(StepFailed, match="formula mismatch"):
        _execute(call)
    assert model.call_count == 2
    assert paid_attempts.read_replies(call.attempt) == {}
    assert paid_attempts.read_attempt(call.attempt).outcome == "rejected"

    model.side_effect = [_reply("C"), _reply("D")]
    assert _execute(call) == "CD"
    assert [call.kwargs["messages"] for call in model.call_args_list] == [
        _messages("first"),
        _messages("second"),
        _messages("first"),
        _messages("second"),
    ]
    assert paid_attempts.read_replies(call.attempt) == {}


def test_changing_the_model_does_not_reuse_stored_replies(model, tracked_metering):
    call = replace(_call(), work=_two_questions)
    model.side_effect = [_reply("A"), TimeoutError("offline")]
    with pytest.raises(CallFailed) as caught:
        _execute(call, model="model-a")
    assert caught.value.paid is False
    assert list(paid_attempts.read_replies(call.attempt).values()) == ["A"]

    model.side_effect = [_reply("C"), _reply("D")]
    assert _execute(call, model="model-b") == "CD"
    assert [call.kwargs["messages"] for call in model.call_args_list[2:]] == [
        _messages("first"),
        _messages("second"),
    ]
    assert model.call_count == 4
    assert paid_attempts.read_replies(call.attempt) == {}


def test_a_failed_reply_write_does_not_fail_the_call(monkeypatch, model, tracked_metering):
    keep = Mock(side_effect=paid_attempts.PaidAttemptError("write failed"))
    forget = Mock(wraps=paid_attempts.forget_replies)
    monkeypatch.setattr(paid_attempts, "keep_reply", keep)
    monkeypatch.setattr(paid_attempts, "forget_replies", forget)
    call = replace(_call(), work=_two_questions)
    model.side_effect = [_reply("A"), _reply("B")]
    assert _execute(call) == "AB"
    keep.assert_called_once()
    forget.assert_not_called()
    assert model.call_count == 2


def test_each_question_has_its_own_retry_budget(monkeypatch, model):
    monkeypatch.setitem(recipes._recipes, RECIPE.name, replace(RECIPE, steps=(replace(STEP, attempts=2),)))
    call = replace(_call(), work=_two_questions)
    model.side_effect = [_reply(" "), _reply("A"), TimeoutError("offline"), _reply("B")]
    assert _execute(call) == "AB"
    (result,) = call.checkpoint.writes
    assert (result.attempts, result.replies, result.usage.input_tokens) == (4, 3, 6)
    assert model.call_count == 4
    assert "Empty reply" in model.call_args_list[1].kwargs["messages"][-1]["content"]
    assert model.call_args_list[2].kwargs["messages"] == _messages("second")


def test_choose_model_once_for_parallel_calls_and_skip_it_on_reuse(model):
    choose = Mock(return_value=("endpoint", "chosen"))
    calls = [_call("a"), _call("b")]
    with _start(choose_model=choose) as run:
        choose.assert_not_called()
        assert run.execute(calls) == ["new", "new"]
        assert (run.options.endpoint, run.options.model) == ("endpoint", "chosen")
    choose.assert_called_once()
    assert model.call_count == 2
    for request in model.call_args_list:
        assert request.kwargs["provider_id"] == "endpoint"
        assert request.kwargs["model"] == "chosen"
        assert request.kwargs["max_tokens"] is None
    choose.reset_mock()
    with _start(choose_model=choose) as run:
        paid = _call(saved=SavedResult(paid="paid"))
        free = replace(_call(), work=lambda ask: "free")
        assert run.execute([*calls, paid, free]) == ["new", "new", "paid", "free"]
    choose.assert_not_called()
    assert model.call_count == 2


def test_choose_model_failure_is_propagated_once(model):
    error = ValueError("missing model")
    choose = Mock(side_effect=error)
    with _start(choose_model=choose) as run, pytest.raises(ValueError) as caught:
        run.execute([_call("a"), _call("b")])
    assert caught.value is error
    choose.assert_called_once()
    model.assert_not_called()


def test_step_call_requires_an_exclusive_recipe(model):
    with _start() as run, pytest.raises(RecipeDeclarationError, match="StepCall"):
        run.execute([_call(), StepCall("b", "b", _messages("b"), str)])
    model.assert_not_called()


@pytest.mark.parametrize("error", [{"message": "upstream error"}, {}])
def test_model_error_body_fails_the_call(model, error):
    model.return_value = {**_reply("invalid"), "error": error}
    with pytest.raises(CallFailed, match="The model returned an error") as caught:
        _execute(_call())
    assert isinstance(caught.value.__cause__, RuntimeError)
    model.assert_called_once()


@pytest.mark.parametrize("body", [{}, *({"choices": x} for x in (None, {}, [], [1], [{}], [{"message": 1}]))])
def test_a_response_without_a_message_fails_the_call(model, body):
    model.return_value = body
    with pytest.raises(CallFailed, match="no message") as caught:
        _execute(_call())
    assert isinstance(caught.value.__cause__, runner.NoReply)
    model.assert_called_once()


@pytest.mark.parametrize("body", [_reply([]), _reply(None)])
def test_a_message_without_text_is_an_empty_reply(model, body):
    model.return_value = body
    with pytest.raises(StepFailed, match="item: Empty reply"):
        _execute(_call())
    model.assert_called_once()


def test_backfill_save_failure_stays_paid(model):
    call = _call(saved=SavedResult(paid="pending"))
    error = ValueError("write failed")
    call.checkpoint.save = Mock(side_effect=error)
    with pytest.raises(ValueError) as caught:
        _execute(call)
    assert caught.value is error
    record = paid_attempts.read_attempt(call.attempt)
    assert (record.outcome, record.failure) == ("failed", "write failed")
    model.assert_not_called()


def test_cancel_during_model_selection_stops_the_call(model):
    stop = threading.Event()

    def choose():
        stop.set()
        return "endpoint", "chosen"

    with pytest.raises(asyncio.CancelledError):
        _execute(_call(), should_stop=stop.is_set, choose_model=choose)
    model.assert_not_called()
