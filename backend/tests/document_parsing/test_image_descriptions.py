"""Describe slide pages and recording frames through the shared recipe steps."""

from __future__ import annotations

import asyncio
import base64
import json
import threading
from collections.abc import Callable
from dataclasses import replace
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import pytest

import app.llm.base_service as base_service
from app.core.config import Settings, settings
from app.document_parsing import description_carryover, image_descriptions
from app.document_parsing.helpers import frame_splitter, slide_splitter
from app.document_parsing.image_descriptions import Selection, image_options, image_progress
from app.document_parsing.recording_recipes import RecordingInputs, run_screenshots
from app.document_parsing.slides_recipe import SlidesInputs, run_slides
from app.document_parsing.task_specs import ScreenshotSpec, SlidesSpec
from app.gateway.capabilities import Capability
from app.gateway.errors import (
    AgentProviderError,
    GatewayNotFoundError,
    GatewayRequestError,
    InsufficientBalanceError,
    UpstreamError,
    UpstreamTimeoutError,
)
from app.kernel.artifacts import get_artifact_store, workspace_for_task_folder
from app.llm.endpoint_config_service import EndpointNotFoundError
from app.llm.reply import MODEL_ERROR, REFUSED, TRUNCATED
from app.shared.path_helper import StorageReadError, UniversalFileHandler

USER = "clerk_picture_test"
MODEL = "gpt-4-vision"
PROVIDER = "builtin"
USAGE = {"prompt_tokens": 5, "completion_tokens": 2}


def _reply(
    content: str = "description",
    *,
    finish_reason: str = "stop",
    refusal: str | None = None,
    usage: dict[str, int] | None = None,
) -> dict[str, Any]:
    message: dict[str, Any] = {"content": content}
    if refusal is not None:
        message["refusal"] = refusal
    return {
        "choices": [{"message": message, "finish_reason": finish_reason}],
        "usage": dict(usage or USAGE),
    }


def _connect_timeout() -> UpstreamTimeoutError:
    error = UpstreamTimeoutError("connection timed out")
    error.reached_upstream = False
    return error


class Vision:
    """Stub gateway vision service that maps each request back to its image file."""

    provider_id = "builtin"

    def __init__(self, images: dict[bytes, str]):
        self.images = images
        self.lock = threading.Lock()
        self.requests: list[tuple[str, str, list[dict[str, Any]]]] = []
        self.service_calls: list[tuple[Any, ...]] = []
        self.on_call: Callable[[str, int], dict[str, Any]] = lambda name, index: _reply()

    @property
    def calls(self) -> list[str]:
        return [name for name, _model, _messages in self.requests]

    def generate_response(self, *, messages, model, **kwargs):
        name = self._image_name(messages)
        with self.lock:
            self.requests.append((name, model, messages))
            index = len(self.requests)
        return self.on_call(name, index)

    def _image_name(self, messages) -> str:
        for message in messages:
            content = message.get("content")
            if isinstance(content, list):
                for part in content:
                    if isinstance(part, dict) and part.get("type") == "image_url":
                        url = part["image_url"]["url"]
                        raw = base64.b64decode(url.split(",", 1)[1])
                        return self.images[raw]
        raise AssertionError("The vision request carried no image")


def _install_vision(monkeypatch, images: dict[bytes, str]) -> Vision:
    vision = Vision(images)

    def get_chat_service(clerk_user_id, provider_id, model, capability, *, attribution):
        vision.service_calls.append((clerk_user_id, provider_id, model, capability))
        return vision

    monkeypatch.setattr("app.llm.gpt_handler.get_chat_service", get_chat_service)
    monkeypatch.setattr(
        "app.llm.gpt_handler.get_endpoint_config",
        lambda *args, **kwargs: SimpleNamespace(endpoint_id="endpoint-1"),
    )
    return vision


def _write_images(folder: Path, names: list[str]) -> dict[bytes, str]:
    folder.mkdir(parents=True, exist_ok=True)
    images = {}
    for name in names:
        content = f"{name} bytes".encode()
        (folder / name).write_bytes(content)
        images[content] = name
    return images


def _all_pages(folder: Path) -> dict:
    return json.loads((folder / "all_pages.json").read_text(encoding="utf-8"))


@pytest.fixture
def lecture(data_tmp_path):
    folder = data_tmp_path / "lecture"
    (folder / "frames").mkdir(parents=True)
    yield folder
    get_artifact_store().delete_workspaces([workspace_for_task_folder(str(folder))])


def _run(
    lecture: Path,
    *,
    clerk_user_id: str = USER,
    model: str = MODEL,
    provider: str = PROVIDER,
    names: list[str] | None = None,
    describe_keys: frozenset[str] | None = None,
    should_stop: Callable[[], bool] | None = None,
    on_progress: Callable[[str, int, int], None] | None = None,
):
    options = image_options(
        clerk_user_id=clerk_user_id,
        task_id="task-1",
        model=model,
        provider=provider,
        should_stop=should_stop or (lambda: False),
        on_progress=on_progress or (lambda step, done, total: None),
    )
    selection = Selection(str(lecture / "frames"), frame_splitter, names, describe_keys=describe_keys)
    return run_screenshots(
        RecordingInputs(str(lecture / "lecture.mp4"), ScreenshotSpec()),
        replace(options, retry_wait=0.0),
        given={"select": selection},
    )


def _run_slides(lecture: Path, names: list[str] | None = None):
    options = image_options(
        clerk_user_id=USER,
        task_id="task-1",
        model=MODEL,
        provider=PROVIDER,
    )
    selection = Selection(str(lecture / "slides_img"), slide_splitter, names)
    return run_slides(
        SlidesInputs(str(lecture), [], [], SlidesSpec()),
        replace(options, retry_wait=0.0),
        given={"select": selection},
    )


def test_empty_folder_returns_no_pages_and_no_calls(lecture, monkeypatch):
    vision = _install_vision(monkeypatch, {})

    result = _run(lecture)

    assert result.failed_images == []
    assert result.total_tokens == 0
    assert result.reused is True
    assert vision.requests == []
    assert not (lecture / "frames" / "all_pages.json").exists()


def test_vision_requests_use_the_vision_capability(lecture, monkeypatch):
    images = _write_images(lecture / "frames", ["frame_00_00.jpg"])
    vision = _install_vision(monkeypatch, images)

    result = _run(lecture)

    assert result.artifact is not None
    assert len(vision.service_calls) == 1
    assert vision.service_calls[0][3] == Capability.VISION


def test_slides_source_publishes_page_descriptions(lecture, monkeypatch):
    folder = lecture / "slides_img"
    names = ["page_001.png", "page_002.png"]
    images = _write_images(folder, names)
    vision = _install_vision(monkeypatch, images)

    result = _run_slides(lecture, names)

    assert result.failed_images == []
    assert result.artifact is not None
    assert result.folder == str(folder)
    assert sorted(vision.calls) == names
    assert _all_pages(folder) == {
        "page_001": {"detailed_markdown": "description"},
        "page_002": {"detailed_markdown": "description"},
    }


def test_connection_timeout_and_429_are_retried_until_success(lecture, monkeypatch):
    images = _write_images(lecture / "frames", ["frame_00_00.jpg"])
    vision = _install_vision(monkeypatch, images)

    def on_call(name, index):
        if index == 1:
            raise _connect_timeout()
        if index == 2:
            raise UpstreamError("rate limited", upstream_status=429, call_id="call_1")
        return _reply("ok")

    vision.on_call = on_call

    result = _run(lecture)

    assert result.failed_images == []
    assert vision.calls == ["frame_00_00.jpg", "frame_00_00.jpg", "frame_00_00.jpg"]
    assert _all_pages(lecture / "frames") == {"frame_00_00": {"detailed_markdown": "ok"}}


@pytest.mark.parametrize(
    "error",
    [
        pytest.param(UpstreamTimeoutError("Upstream request timed out"), id="read-timeout"),
        pytest.param(UpstreamError("gateway timeout", upstream_status=504), id="504"),
        pytest.param(UpstreamError("bad request", upstream_status=400), id="400"),
    ],
)
def test_read_timeout_504_and_400_fail_after_one_call(lecture, monkeypatch, error):
    images = _write_images(lecture / "frames", ["frame_00_00.jpg"])
    vision = _install_vision(monkeypatch, images)

    def on_call(name, index):
        raise error

    vision.on_call = on_call

    with pytest.raises(RuntimeError, match="Image processing failed for 1/1 images") as exc_info:
        _run(lecture)

    assert str(error) in str(exc_info.value)
    assert vision.calls == ["frame_00_00.jpg"]


def test_persistent_connection_timeout_stops_after_configured_attempts(lecture, monkeypatch):
    images = _write_images(lecture / "frames", ["frame_00_00.jpg"])
    vision = _install_vision(monkeypatch, images)

    def on_call(name, index):
        raise _connect_timeout()

    vision.on_call = on_call

    with pytest.raises(RuntimeError, match="Image processing failed for 1/1 images"):
        _run(lecture)

    assert len(vision.calls) == 1 + settings.PICTURE_AGENT_MAX_RETRIES


def test_partial_failure_publishes_successes_and_reports_failed_image(lecture, monkeypatch):
    folder = lecture / "frames"
    names = ["frame_00_00.jpg", "frame_00_30.jpg", "frame_00_45.jpg"]
    images = _write_images(folder, names)
    vision = _install_vision(monkeypatch, images)

    def on_call(name, index):
        if name == "frame_00_30.jpg":
            raise GatewayRequestError("API connection failed")
        return _reply(f"described {name}", usage={"prompt_tokens": 6, "completion_tokens": 4})

    vision.on_call = on_call

    result = _run(lecture)

    assert result.failed_images == [
        {"filename": "frame_00_30.jpg", "error": "API connection failed", "page_key": "frame_00_30"}
    ]
    assert result.total_tokens == 20
    assert result.reused is False
    assert sorted(vision.calls) == names
    assert _all_pages(folder) == {
        "frame_00_00": {"detailed_markdown": "described frame_00_00.jpg"},
        "frame_00_45": {"detailed_markdown": "described frame_00_45.jpg"},
    }


def test_all_images_failing_raises_before_publishing_summary(lecture, monkeypatch):
    folder = lecture / "frames"
    names = ["frame_00_00.jpg", "frame_00_30.jpg"]
    images = _write_images(folder, names)
    vision = _install_vision(monkeypatch, images)
    errors = {"frame_00_00.jpg": "rate limit exceeded", "frame_00_30.jpg": "network timeout"}

    def on_call(name, index):
        raise GatewayRequestError(errors[name])

    vision.on_call = on_call

    with pytest.raises(RuntimeError) as exc_info:
        _run(lecture)

    message = str(exc_info.value)
    assert "Image processing failed for 2/2 images" in message
    assert "frame_00_00.jpg: rate limit exceeded" in message
    assert "frame_00_30.jpg: network timeout" in message
    assert not (folder / "all_pages.json").exists()


def test_all_images_failing_lists_only_the_first_three_errors(lecture, monkeypatch):
    folder = lecture / "frames"
    names = [
        "frame_00_00.jpg",
        "frame_00_30.jpg",
        "frame_01_00.jpg",
        "frame_01_30.jpg",
        "frame_02_00.jpg",
    ]
    images = _write_images(folder, names)
    vision = _install_vision(monkeypatch, images)
    errors = {name: f"Error {index}" for index, name in enumerate(names, 1)}

    def on_call(name, index):
        raise GatewayRequestError(errors[name])

    vision.on_call = on_call

    with pytest.raises(RuntimeError) as exc_info:
        _run(lecture)

    message = str(exc_info.value)
    assert "Image processing failed for 5/5 images" in message
    assert "frame_00_00.jpg: Error 1; frame_00_30.jpg: Error 2; frame_01_00.jpg: Error 3" in message
    assert " ... and 2 more" in message
    assert "frame_01_30.jpg" not in message
    assert "frame_02_00.jpg" not in message
    assert not (folder / "all_pages.json").exists()


@pytest.mark.parametrize(
    ("response", "reason"),
    [
        pytest.param({"error": {"code": 502, "message": "upstream failed"}}, MODEL_ERROR, id="error-body"),
        pytest.param(
            _reply("half a description", finish_reason="length"),
            TRUNCATED,
            id="truncated",
        ),
        pytest.param(
            _reply("", finish_reason="refusal", refusal="I cannot help with this"),
            REFUSED,
            id="refused",
        ),
    ],
)
def test_a_problem_reply_fails_only_that_page_and_the_retry_requests_only_that_page(
    lecture, monkeypatch, response, reason
):
    folder = lecture / "frames"
    names = ["frame_00_00.jpg", "frame_00_30.jpg"]
    images = _write_images(folder, names)
    vision = _install_vision(monkeypatch, images)

    def problem_on_call(name, index):
        if name == "frame_00_30.jpg":
            return response
        return _reply(f"described {name}")

    vision.on_call = problem_on_call

    first = _run(lecture)

    assert first.failed_images == [
        {"filename": "frame_00_30.jpg", "error": reason, "page_key": "frame_00_30"}
    ]
    assert _all_pages(folder) == {"frame_00_00": {"detailed_markdown": "described frame_00_00.jpg"}}
    assert not (folder / "frame_00_30.json").exists()
    assert vision.calls.count("frame_00_30.jpg") == 1
    assert len(vision.calls) == 2

    vision.on_call = lambda name, index: _reply("description")
    second = _run(lecture)

    assert second.failed_images == []
    assert second.total_tokens == 7
    assert vision.calls[2:] == ["frame_00_30.jpg"]
    assert _all_pages(folder)["frame_00_30"] == {"detailed_markdown": "description"}


def test_a_read_timeout_leaves_the_page_failed_without_a_checkpoint(lecture, monkeypatch):
    folder = lecture / "frames"
    names = ["frame_00_00.jpg", "frame_00_30.jpg"]
    images = _write_images(folder, names)
    vision = _install_vision(monkeypatch, images)

    def on_call(name, index):
        if name == "frame_00_30.jpg":
            raise UpstreamTimeoutError("Upstream request timed out")
        return _reply(f"described {name}")

    vision.on_call = on_call

    result = _run(lecture)

    assert result.failed_images == [
        {"filename": "frame_00_30.jpg", "error": "Upstream request timed out", "page_key": "frame_00_30"}
    ]
    assert _all_pages(folder) == {"frame_00_00": {"detailed_markdown": "described frame_00_00.jpg"}}
    assert sorted(vision.calls) == names
    assert vision.calls.count("frame_00_30.jpg") == 1
    assert not (folder / "frame_00_30.json").exists()


def test_an_empty_reply_becomes_a_placeholder_and_counts_usage(lecture, monkeypatch):
    folder = lecture / "frames"
    images = _write_images(folder, ["frame_00_00.jpg"])
    vision = _install_vision(monkeypatch, images)
    vision.on_call = lambda name, index: _reply("", usage={"prompt_tokens": 2, "completion_tokens": 1})

    result = _run(lecture)

    assert len(vision.calls) == 1
    assert result.total_tokens == 3
    assert result.failed_images == []
    assert _all_pages(folder) == {
        "frame_00_00": {"detailed_markdown": "(This picture contains no extractable content.)"}
    }


def test_progress_reports_each_completed_image(lecture, monkeypatch):
    images = _write_images(lecture / "frames", ["frame_00_00.jpg", "frame_00_30.jpg", "frame_00_45.jpg"])
    _install_vision(monkeypatch, images)
    events: list[tuple[str, int, int]] = []

    _run(lecture, on_progress=lambda step, done, total: events.append((step, done, total)))

    assert [(done, total) for step, done, total in events if step == "describe"] == [
        (0, 3),
        (1, 3),
        (2, 3),
        (3, 3),
    ]


def test_image_progress_reports_each_percent_once():
    reported: list[int] = []
    progress = image_progress(30, 85, reported.append)
    progress("other", 1, 300)

    for done in range(301):
        progress("describe", done, 300)

    assert reported == list(range(31, 86))


def test_default_concurrency_is_fifteen():
    assert Settings.model_fields["PICTURE_AGENT_MAX_CONCURRENCY"].default == 15


def test_concurrency_cap_limits_in_flight_calls(lecture, monkeypatch):
    monkeypatch.setattr(settings, "PICTURE_AGENT_MAX_CONCURRENCY", 2)
    names = ["frame_00_00.jpg", "frame_00_30.jpg", "frame_01_00.jpg", "frame_01_30.jpg"]
    images = _write_images(lecture / "frames", names)
    vision = _install_vision(monkeypatch, images)
    lock = threading.Lock()
    active = 0
    peak = 0
    two_started = threading.Event()
    over = threading.Event()
    release = threading.Event()

    def on_call(name, index):
        nonlocal active, peak
        with lock:
            active += 1
            peak = max(peak, active)
            if active == 2:
                two_started.set()
            if active > 2:
                over.set()
        release.wait(10)
        with lock:
            active -= 1
        return _reply(name)

    vision.on_call = on_call
    box: dict[str, Any] = {}

    def target():
        try:
            box["result"] = _run(lecture)
        except BaseException as exc:
            box["error"] = exc

    thread = threading.Thread(target=target)
    thread.start()
    try:
        assert two_started.wait(5)
        assert not over.wait(1.0), "a third call ran before the first two finished"
    finally:
        release.set()
        thread.join(timeout=10)

    assert "error" not in box
    assert peak == 2
    assert len(vision.calls) == 4


def test_zero_concurrency_cap_runs_all_images_at_once(lecture, monkeypatch):
    monkeypatch.setattr(settings, "PICTURE_AGENT_MAX_CONCURRENCY", 0)
    names = [f"frame_{minute:02d}_00.jpg" for minute in range(20)]
    images = _write_images(lecture / "frames", names)
    vision = _install_vision(monkeypatch, images)
    lock = threading.Lock()
    active = 0
    peak = 0
    all_started = threading.Event()
    release = threading.Event()

    def on_call(name, index):
        nonlocal active, peak
        with lock:
            active += 1
            peak = max(peak, active)
            if active == len(names):
                all_started.set()
        release.wait(10)
        with lock:
            active -= 1
        return _reply(name)

    vision.on_call = on_call
    box: dict[str, Any] = {}

    def target():
        try:
            box["result"] = _run(lecture)
        except BaseException as exc:
            box["error"] = exc

    thread = threading.Thread(target=target)
    thread.start()
    try:
        assert all_started.wait(5)
    finally:
        release.set()
        thread.join(timeout=10)

    assert "error" not in box
    assert peak == 20
    assert len(vision.calls) == 20


@pytest.mark.parametrize(
    "error",
    [
        pytest.param(InsufficientBalanceError("The gateway cannot charge this account"), id="balance"),
        pytest.param(EndpointNotFoundError("Unknown endpoint: vision"), id="endpoint-missing"),
        pytest.param(GatewayNotFoundError("Endpoint 'vision' is in the Trash"), id="endpoint-trashed"),
    ],
)
def test_a_refused_or_missing_endpoint_stops_the_batch(lecture, monkeypatch, error):
    monkeypatch.setattr(settings, "PICTURE_AGENT_MAX_CONCURRENCY", 1)
    folder = lecture / "frames"
    names = ["frame_00_00.jpg", "frame_00_30.jpg", "frame_01_00.jpg", "frame_01_30.jpg"]
    images = _write_images(folder, names)
    vision = _install_vision(monkeypatch, images)

    def on_call(name, index):
        if index == 2:
            raise error
        return _reply(f"described {name}")

    vision.on_call = on_call

    with pytest.raises(type(error)) as exc_info:
        _run(lecture)

    assert str(exc_info.value) == str(error)
    assert vision.calls == ["frame_00_00.jpg", "frame_00_30.jpg"]
    assert not (folder / "all_pages.json").exists()


@pytest.mark.parametrize("code", ["provider_error", "provider_permission_denied", "timeout"])
def test_agent_errors_for_one_image_fail_only_that_image(lecture, monkeypatch, code):
    folder = lecture / "frames"
    names = ["frame_00_00.jpg", "frame_00_30.jpg", "frame_01_00.jpg"]
    images = _write_images(folder, names)
    vision = _install_vision(monkeypatch, images)

    def on_call(name, index):
        if name == "frame_00_30.jpg":
            raise AgentProviderError(code, "the run failed", provider="claude")
        return _reply(f"described {name}")

    vision.on_call = on_call

    result = _run(lecture)

    assert result.failed_images == [
        {"filename": "frame_00_30.jpg", "error": "the run failed", "page_key": "frame_00_30"}
    ]
    assert sorted(vision.calls) == names
    assert vision.calls.count("frame_00_30.jpg") == 1
    assert _all_pages(folder) == {
        "frame_00_00": {"detailed_markdown": "described frame_00_00.jpg"},
        "frame_01_00": {"detailed_markdown": "described frame_01_00.jpg"},
    }


def test_a_fatal_agent_error_stops_the_batch_and_is_raised_unchanged(lecture, monkeypatch):
    monkeypatch.setattr(settings, "PICTURE_AGENT_MAX_CONCURRENCY", 1)
    folder = lecture / "frames"
    names = ["frame_00_00.jpg", "frame_00_30.jpg", "frame_01_00.jpg"]
    images = _write_images(folder, names)
    vision = _install_vision(monkeypatch, images)
    fatal = AgentProviderError("provider_unavailable", "the run failed", provider="claude")

    def on_call(name, index):
        if name == "frame_00_30.jpg":
            raise fatal
        return _reply(f"described {name}")

    vision.on_call = on_call

    with pytest.raises(AgentProviderError, match="the run failed") as exc_info:
        _run(lecture)

    assert exc_info.value is fatal
    assert exc_info.value.code == "provider_unavailable"
    assert vision.calls == ["frame_00_00.jpg", "frame_00_30.jpg"]
    assert not (folder / "all_pages.json").exists()


def test_unchanged_images_reuse_checkpoints_without_model_calls(lecture, monkeypatch):
    folder = lecture / "frames"
    names = ["frame_00_00.jpg", "frame_00_30.jpg"]
    images = _write_images(folder, names)
    vision = _install_vision(monkeypatch, images)

    first = _run(lecture)

    assert first.reused is False
    assert first.total_tokens == 14
    assert len(vision.calls) == 2
    pages = _all_pages(folder)

    second = _run(lecture)

    assert second.reused is True
    assert second.total_tokens == 0
    assert second.failed_images == []
    assert len(vision.calls) == 2
    assert _all_pages(folder) == pages


def test_changing_one_image_describes_only_that_image(lecture, monkeypatch):
    folder = lecture / "frames"
    images = _write_images(folder, ["frame_00_00.jpg", "frame_00_30.jpg"])
    vision = _install_vision(monkeypatch, images)
    _run(lecture)

    (folder / "frame_00_30.jpg").write_bytes(b"changed bytes")
    images[b"changed bytes"] = "frame_00_30.jpg"
    result = _run(lecture)

    assert result.total_tokens == 7
    assert len(vision.calls) == 3
    assert vision.calls[2:] == ["frame_00_30.jpg"]


def test_switching_model_reuses_paid_descriptions(lecture, monkeypatch):
    folder = lecture / "frames"
    names = ["frame_00_00.jpg", "frame_00_30.jpg"]
    images = _write_images(folder, names)
    vision = _install_vision(monkeypatch, images)
    _run(lecture, model="model-a")
    pages = _all_pages(folder)

    result = _run(lecture, model="model-b")

    assert len(vision.calls) == 2
    assert {model for _name, model, _messages in vision.requests} == {"model-a"}
    assert result.total_tokens == 0
    assert result.failed_images == []
    assert _all_pages(folder) == pages


def test_changing_the_prompt_redescribes_images(lecture, monkeypatch):
    folder = lecture / "frames"
    images = _write_images(folder, ["frame_00_00.jpg", "frame_00_30.jpg"])
    vision = _install_vision(monkeypatch, images)
    _run(lecture)
    assert len(vision.calls) == 2

    monkeypatch.setattr(image_descriptions, "picture_prompt", "a different prompt")
    monkeypatch.setattr(description_carryover, "picture_prompt", "a different prompt")
    result = _run(lecture)

    assert len(vision.calls) == 4
    assert result.total_tokens == 14
    for _name, _model, messages in vision.requests[2:]:
        assert messages[0]["content"][0]["text"] == "a different prompt"


def test_checkpoints_record_the_input_hash_and_total_tokens_and_summary_omits_them(lecture, monkeypatch):
    folder = lecture / "frames"
    images = _write_images(folder, ["frame_00_00.jpg"])
    vision = _install_vision(monkeypatch, images)
    vision.on_call = lambda name, index: _reply("description", usage={"prompt_tokens": 6, "completion_tokens": 4})

    result = _run(lecture)

    expected = {"frame_00_00": {"detailed_markdown": "description"}}
    assert result.total_tokens == 10
    checkpoint = json.loads((folder / "frame_00_00.json").read_text(encoding="utf-8"))
    assert set(checkpoint) == {"detailed_markdown", "_total_tokens", "input_sha256"}
    assert checkpoint["input_sha256"]
    assert checkpoint["_total_tokens"] == 10
    assert _all_pages(folder) == expected

    (folder / "all_pages.json").unlink()
    second = _run(lecture)

    assert len(vision.calls) == 1
    assert second.total_tokens == 0
    assert second.failed_images == []
    assert _all_pages(folder) == expected


def test_an_unreadable_image_fails_before_any_model_call(lecture, monkeypatch):
    folder = lecture / "frames"
    images = _write_images(folder, ["frame_00_00.jpg"])
    vision = _install_vision(monkeypatch, images)

    def unreadable(path):
        raise StorageReadError("Could not read frame_00_00.jpg; try again later")

    monkeypatch.setattr(image_descriptions, "file_sha256", unreadable)

    with pytest.raises(StorageReadError, match="frame_00_00.jpg"):
        _run(lecture)

    assert vision.calls == []


def test_an_unreadable_checkpoint_fails_before_any_model_call(lecture, monkeypatch, unreadable_object):
    folder = lecture / "frames"
    images = _write_images(folder, ["frame_00_00.jpg"])
    vision = _install_vision(monkeypatch, images)

    with unreadable_object(folder / "frame_00_00.json"):
        with pytest.raises(StorageReadError, match="frame_00_00.json"):
            _run(lecture)

    assert vision.calls == []


def test_describe_keys_describes_only_requested_pages_and_keeps_others(lecture, monkeypatch):
    folder = lecture / "frames"
    names = ["frame_00_00.jpg", "frame_00_30.jpg", "frame_00_45.jpg"]
    images = _write_images(folder, names)
    vision = _install_vision(monkeypatch, images)
    assert UniversalFileHandler.write_file(
        str(folder / "all_pages.json"),
        json.dumps({"frame_00_00": {"detailed_markdown": "saved"}}),
        require_s3_sync=True,
    )
    UniversalFileHandler.write_checkpoint(
        str(folder / "frame_00_45.json"), json.dumps({"detailed_markdown": "checkpointed"})
    )

    result = _run(lecture, describe_keys=frozenset({"frame_00_30", "frame_99_99"}))

    assert vision.calls == ["frame_00_30.jpg"]
    assert result.failed_images == [
        {"filename": "frame_99_99", "error": "Image file not found", "page_key": "frame_99_99"}
    ]
    assert result.reused is False
    assert _all_pages(folder) == {
        "frame_00_00": {"detailed_markdown": "saved"},
        "frame_00_30": {"detailed_markdown": "description"},
        "frame_00_45": {"detailed_markdown": "checkpointed"},
    }


def test_an_encode_failure_leaves_the_page_failed_without_a_call(lecture, monkeypatch):
    folder = lecture / "frames"
    names = ["frame_00_00.jpg", "frame_00_30.jpg"]
    images = _write_images(folder, names)
    vision = _install_vision(monkeypatch, images)
    original = base_service.encode_image_to_base64

    def encode(file_path):
        if file_path.endswith("frame_00_30.jpg"):
            raise FileNotFoundError("Image file not found")
        return original(file_path)

    monkeypatch.setattr(base_service, "encode_image_to_base64", encode)

    result = _run(lecture)

    assert result.failed_images == [
        {"filename": "frame_00_30.jpg", "error": "Image file not found", "page_key": "frame_00_30"}
    ]
    assert result.reused is False
    assert vision.calls == ["frame_00_00.jpg"]
    assert _all_pages(folder) == {"frame_00_00": {"detailed_markdown": "description"}}


def test_cancellation_skips_queued_images(lecture, monkeypatch):
    monkeypatch.setattr(settings, "PICTURE_AGENT_MAX_CONCURRENCY", 2)
    names = [f"frame_00_{second:02d}.jpg" for second in (0, 10, 20, 30, 40, 50)]
    images = _write_images(lecture / "frames", names)
    vision = _install_vision(monkeypatch, images)
    lock = threading.Lock()
    started: list[str] = []
    two_started = threading.Event()
    release = threading.Event()
    cancelled = threading.Event()

    def on_call(name, index):
        with lock:
            started.append(name)
            if len(started) == 2:
                two_started.set()
        release.wait(10)
        return _reply(name)

    vision.on_call = on_call
    box: dict[str, Any] = {}

    def target():
        try:
            box["result"] = _run(lecture, should_stop=cancelled.is_set)
        except BaseException as exc:
            box["error"] = exc

    thread = threading.Thread(target=target)
    thread.start()
    try:
        assert two_started.wait(5)
        cancelled.set()
    finally:
        release.set()
        thread.join(timeout=10)

    assert isinstance(box.get("error"), asyncio.CancelledError)
    assert len(started) == 2


def test_local_mode_stops_before_the_next_image_when_the_endpoint_is_deleted(
    self_hosted_edition, store_endpoint, created_test_user, lecture, monkeypatch
):
    from app.gateway.core import PreparedChat
    from app.llm.endpoint_config_service import delete_endpoint_config

    uid = f"clerk_{created_test_user}"
    store_endpoint(uid, "vision", model_ids=["gpt-4o-mini"])
    monkeypatch.setattr(settings, "PICTURE_AGENT_MAX_CONCURRENCY", 1)
    folder = lecture / "frames"
    _write_images(folder, ["frame_00_00.jpg", "frame_00_30.jpg"])
    upstream: list[int] = []

    def complete(self, messages, **kwargs):
        upstream.append(1)
        if len(upstream) == 1:
            delete_endpoint_config(uid, "vision")
            return _reply("described")
        raise AssertionError("the deleted endpoint must not reach the model")

    monkeypatch.setattr(PreparedChat, "complete", complete)

    with pytest.raises(GatewayNotFoundError, match="is in the Trash"):
        _run(lecture, clerk_user_id=uid, model="gpt-4o-mini", provider="vision")

    assert len(upstream) == 1
    assert not (folder / "all_pages.json").exists()
