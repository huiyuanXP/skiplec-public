"""External Agent runs lost mid-reply stop for the user; a retry fetches a finished run instead of paying twice."""
# ruff: noqa: F811

from __future__ import annotations

import base64
import json
import threading
from dataclasses import replace
from functools import partial

import httpx
import pytest

from app.billing.token_service import TokenService
from app.document_parsing import enrichment_job
from app.document_parsing.celery_tasks import celery_enrich_note_task
from app.document_parsing.image_descriptions import Selection, image_options
from app.document_parsing.recording_recipes import RecordingInputs, run_screenshots
from app.document_parsing.task_service import TaskStatus, task_manager
from app.document_parsing.task_specs import ScreenshotSpec
from app.gateway import agent_provider
from app.gateway.errors import AgentProviderError
from app.llm.daemon_client import DaemonClient
from tests.conftest import UNIFIED_TEST_USER_CLERK_ID
from tests.gateway.test_agent_provider import _prepared
from tests.note_generation.test_enrich_operation import (  # noqa: F401
    _body,
    _start,
    agent_registry,
    dispatch,
    note,
    recording,
    task_folder,
)
from tests.note_generation.test_enrichment import ALIGNMENT, NOTE, FakeLLM

_CHAPTER = "## 二、Poisson 分布"
# A 1x1 PNG: the gateway decodes the data URL and forwards the bytes to the daemon.
_PNG = base64.b64decode(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg=="
)


@pytest.fixture(autouse=True)
def unmetered(monkeypatch):
    monkeypatch.setattr(TokenService, "get_account_balance", lambda self, clerk_user_id: None)
    monkeypatch.setattr(TokenService, "record_usage", lambda self, record, **kwargs: record.amount)


def _ndjson(*events: dict) -> bytes:
    return "".join(json.dumps(event) + "\n" for event in events).encode("utf-8")


def _once(action: str):
    return lambda body, count: action if count == 1 else "ok"


class FakeDaemon:
    """Daemon protocol double: POST records runs, GET returns a finished run or 404."""

    def __init__(self, reply, *, finished: bool = False, plan=None):
        self.reply = reply
        self.finished = finished
        self.plan = plan or (lambda body, count: "ok")
        self.posts: list[dict] = []
        self.results: dict[str, dict] = {}
        self._lock = threading.Lock()

    def __call__(self, request: httpx.Request) -> httpx.Response:
        if request.method == "GET":
            run_id = request.url.path.rsplit("/", 1)[-1]
            with self._lock:
                result = self.results.get(run_id)
            if result is None:
                return httpx.Response(404, json={"error": {"code": "run_not_found", "message": "no such run"}})
            return httpx.Response(200, json={"run_id": run_id, "status": "completed", "result": result})
        if request.method == "DELETE":
            return httpx.Response(200, json={"cancelled": True, "status": "cancelled"})
        body = json.loads(request.read())
        with self._lock:
            self.posts.append(body)
            count = len(self.posts)
        action = self.plan(body, count)
        if isinstance(action, httpx.Response):
            return action
        if action == "connect_error":
            raise httpx.ConnectError("Connection refused", request=request)
        if action == "disconnect":
            if self.finished:
                with self._lock:
                    self.results[body["run_id"]] = self.reply(body)
            if body.get("stream"):
                content = _ndjson({"type": "text", "text": "partial reply"})
                return httpx.Response(200, headers={"content-type": "application/x-ndjson"}, content=content)
            raise httpx.ReadError("connection reset by peer", request=request)
        payload = {"run_id": body["run_id"], **self.reply(body)}
        if body.get("stream"):
            content = _ndjson({"type": "text", "text": payload["text"]}, {"type": "result", **payload})
            return httpx.Response(200, headers={"content-type": "application/x-ndjson"}, content=content)
        return httpx.Response(200, json=payload)


def _install(monkeypatch, tmp_path, daemon: FakeDaemon) -> FakeDaemon:
    credential = tmp_path / "daemon-credential"
    credential.write_text("test-credential\n", encoding="utf-8")
    transport = httpx.MockTransport(daemon)
    factory = lambda: DaemonClient(  # noqa: E731 - a fresh client per call in the real class
        base_url="http://daemon.test", credential_path=str(credential), transport=transport
    )
    monkeypatch.setattr(agent_provider, "DaemonClient", factory)
    return daemon


def _text_reply(text: str):
    return lambda _body: {"text": text, "usage": {"input_tokens": 10, "output_tokens": 5}}


def _llm_reply(fake: FakeLLM):
    def reply(body: dict) -> dict:
        text, usage = fake(
            [{"role": "user", "content": body["prompt"]}], body["model"], body.get("effort"),
            json_schema=body.get("output_schema"),
        )
        return {"text": text, "usage": {"input_tokens": usage.input_tokens, "output_tokens": usage.output_tokens}}

    return reply


def _describe_picture(base):
    task = base / "task"
    frames = task / "frames"
    frames.mkdir(parents=True)
    (frames / "page_001.png").write_bytes(_PNG)
    options = replace(
        image_options(
            clerk_user_id=UNIFIED_TEST_USER_CLERK_ID,
            task_id="task-1",
            model="gpt-6-luna",
            provider="agent:codex",
        ),
        retry_wait=0,
    )

    def describe() -> str:
        run_screenshots(
            RecordingInputs(str(task / "lecture.mp4"), ScreenshotSpec()),
            options,
            given={
                "select": Selection(
                    str(frames),
                    lambda name: (1, name) if name.endswith(".png") else None,
                    ["page_001.png"],
                )
            },
        )
        pages = json.loads((frames / "all_pages.json").read_text(encoding="utf-8"))
        return pages["page_001"]["detailed_markdown"]

    return describe


def _chapter_posts(posts: list[dict], chapter: str) -> int:
    return sum(1 for body in posts if chapter in body["prompt"] and body.get("output_schema") is None)


@pytest.mark.parametrize("finished, total", [(True, 1), (False, 2)])
def test_picture_description_stops_on_lost_reply_and_retry_recovers(
    finished, total, monkeypatch, tmp_path, data_tmp_path, self_hosted_edition, agent_registry
):
    daemon = _install(
        monkeypatch, tmp_path,
        FakeDaemon(_text_reply("图片中是一台实验装置"), finished=finished, plan=_once("disconnect")),
    )
    describe = _describe_picture(data_tmp_path)
    with pytest.raises(AgentProviderError):
        describe()
    assert len(daemon.posts) == 1
    assert describe() == "图片中是一台实验装置"
    assert len(daemon.posts) == total


@pytest.mark.parametrize("finished, total", [(True, 1), (False, 2)])
@pytest.mark.usefixtures("dispatch")
def test_enrichment_stops_on_lost_reply_and_retry_recovers_chapter(
    recording, self_hosted_edition, agent_registry, monkeypatch, tmp_path, finished, total
):
    fake = FakeLLM(ALIGNMENT)
    lost = threading.Event()

    def plan(body, count):
        if _CHAPTER in body["prompt"] and body.get("output_schema") is None and not lost.is_set():
            lost.set()
            return "disconnect"
        return "ok"

    daemon = _install(monkeypatch, tmp_path, FakeDaemon(_llm_reply(fake), finished=finished, plan=plan))
    first = _start(recording, provider="agent:codex", model="gpt-6-luna").job_id
    celery_enrich_note_task.run(first)
    task = task_manager.get_task(first)
    assert task.status == TaskStatus.FAILED
    assert "Poisson" in task.error_message
    assert _body(recording) == NOTE
    assert _chapter_posts(daemon.posts, _CHAPTER) == 1

    second = _start(recording, provider="agent:codex", model="gpt-6-luna").job_id
    celery_enrich_note_task.run(second)
    assert task_manager.get_task(second).status == TaskStatus.COMPLETED
    assert _chapter_posts(daemon.posts, _CHAPTER) == total
    assert "老师强调" in _body(recording)


@pytest.mark.parametrize("finished, total", [(True, 1), (False, 2)])
def test_stream_stops_on_lost_reply_and_retry_recovers(finished, total, monkeypatch, tmp_path):
    daemon = _install(
        monkeypatch, tmp_path,
        FakeDaemon(_text_reply("流式完整答复"), finished=finished, plan=_once("disconnect")),
    )
    prepared = _prepared()
    messages = [{"role": "user", "content": "hi"}]
    with pytest.raises(AgentProviderError):
        list(prepared.stream(messages))
    assert len(daemon.posts) == 1
    events = list(prepared.stream(messages))
    text = "".join(event.get("text", "") for event in events if event["type"] == "text")
    assert text == "流式完整答复"
    assert len(daemon.posts) == total


@pytest.mark.parametrize("failure", ["connect", "concurrency_limit", "provider_rate_limited"])
def test_picture_description_retries_automatic_failures(
    failure, monkeypatch, tmp_path, data_tmp_path, self_hosted_edition, agent_registry
):
    def plan(body, count):
        if count > 1:
            return "ok"
        if failure == "connect":
            return "connect_error"
        return httpx.Response(429, json={"error": {"code": failure, "message": "slow down", "retryable": True}})

    daemon = _install(monkeypatch, tmp_path, FakeDaemon(_text_reply("自动重试成功"), plan=plan))
    monkeypatch.setattr(agent_provider, "_CONCURRENCY_RETRY_INITIAL_SECONDS", 0.0)
    describe = _describe_picture(data_tmp_path)
    assert describe() == "自动重试成功"
    assert len(daemon.posts) == 2


@pytest.mark.usefixtures("dispatch")
def test_enrichment_retries_provider_rate_limit_automatically(
    recording, self_hosted_edition, agent_registry, monkeypatch, tmp_path
):
    fake = FakeLLM(ALIGNMENT)
    failed = threading.Event()

    def plan(body, count):
        if _CHAPTER in body["prompt"] and body.get("output_schema") is None and not failed.is_set():
            failed.set()
            error = {"code": "provider_rate_limited", "message": "slow down", "retryable": True}
            return httpx.Response(429, json={"error": error})
        return "ok"

    daemon = _install(monkeypatch, tmp_path, FakeDaemon(_llm_reply(fake), plan=plan))
    options = enrichment_job.RunOptions
    monkeypatch.setattr(enrichment_job, "RunOptions", partial(options, retry_wait=0.0))
    task_id = _start(recording, provider="agent:codex", model="gpt-6-luna").job_id
    celery_enrich_note_task.run(task_id)
    assert task_manager.get_task(task_id).status == TaskStatus.COMPLETED
    assert _chapter_posts(daemon.posts, _CHAPTER) == 2
    assert "老师强调" in _body(recording)
