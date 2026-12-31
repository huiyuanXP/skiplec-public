"""Comprehensive tests for streaming note generation in file_parser API."""

import json
import threading
from unittest.mock import ANY, Mock, patch
from uuid import uuid4

import pytest
from sqlmodel import Session

from app.core.db import engine
from app.core.db_models import TaskJob
from app.document_parsing.task_service import TaskStatus, TaskType, task_manager
from app.gateway.errors import InsufficientBalanceError
from app.kernel import recipe_runner
from app.notes.generated_notes import GeneratedSave
from tests.conftest import UNIFIED_TEST_USER_CLERK_ID

pytestmark = pytest.mark.usefixtures("configured_platform_provider")



class TestGenerateNoteStreamSSE:
    """Test suite for SSE streaming generator."""

    @pytest.fixture
    def mock_dependencies(self):
        """Mock dependencies for streaming tests."""
        with (
            patch("app.document_parsing.streaming.generate_markdown_note_stream") as mock_stream,
            patch("app.document_parsing.streaming.task_manager") as mock_task_mgr,
            patch("app.document_parsing.streaming.UniversalFileHandler") as mock_file_handler,
            patch("app.notes.generated_notes.save_generated_note") as mock_save_note,
            patch("app.document_parsing.streaming._find_note_md_file", return_value="note.md"),
            patch("app.document_parsing.streaming.finalize_single_note", side_effect=lambda x, y: x) as finalize,
        ):
            mock_file_handler.exists.return_value = False
            mock_save_note.return_value = GeneratedSave(version=1, file_name="note.md", kept_current=False)

            yield {
                "stream": mock_stream,
                "task_manager": mock_task_mgr,
                "file_handler": mock_file_handler,
                "save_note": mock_save_note,
                "finalize": finalize,
            }

    @pytest.mark.parametrize("generator_name", ["generate_note_stream_sse", "generate_note_stream_v2_sse"])
    @pytest.mark.parametrize("deleted_state", ["cancelled", "missing"])
    def test_deleted_folder_is_not_recreated_by_finishing_stream(self, mock_dependencies, generator_name, deleted_state):
        from app.document_parsing import streaming

        mock_dependencies["stream"].return_value = iter(["# Late response\n", "[USAGE]:100", "[DONE]"])
        if deleted_state == "missing":
            mock_dependencies["task_manager"].get_task.return_value = None
        else:
            mock_dependencies["task_manager"].get_task.return_value.status = streaming.TaskStatus.CANCELLED
        messages = list(getattr(streaming, generator_name)(base_version=0,
            task_folder="/test/folder", model="gpt-4", language="English", max_tokens=4000,
            provider="openai", task_id="task-123", username="testuser",
        ))
        mock_dependencies["save_note"].assert_not_called()
        assert not any('"type": "done"' in message for message in messages)

    @pytest.mark.parametrize("generator_name", ["generate_note_stream_sse", "generate_note_stream_v2_sse"])
    def test_task_removed_during_save_keeps_the_saved_note(self, mock_dependencies, generator_name):
        from app.document_parsing import streaming

        mock_dependencies["stream"].return_value = iter(["# Late response\n", "[USAGE]:100", "[DONE]"])
        task = Mock(status=streaming.TaskStatus.PROCESSING)
        mock_dependencies["task_manager"].get_task.side_effect = [task, None]
        with patch.object(streaming, "_resolve_stream_provider", return_value="openai"), \
             patch.object(streaming, "_find_note_md_file", return_value="note.md"):
            messages = list(getattr(streaming, generator_name)(base_version=0,
                task_folder="/test/folder", model="gpt-4", language="English", max_tokens=4000,
                provider="openai", task_id="task-123",
                username="testuser", clerk_user_id="user-123",
            ))
        mock_dependencies["save_note"].assert_called_once_with(
            "testuser", "folder", "# Late response\n",
            base_version=0, before_replace=ANY, language="English",
        )
        assert any('"type": "done"' in message for message in messages)
        assert not any('"type": "error"' in message for message in messages)
        assert any(call.args[1] == streaming.TaskStatus.COMPLETED
                   for call in mock_dependencies["task_manager"].update_task_status.call_args_list)

    @pytest.mark.parametrize("generator_name", ["generate_note_stream_sse", "generate_note_stream_v2_sse"])
    def test_data_api_read_failure_is_failed_not_deleted(self, mock_dependencies, generator_name, monkeypatch):
        from app.document_parsing import streaming, task_service

        monkeypatch.setattr(streaming, "_SAVE_PATIENCE_SECONDS", 0.05)
        monkeypatch.setattr(task_service.settings, "PERSISTENCE_BACKEND", "data_api")
        mock_dependencies["stream"].return_value = iter(["# Generated content\n", "[DONE]"])
        mock_dependencies["task_manager"].get_task.side_effect = task_service.TaskService().get_task
        with patch.object(task_service.data_api_tasks, "get_task", side_effect=RuntimeError("Data API unavailable")):
            messages = list(getattr(streaming, generator_name)(base_version=0,
                task_folder="/test/folder", model="gpt-4", language="English", max_tokens=4000,
                provider="openai", task_id="task-123", username="testuser",
            ))
        assert any(call.args[1] == streaming.TaskStatus.FAILED
                   for call in mock_dependencies["task_manager"].update_task_status.call_args_list)
        assert not any("Task was deleted or cancelled" in message for message in messages)

    def test_stream_sse_success(self, mock_dependencies):
        """Test successful SSE streaming."""
        from app.document_parsing.streaming import generate_note_stream_sse as _generate_note_stream_sse

        # Mock streaming chunks
        mock_dependencies["stream"].return_value = iter(
            [
                "# Introduction\n",
                "This is a test note.\n",
                "## Section 1\n",
                "Content here.\n",
                "[DONE]",
            ]
        )

        generator = _generate_note_stream_sse(base_version=0,
            task_folder="/test/folder",
            model="gpt-4",
            language="English",
            max_tokens=4000,
            provider="openai",
            task_id="task-123",
            username="testuser",
        )

        # Collect all SSE messages
        messages = list(generator)

        # Verify start message
        assert messages[0].startswith("data: ")
        start_data = json.loads(messages[0].replace("data: ", "").strip())
        assert start_data["type"] == "start"
        assert start_data["task_id"] == "task-123"

        # Verify content chunks
        content_messages = [msg for msg in messages if '"type": "content"' in msg]
        assert len(content_messages) == 4  # 4 content chunks before [DONE]

        # Verify each chunk has correct format
        for msg in content_messages:
            assert msg.startswith("data: ")
            data = json.loads(msg.replace("data: ", "").strip())
            assert data["type"] == "content"
            assert "content" in data

        # Verify done message
        assert any('"type": "done"' in msg for msg in messages)
        done_msg = [msg for msg in messages if '"type": "done"' in msg][0]
        done_data = json.loads(done_msg.replace("data: ", "").strip())
        assert done_data["type"] == "done"
        assert done_data["task_id"] == "task-123"
        assert "note_path" in done_data
        assert "final_content" in done_data

        mock_dependencies["save_note"].assert_called_once_with(
            "testuser",
            "folder",
            "# Introduction\nThis is a test note.\n## Section 1\nContent here.\n",
            base_version=0,
            before_replace=ANY,
            language="English",
        )

        # Verify task status was updated
        mock_dependencies["task_manager"].update_task_status.assert_called()

    @pytest.mark.parametrize("generator_name", ["generate_note_stream_sse", "generate_note_stream_v2_sse"])
    def test_stream_preserves_previous_note_when_write_fails(self, mock_dependencies, generator_name):
        """A failed regeneration must not delete the previous markdown note."""
        from app.document_parsing import streaming

        mock_dependencies["stream"].return_value = iter(["# Replacement\n", "[DONE]"])
        mock_dependencies["save_note"].side_effect = RuntimeError("write failed")

        with patch("app.document_parsing.streaming._find_note_md_file", return_value="previous.md"):
            generator = getattr(streaming, generator_name)(base_version=0,
                task_folder="/test/folder",
                model="gpt-4",
                language="English",
                max_tokens=4000,
                provider="openai",
                task_id="task-123",
                username="testuser",
            )

            messages = list(generator)

        mock_dependencies["save_note"].assert_called_once_with(
            "testuser",
            "folder",
            "# Replacement\n",
            base_version=0,
            before_replace=ANY,
            language="English",
        )
        assert any("Failed to save note file" in message for message in messages)
        assert any(
            call.args[1] == streaming.TaskStatus.FAILED
            and call.kwargs.get("error_message") == "Failed to save note file"
            for call in mock_dependencies["task_manager"].update_task_status.call_args_list
        )

    @pytest.mark.parametrize("generator_name", ["generate_note_stream_sse", "generate_note_stream_v2_sse"])
    def test_stream_saves_the_final_answer_instead_of_process_text(self, mock_dependencies, generator_name):
        from app.document_parsing import streaming

        mock_dependencies["stream"].return_value = iter(
            [
                "Let me check the materials.",
                "[FINAL]:# Final answer\n\nBody\n",
                "[USAGE]:{\"total_tokens\": 12}",
                "[DONE]",
            ]
        )

        generator = getattr(streaming, generator_name)(base_version=0,
            task_folder="/test/folder",
            model="gpt-4",
            language="English",
            max_tokens=4000,
            provider="openai",
            task_id="task-final",
            username="testuser",
        )
        messages = list(generator)

        mock_dependencies["save_note"].assert_called_once_with(
            "testuser",
            "folder",
            "# Final answer\n\nBody\n",
            base_version=0,
            before_replace=ANY,
            language="English",
        )
        done = json.loads(next(msg for msg in messages if '"type": "done"' in msg).removeprefix("data: "))
        assert done["final_content"] == "# Final answer\n\nBody\n"
        assert not any('"type": "error"' in message for message in messages)

    @pytest.mark.parametrize("generator_name", ["generate_note_stream_sse", "generate_note_stream_v2_sse"])
    def test_stream_sse_accepts_structured_usage_metadata(self, mock_dependencies, generator_name):
        """Structured usage metadata in the stream leaves the done event intact."""
        from app.document_parsing import streaming

        mock_dependencies["stream"].return_value = iter(
            [
                "# Generated note\n",
                '[USAGE]:{"prompt_tokens": 12, "completion_tokens": 7}',
                "[DONE]",
            ]
        )

        generator = getattr(streaming, generator_name)(base_version=0,
            task_folder="/test/folder",
            model="gpt-4o-mini",
            language="English",
            max_tokens=4000,
            provider="builtin",
            task_id="task-structured-usage",
            username="testuser",
            clerk_user_id="clerk_testuser",
        )

        messages = list(generator)

        assert any('"type": "done"' in message for message in messages)
        assert not any('"type": "error"' in message for message in messages)

    def test_stream_sse_error_handling(self, mock_dependencies):
        """Test SSE streaming handles errors from generator."""
        from app.document_parsing.streaming import generate_note_stream_sse as _generate_note_stream_sse

        # Mock error in stream
        mock_dependencies["stream"].return_value = iter(
            [
                "# Starting\n",
                "[ERROR]: API rate limit exceeded",
            ]
        )

        generator = _generate_note_stream_sse(base_version=0,
            task_folder="/test/folder",
            model="gpt-4",
            language="English",
            max_tokens=4000,
            provider="openai",
            task_id="task-123",
            username="testuser",
        )

        messages = list(generator)

        # Should have start, content, and error messages
        assert any('"type": "start"' in msg for msg in messages)
        assert any('"type": "error"' in msg for msg in messages)

        # Extract error message
        error_msg = [msg for msg in messages if '"type": "error"' in msg][0]
        error_data = json.loads(error_msg.replace("data: ", "").strip())
        assert error_data["type"] == "error"
        assert "rate limit" in error_data["message"].lower()

        # Verify task was marked as failed
        mock_dependencies["task_manager"].update_task_status.assert_called()
        call_args = mock_dependencies["task_manager"].update_task_status.call_args_list
        assert any("FAILED" in str(call) for call in call_args)

    def test_stream_sse_no_content(self, mock_dependencies):
        """Test SSE streaming handles empty content."""
        from app.document_parsing.streaming import generate_note_stream_sse as _generate_note_stream_sse

        # Mock empty stream
        mock_dependencies["stream"].return_value = iter(["[DONE]"])

        generator = _generate_note_stream_sse(base_version=0,
            task_folder="/test/folder",
            model="gpt-4",
            language="English",
            max_tokens=4000,
            provider="openai",
            task_id="task-123",
            username="testuser",
        )

        messages = list(generator)

        # Should have error about no content
        assert any('"type": "error"' in msg for msg in messages)
        error_msg = [msg for msg in messages if '"type": "error"' in msg][0]
        error_data = json.loads(error_msg.replace("data: ", "").strip())
        assert "No content generated" in error_data["message"]

    def test_stream_sse_exception_handling(self, mock_dependencies):
        """Test SSE streaming handles unexpected exceptions."""
        from app.document_parsing.streaming import generate_note_stream_sse as _generate_note_stream_sse

        # Mock exception in stream
        def raise_exception():
            yield "# Start\n"
            raise RuntimeError("Unexpected error occurred")

        mock_dependencies["stream"].return_value = raise_exception()

        generator = _generate_note_stream_sse(base_version=0,
            task_folder="/test/folder",
            model="gpt-4",
            language="English",
            max_tokens=4000,
            provider="openai",
            task_id="task-123",
            username="testuser",
        )

        messages = list(generator)

        # Should have error message
        assert any('"type": "error"' in msg for msg in messages)
        error_msg = [msg for msg in messages if '"type": "error"' in msg][0]
        error_data = json.loads(error_msg.replace("data: ", "").strip())
        assert "internal error occurred" in error_data["message"]

    @pytest.mark.parametrize(
        ("generator_name", "node_available"),
        [("generate_note_stream_sse", True), ("generate_note_stream_v2_sse", False)],
    )
    def test_stream_saves_and_returns_final_content(self, mock_dependencies, generator_name, node_available, tmp_path):
        from app.document_parsing import streaming
        from app.note_generation.chaptered import render_check
        from app.note_generation.chaptered.merge import finalize_single_note
        from app.shared.agents_bridge import AgentBridgeError

        mock_dependencies["finalize"].side_effect = finalize_single_note
        raw = r"\[x\] *slides-[d6bc70c6_001]" + "\n\n" + r"Bad $\frac{a}{$*slides-[d6bc70c6_404]"
        mock_dependencies["stream"].return_value = iter([raw, "[DONE]"])
        (tmp_path / "slides_img").mkdir()
        (tmp_path / "slides_img" / "all_pages.json").write_text(json.dumps({"d6bc70c6_001": {}}))
        expected = '$$x$$ <span data-citation="" data-hash="d6bc70c6" data-page="1" data-label="p.1"></span>\n\n'
        if node_available:
            expected += "Bad `\\frac{a}{`"
        else:
            expected += 'Bad $\\frac{a}{$<span data-citation="" data-hash="d6bc70c6" data-page="404" data-label="p.404"></span>'

        # Single-note repair applies deterministic fallbacks and never asks the repair agent.
        with (
            patch.object(recipe_runner, "run_agent_stream") as agent,
            patch.object(render_check, "run_render_check", wraps=render_check.run_render_check) as check,
            patch.object(render_check.logger, "warning") as warning,
        ):
            if not node_available:
                check.side_effect = AgentBridgeError("Node unavailable")
            messages = list(getattr(streaming, generator_name)(base_version=0,
                task_folder=str(tmp_path), model="gpt-4", language="English", max_tokens=4000,
                provider="openai", task_id="task-123", username="testuser",
            ))

        agent.assert_not_called()
        if not node_available:
            warning.assert_any_call("render_check_unavailable", extra=ANY)
        mock_dependencies["save_note"].assert_called_once()
        assert mock_dependencies["save_note"].call_args.args[2] == expected
        done = json.loads(messages[-1].removeprefix("data: "))
        assert done["type"] == "done"
        assert done["final_content"] == expected

    def test_stream_sse_file_write_failure(self, mock_dependencies):
        """Test handling of file write failure."""
        from app.document_parsing import streaming
        from app.document_parsing.streaming import generate_note_stream_sse as _generate_note_stream_sse

        mock_dependencies["stream"].return_value = iter(
            [
                "# Content\n",
                "[DONE]",
            ]
        )

        # Simulate file write failure through the note store
        mock_dependencies["save_note"].side_effect = RuntimeError("disk full")

        generator = _generate_note_stream_sse(base_version=0,
            task_folder="/test/folder",
            model="gpt-4",
            language="English",
            max_tokens=4000,
            provider="openai",
            task_id="task-123",
            username="testuser",
        )

        messages = list(generator)

        # Should have error about file save
        assert any('"type": "error"' in msg for msg in messages)
        error_msg = [msg for msg in messages if '"type": "error"' in msg][0]
        error_data = json.loads(error_msg.replace("data: ", "").strip())
        assert "Failed to save note file" in error_data["message"]
        mock_dependencies["save_note"].assert_called_once_with(
            "testuser", "folder", "# Content\n",
            base_version=0, before_replace=ANY, language="English",
        )
        assert any(
            call.args[1] == streaming.TaskStatus.FAILED
            and call.kwargs.get("error_message") == "Failed to save note file"
            for call in mock_dependencies["task_manager"].update_task_status.call_args_list
        )


class TestGenerateNoteStreamEndpoint:
    """Test suite for /generate-note-stream API endpoint."""

    @pytest.fixture
    def mock_auth(self):
        """Mock authentication."""
        from app.auth.dependencies import CurrentUser

        with patch("app.document_parsing.note_routes.get_current_user") as mock_auth:
            mock_auth.return_value = CurrentUser(clerk_user_id="clerk_testuser", username="testuser", role="user")
            yield mock_auth

    @pytest.fixture
    def mock_dependencies(self):
        """Mock dependencies for endpoint tests."""
        with (
            patch("app.document_parsing.note_routes.resolve_task_folder_or_raise") as mock_resolve,
            patch("app.document_parsing.note_routes.task_manager") as mock_task_mgr,
            patch("app.document_parsing.note_routes.generate_note_stream_sse") as mock_sse,
            patch("app.document_parsing.helpers.validate_user_model_access") as mock_validate,
            patch("app.document_parsing.helpers.resolve_endpoint_for_dispatch", return_value="openai"),
        ):
            mock_resolve.return_value = "/data/testuser/task/folder"

            mock_task = Mock(id="task-123", status="PENDING")
            mock_task_mgr.create_task.return_value = mock_task
            mock_task_mgr.update_task_status.return_value = None

            # Mock SSE generator
            def mock_sse_generator(*args, **kwargs):
                yield 'data: {"type": "start", "task_id": "task-123"}\n\n'
                yield 'data: {"type": "content", "content": "# Test\\n"}\n\n'
                yield 'data: {"type": "done", "task_id": "task-123", "note_path": "/path/note.md"}\n\n'

            mock_sse.side_effect = mock_sse_generator

            yield {
                "resolve": mock_resolve,
                "task_manager": mock_task_mgr,
                "sse": mock_sse,
            }

    def test_generate_note_stream_endpoint_success(self, mock_auth, mock_dependencies):
        """Test successful streaming note generation via endpoint."""

        from app.document_parsing.note_routes import generate_note_stream

        # Create mock request
        response = None
        from app.auth.dependencies import CurrentUser

        current_user = CurrentUser(username="testuser", role="user", clerk_user_id="clerk_testuser")

        response = generate_note_stream(
            task_folder="test-folder",
            model="gpt-4",
            language="English",
            max_tokens=4000,
            provider="openai",
            mode=None,
            current_user=current_user,
        )

        # Verify task was created
        mock_dependencies["task_manager"].create_task.assert_called_once()

        # Verify task status was updated to PROCESSING
        mock_dependencies["task_manager"].update_task_status.assert_called()

        # LLM config is now resolved internally, no separate config call needed

    def test_stream_preserves_provider_for_namespaced_model(self, mock_dependencies):
        from app.auth.dependencies import CurrentUser
        from app.document_parsing.note_routes import generate_note_stream

        with patch("app.document_parsing.note_routes.check_negative_balance"):
            generate_note_stream(
                task_folder="test-folder",
                model="anthropic/claude-3-opus",
                language="English",
                max_tokens=4000,
                provider="openai",
                mode="single", current_user=CurrentUser(username="testuser", role="user", clerk_user_id="clerk_testuser"),
            )
        assert mock_dependencies["sse"].call_args.kwargs["provider"] == "openai"

    def test_generate_note_stream_task_creation(self, mock_auth, mock_dependencies):
        """Test task is properly created with metadata."""
        from app.document_parsing.note_routes import generate_note_stream

        try:
            from app.auth.dependencies import CurrentUser

            current_user = CurrentUser(username="john", role="user", clerk_user_id="clerk_john")

            # Mock check_negative_balance so it doesn't block the test
            with patch("app.document_parsing.note_routes.check_negative_balance", return_value=None):
                generate_note_stream(
                    task_folder="test-folder-123",
                    model="gpt-4o",
                    language="Chinese",
                    max_tokens=8000,
                    provider="openai",
                    mode=None,
                    current_user=current_user,
                )
        except Exception as e:
            print(f"Exception during test: {e}")
            pass

        # Verify task creation
        create_call = mock_dependencies["task_manager"].create_task.call_args
        assert create_call is not None

        # Verify task parameters (positional or keyword)
        if create_call.kwargs:
            assert create_call.kwargs.get("model") == "gpt-4o"
        else:
            # Check positional args contain expected values
            call_str = str(create_call)
            assert "gpt-4o" in call_str

    def test_generate_note_stream_max_tokens_validation(self, mock_auth, mock_dependencies):
        """Test max_tokens parameter validation."""
        from app.document_parsing.note_routes import generate_note_stream

        # Valid range should work
        try:
            from app.auth.dependencies import CurrentUser

            current_user = CurrentUser(username="testuser", role="user", clerk_user_id="clerk_testuser")

            generate_note_stream(
                task_folder="test-folder",
                model="gpt-4",
                language="English",
                max_tokens=10000,  # Within valid range
                provider="openai",
                mode=None,
                current_user=current_user,
            )
        except:
            pass

        # SSE generator should be called with correct max_tokens
        if mock_dependencies["sse"].call_args:
            call_kwargs = mock_dependencies["sse"].call_args.kwargs
            assert call_kwargs.get("max_tokens") == 10000


class TestStreamingIntegration:
    def test_openrouter_streaming_integration(self):
        """Test streaming works with the OpenRouter provider through the gateway."""
        from app.document_parsing.streaming import generate_note_stream_sse as _generate_note_stream_sse

        with patch("app.document_parsing.streaming.generate_markdown_note_stream") as mock_stream:
            # Simulate OpenRouter streaming
            mock_stream.return_value = iter(
                [
                    "# OpenRouter Test\n",
                    "Streaming content.\n",
                    "[DONE]",
                ]
            )

            with (
                patch("app.document_parsing.streaming.task_manager"),
                patch("app.notes.generated_notes.save_generated_note", return_value=GeneratedSave(version=1, file_name="note.md", kept_current=False)),
                patch("app.document_parsing.streaming._find_note_md_file", return_value="note.md"),
                patch("app.document_parsing.streaming.finalize_single_note", side_effect=lambda x, y: x),
            ):
                generator = _generate_note_stream_sse(base_version=0,
                    task_folder="/test",
                    model="anthropic/claude-3-opus",
                    language="English",
                    max_tokens=4000,
                    provider="openrouter",
                    task_id="task-123",
                    username="testuser",
                )

                messages = list(generator)

                # Verify streaming worked
                assert any('"type": "start"' in msg for msg in messages)
                assert any('"type": "content"' in msg for msg in messages)
                assert any('"type": "done"' in msg for msg in messages)

    def test_streaming_handles_chinese_content(self):
        """Test streaming correctly handles Chinese characters."""
        from app.document_parsing.streaming import generate_note_stream_sse as _generate_note_stream_sse

        with patch("app.document_parsing.streaming.generate_markdown_note_stream") as mock_stream:
            # Chinese content
            mock_stream.return_value = iter(
                [
                    "# 测试笔记\n",
                    "这是中文内容。\n",
                    "[DONE]",
                ]
            )

            with (
                patch("app.document_parsing.streaming.task_manager"),
                patch("app.notes.generated_notes.save_generated_note", return_value=GeneratedSave(version=1, file_name="note.md", kept_current=False)),
                patch("app.document_parsing.streaming._find_note_md_file", return_value="note.md"),
                patch("app.document_parsing.streaming.finalize_single_note", side_effect=lambda x, y: x),
            ):
                generator = _generate_note_stream_sse(base_version=0,
                    task_folder="/test",
                    model="gpt-4",
                    language="中文",
                    max_tokens=4000,
                    provider="openai",
                    task_id="task-123",
                    username="testuser",
                )

                messages = list(generator)

                # Verify Chinese content is preserved
                content_messages = [msg for msg in messages if '"type": "content"' in msg]
                assert len(content_messages) > 0

                # Check done message has Chinese content
                done_msg = [msg for msg in messages if '"type": "done"' in msg][0]
                assert "测试笔记" in json.loads(done_msg.replace("data: ", "").strip())["final_content"]


class TestIterWithHeartbeat:
    """Test suite for _iter_with_heartbeat generator helper."""

    def test_iter_with_heartbeat_normal_completion(self):
        from app.document_parsing.streaming import _iter_with_heartbeat

        items = ["chunk1", "chunk2", "[DONE]"]
        result = list(_iter_with_heartbeat(items, heartbeat_interval=0.1))
        assert result == ["chunk1", "chunk2", "[DONE]"]

    def test_iter_with_heartbeat_emits_ping_on_slow_stream(self):
        import time

        from app.document_parsing.streaming import _iter_with_heartbeat

        def slow_generator():
            yield "first"
            time.sleep(0.15)
            yield "second"
            yield "[DONE]"

        gen = _iter_with_heartbeat(slow_generator(), heartbeat_interval=0.05)
        collected = []
        for item in gen:
            collected.append(item)

        assert "first" in collected
        assert ": ping\n\n" in collected
        assert "second" in collected
        assert "[DONE]" in collected

    def test_stream_sse_forwards_heartbeat(self):
        from app.document_parsing.streaming import generate_note_stream_sse as _generate_note_stream_sse

        with (
            patch("app.document_parsing.streaming.task_manager"),
            patch("app.document_parsing.streaming.UniversalFileHandler") as mock_handler,
            patch("app.notes.generated_notes.save_generated_note", return_value=GeneratedSave(version=1, file_name="note.md", kept_current=False)),
            patch("app.document_parsing.streaming._find_note_md_file", return_value="note.md"),
            patch("app.document_parsing.streaming.finalize_single_note", side_effect=lambda x, y: x),
            patch("app.document_parsing.streaming._iter_with_heartbeat") as mock_iter,
        ):
            mock_handler.exists.return_value = False
            mock_iter.return_value = iter(["# Title\n", ": ping\n\n", "Content\n", "[DONE]"])

            generator = _generate_note_stream_sse(base_version=0,
                task_folder="/test",
                model="gpt-4",
                language="English",
                max_tokens=4000,
                provider="openai",
                task_id="task-123",
                username="testuser",
            )
            messages = list(generator)
            assert ": ping\n\n" in messages
            done_messages = [msg for msg in messages if '"type": "done"' in msg]
            assert len(done_messages) == 1


class TestGenerateChapteredNoteStreamSSE:
    """Chaptered mode of the SSE stream: pipeline events relayed live, then the shared save/complete tail."""

    PIPELINE_EVENTS = [
        {"type": "outline", "lecture_title": "L", "chapters": [{"id": 1, "title": "A", "summary": "s", "max_chars": 900}]},
        {"type": "chapter_text", "chapter_id": 1, "text": "## A", "chars": 4},
        {"type": "chapter_text", "chapter_id": 1, "text": "## A\n\nbody", "chars": 10},
        {"type": "chapter_done", "chapter_id": 1, "status": "done", "chars": 10, "rewrite_rounds": 0},
        {"type": "stage", "stage": "merge"},
        {"type": "stage", "stage": "repair"},
    ]

    @pytest.fixture
    def deps(self):
        from app.document_parsing import streaming

        with (
            patch.object(streaming, "generate_chaptered_note") as pipeline,
            patch.object(streaming, "task_manager") as task_mgr,
            patch.object(streaming, "UniversalFileHandler") as files,
            patch.object(streaming.generated_notes, "save_generated_note") as save_note,
            patch.object(streaming, "_resolve_stream_provider", return_value="openai"),
            patch.object(streaming, "_find_note_md_file", return_value="note.md"),
        ):
            files.exists.return_value = False
            save_note.return_value = GeneratedSave(version=1, file_name="note.md", kept_current=False)
            task_mgr.get_task.return_value = Mock(status=streaming.TaskStatus.PROCESSING)
            yield {
                "pipeline": pipeline,
                "task_manager": task_mgr,
                "files": files,
                "save_note": save_note,
            }

    def _run(self, **kwargs):
        from app.document_parsing import streaming

        messages = list(streaming.generate_chaptered_note_stream_sse(base_version=0,
            task_folder="/test/folder", model="claude-opus-5-5", language="English", provider="custom",
            task_id="task-123", username="testuser", clerk_user_id="user-123", **kwargs,
        ))
        return [json.loads(m.removeprefix("data: ")) for m in messages if m.startswith("data: ")]

    def test_relays_pipeline_events_then_saves_and_completes(self, deps):
        from app.document_parsing import streaming

        def fake_pipeline(task_folder, model, **kwargs):
            for event in self.PIPELINE_EVENTS:
                kwargs["on_event"](event)
            return "# L\n\n## A\n\nbody", Mock()

        deps["pipeline"].side_effect = fake_pipeline
        events = self._run()

        assert events[0] == {"type": "start", "task_id": "task-123"}
        assert events[1:-1] == self.PIPELINE_EVENTS
        assert events[-1] == {
            "type": "done", "task_id": "task-123", "note_path": "/test/folder/note.md",
            "final_content": "# L\n\n## A\n\nbody",
        }
        kwargs = deps["pipeline"].call_args.kwargs
        assert kwargs["reuse"] is False and kwargs["write_note"] is False
        assert kwargs["task_id"] == "task-123"
        assert (kwargs["provider"], kwargs["clerk_user_id"], kwargs["language"]) == ("openai", "user-123", "English")
        deps["save_note"].assert_called_once_with(
            "testuser", "folder", "# L\n\n## A\n\nbody",
            base_version=0, before_replace=ANY, language="English",
        )
        status_calls = deps["task_manager"].update_task_status.call_args_list
        assert status_calls[-1].args[1] == streaming.TaskStatus.COMPLETED

    def test_pipeline_failure_is_an_error_event_and_failed_task(self, deps):
        from app.document_parsing import streaming

        def failing(task_folder, model, **kwargs):
            kwargs["on_event"](self.PIPELINE_EVENTS[0])
            raise RuntimeError("Every chapter failed; first error: 401")

        deps["pipeline"].side_effect = failing
        events = self._run()

        assert [e["type"] for e in events] == ["start", "outline", "error"]
        deps["save_note"].assert_not_called()
        assert deps["task_manager"].update_task_status.call_args.args[1] == streaming.TaskStatus.FAILED

    def test_a_refused_model_call_fails_the_task_with_the_balance_reason(self, deps):
        from app.document_parsing import streaming

        deps["pipeline"].side_effect = InsufficientBalanceError("Insufficient token balance for this request")
        events = self._run()

        assert events[-1] == {"type": "error", "message": "Insufficient token balance for this request"}
        deps["save_note"].assert_not_called()
        status = deps["task_manager"].update_task_status.call_args
        assert status.args[1] == streaming.TaskStatus.FAILED
        assert status.kwargs["error_message"] == "Insufficient token balance for this request"

    def test_deleted_task_is_not_saved(self, deps):
        deps["task_manager"].get_task.return_value = None
        deps["pipeline"].return_value = ("# L", Mock())
        events = self._run()

        assert events[-1]["type"] == "error"
        deps["save_note"].assert_not_called()

    def test_heartbeat_while_the_pipeline_is_silent(self, deps):
        import threading

        from app.document_parsing import streaming

        release = threading.Event()

        def slow(task_folder, model, **kwargs):
            release.wait(5)
            return "# L", Mock()

        deps["pipeline"].side_effect = slow
        with patch.object(streaming, "HEARTBEAT_INTERVAL_S", 0.05):
            stream = streaming.generate_chaptered_note_stream_sse(base_version=0,
                task_folder="/test/folder", model="m", language="English", provider="custom",
                task_id="task-123", username="testuser",
            )
            assert '"type": "start"' in next(stream)
            assert next(stream) == ": ping\n\n"
            release.set()
            rest = list(stream)
        assert '"type": "done"' in rest[-1]


def test_closing_the_chaptered_stream_cancels_the_pipeline():
    import threading

    from app.document_parsing import streaming
    from app.note_generation.chaptered.writer import GenerationCancelled

    resumed, finished = threading.Event(), threading.Event()
    outcome: list = []

    def pipeline(task_folder, model, **kwargs):
        kwargs["on_event"]({"type": "outline", "lecture_title": "L", "chapters": []})
        resumed.wait(5)
        try:
            kwargs["on_event"]({"type": "stage", "stage": "merge"})
        except GenerationCancelled as exc:
            outcome.append(exc)
            raise
        finally:
            finished.set()
        return "# L", Mock()

    with (
        patch.object(streaming, "generate_chaptered_note", side_effect=pipeline),
        patch.object(streaming, "task_manager") as task_mgr,
        patch.object(streaming, "_resolve_stream_provider", return_value="custom"),
    ):
        stream = streaming.generate_chaptered_note_stream_sse(base_version=0,
            task_folder="/test/folder", model="m", language="English", provider="custom",
            task_id="task-123", username="testuser",
        )
        assert '"start"' in next(stream)
        assert '"outline"' in next(stream)
        stream.close()
        resumed.set()
        assert finished.wait(5)
    assert len(outcome) == 1
    assert task_mgr.update_task_status.call_args.args[1] == streaming.TaskStatus.FAILED


class TestRegenerateChapterStreamSSE:
    """One chapter regenerated live: chapter events relayed, then ``done`` with the section."""

    CHAPTER_EVENTS = [
        {"type": "chapter_text", "chapter_id": 2, "text": "## G", "chars": 4},
        {"type": "chapter_text", "chapter_id": 2, "text": "## Graphs\n\nnew", "chars": 14},
        {"type": "chapter_done", "chapter_id": 2, "status": "done", "chars": 14, "rewrite_rounds": 1},
    ]

    @pytest.fixture
    def deps(self):
        from app.document_parsing import streaming
        from app.note_generation.chaptered.models import Chapter, Outline

        chapter = Chapter(id=2, title="Graphs", summary="s", slide_keys=["aaaa0000_003"], max_chars=900)
        outline = Outline(lecture_title="L", summary="", chapters=[chapter])
        with (
            patch.object(streaming, "regenerate_chapter") as regen,
            patch.object(streaming, "_resolve_stream_provider", return_value="openai"),
        ):
            yield {"regen": regen, "outline": outline, "chapter": chapter}

    @pytest.fixture
    def created(self):
        ids: list[str] = []
        yield ids
        with Session(engine) as session:
            for task_id in ids:
                job = session.get(TaskJob, task_id)
                if job:
                    session.delete(job)
            session.commit()

    def _stream(self, deps, task_id):
        from app.document_parsing import streaming

        return streaming.regenerate_chapter_stream_sse(
            task_folder="/test/folder",
            outline=deps["outline"],
            chapter=deps["chapter"],
            model="claude-opus-5-5",
            language="English",
            provider="custom",
            clerk_user_id=UNIFIED_TEST_USER_CLERK_ID,
            task_id=task_id,
        )

    def _run(self, deps, created, task_id):
        created.append(task_id)
        messages = list(self._stream(deps, task_id))
        return [json.loads(m.removeprefix("data: ")) for m in messages if m.startswith("data: ")]

    def test_relays_chapter_events_then_done_with_the_section(self, deps, created):
        task_id = str(uuid4())
        running: dict = {}

        def fake(task_folder, outline, chapter, model, **kwargs):
            task = task_manager.get_task(kwargs["task_id"])
            running.update(
                status=task.status,
                type=task.type,
                short_id=task.short_id,
                step=task.result["workflow"]["step"],
            )
            for event in self.CHAPTER_EVENTS:
                kwargs["on_event"](event)
            return Mock(markdown="## Graphs\n\nnew")

        deps["regen"].side_effect = fake
        events = self._run(deps, created, task_id)

        assert events[0] == {
            "type": "start",
            "task_id": task_id,
            "chapter_id": 2,
            "title": "Graphs",
            "max_chars": 900,
        }
        assert events[1:-1] == self.CHAPTER_EVENTS
        assert events[-1] == {"type": "done", "chapter_id": 2, "title": "Graphs", "markdown": "## Graphs\n\nnew"}
        kwargs = deps["regen"].call_args.kwargs
        assert kwargs["task_id"] == task_id
        assert (kwargs["provider"], kwargs["clerk_user_id"], kwargs["language"]) == (
            "openai",
            UNIFIED_TEST_USER_CLERK_ID,
            "English",
        )
        assert running == {
            "status": TaskStatus.PROCESSING,
            "type": TaskType.NOTE_STEP.value,
            "short_id": "folder",
            "step": "ch_02",
        }
        task = task_manager.get_task(task_id)
        assert task.status == TaskStatus.COMPLETED
        assert task.short_id == "folder"
        assert task.result["workflow"]["step"] == "ch_02"

    def test_failed_chapter_is_an_error_event_that_keeps_the_chapter(self, deps, created):
        from app.note_generation.chaptered.regenerate import ChapterRegenerationFailed

        task_id = str(uuid4())

        def failing(task_folder, outline, chapter, model, **kwargs):
            kwargs["on_event"](self.CHAPTER_EVENTS[0])
            raise ChapterRegenerationFailed("401 Unauthorized")

        deps["regen"].side_effect = failing
        events = self._run(deps, created, task_id)

        assert [e["type"] for e in events] == ["start", "chapter_text", "error"]
        assert "unchanged" in events[-1]["message"]
        task = task_manager.get_task(task_id)
        assert task.status == TaskStatus.FAILED
        assert task.error_message == events[-1]["message"]

    def test_a_refused_model_call_is_an_error_event_with_the_balance_reason(self, deps, created):
        task_id = str(uuid4())
        message = "Insufficient token balance for this request"
        deps["regen"].side_effect = InsufficientBalanceError(message)

        events = self._run(deps, created, task_id)

        assert events[-1] == {"type": "error", "message": message}
        task = task_manager.get_task(task_id)
        assert task.status == TaskStatus.FAILED and task.error_message == message

    def test_closing_the_stream_cancels_the_chapter_agent(self, deps, created):
        from app.note_generation.chaptered.writer import GenerationCancelled

        task_id = str(uuid4())
        created.append(task_id)
        resumed, finished = threading.Event(), threading.Event()
        outcome: list = []

        def slow(task_folder, outline, chapter, model, **kwargs):
            kwargs["on_event"](self.CHAPTER_EVENTS[0])
            resumed.wait(5)
            try:
                kwargs["on_event"](self.CHAPTER_EVENTS[1])
            except GenerationCancelled as exc:
                outcome.append(exc)
                raise
            finally:
                finished.set()

        deps["regen"].side_effect = slow
        stream = self._stream(deps, task_id)
        assert '"start"' in next(stream)
        assert '"chapter_text"' in next(stream)
        stream.close()
        resumed.set()
        assert finished.wait(5)
        assert len(outcome) == 1
        assert task_manager.get_task(task_id).status == TaskStatus.CANCELLED

    def test_closing_before_iteration_creates_no_task(self, deps, created):
        task_id = str(uuid4())
        created.append(task_id)

        stream = self._stream(deps, task_id)
        stream.close()

        assert task_manager.get_task(task_id) is None

    def test_cancelling_the_task_stops_the_chapter_rewrite(self, deps, created):
        from app.note_generation.chaptered.writer import GenerationCancelled

        task_id = str(uuid4())
        created.append(task_id)
        ready, release = threading.Event(), threading.Event()
        observed: list[bool] = []

        def slow(task_folder, outline, chapter, model, **kwargs):
            should_cancel = kwargs["should_cancel"]
            observed.append(should_cancel())
            kwargs["on_event"](self.CHAPTER_EVENTS[0])
            ready.set()
            assert release.wait(5)
            observed.append(should_cancel())
            raise GenerationCancelled("chapter rewrite cancelled")

        deps["regen"].side_effect = slow
        stream = self._stream(deps, task_id)
        assert '"start"' in next(stream)
        assert '"chapter_text"' in next(stream)
        assert ready.wait(5)
        assert task_manager.update_task_status(task_id, TaskStatus.CANCELLED)
        release.set()
        rest = list(stream)

        assert observed == [False, True]
        assert json.loads(rest[-1].removeprefix("data: ")) == {
            "type": "error",
            "message": "Task was deleted or cancelled",
        }
        assert task_manager.get_task(task_id).status == TaskStatus.CANCELLED
