"""Execute a recommended recipe with locks for the whole run or individual results."""

from __future__ import annotations

import asyncio
import contextvars
import hashlib
import json
import re
import threading
import time
from collections.abc import Callable, Iterator, Mapping, Sequence
from concurrent.futures import ThreadPoolExecutor, wait
from contextlib import ExitStack, contextmanager, suppress
from dataclasses import dataclass, field, replace
from functools import partial
from typing import Any, Literal, Protocol

import json_repair
from fastapi import HTTPException
from pydantic import ValidationError

from app.core.config import settings
from app.gateway import billing
from app.gateway.billing import CallAttribution, observe_usage
from app.gateway.errors import (
    AgentProviderError,
    BillingBlockedError,
    EndpointNotConfiguredError,
    GatewayError,
    GatewayNotFoundError,
    InsufficientBalanceError,
    UpstreamError,
)
from app.kernel.artifacts import workspace_for_task_folder
from app.kernel.projection_locks import paid_stage_lock
from app.kernel.recipes import Recipe, RecipeDeclarationError, Step, get_recipe
from app.llm.base_service import reasoning_effort_for
from app.llm.endpoint_config_service import EndpointNotFoundError
from app.llm.gpt_handler import gpt_handler
from app.llm.model_source import agent_provider_id
from app.llm.reply import MODEL_ERROR, NO_REPLY, reply_problem
from app.llm.usage import Usage
from app.persistence import paid_attempts
from app.persistence.locking import NamedLockTimeout, held_lock
from app.shared.agents_bridge import AgentBridgeError, run_agent_stream
from app.shared.logger import get_logger
from app.shared.path_helper import StorageReadError, StorageWriteError

logger = get_logger(__name__)

_ENDPOINT_REFUSALS = (GatewayNotFoundError, EndpointNotConfiguredError)
_FATAL_CALL_ERRORS = (BillingBlockedError, EndpointNotFoundError, GatewayNotFoundError)

EMPTY = "Empty reply"
INTERRUPTED = "The earlier request ended without a result. Please try again"
SHARED_CALL_WAIT_SECONDS = 600
TOOLS_PROVIDER_MESSAGE = "This step needs the built-in pi Provider"
_RETRYABLE = re.compile(r"\b(429|5\d\d)\b|rate.?limit|overloaded", re.I)
# Network and timeout text can describe a delivered call, so retrying needs an attempt with no gateway call.
_RETRYABLE_UNSTARTED = re.compile(
    r"\b(429|5\d\d)\b|rate.?limit|overloaded|time(d)?.?out|could not finish|ECONNRESET|socket|fetch failed|terminated",
    re.I,
)


class CallFailed(RuntimeError):
    """A model call failed before producing a reply."""

    def __init__(self, message: str | None, *, paid: bool = False):
        super().__init__(message)
        self.paid = paid


class NoReply(RuntimeError):
    """The response carried no candidate message, so there is nothing to judge or keep."""


class RunDeadlineExceeded(TimeoutError):
    """A run reached ``RunOptions.deadline`` before its work finished."""


class ReplyRejected(Exception):
    def __init__(self, problem: str, *, reply: str = "", usage: Usage | None = None):
        super().__init__(problem)
        self.problem = problem
        self.reply = reply
        self.usage = usage


class StepFailed(RuntimeError):
    """A requested result depends on a failed call."""


@dataclass
class Outcome:
    key: str
    label: str = ""
    value: Any = None
    status: Literal["done", "fallback", "failed", "skipped"] = "done"
    reused: bool = False
    attempts: int = 0
    usage: Usage = field(default_factory=Usage)
    error: str | None = None
    fingerprint: str = ""
    rejected: bool = False
    replies: int = 0
    cause: Any = None  # the original BaseException for a failed item; Any keeps checkpoint outcomes serializable
    latency_s: float = 0.0


class Checkpoint(Protocol):
    def load(self, fingerprint: str) -> Outcome | None: ...
    def save(self, outcome: Outcome) -> None: ...


@dataclass(frozen=True)
class AgentTools:
    names: tuple[str, ...]
    context: Callable[[int], dict[str, Any]]
    read: Callable[[int, dict[str, Any], AgentBridgeError | None], Any]
    max_turns: int
    timeout: float
    on_event: Callable[[dict[str, Any]], None] | None = None


class Ask(Protocol):
    def __call__(
        self, messages: list[dict], accept: Callable[[Any], Any], tools: AgentTools | None = None
    ) -> Any: ...


class _GatewayRefusal:
    """Remember loopback gateway refusals and the latest gateway error for one attempt."""

    def __init__(self, parent: _GatewayRefusal | None = None) -> None:
        self._parent = parent
        self._lock = threading.Lock()
        self.refusal: Callable[[], GatewayError] | None = None
        self.error: GatewayError | None = None
        self.attempted = False

    def authorize(self) -> None:
        if self._parent is not None:
            self._parent.authorize()
        if self.refusal is not None:
            raise self.refusal()

    def opened(self, abort: Any) -> None:
        with self._lock:
            self.attempted = True

    def finished(
        self, usage: dict[str, Any] | None, amount: float | None, error: GatewayError | None
    ) -> None:
        with self._lock:
            self.attempted = True
            if error is not None:
                self.error = error
            if isinstance(error, _ENDPOINT_REFUSALS):
                self.refusal = partial(type(error), error.message)
                if self._parent is not None:
                    self._parent.refusal = self.refusal


@dataclass(frozen=True)
class StepCall:
    key: str
    label: str
    messages: list[dict]
    accept: Callable[[Any], Any]
    checkpoint: Checkpoint | None = None
    fallback: Callable[[], Any] | None = None
    fingerprint: str | None = None
    tools: AgentTools | None = None
    done: Callable[[Outcome], None] | None = None


@dataclass(frozen=True)
class StepWork:
    key: str
    label: str
    work: Callable[[Ask], Any]
    fingerprint: str
    checkpoint: Checkpoint | None = None
    done: Callable[[Outcome], None] | None = None


@dataclass(frozen=True)
class SavedResult:
    value: Any = None
    version: str | None = None
    paid: Any = None
    paid_replaces: str | None = None


class SharedCheckpoint(Protocol):
    def read(self) -> SavedResult: ...
    def save(self, outcome: Outcome) -> None: ...


@dataclass(frozen=True)
class SharedCall:
    key: str
    label: str
    scope: str
    attempt: str
    work: Callable[[Ask], Any]
    checkpoint: SharedCheckpoint
    replace: bool = False


def call_fingerprint(messages: list[dict], model: str, effort: str | None) -> str:
    payload = json.dumps({"messages": messages, "model": model, "effort": effort}, ensure_ascii=False, sort_keys=True)
    return hashlib.sha256(payload.encode("utf-8")).hexdigest()


@dataclass(frozen=True)
class RunOptions:
    model: str = ""
    effort: str | None = "medium"
    endpoint: str | None = None
    clerk_user_id: str = ""
    task_id: str | None = None
    concurrency: int = 4
    retry_wait: float = 2.0
    on_progress: Callable[[str, int, int], None] = lambda step, done, total: None
    should_stop: Callable[[], bool] = lambda: False
    choose_model: Callable[[], tuple[str | None, str]] | None = None
    deadline: float | None = None


def balance_refusal(clerk_user_id: str | None) -> InsufficientBalanceError | None:
    """Resolve the balance refusal through the gateway helper that treats unreadable balances as no refusal."""
    return billing.balance_refusal(clerk_user_id)


def complete(
    messages: list[dict],
    model: str,
    effort: str | None,
    *,
    clerk_user_id: str,
    endpoint: str | None = None,
    purpose: str = "note_generation",
    max_tokens: int | None = 32_000,
    temperature: float = 1.0,
    json_schema: dict | None = None,
    task_id: str | None = None,
    cancel_event: threading.Event | None = None,
    timeout: float | None = None,
    deadline: float | None = None,
) -> tuple[str, Usage]:
    params: dict[str, Any] = {}
    if json_schema is not None:
        params["response_format"] = {"type": "json_schema", "json_schema": {"name": "reply", "schema": json_schema}}
    if effort := reasoning_effort_for(model, effort):
        params["reasoning_effort"] = effort
    if timeout is not None:
        params["timeout"] = timeout
    if deadline is not None:
        params["deadline"] = deadline
    response = gpt_handler.generate_response(
        clerk_user_id=clerk_user_id,
        provider_id=endpoint,
        messages=list(messages),
        model=model,
        attribution=CallAttribution(purpose, task_id=task_id),
        max_tokens=max_tokens,
        temperature=temperature,
        cancel_event=cancel_event,
        **params,
    )
    problem = reply_problem(response)
    choices = response.get("choices")
    choice = choices[0] if isinstance(choices, list) and choices and isinstance(choices[0], dict) else {}
    message = choice.get("message")
    content = message.get("content") if isinstance(message, dict) else None
    reply = content if isinstance(content, str) else ""
    if problem == MODEL_ERROR:
        logger.warning("Model returned an error for %s", purpose)
        raise RuntimeError(MODEL_ERROR)
    if problem == NO_REPLY:
        raise NoReply("The model response contained no message")
    usage = Usage.from_provider(model, response.get("usage") or {})
    if problem is not None:
        refusal = message.get("refusal") if isinstance(message, dict) else None
        raise ReplyRejected(problem, reply=reply or (refusal if isinstance(refusal, str) else ""), usage=usage)
    return reply, usage


def _parse(step: Step, reply: str) -> Any:
    if not reply.strip():
        raise ReplyRejected(EMPTY)
    if step.output is None:
        return reply
    text = re.sub(r"^\s*```(?:json)?\s*|\s*```\s*$", "", reply)
    try:
        return step.output.model_validate_json(text)
    except ValidationError:
        return step.output.model_validate(json_repair.loads(text))


def _failure_text(exc: BaseException) -> str:
    if isinstance(exc, CallFailed) and exc.__cause__ is not None:
        exc = exc.__cause__
    if isinstance(exc, HTTPException):
        return str(exc.detail)
    return str(exc)


def _cannot_resend(exc: BaseException) -> bool:
    """Whether resending the same request risks a second charge or a predictable rejection."""
    if isinstance(exc, NoReply):
        return True
    if isinstance(exc, RuntimeError) and str(exc) == MODEL_ERROR:
        return True
    if isinstance(exc, UpstreamError) and exc.upstream_status is not None:
        status = exc.upstream_status
        if 400 <= status < 500 and status not in {408, 409, 429}:
            return True
    if isinstance(exc, GatewayError):
        return not exc.resend_is_safe or (isinstance(exc, AgentProviderError) and not exc.retryable)
    return False


def _outcome_cause(exc: BaseException) -> BaseException | None:
    if isinstance(exc, CallFailed):
        return exc.__cause__
    return exc


def _ignore_event(_event: dict[str, Any]) -> None:
    return None


def _finish_attempt(attempt: str, attempt_id: str, outcome: str | None, failure: str | None = None) -> None:
    """Keep the scope lock through brief storage outages so waiters can see a paid outcome."""
    for remaining in (2, 1, 0):
        try:
            if outcome is None:
                paid_attempts.clear_attempt(attempt, attempt_id)
            else:
                paid_attempts.record_outcome(attempt, attempt_id, outcome, failure)
            return
        except Exception:
            if not remaining:
                logger.error("Failed to finish paid attempt %s", attempt_id, exc_info=True)
                return
            time.sleep(0.05)


def _prior_attempt_id(attempt: str, lock_name: str) -> str | None:
    """Identify work that ended before arrival, including an abandoned attempt."""
    arrived = paid_attempts.read_attempt(attempt)
    if arrived is None:
        return None
    if arrived.outcome is None:
        # An empty outcome can outlive the worker. Probe before a document read can block on its save.
        try:
            with held_lock(lock_name, wait=False):
                if paid_attempts.read_attempt(attempt) != arrived:
                    return None
        except NamedLockTimeout:
            return None
    return arrived.attempt_id


def _waited_run_succeeded(
    arrived: paid_attempts.PaidAttempt | None, current: paid_attempts.PaidAttempt | None
) -> bool:
    """A waiter reuses results only when the run that held the lock ended successfully."""
    if current is None or current.outcome != "succeeded":
        return False
    return arrived is None or arrived.outcome is None or arrived.attempt_id != current.attempt_id


@contextmanager
def recipe_run(
    name: str, folder: str, options: RunOptions, *, scope: str | None = None
) -> Iterator[RecipeRun]:
    recipe = get_recipe(name)
    if recipe is None:
        raise ValueError(f"Unknown recipe: {name}")
    run = RecipeRun(recipe, folder, options)
    if not recipe.exclusive:
        yield run
        return
    kind = name if scope is None else f"{name}:{scope}"
    attempt = f"recipe-run:{kind}:{workspace_for_task_folder(folder)}"

    def stop_waiting() -> bool:
        run._check_deadline()
        return options.should_stop()

    with ExitStack() as stack:
        try:
            stack.enter_context(paid_stage_lock(kind, folder, should_stop=options.should_stop, wait=False))
        except NamedLockTimeout:
            arrived = paid_attempts.read_attempt(attempt)
            stack.enter_context(paid_stage_lock(kind, folder, should_stop=stop_waiting, wait=True))
            run.overlapped = _waited_run_succeeded(arrived, paid_attempts.read_attempt(attempt))
        attempt_id = paid_attempts.start_attempt(attempt)
        try:
            yield run
        except BaseException as exc:
            _finish_attempt(attempt, attempt_id, "failed", _failure_text(exc))
            raise
        else:
            _finish_attempt(attempt, attempt_id, "succeeded")


class RecipeRun:
    def __init__(self, recipe: Recipe, folder: str, options: RunOptions, overlapped: bool = False):
        self.recipe, self.folder, self.options = recipe, folder, options
        self.inputs: Any = None
        self.outcomes: dict[str, list[Outcome]] = {}
        self.usage = Usage()
        self.timings: dict[str, tuple[float, float]] = {}
        self.failed_at: tuple[str, str] | None = None
        self.overlapped = overlapped
        self._lock = threading.Lock()
        self._error: BaseException | None = None
        self._model_error: BaseException | None = None
        self._stopped = threading.Event()
        self._cancel = threading.Event()
        self._env: dict[str, str] | None = None
        self._env_at = 0.0
        self._env_lock = threading.Lock()
        self._env_local = threading.local()
        self._env_source: tuple[str, str | None, CallAttribution] | None = None
        self._agent_observer = _GatewayRefusal()

    def values(self, step: str) -> list:
        results = self.outcomes[step]
        for result in results:
            if result.status == "failed":
                raise StepFailed(f"{result.label or result.key}: {result.error}")
        return [result.value for result in results]

    def value(self, step: str) -> Any:
        (value,) = self.values(step)
        return value

    def _check(self) -> None:
        if self.options.should_stop():
            self._cancel.set()
            raise asyncio.CancelledError

    def _expired(self) -> bool:
        deadline = self.options.deadline
        return deadline is not None and time.monotonic() >= deadline

    def _deadline_error(self) -> RunDeadlineExceeded:
        return RunDeadlineExceeded("The run exceeded its deadline")

    def _check_deadline(self) -> None:
        if self._expired():
            raise self._deadline_error()

    def timeout(self, limit: float) -> float:
        if self.options.deadline is None:
            return limit
        remaining = self.options.deadline - time.monotonic()
        if remaining <= 0:
            raise self._deadline_error()
        return min(limit, remaining)

    def agent_env(self) -> dict[str, str]:
        attempt_observer = getattr(self._env_local, "observer", None)
        with self._env_lock:
            from app.gateway import agent_server
            from app.gateway.core import prepare_chat

            now = time.monotonic()
            ttl = float(agent_server.BINDING_TTL_SECONDS)
            if self._env is None or now - self._env_at >= ttl / 2:
                opts = self.options
                if opts.choose_model is not None:
                    self._choose_model()
                    opts = self.options
                attribution = CallAttribution(self.recipe.purpose, task_id=opts.task_id)
                prepared = prepare_chat(opts.clerk_user_id, opts.endpoint, opts.model, attribution=attribution)
                self._env_source = (
                    opts.clerk_user_id,
                    prepared.provider_id if settings.is_local_mode else opts.endpoint,
                    attribution,
                )
                self._env = agent_server.agent_env(
                    opts.clerk_user_id,
                    self._env_source[1],
                    attribution=attribution,
                    observer=self._agent_observer,
                )
                self._env_at = now
            if attempt_observer is None:
                return dict(self._env)
            assert self._env_source is not None
            clerk_user_id, provider_id, attribution = self._env_source
            return agent_server.agent_env(
                clerk_user_id,
                provider_id,
                attribution=attribution,
                observer=attempt_observer,
            )

    def _fail_at(self, step: str, key: str) -> None:
        with self._lock:
            if self.failed_at is None:
                self.failed_at = (step, key)

    def _stop(self, error: BaseException, location: tuple[str, str] | None = None) -> None:
        with self._lock:
            if self._error is None:
                self._error = error
                if location is not None and self.failed_at is None:
                    self.failed_at = location
                self._stopped.set()
                # Only explicit cancellation should interrupt an already paid daemon turn.
                if isinstance(error, asyncio.CancelledError):
                    self._cancel.set()

    def execute(
        self,
        inputs: Any,
        *,
        given: Mapping[str, Any] | None = None,
        until: str | None = None,
    ) -> Any:
        self.inputs = inputs
        names = [step.name for step in self.recipe.steps]
        supplied = dict(given or {})
        for name in (*supplied, *((until,) if until is not None else ())):
            if name not in names:
                raise ValueError(f"Unknown step: {name}")
        stop_index = len(names) - 1 if until is None else names.index(until)
        completed: str | None = None
        start_index = 0
        if supplied:
            last_given = max(names.index(name) for name in supplied)
            completed = names[last_given]
            start_index = last_given + 1
            if start_index >= len(names) or stop_index < start_index:
                raise ValueError("No steps remain to execute")
            for name, value in supplied.items():
                self.outcomes[name] = [Outcome(name, value=value, reused=True)]
        for step in self.recipe.steps[start_index : stop_index + 1]:
            self._check()
            if self._expired():
                self._fail_at(completed or step.name, "")
                raise self._deadline_error()
            started = time.time()
            if step.compute is not None:
                self.options.on_progress(step.name, 0, 1)
            try:
                try:
                    if step.compute is not None:
                        result = step.compute(self)
                    else:
                        assert step.plan is not None
                        items = step.plan(self)
                except StepFailed as exc:
                    self.outcomes[step.name] = [Outcome(step.name, status="failed", error=str(exc), cause=exc)]
                else:
                    if step.compute is not None:
                        self.outcomes[step.name] = [Outcome(step.name, value=result)]
                        self.options.on_progress(step.name, 1, 1)
                    else:
                        self.outcomes[step.name] = self._parallel(step, items)
            finally:
                self.timings[step.name] = (started, time.time())
            completed = step.name
        self._check()
        target = until if until is not None else names[-1]
        return self.value(target) if len(self.outcomes[target]) == 1 else self.values(target)

    def _parallel(
        self, step: Step, items: Sequence[StepCall | StepWork | SharedCall | Outcome]
    ) -> list[Outcome]:
        if not self.recipe.exclusive:
            for item in items:
                if isinstance(item, StepCall):
                    raise RecipeDeclarationError(f"{self.recipe.name}: StepCall requires an exclusive recipe")
                if isinstance(item, StepWork):
                    raise RecipeDeclarationError(f"{self.recipe.name}: StepWork requires an exclusive recipe")
        total, done = len(items), 0
        progress_lock = threading.Lock()
        self.options.on_progress(step.name, 0, total)

        def worker(item: StepCall | StepWork | SharedCall | Outcome) -> Outcome:
            nonlocal done
            try:
                if self._stopped.is_set():
                    raise asyncio.CancelledError
                self._check()
                self._check_deadline()
                if isinstance(item, SharedCall):
                    result = self._shared(step, item)
                elif isinstance(item, (StepCall, StepWork)):
                    result = self._call(step, item)
                else:
                    result = item
                with progress_lock:
                    done += 1
                    self.options.on_progress(step.name, done, total)
                return result
            except BaseException as exc:
                self._stop(exc, (step.name, item.key))
                raise

        with ThreadPoolExecutor(max_workers=max(1, self.options.concurrency)) as pool:
            futures = [pool.submit(contextvars.copy_context().run, worker, item) for item in items]
            try:
                while True:
                    self._check()
                    if self._expired():
                        first = next(
                            (item for item, future in zip(items, futures, strict=True) if not future.done()),
                            None,
                        )
                        location = (step.name, first.key) if first is not None else None
                        self._stop(self._deadline_error(), location)
                        for future in futures:
                            future.cancel()
                        break
                    timeout = 1.0
                    if self.options.deadline is not None:
                        timeout = min(1.0, max(0.0, self.options.deadline - time.monotonic()))
                    if not wait(futures, timeout=timeout).not_done:
                        break
            except BaseException as exc:
                self._stop(exc)
        if self._error is not None:
            raise self._error
        return [future.result() for future in futures]

    def _record(self, outcome: Outcome, usage: Usage | None) -> None:
        outcome.replies += 1
        if usage is not None:
            self._add_usage(outcome, usage)

    def _add_usage(self, outcome: Outcome, usage: Usage) -> None:
        with self._lock:
            outcome.usage += usage
            self.usage += usage

    def _wait_retry(self, attempts: int, opts: RunOptions) -> None:
        delay = opts.retry_wait * 2 ** max(0, attempts - 1)
        if self.options.deadline is not None:
            remaining = self.options.deadline - time.monotonic()
            if remaining <= 0:
                raise self._deadline_error()
            delay = min(delay, remaining)
        self._stopped.wait(delay)

    def _call(self, step: Step, call: StepCall | StepWork) -> Outcome:
        started = time.time()
        messages: list[dict] | None = None
        if isinstance(call, StepCall):
            messages = call.messages
            fingerprint = call.fingerprint
            if fingerprint is None:
                self._choose_model()
                fingerprint = call_fingerprint(messages, self.options.model, self.options.effort)
        else:
            fingerprint = call.fingerprint
        if call.checkpoint is not None and (saved := call.checkpoint.load(fingerprint)) is not None:
            saved.reused = True
            if call.done is not None:
                call.done(saved)
            return saved
        result = Outcome(call.key, call.label, status="failed", fingerprint=fingerprint)
        try:
            if isinstance(call, StepWork):
                result.value = self._work(step, result, call)
            else:
                assert messages is not None
                result.value = self._ask(step, result, messages, call.accept, call.tools)
        except (CallFailed, ReplyRejected) as exc:
            if exc is self._model_error:
                raise
            result.error = str(exc)
            result.rejected = isinstance(exc, ReplyRejected)
            if isinstance(call, StepCall) and result.rejected and call.fallback is not None:
                result.status, result.value = "fallback", call.fallback()
            else:
                result.cause = _outcome_cause(exc)
        else:
            result.status = "done"
        result.latency_s = time.time() - started
        if call.checkpoint is not None and result.status != "failed":
            call.checkpoint.save(result)
        if call.done is not None:
            call.done(result)
        return result

    def _work(self, step: Step, result: Outcome, call: StepWork) -> Any:
        def ask(messages: list[dict], accept: Callable[[Any], Any], tools: AgentTools | None = None) -> Any:
            return self._ask(step, result, messages, accept, tools)

        return call.work(ask)

    def _choose_model(self) -> None:
        with self._lock:
            if self._model_error is not None:
                raise self._model_error
            if self.options.choose_model is not None:
                try:
                    endpoint, model = self.options.choose_model()
                except BaseException as exc:
                    self._model_error = exc
                    raise
                self.options = replace(self.options, endpoint=endpoint, model=model, choose_model=None)

    def _begin_attempt(self) -> RunOptions:
        while True:
            self._check()
            self._check_deadline()
            if self._stopped.is_set():
                raise asyncio.CancelledError
            self._agent_observer.authorize()
            opts = self.options
            if opts.choose_model is None:
                return opts
            self._choose_model()

    def _ask(
        self,
        step: Step,
        result: Outcome,
        messages: list[dict],
        accept: Callable[[Any], Any],
        tools: AgentTools | None = None,
        *,
        on_accept: Callable[[str], None] | None = None,
    ) -> Any:
        if tools is not None:
            return self._ask_tools(step, result, messages, accept, tools)
        schema = step.output.model_json_schema() if step.output else None
        start = result.attempts
        while True:
            opts = self._begin_attempt()
            result.attempts += 1
            call_timeout = None if self.options.deadline is None else self.timeout(float("inf"))
            request: dict[str, Any] = {
                "clerk_user_id": opts.clerk_user_id,
                "endpoint": opts.endpoint,
                "purpose": self.recipe.purpose,
                "task_id": opts.task_id,
                "max_tokens": step.max_tokens,
                "temperature": step.temperature,
                "json_schema": schema,
                "cancel_event": self._cancel,
            }
            if call_timeout is not None:
                request["timeout"] = call_timeout
                request["deadline"] = self.options.deadline
            try:
                reply, usage = complete(messages, opts.model, opts.effort, **request)
            except (*_FATAL_CALL_ERRORS, StorageReadError, StorageWriteError):
                raise
            except ReplyRejected as exc:
                self._record(result, exc.usage)
                if self._expired():
                    raise self._deadline_error() from exc
                if not step.can_correct(result.attempts - start):
                    raise
                reply, problem = exc.reply, str(exc)
            except Exception as exc:
                if (
                    isinstance(exc, AgentProviderError)
                    and exc.code == "cancelled"
                    and (self._cancel.is_set() or opts.should_stop())
                ):
                    raise asyncio.CancelledError from exc
                if self._expired():
                    raise self._deadline_error() from exc
                if _cannot_resend(exc):
                    raise CallFailed(str(exc)) from exc
                attempts = result.attempts - start
                if attempts == step.attempts:
                    raise CallFailed(str(exc)) from exc
                self._wait_retry(attempts, opts)
                continue
            else:
                self._record(result, usage)
                try:
                    accepted = accept(_parse(step, reply))
                except (ReplyRejected, ValueError) as exc:
                    if self._expired():
                        raise self._deadline_error() from exc
                    problem = str(exc)
                    if not step.can_correct(result.attempts - start):
                        raise ReplyRejected(problem, reply=reply, usage=usage) from exc
                else:
                    if on_accept is not None:
                        on_accept(reply)
                    return accepted
            messages = [
                *messages,
                {"role": "assistant", "content": reply},
                {"role": "user", "content": f"上一稿有问题：\n{problem}\n请输出修正后的完整结果。"},
            ]

    def _salvage(
        self,
        tools: AgentTools,
        attempt: int,
        output: dict[str, Any],
        error: AgentBridgeError,
    ) -> None:
        with suppress(Exception):
            tools.read(attempt, output, error)

    def _ask_tools(
        self,
        step: Step,
        result: Outcome,
        messages: list[dict],
        accept: Callable[[Any], Any],
        tools: AgentTools,
    ) -> Any:
        start = result.attempts
        while True:
            opts = self._begin_attempt()
            if agent_provider_id(opts.endpoint) is not None:
                raise CallFailed(TOOLS_PROVIDER_MESSAGE)
            result.attempts += 1
            attempt = result.attempts
            payload = {
                "system": messages[0]["content"],
                "messages": list(messages[1:]),
                "tools": list(tools.names),
                "model": opts.model,
                "effort": opts.effort or "off",
                "max_turns": tools.max_turns,
                "tool_context": tools.context(attempt),
            }
            timeout = self.timeout(tools.timeout)
            observer = _GatewayRefusal(self._agent_observer)
            previous_observer = getattr(self._env_local, "observer", None)
            self._env_local.observer = observer
            error: AgentBridgeError | None = None
            output: dict[str, Any] = {}
            usage = Usage()
            try:
                env = self.agent_env()
                try:
                    output = run_agent_stream(
                        payload,
                        tools.on_event or _ignore_event,
                        timeout=timeout,
                        env=env,
                        cancel_event=self._cancel,
                    )
                except AgentBridgeError as exc:
                    error = exc
                    output = exc.output
                    usage = Usage.from_agent(opts.model, output.get("usage") or {})
                    self._add_usage(result, usage)
                    if self._cancel.is_set() or opts.should_stop():
                        self._salvage(tools, attempt, output, exc)
                        raise asyncio.CancelledError from exc
                else:
                    usage = Usage.from_agent(opts.model, output.get("usage") or {})
                    self._record(result, usage)
            finally:
                self._env_local.observer = previous_observer
            if error is not None:
                if refused := self._agent_observer.refusal:
                    self._salvage(tools, attempt, output, error)
                    raise refused() from error
                if self._expired():
                    self._salvage(tools, attempt, output, error)
                    raise self._deadline_error() from error
                if refusal := balance_refusal(opts.clerk_user_id):
                    self._salvage(tools, attempt, output, error)
                    raise refusal
                try:
                    reply = tools.read(attempt, output, error)
                except BaseException as raised:
                    if raised is not error:
                        raise
                    if self._expired():
                        raise self._deadline_error() from error
                    if observer.error is not None:
                        retryable = not _cannot_resend(observer.error)
                    else:
                        pattern = _RETRYABLE if observer.attempted else _RETRYABLE_UNSTARTED
                        retryable = bool(pattern.search(str(error)))
                    if retryable and result.attempts - start < step.attempts:
                        self._wait_retry(result.attempts - start, opts)
                        continue
                    raise CallFailed(str(error)) from error
            else:
                reply = tools.read(attempt, output, None)
            try:
                return accept(reply)
            except (ReplyRejected, ValueError) as exc:
                if self._expired():
                    raise self._deadline_error() from exc
                problem = str(exc)
                if not step.can_correct(result.attempts - start):
                    raise ReplyRejected(
                        problem, reply=reply if isinstance(reply, str) else "", usage=usage
                    ) from exc
                continue

    def _shared(self, step: Step, call: SharedCall) -> Outcome:
        self._check()
        self._check_deadline()
        name = f"paid-call:{call.scope}"
        prior_id = _prior_attempt_id(call.attempt, name)
        initial = call.checkpoint.read()
        if not call.replace and initial.value is not None:
            return Outcome(call.key, call.label, initial.value, reused=True)

        deadline = time.monotonic() + SHARED_CALL_WAIT_SECONDS

        def should_stop() -> bool:
            if time.monotonic() >= deadline:
                raise NamedLockTimeout(name)
            self._check_deadline()
            return self._stopped.is_set() or self.options.should_stop()

        with held_lock(name, should_stop=should_stop):
            saved = call.checkpoint.read()
            current = paid_attempts.read_attempt(call.attempt)
            overlap = current if current and current.attempt_id != prior_id else None
            succeeded = overlap is not None and overlap.outcome == "succeeded"
            if saved.value is not None and (not call.replace or saved.version != initial.version or succeeded):
                return Outcome(call.key, call.label, saved.value, reused=True)

            # A successful call can leave a paid result awaiting batch placement.
            reusable = (
                saved.paid_replaces == saved.version
                if saved.paid_replaces is not None
                else not call.replace or succeeded
            )
            paid = saved.paid if reusable else None
            if paid is None and overlap is not None:
                if overlap.outcome == "rejected":
                    return Outcome(call.key, call.label, status="failed", rejected=True, error=overlap.failure)
                if overlap.outcome == "failed":
                    raise CallFailed(overlap.failure, paid=True)
                if overlap.outcome is None:
                    raise CallFailed(INTERRUPTED, paid=True)
            return self._produce(step, call, paid)

    def _produce(self, step: Step, call: SharedCall, paid: Any) -> Outcome:
        result = Outcome(call.key, call.label, paid, reused=paid is not None)
        kept = {} if result.reused else paid_attempts.read_replies(call.attempt)
        stored = bool(kept)
        unkept: dict[str, str] = {}
        lost = asking = False

        def ask(
            messages: list[dict],
            accept: Callable[[Any], Any],
            tools: AgentTools | None = None,
        ) -> Any:
            nonlocal asking, lost, stored
            asking = True
            self._choose_model()
            fingerprint = call_fingerprint(messages, self.options.model, self.options.effort)
            if tools is None and fingerprint in kept:
                try:
                    value = accept(_parse(step, kept[fingerprint]))
                except (ReplyRejected, ValueError):
                    logger.info("A kept reply for %s no longer passes; asking again", call.key)
                else:
                    asking = False
                    return value
            # Store earlier replies before risking another call, so a failure or a killed process leaves them reusable.
            for key, reply in list(unkept.items()):
                try:
                    paid_attempts.keep_reply(call.attempt, key, reply)
                except Exception:
                    logger.warning("Failed to keep a paid reply for %s", call.key, exc_info=True)
                else:
                    stored = True
                    del unkept[key]
            replies = result.replies
            with observe_usage() as usage:
                try:
                    value = self._ask(
                        step,
                        result,
                        messages,
                        accept,
                        tools,
                        on_accept=lambda reply: unkept.update({fingerprint: reply}),
                    )
                except BaseException:
                    lost = usage.metered or result.replies > replies
                    raise
            asking = False
            return value

        def forget() -> None:
            nonlocal stored
            if not stored:
                return
            try:
                paid_attempts.forget_replies(call.attempt)
            except Exception:
                logger.warning("Failed to forget paid replies for %s", call.key, exc_info=True)
            else:
                stored = False

        def finish_failure(status: str, failure: str | None) -> None:
            paid_for = lost or bool(unkept) or result.reused
            _finish_attempt(call.attempt, attempt_id, status if paid_for else None, failure)

        attempt_id = paid_attempts.start_attempt(call.attempt)
        try:
            try:
                if not result.reused:
                    result.value = call.work(ask)
            except (ReplyRejected, ValueError) as exc:
                if exc is self._model_error:
                    raise
                result.status, result.rejected, result.error, result.cause = (
                    "failed",
                    True,
                    str(exc),
                    exc,
                )
                if not asking:
                    forget()
            else:
                call.checkpoint.save(result)
                forget()
        except BaseException as exc:
            if isinstance(exc, CallFailed):
                exc.paid = lost or bool(unkept)
            self._stop(exc, (step.name, call.key))
            finish_failure("failed", _failure_text(exc))
            raise
        if result.rejected:
            finish_failure("rejected", result.error)
        else:
            _finish_attempt(call.attempt, attempt_id, "succeeded")
        return result
