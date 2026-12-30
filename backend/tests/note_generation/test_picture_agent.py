"""PictureProcessingAgent: gateway vision calls, retries, batching and error summaries."""

import json
import os
import threading
from concurrent.futures import Future
from unittest.mock import MagicMock, patch

import pytest

from app.gateway.billing import CallAttribution
from app.gateway.capabilities import Capability
from app.gateway.errors import (
    AgentProviderError,
    GatewayBillingError,
    GatewayNotFoundError,
    GatewayRequestError,
    InsufficientBalanceError,
    UpstreamError,
    UpstreamTimeoutError,
)
from app.llm.endpoint_config_service import EndpointNotFoundError
from app.llm.reply import MODEL_ERROR, TRUNCATED
from app.note_generation.picture_agent import PictureProcessingAgent, worker_count
from app.shared.path_helper import StorageReadError

USER = "clerk_picture_test"
ATTRIBUTION = CallAttribution("slides_parse", task_id="t")


def _service(provider_id: str = "builtin") -> MagicMock:
    service = MagicMock()
    service.provider_id = provider_id
    service.create_messages.side_effect = lambda **kwargs: [{"role": "user", "content": "test"}]
    return service


def _agent(model_name: str = "gpt-4-vision", provider: str = "builtin") -> PictureProcessingAgent:
    with patch("app.note_generation.picture_agent.get_chat_service", return_value=_service(provider)):
        return PictureProcessingAgent(
            model_name=model_name, clerk_user_id=USER, provider=provider, attribution=ATTRIBUTION
        )


def _splitter(filename: str) -> tuple[int, str] | None:
    if filename.startswith("page_") and filename.endswith(".png"):
        try:
            return (int(filename.removeprefix("page_").removesuffix(".png")), filename)
        except ValueError:
            return None
    return None


def test_constructor_resolves_the_vision_gateway_service():
    service = _service("vision-demo")
    with patch("app.note_generation.picture_agent.get_chat_service", return_value=service) as factory:
        agent = PictureProcessingAgent(
            model_name="qwen3.8:27b", clerk_user_id=USER, provider="vision-demo", task_id="t", attribution=ATTRIBUTION
        )

    factory.assert_called_once_with(USER, "vision-demo", "qwen3.8:27b", Capability.VISION, attribution=ATTRIBUTION)
    assert agent.gpt_service is service
    assert agent.provider == "vision-demo"


def test_local_folder_stops_before_the_next_image_when_its_endpoint_is_deleted(
    self_hosted_edition, store_endpoint, created_test_user
):
    from app.llm.endpoint_config_service import delete_endpoint_config

    uid = f"clerk_{created_test_user}"
    store_endpoint(uid, "vision", model_ids=["gpt-4o-mini"])
    agent = PictureProcessingAgent("gpt-4o-mini", uid, "vision", attribution=ATTRIBUTION)
    delete_endpoint_config(uid, "vision")
    with (
        patch("app.gateway.core.PreparedChat.complete") as upstream,
        pytest.raises(GatewayNotFoundError, match="Endpoint 'vision' is in the Trash"),
    ):
        agent._invoke_with_retry([], "page_002.png")
    upstream.assert_not_called()


def _connect_timeout() -> UpstreamTimeoutError:
    error = UpstreamTimeoutError("connection timed out")
    error.reached_upstream = False
    return error


def test_retries_transient_gateway_failures_then_succeeds(monkeypatch):
    agent = _agent()
    agent.gpt_service.generate_response.side_effect = [
        UpstreamError("rate limited", upstream_status=429, call_id="call_1"),
        _connect_timeout(),
        {"choices": [{"message": {"content": "ok"}}], "usage": {"total_tokens": 5}},
    ]
    sleeps: list[float] = []
    monkeypatch.setattr("app.note_generation.picture_agent.time.sleep", sleeps.append)
    monkeypatch.setattr("app.note_generation.picture_agent.settings.PICTURE_AGENT_MAX_RETRIES", 4)

    response = agent._invoke_with_retry([{"role": "user", "content": "hi"}], "/tmp/page_001.png")

    assert response["choices"][0]["message"]["content"] == "ok"
    assert agent.gpt_service.generate_response.call_count == 3
    assert sleeps == [1.0, 2.0]


def test_max_retries_two_attempts_three_times(monkeypatch):
    agent = _agent()
    agent.gpt_service.generate_response.side_effect = [
        UpstreamError("rate limited", upstream_status=429, call_id="call_1"),
        UpstreamError("still unavailable", upstream_status=503, call_id="call_2"),
        UpstreamError("still unavailable", upstream_status=503, call_id="call_3"),
    ]
    sleeps: list[float] = []
    monkeypatch.setattr("app.note_generation.picture_agent.time.sleep", sleeps.append)
    monkeypatch.setattr("app.note_generation.picture_agent.settings.PICTURE_AGENT_MAX_RETRIES", 2)

    with pytest.raises(UpstreamError):
        agent._invoke_with_retry([{"role": "user", "content": "hi"}], "/tmp/page_001.png")

    assert agent.gpt_service.generate_response.call_count == 3
    assert sleeps == [1.0, 2.0]


def test_a_read_timeout_is_not_resent(monkeypatch):
    agent = _agent()
    agent.gpt_service.generate_response.side_effect = UpstreamTimeoutError("timed out")
    monkeypatch.setattr("app.note_generation.picture_agent.settings.PICTURE_AGENT_MAX_RETRIES", 5)

    with pytest.raises(UpstreamTimeoutError):
        agent._invoke_with_retry([{"role": "user", "content": "hi"}], "/tmp/page_001.png")

    assert agent.gpt_service.generate_response.call_count == 1


def test_a_connection_timeout_is_retried_until_it_succeeds(monkeypatch):
    agent = _agent()
    agent.gpt_service.generate_response.side_effect = [
        _connect_timeout(),
        _connect_timeout(),
        {"choices": [{"message": {"content": "ok"}}], "usage": {"total_tokens": 5}},
    ]
    sleeps: list[float] = []
    monkeypatch.setattr("app.note_generation.picture_agent.time.sleep", sleeps.append)
    monkeypatch.setattr("app.note_generation.picture_agent.settings.PICTURE_AGENT_MAX_RETRIES", 5)

    response = agent._invoke_with_retry([{"role": "user", "content": "hi"}], "/tmp/page_001.png")

    assert response["choices"][0]["message"]["content"] == "ok"
    assert agent.gpt_service.generate_response.call_count == 3
    assert sleeps == [1.0, 2.0]


def test_a_429_is_retried_then_succeeds(monkeypatch):
    agent = _agent()
    agent.gpt_service.generate_response.side_effect = [
        UpstreamError("rate limited", upstream_status=429),
        {"choices": [{"message": {"content": "ok"}}], "usage": {"total_tokens": 5}},
    ]
    monkeypatch.setattr("app.note_generation.picture_agent.time.sleep", lambda _seconds: None)
    monkeypatch.setattr("app.note_generation.picture_agent.settings.PICTURE_AGENT_MAX_RETRIES", 5)

    response = agent._invoke_with_retry([{"role": "user", "content": "hi"}], "/tmp/page_001.png")

    assert response["choices"][0]["message"]["content"] == "ok"
    assert agent.gpt_service.generate_response.call_count == 2


def test_a_504_gateway_timeout_is_not_resent(monkeypatch):
    agent = _agent()
    agent.gpt_service.generate_response.side_effect = UpstreamError("gateway timeout", upstream_status=504)
    monkeypatch.setattr("app.note_generation.picture_agent.settings.PICTURE_AGENT_MAX_RETRIES", 5)

    with pytest.raises(UpstreamError):
        agent._invoke_with_retry([{"role": "user", "content": "hi"}], "/tmp/page_001.png")

    assert agent.gpt_service.generate_response.call_count == 1


def test_non_retryable_gateway_failure_is_raised_once(monkeypatch):
    agent = _agent()
    agent.gpt_service.generate_response.side_effect = GatewayRequestError("capability mismatch")
    monkeypatch.setattr("app.note_generation.picture_agent.settings.PICTURE_AGENT_MAX_RETRIES", 5)

    with pytest.raises(GatewayRequestError):
        agent._invoke_with_retry([{"role": "user", "content": "hi"}], "/tmp/page_001.png")

    assert agent.gpt_service.generate_response.call_count == 1


def test_process_folder_returns_empty_for_no_images():
    agent = _agent()
    with patch("app.note_generation.picture_agent.get_image_files", return_value=[]):
        assert agent.process_folder(folder_path="/empty/folder", splitter=_splitter, output_dir="/test/output") == (
            {},
            0,
            [],
        )


def test_process_folder_raises_when_every_image_fails():
    agent = _agent()
    image_files = ["/test/folder/page_001.png", "/test/folder/page_002.png"]
    failures = [ValueError("rate limit exceeded"), ConnectionError("network timeout")]
    futures = []
    for error in failures:
        future = Future()
        future.set_exception(error)
        futures.append(future)

    with (
        patch("app.note_generation.picture_agent.get_image_files", return_value=image_files),
        patch("app.note_generation.picture_agent.file_sha256", return_value="image-sha"),
        patch("app.note_generation.picture_agent.ThreadPoolExecutor") as executor_class,
        patch("app.note_generation.picture_agent.as_completed", return_value=iter(futures)),
        patch("app.note_generation.picture_agent.UniversalFileHandler") as handler,
        pytest.raises(RuntimeError) as exc_info,
    ):
        handler.load_checkpoint.return_value = None
        executor = executor_class.return_value.__enter__.return_value
        executor.submit.side_effect = futures
        agent.process_folder(folder_path="/test/folder", splitter=_splitter, output_dir="/test/output")

    message = str(exc_info.value)
    assert "Image processing failed for 2/2 images" in message
    assert "page_001.png" in message and "rate limit exceeded" in message
    assert "page_002.png" in message and "network timeout" in message


def test_process_folder_truncates_the_error_summary_after_three_failures():
    agent = _agent()
    image_files = [f"/test/folder/page_{index:03d}.png" for index in range(1, 6)]
    futures = []
    for index in range(len(image_files)):
        future = Future()
        future.set_exception(ValueError(f"Error {index + 1}"))
        futures.append(future)

    with (
        patch("app.note_generation.picture_agent.get_image_files", return_value=image_files),
        patch("app.note_generation.picture_agent.file_sha256", return_value="image-sha"),
        patch("app.note_generation.picture_agent.ThreadPoolExecutor") as executor_class,
        patch("app.note_generation.picture_agent.as_completed", return_value=iter(futures)),
        patch("app.note_generation.picture_agent.UniversalFileHandler") as handler,
        pytest.raises(RuntimeError) as exc_info,
    ):
        handler.load_checkpoint.return_value = None
        executor_class.return_value.__enter__.return_value.submit.side_effect = futures
        agent.process_folder(folder_path="/test/folder", splitter=_splitter, output_dir="/test/output")

    message = str(exc_info.value)
    assert "Image processing failed for 5/5 images" in message
    assert " ... and 2 more" in message


def test_process_folder_keeps_successes_and_reports_partial_failures():
    agent = _agent()
    image_files = [
        "/test/folder/page_001.png",
        "/test/folder/page_002.png",
        "/test/folder/page_003.png",
    ]
    success_one = Future()
    success_one.set_result((0, "page_001", {"detailed_markdown": "one"}, 10))
    failure = Future()
    failure.set_exception(ConnectionError("API connection failed"))
    success_three = Future()
    success_three.set_result((2, "page_003", {"detailed_markdown": "three"}, 20))

    with (
        patch("app.note_generation.picture_agent.get_image_files", return_value=image_files),
        patch("app.note_generation.picture_agent.file_sha256", return_value="image-sha"),
        patch("app.note_generation.picture_agent.ThreadPoolExecutor") as executor_class,
        patch(
            "app.note_generation.picture_agent.as_completed",
            return_value=iter([success_one, failure, success_three]),
        ),
        patch("app.note_generation.picture_agent.UniversalFileHandler") as handler,
    ):
        handler.load_checkpoint.return_value = None
        executor_class.return_value.__enter__.return_value.submit.side_effect = [
            success_one,
            failure,
            success_three,
        ]
        results, total_tokens, failed = agent.process_folder(
            folder_path="/test/folder", splitter=_splitter, output_dir="/test/output"
        )

    assert list(results) == ["page_001", "page_003"]
    assert total_tokens == 30
    assert failed == [
        {"filename": "page_002.png", "error": "API connection failed", "page_key": "page_002"}
    ]
    handler.write_file.assert_called()


def test_process_folder_updates_progress_for_each_completed_image():
    agent = _agent()
    agent.task_id = "test-task-123"
    agent.task_manager = MagicMock()
    image_files = ["/test/folder/page_001.png", "/test/folder/page_002.png"]
    futures = []
    for _ in image_files:
        future = Future()
        future.set_exception(ValueError("failure"))
        futures.append(future)

    with (
        patch("app.note_generation.picture_agent.get_image_files", return_value=image_files),
        patch("app.note_generation.picture_agent.file_sha256", return_value="image-sha"),
        patch("app.note_generation.picture_agent.ThreadPoolExecutor") as executor_class,
        patch("app.note_generation.picture_agent.as_completed", return_value=iter(futures)),
        patch("app.note_generation.picture_agent.UniversalFileHandler") as handler,
        pytest.raises(RuntimeError),
    ):
        handler.load_checkpoint.return_value = None
        executor_class.return_value.__enter__.return_value.submit.side_effect = futures
        agent.process_folder(
            folder_path="/test/folder",
            splitter=_splitter,
            output_dir="/test/output",
            progress_start=30,
            progress_end=85,
        )

    assert agent.task_manager.update_task_status.call_count == 2


def _image_state() -> dict:
    return {
        "current_image_path": "/tmp/page_001.png",
        "current_image_index": 0,
        "image_folder": "/tmp",
        "image_files": [],
        "processed_results": {},
        "output_dir": "/tmp",
        "model_name": "gpt-4-vision",
        "provider": "builtin",
        "clerk_user_id": USER,
        "splitter": lambda _: None,
    }


def test_process_image_node_returns_markdown_and_tokens():
    agent = _agent()
    agent.gpt_service.generate_response.return_value = {
        "choices": [{"message": {"content": "# Analysis\n\nDetailed markdown content here."}}],
        "usage": {"prompt_tokens": 60, "completion_tokens": 40},
    }

    state = agent._process_image_node(_image_state())

    result = state["processed_results"]["page_001"]
    assert result["detailed_markdown"] == "# Analysis\n\nDetailed markdown content here."
    assert result["_total_tokens"] == 100
    assert "brief_summary" not in result


def test_process_image_node_uses_placeholder_for_empty_content():
    agent = _agent()
    agent.gpt_service.generate_response.return_value = {
        "choices": [{"message": {"content": ""}, "finish_reason": "stop"}],
        "usage": {"total_tokens": 3},
    }

    state = agent._process_image_node(_image_state())

    assert "no extractable content" in state["processed_results"]["page_001"]["detailed_markdown"]


def test_worker_count_is_capped_by_setting(monkeypatch):
    from app.core.config import settings

    monkeypatch.setattr(settings, "PICTURE_AGENT_MAX_CONCURRENCY", 4)
    assert worker_count(59) == 4
    assert worker_count(3) == 3


def test_polite_default_runs_fifteen_pages_at_once():
    from app.core.config import Settings

    assert Settings.model_fields["PICTURE_AGENT_MAX_CONCURRENCY"].default == 15


def test_zero_cap_runs_every_page_at_once(monkeypatch):
    from app.core.config import settings

    monkeypatch.setattr(settings, "PICTURE_AGENT_MAX_CONCURRENCY", 0)
    assert worker_count(59) == 59


class TestRefusalAndCancellation:
    def _agent(self, *, should_cancel=None):
        agent = PictureProcessingAgent.__new__(PictureProcessingAgent)
        agent.model_name = "gpt-4-vision"
        agent.clerk_user_id = USER
        agent.provider = "openai"
        agent.task_id = None
        agent.task_manager = None
        agent.should_cancel = should_cancel
        return agent

    @pytest.mark.parametrize("error", [InsufficientBalanceError, GatewayBillingError, EndpointNotFoundError, GatewayNotFoundError])
    def test_a_refused_call_fails_the_folder_without_writing_overall_results(self, tmp_path, error):
        image_files = [str(tmp_path / f"page_{index:03d}.png") for index in range(1, 5)]
        started: list[str] = []
        agent = self._agent()

        class FakeGraph:
            def invoke(self, state):
                name = state["current_image_path"].rsplit("/", 1)[-1]
                started.append(name)
                if name != "page_001.png":
                    raise error("The gateway cannot charge this account")
                return {**state, "processed_results": {name[:-4]: {"detailed_markdown": "ok"}}}

        agent.graph = FakeGraph()

        with (
            patch("app.note_generation.picture_agent.get_image_files", return_value=image_files),
            patch("app.note_generation.picture_agent.file_sha256", return_value="image-sha"),
            patch("app.note_generation.picture_agent.UniversalFileHandler") as handler,
            pytest.raises(error),
        ):
            handler.load_checkpoint.return_value = None
            agent.process_folder(str(tmp_path), splitter=_splitter, max_workers=1)

        written = [call.args[0] for call in handler.write_file.call_args_list]
        assert not any(path.endswith("all_pages.json") for path in written)
        assert started[:2] == ["page_001.png", "page_002.png"]

    @pytest.mark.parametrize(
        ("code", "stops"),
        [
            ("provider_error", False),
            ("provider_permission_denied", False),
            ("timeout", False),
            ("provider_unavailable", True),
            ("not_signed_in", True),
            ("provider_quota_exhausted", True),
            ("cancelled", True),
        ],
    )
    def test_an_agent_failure_ends_the_folder_only_when_the_next_image_would_meet_it(self, tmp_path, code, stops):
        image_files = [str(tmp_path / f"page_{index:03d}.png") for index in range(1, 4)]
        agent = self._agent()

        class FakeGraph:
            def invoke(self, state):
                page_key = state["current_image_path"].rsplit("/", 1)[-1][:-4]
                if page_key == "page_002":
                    raise AgentProviderError(code, "the run failed", provider="claude")
                return {**state, "processed_results": {page_key: {"detailed_markdown": "ok"}}}

        agent.graph = FakeGraph()

        with (
            patch("app.note_generation.picture_agent.get_image_files", return_value=image_files),
            patch("app.note_generation.picture_agent.file_sha256", return_value="image-sha"),
            patch("app.note_generation.picture_agent.UniversalFileHandler") as handler,
        ):
            handler.load_checkpoint.return_value = None
            handler.ensure_file.return_value = False
            if stops:
                with pytest.raises(AgentProviderError, match="the run failed"):
                    agent.process_folder(str(tmp_path), splitter=_splitter, max_workers=1)
                return
            results, _tokens, failed = agent.process_folder(str(tmp_path), splitter=_splitter, max_workers=1)

        assert list(results) == ["page_001", "page_003"]
        assert failed == [{"filename": "page_002.png", "error": "the run failed", "page_key": "page_002"}]

    def test_cancellation_skips_queued_images(self):
        import asyncio

        image_files = [f"/test/folder/page_{index:03d}.png" for index in range(1, 7)]
        started: list[str] = []
        lock = threading.Lock()
        two_started = threading.Event()
        release = threading.Event()
        cancelled = threading.Event()
        agent = self._agent(should_cancel=cancelled.is_set)

        class FakeGraph:
            def invoke(self, state):
                name = state["current_image_path"].rsplit("/", 1)[-1]
                with lock:
                    started.append(name)
                    if len(started) == 2:
                        two_started.set()
                assert release.wait(5)
                page_key = name[:-4]
                return {
                    **state,
                    "processed_results": {
                        page_key: {
                            "detailed_markdown": "ok",
                            "_total_tokens": 5,
                        }
                    },
                }

        agent.graph = FakeGraph()
        error: list[BaseException] = []

        def run():
            try:
                with (
                    patch("app.note_generation.picture_agent.get_image_files", return_value=image_files),
                    patch("app.note_generation.picture_agent.file_sha256", return_value="image-sha"),
                    patch("app.note_generation.picture_agent.UniversalFileHandler") as handler,
                ):
                    handler.load_checkpoint.return_value = None
                    handler.ensure_file.return_value = False
                    agent.process_folder(
                        "/test/folder", splitter=lambda name: (1, name), max_workers=2
                    )
            except BaseException as exc:
                error.append(exc)

        thread = threading.Thread(target=run)
        thread.start()
        assert two_started.wait(5)
        cancelled.set()
        release.set()
        thread.join(timeout=10)
        assert not thread.is_alive()

        assert len(error) == 1 and isinstance(error[0], asyncio.CancelledError)
        assert sorted(started) == ["page_001.png", "page_002.png"]


def _describe_ok(agent: PictureProcessingAgent) -> None:
    agent.gpt_service.generate_response.side_effect = None
    agent.gpt_service.generate_response.return_value = {
        "choices": [{"message": {"content": "description"}, "finish_reason": "stop"}],
        "usage": {"total_tokens": 7},
    }


def _write_pages(folder, pages: dict[str, bytes]):
    folder.mkdir(parents=True, exist_ok=True)
    for name, content in pages.items():
        (folder / name).write_bytes(content)
    return folder


def _run_pages(agent: PictureProcessingAgent, folder, **kwargs):
    return agent.process_folder(
        folder_path=str(folder),
        splitter=_splitter,
        output_dir=str(folder),
        max_workers=1,
        **kwargs,
    )


def _described_pages(agent: PictureProcessingAgent) -> list[str]:
    return [
        os.path.basename(call.kwargs["picture_files"][0])
        for call in agent.gpt_service.create_messages.call_args_list
    ]


def test_unchanged_images_reuse_checkpoints_without_model_calls(data_tmp_path):
    agent = _agent()
    _describe_ok(agent)
    folder = _write_pages(data_tmp_path / "slides", {"page_001.png": b"one", "page_002.png": b"two"})

    first_results, _first_tokens, first_failed = _run_pages(agent, folder)
    assert first_failed == []
    assert agent.gpt_service.generate_response.call_count == 2

    second_results, second_tokens, second_failed = _run_pages(agent, folder)

    assert agent.gpt_service.generate_response.call_count == 2
    assert second_tokens == 0
    assert second_failed == []
    assert second_results == first_results


def test_changing_one_image_describes_only_that_image(data_tmp_path):
    agent = _agent()
    _describe_ok(agent)
    folder = _write_pages(data_tmp_path / "slides", {"page_001.png": b"one", "page_002.png": b"two"})
    _run_pages(agent, folder)
    described_before = len(_described_pages(agent))

    (folder / "page_002.png").write_bytes(b"two changed")
    _run_pages(agent, folder)

    assert agent.gpt_service.generate_response.call_count == 3
    assert _described_pages(agent)[described_before:] == ["page_002.png"]


def test_switching_model_reuses_paid_descriptions(data_tmp_path):
    first_agent = _agent("model-a")
    _describe_ok(first_agent)
    folder = _write_pages(data_tmp_path / "slides", {"page_001.png": b"one", "page_002.png": b"two"})
    first_results, _tokens, _failed = _run_pages(first_agent, folder)
    assert first_agent.gpt_service.generate_response.call_count == 2

    second_agent = _agent("model-b")
    _describe_ok(second_agent)
    results, tokens, failed = _run_pages(second_agent, folder)

    assert second_agent.gpt_service.generate_response.call_count == 0
    assert tokens == 0
    assert failed == []
    assert results == first_results


def test_changing_the_prompt_redescribes_images(data_tmp_path):
    agent = _agent()
    _describe_ok(agent)
    folder = _write_pages(data_tmp_path / "slides", {"page_001.png": b"one", "page_002.png": b"two"})
    _run_pages(agent, folder)
    assert agent.gpt_service.generate_response.call_count == 2

    with patch("app.note_generation.picture_agent.picture_prompt", "a different prompt"):
        _run_pages(agent, folder)

    assert agent.gpt_service.generate_response.call_count == 4
    assert agent.gpt_service.create_messages.call_args.kwargs["prompt"] == "a different prompt"


def test_checkpoints_record_the_input_hash_and_outputs_exclude_bookkeeping(data_tmp_path):
    agent = _agent()
    _describe_ok(agent)
    folder = _write_pages(data_tmp_path / "slides", {"page_001.png": b"one"})
    _run_pages(agent, folder)
    expected = {"page_001": {"detailed_markdown": "description"}}

    checkpoint = json.loads((folder / "page_001.json").read_text(encoding="utf-8"))
    assert checkpoint["input_sha256"]
    assert json.loads((folder / "all_pages.json").read_text(encoding="utf-8")) == expected

    (folder / "all_pages.json").unlink()
    results, tokens, failed = _run_pages(agent, folder)

    assert agent.gpt_service.generate_response.call_count == 1
    assert tokens == 0 and failed == []
    assert results == expected
    assert json.loads((folder / "all_pages.json").read_text(encoding="utf-8")) == expected


def test_a_read_timeout_leaves_the_page_failed_without_a_checkpoint(data_tmp_path, monkeypatch):
    agent = _agent()
    monkeypatch.setattr("app.note_generation.picture_agent.settings.PICTURE_AGENT_MAX_RETRIES", 5)
    agent.gpt_service.generate_response.side_effect = [
        {"choices": [{"message": {"content": "first page"}, "finish_reason": "stop"}], "usage": {"total_tokens": 7}},
        UpstreamTimeoutError("Upstream request timed out"),
    ]
    folder = _write_pages(data_tmp_path / "slides", {"page_001.png": b"one", "page_002.png": b"two"})

    results, _tokens, failed = _run_pages(agent, folder)

    assert list(results) == ["page_001"]
    assert failed == [
        {"filename": "page_002.png", "error": "Upstream request timed out", "page_key": "page_002"}
    ]
    assert agent.gpt_service.generate_response.call_count == 2
    assert _described_pages(agent) == ["page_001.png", "page_002.png"]
    assert not (folder / "page_002.json").exists()


@pytest.mark.parametrize(
    ("response", "reason"),
    [
        ({"error": {"code": 502, "message": "upstream failed"}}, MODEL_ERROR),
        (
            {
                "choices": [{"message": {"content": "half a description"}, "finish_reason": "length"}],
                "usage": {"total_tokens": 7},
            },
            TRUNCATED,
        ),
    ],
    ids=["error-body", "truncated"],
)
def test_a_problem_reply_becomes_a_failed_page_and_the_retry_requests_only_that_page(
    data_tmp_path, response, reason
):
    agent = _agent()
    agent.gpt_service.generate_response.side_effect = [
        {"choices": [{"message": {"content": "first page"}, "finish_reason": "stop"}], "usage": {"total_tokens": 7}},
        response,
    ]
    folder = _write_pages(data_tmp_path / "slides", {"page_001.png": b"one", "page_002.png": b"two"})

    first_results, _tokens, failed = _run_pages(agent, folder)

    assert list(first_results) == ["page_001"]
    assert failed == [{"filename": "page_002.png", "error": reason, "page_key": "page_002"}]
    assert not (folder / "page_002.json").exists()
    assert agent.gpt_service.generate_response.call_count == 2

    _describe_ok(agent)
    second_results, _tokens, second_failed = _run_pages(agent, folder)

    assert second_failed == []
    assert agent.gpt_service.generate_response.call_count == 3
    assert _described_pages(agent)[2:] == ["page_002.png"]
    assert second_results["page_002"]["detailed_markdown"] == "description"


def test_an_unreadable_image_fails_before_any_model_call(data_tmp_path):
    agent = _agent()
    _describe_ok(agent)
    folder = _write_pages(data_tmp_path / "slides", {"page_001.png": b"one"})

    with patch(
        "app.note_generation.picture_agent.file_sha256",
        side_effect=StorageReadError("Could not read page_001.png; try again later"),
    ):
        with pytest.raises(StorageReadError, match="page_001.png"):
            _run_pages(agent, folder)

    assert agent.gpt_service.generate_response.call_count == 0
