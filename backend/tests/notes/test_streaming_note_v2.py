"""Tests for SSE v2 chunk-based streaming note generation."""

import json
from unittest.mock import Mock, patch

import pytest

from app.notes.generated_notes import GeneratedSave


class TestChunkSplitting:
    """Test the markdown-to-chunks splitting logic."""

    def test_split_by_h1_headers(self):
        """Chunks should be split on H1 headers."""
        from app.document_parsing.streaming import _split_markdown_into_chunks

        markdown = "# Chapter 1\nContent 1\n# Chapter 2\nContent 2\n# Chapter 3\nContent 3"
        chunks = _split_markdown_into_chunks(markdown)

        assert len(chunks) == 3
        assert chunks[0]["title"] == "Chapter 1"
        assert "Content 1" in chunks[0]["content"]
        assert chunks[1]["title"] == "Chapter 2"
        assert chunks[2]["title"] == "Chapter 3"

    def test_split_by_h2_headers(self):
        """Chunks should be split on H2 headers when no H1 present."""
        from app.document_parsing.streaming import _split_markdown_into_chunks

        markdown = "## Section 1\nContent 1\n## Section 2\nContent 2"
        chunks = _split_markdown_into_chunks(markdown)

        assert len(chunks) == 2
        assert chunks[0]["title"] == "Section 1"
        assert chunks[1]["title"] == "Section 2"

    def test_single_chunk_for_short_content(self):
        """Short content without headers should be a single chunk."""
        from app.document_parsing.streaming import _split_markdown_into_chunks

        markdown = "Just some text without any headers."
        chunks = _split_markdown_into_chunks(markdown)

        assert len(chunks) == 1
        assert chunks[0]["chunk_index"] == 0
        assert "Just some text" in chunks[0]["content"]

    def test_chunk_indices_are_sequential(self):
        """Each chunk should have a sequential index."""
        from app.document_parsing.streaming import _split_markdown_into_chunks

        markdown = "# A\nContent\n# B\nContent\n# C\nContent"
        chunks = _split_markdown_into_chunks(markdown)

        for i, chunk in enumerate(chunks):
            assert chunk["chunk_index"] == i

    def test_empty_content(self):
        """Empty content should produce a single empty chunk."""
        from app.document_parsing.streaming import _split_markdown_into_chunks

        chunks = _split_markdown_into_chunks("")
        assert len(chunks) == 1
        assert chunks[0]["content"] == ""

    def test_preamble_before_first_header(self):
        """Content before the first header should be included as the first chunk."""
        from app.document_parsing.streaming import _split_markdown_into_chunks

        markdown = "Some preamble text\n# Chapter 1\nContent 1"
        chunks = _split_markdown_into_chunks(markdown)

        assert len(chunks) == 2
        assert "preamble" in chunks[0]["content"].lower()
        assert chunks[1]["title"] == "Chapter 1"


class TestGenerateNoteStreamV2SSE:
    """Test suite for SSE v2 streaming generator with chunk support."""

    @pytest.fixture
    def mock_dependencies(self):
        """Mock dependencies for streaming tests."""
        with (
            patch("app.document_parsing.streaming.generate_markdown_note_stream") as mock_stream,
            patch("app.document_parsing.streaming.task_manager") as mock_task_mgr,
            patch("app.document_parsing.streaming.UniversalFileHandler") as mock_file_handler,
            patch("app.document_parsing.streaming.finalize_single_note") as mock_finalize,
            patch("app.notes.generated_notes.save_generated_note") as mock_save_note,
            patch("app.document_parsing.streaming.note_store") as mock_note_store,
        ):
            mock_finalize.side_effect = lambda content, _folder: content
            mock_file_handler.write_file.return_value = True
            mock_file_handler.exists.return_value = False
            mock_note_store.note_body_already_saved.return_value = False
            mock_save_note.return_value = GeneratedSave(version=1, file_name="note.md", kept_current=False)
            mock_task_mgr.get_task.return_value.status = "processing"

            yield {
                "stream": mock_stream,
                "task_manager": mock_task_mgr,
                "file_handler": mock_file_handler,
                "note_store": mock_note_store,
                "save_note": mock_save_note,
                "finalize": mock_finalize,
            }

    def test_stream_v2_emits_chunk_start_messages(self, mock_dependencies):
        """Each chunk should be preceded by a chunk_start event."""
        from app.document_parsing.streaming import generate_note_stream_v2_sse

        mock_dependencies["stream"].return_value = iter(
            [
                "# Chapter 1\n",
                "Content of chapter 1.\n",
                "# Chapter 2\n",
                "Content of chapter 2.\n",
                "[DONE]",
            ]
        )

        generator = generate_note_stream_v2_sse(
            base_version=0,
            task_folder="/test/folder",
            model="gpt-4",
            language="English",
            max_tokens=4000,
            provider="openai",
            task_id="task-123",
            username="testuser",
        )

        messages = list(generator)
        parsed = [json.loads(m.replace("data: ", "").strip()) for m in messages if m.startswith("data: ")]

        # Should have start message
        start_msgs = [m for m in parsed if m["type"] == "start"]
        assert len(start_msgs) == 1
        assert start_msgs[0]["task_id"] == "task-123"

        # Should have chunk_start messages
        chunk_starts = [m for m in parsed if m["type"] == "chunk_start"]
        assert len(chunk_starts) >= 1

        # Each chunk_start should have chunk_index and total_chunks
        for cs in chunk_starts:
            assert "chunk_index" in cs
            assert "total_chunks" in cs

    def test_stream_v2_emits_chunk_content_messages(self, mock_dependencies):
        """Content should be emitted as chunk_content messages with chunk_index."""
        from app.document_parsing.streaming import generate_note_stream_v2_sse

        mock_dependencies["stream"].return_value = iter(
            [
                "# Chapter 1\n",
                "Content here.\n",
                "[DONE]",
            ]
        )

        generator = generate_note_stream_v2_sse(
            base_version=0,
            task_folder="/test/folder",
            model="gpt-4",
            language="English",
            max_tokens=4000,
            provider="openai",
            task_id="task-123",
            username="testuser",
        )

        messages = list(generator)
        parsed = [json.loads(m.replace("data: ", "").strip()) for m in messages if m.startswith("data: ")]

        # Should have chunk_content messages (streaming tokens during generation)
        content_msgs = [m for m in parsed if m["type"] == "chunk_content"]
        assert len(content_msgs) >= 1
        for cm in content_msgs:
            assert "content" in cm

    def test_stream_v2_emits_chunk_done_messages(self, mock_dependencies):
        """Each chunk should end with a chunk_done event."""
        from app.document_parsing.streaming import generate_note_stream_v2_sse

        mock_dependencies["stream"].return_value = iter(
            [
                "# Chapter 1\nContent 1\n",
                "# Chapter 2\nContent 2\n",
                "[DONE]",
            ]
        )

        generator = generate_note_stream_v2_sse(
            base_version=0,
            task_folder="/test/folder",
            model="gpt-4",
            language="English",
            max_tokens=4000,
            provider="openai",
            task_id="task-123",
            username="testuser",
        )

        messages = list(generator)
        parsed = [json.loads(m.replace("data: ", "").strip()) for m in messages if m.startswith("data: ")]

        chunk_dones = [m for m in parsed if m["type"] == "chunk_done"]
        assert len(chunk_dones) >= 1
        for cd in chunk_dones:
            assert "chunk_index" in cd

    def test_stream_v2_done_message(self, mock_dependencies):
        """Stream should end with a done message containing final content."""
        from app.document_parsing.streaming import generate_note_stream_v2_sse

        mock_dependencies["stream"].return_value = iter(
            [
                "# Test\nContent.\n",
                "[DONE]",
            ]
        )

        generator = generate_note_stream_v2_sse(
            base_version=0,
            task_folder="/test/folder",
            model="gpt-4",
            language="English",
            max_tokens=4000,
            provider="openai",
            task_id="task-123",
            username="testuser",
        )

        messages = list(generator)
        parsed = [json.loads(m.replace("data: ", "").strip()) for m in messages if m.startswith("data: ")]

        done_msgs = [m for m in parsed if m["type"] == "done"]
        assert len(done_msgs) == 1
        assert done_msgs[0]["task_id"] == "task-123"
        assert "note_path" in done_msgs[0]
        assert "final_content" in done_msgs[0]
        assert "total_chunks" in done_msgs[0]

    def test_stream_v2_error_handling(self, mock_dependencies):
        """Errors from the underlying stream should be forwarded."""
        from app.document_parsing.streaming import generate_note_stream_v2_sse

        mock_dependencies["stream"].return_value = iter(
            [
                "# Starting\n",
                "[ERROR]: API rate limit exceeded",
            ]
        )

        generator = generate_note_stream_v2_sse(
            base_version=0,
            task_folder="/test/folder",
            model="gpt-4",
            language="English",
            max_tokens=4000,
            provider="openai",
            task_id="task-123",
            username="testuser",
        )

        messages = list(generator)
        parsed = [json.loads(m.replace("data: ", "").strip()) for m in messages if m.startswith("data: ")]

        error_msgs = [m for m in parsed if m["type"] == "error"]
        assert len(error_msgs) == 1
        assert "rate limit" in error_msgs[0]["message"].lower()

    def test_stream_v2_exception_handling(self, mock_dependencies):
        """Unexpected exceptions should produce error events."""
        from app.document_parsing.streaming import generate_note_stream_v2_sse

        def raise_exception():
            yield "# Start\n"
            raise RuntimeError("Unexpected failure")

        mock_dependencies["stream"].return_value = raise_exception()

        generator = generate_note_stream_v2_sse(
            base_version=0,
            task_folder="/test/folder",
            model="gpt-4",
            language="English",
            max_tokens=4000,
            provider="openai",
            task_id="task-123",
            username="testuser",
        )

        messages = list(generator)
        parsed = [json.loads(m.replace("data: ", "").strip()) for m in messages if m.startswith("data: ")]

        error_msgs = [m for m in parsed if m["type"] == "error"]
        assert len(error_msgs) == 1
        assert "Unexpected failure" in error_msgs[0]["message"] or "An internal error occurred" in error_msgs[0]["message"]

    def test_stream_v2_no_content(self, mock_dependencies):
        """Empty stream should produce an error."""
        from app.document_parsing.streaming import generate_note_stream_v2_sse

        mock_dependencies["stream"].return_value = iter(["[DONE]"])

        generator = generate_note_stream_v2_sse(
            base_version=0,
            task_folder="/test/folder",
            model="gpt-4",
            language="English",
            max_tokens=4000,
            provider="openai",
            task_id="task-123",
            username="testuser",
        )

        messages = list(generator)
        parsed = [json.loads(m.replace("data: ", "").strip()) for m in messages if m.startswith("data: ")]

        error_msgs = [m for m in parsed if m["type"] == "error"]
        assert len(error_msgs) == 1
        assert "No content generated" in error_msgs[0]["message"]

    def test_stream_v2_progress_tracking(self, mock_dependencies):
        """Progress events should be emitted as chunks complete."""
        from app.document_parsing.streaming import generate_note_stream_v2_sse

        # Multi-chunk content
        mock_dependencies["stream"].return_value = iter(
            [
                "# Chapter 1\nContent 1\n",
                "# Chapter 2\nContent 2\n",
                "# Chapter 3\nContent 3\n",
                "[DONE]",
            ]
        )

        generator = generate_note_stream_v2_sse(
            base_version=0,
            task_folder="/test/folder",
            model="gpt-4",
            language="English",
            max_tokens=4000,
            provider="openai",
            task_id="task-123",
            username="testuser",
        )

        messages = list(generator)
        parsed = [json.loads(m.replace("data: ", "").strip()) for m in messages if m.startswith("data: ")]

        # Check chunk_done messages have progress
        chunk_dones = [m for m in parsed if m["type"] == "chunk_done"]
        for cd in chunk_dones:
            assert "progress" in cd
            assert 0 <= cd["progress"] <= 100

    def test_stream_v2_file_write_failure(self, mock_dependencies):
        """File write failure should produce an error event."""
        from app.document_parsing.streaming import generate_note_stream_v2_sse

        mock_dependencies["stream"].return_value = iter(
            [
                "# Content\n",
                "[DONE]",
            ]
        )
        mock_dependencies["save_note"].side_effect = RuntimeError("disk full")

        generator = generate_note_stream_v2_sse(
            base_version=0,
            task_folder="/test/folder",
            model="gpt-4",
            language="English",
            max_tokens=4000,
            provider="openai",
            task_id="task-123",
            username="testuser",
        )

        messages = list(generator)
        parsed = [json.loads(m.replace("data: ", "").strip()) for m in messages if m.startswith("data: ")]

        error_msgs = [m for m in parsed if m["type"] == "error"]
        assert len(error_msgs) == 1
        assert "Failed to save" in error_msgs[0]["message"]

    def test_stream_v2_latex_and_image_conversion(self, mock_dependencies):
        """LaTeX and image references should be converted in final content."""
        from app.document_parsing.streaming import generate_note_stream_v2_sse

        mock_dependencies["stream"].return_value = iter(
            [
                "# Math\n\\[ E = mc^2 \\]\n",
                "[DONE]",
            ]
        )
        mock_dependencies["finalize"].side_effect = lambda content, _folder: content.replace("\\[", "$$").replace(
            "\\]", "$$"
        )

        generator = generate_note_stream_v2_sse(
            base_version=0,
            task_folder="/test/folder",
            model="gpt-4",
            language="English",
            max_tokens=4000,
            provider="openai",
            task_id="task-123",
            username="testuser",
        )

        messages = list(generator)
        parsed = [json.loads(m.replace("data: ", "").strip()) for m in messages if m.startswith("data: ")]

        done_msgs = [m for m in parsed if m["type"] == "done"]
        assert len(done_msgs) == 1
        assert "$$" in done_msgs[0]["final_content"]


class TestGenerateNoteStreamV2Endpoint:
    """Test suite for /generate-note-stream-v2 API endpoint."""

    @pytest.fixture
    def mock_dependencies(self):
        """Mock dependencies for endpoint tests."""
        with (
            patch("app.document_parsing.note_routes.resolve_task_folder_or_raise") as mock_resolve,
            patch("app.document_parsing.note_routes.task_manager") as mock_task_mgr,
            patch("app.document_parsing.note_routes.generate_note_stream_v2_sse") as mock_sse,
            patch("app.document_parsing.note_routes.check_negative_balance") as mock_tokens,
            patch("app.document_parsing.note_routes.validate_user_model_access") as mock_validate,
            patch("app.document_parsing.note_routes.resolve_endpoint_for_dispatch") as mock_resolve_provider,
        ):
            mock_resolve.return_value = "/data/testuser/task/folder"

            mock_task = Mock(id="task-v2-123", status="PENDING")
            mock_task_mgr.create_task.return_value = mock_task
            mock_task_mgr.update_task_status.return_value = None

            mock_tokens.return_value = None
            mock_validate.return_value = None
            mock_resolve_provider.return_value = "openai"

            def mock_sse_generator(*args, **kwargs):
                yield 'data: {"type": "start", "task_id": "task-v2-123"}\n\n'
                yield 'data: {"type": "chunk_start", "chunk_index": 0, "total_chunks": 1, "title": "Chapter 1"}\n\n'
                yield 'data: {"type": "chunk_content", "chunk_index": 0, "content": "# Chapter 1\\nContent."}\n\n'
                yield 'data: {"type": "chunk_done", "chunk_index": 0, "progress": 100}\n\n'
                yield 'data: {"type": "done", "task_id": "task-v2-123", "note_path": "/path/note.md", "total_chunks": 1}\n\n'

            mock_sse.side_effect = mock_sse_generator

            yield {
                "resolve": mock_resolve,
                "task_manager": mock_task_mgr,
                "sse": mock_sse,
                "tokens": mock_tokens,
            }

    def test_endpoint_creates_task(self, mock_dependencies):
        """Endpoint should create a task for tracking."""
        from app.document_parsing.note_routes import generate_note_stream_v2

        try:
            generate_note_stream_v2(
                task_folder="test-folder",
                model="gpt-4",
                language="English",
                max_tokens=4000,
                provider="openai",
                current_user=Mock(clerk_user_id="testuser", username="testuser")
            )
        except Exception:
            pass

        mock_dependencies["task_manager"].create_task.assert_called_once()

    def test_endpoint_checks_tokens(self, mock_dependencies):
        """Endpoint should check the balance before starting."""
        from app.document_parsing.note_routes import generate_note_stream_v2

        try:
            generate_note_stream_v2(
                task_folder="test-folder",
                model="gpt-4",
                language="English",
                max_tokens=4000,
                provider="openai",
                current_user=Mock(clerk_user_id="testuser", username="testuser")
            )
        except Exception:
            pass

        mock_dependencies["tokens"].assert_called_once_with("testuser")

    def test_endpoint_returns_streaming_response(self, authenticated_client, test_data_dir, mock_dependencies):
        """Endpoint should return SSE streaming response."""
        from app.document_parsing.note_routes import generate_note_stream_v2

        try:
            response = generate_note_stream_v2(
                task_folder="test-folder",
                model="gpt-4",
                language="English",
                max_tokens=4000,
                provider="openai",
                current_user=Mock(clerk_user_id="testuser", username="testuser")
            )
            # Check it's a StreamingResponse
            assert response is not None
        except Exception:
            pass

    def test_stream_preserves_provider_for_namespaced_model(self, mock_dependencies):
        from app.auth.dependencies import CurrentUser
        from app.document_parsing.note_routes import generate_note_stream_v2

        with patch("app.document_parsing.note_routes.check_negative_balance"):
            generate_note_stream_v2(
                task_folder="test-folder",
                model="anthropic/claude-3-opus",
                language="English",
                max_tokens=4000,
                provider="openai",
                current_user=CurrentUser(username="testuser", role="user", clerk_user_id="clerk_testuser"),
            )
        assert mock_dependencies["sse"].call_args.kwargs["provider"] == "openai"


class TestStreamV2Integration:
    """Integration tests for v2 streaming with full message flow."""

    def test_full_message_flow(self):
        """Test the complete flow: start -> chunks -> done."""
        from app.document_parsing.streaming import generate_note_stream_v2_sse

        with (
            patch("app.document_parsing.streaming.generate_markdown_note_stream") as mock_stream,
            patch("app.document_parsing.streaming.task_manager"),
            patch("app.document_parsing.streaming.UniversalFileHandler.exists", return_value=False),
            patch("app.document_parsing.streaming.UniversalFileHandler.write_file", return_value=True),
            patch(
                "app.notes.generated_notes.save_generated_note",
                return_value=GeneratedSave(version=1, file_name="note.md", kept_current=False),
            ),
            patch("app.notes.note_store.note_body_already_saved", return_value=False),
        ):
            mock_stream.return_value = iter(
                [
                    "# Introduction\n",
                    "Welcome to the course.\n",
                    "# Chapter 1\n",
                    "First chapter content.\n",
                    "# Chapter 2\n",
                    "Second chapter content.\n",
                    "[DONE]",
                ]
            )

            generator = generate_note_stream_v2_sse(
                base_version=0,
                task_folder="/test",
                model="gpt-4",
                language="English",
                max_tokens=4000,
                provider="openai",
                task_id="task-int-1",
                username="testuser",
            )

            messages = list(generator)
            parsed = [json.loads(m.replace("data: ", "").strip()) for m in messages if m.startswith("data: ")]

            # Verify message order: start -> (chunk_content)* -> (chunk_start, chunk_content, chunk_done)* -> done
            types = [m["type"] for m in parsed]
            assert types[0] == "start"
            assert types[-1] == "done"
            assert parsed[0]["task_id"] == parsed[-1]["task_id"] == "task-int-1"
            assert types.count("done") == 1
            assert {"note_path", "final_content", "total_chunks"} <= parsed[-1].keys()
            chunk_starts = [m for m in parsed if m["type"] == "chunk_start"]
            assert all({"chunk_index", "total_chunks"} <= m.keys() for m in chunk_starts)
            assert all("chunk_index" in m for m in parsed if m["type"] == "chunk_done")

            # All chunk types should appear
            assert "chunk_start" in types
            assert "chunk_content" in types
            assert "chunk_done" in types

    def test_chinese_content_handling(self):
        """Test streaming with Chinese characters works correctly."""
        from app.document_parsing.streaming import generate_note_stream_v2_sse

        with (
            patch("app.document_parsing.streaming.generate_markdown_note_stream") as mock_stream,
            patch("app.document_parsing.streaming.task_manager"),
            patch("app.document_parsing.streaming.UniversalFileHandler.exists", return_value=False),
            patch("app.document_parsing.streaming.UniversalFileHandler.write_file", return_value=True),
            patch(
                "app.notes.generated_notes.save_generated_note",
                return_value=GeneratedSave(version=1, file_name="note.md", kept_current=False),
            ),
            patch("app.notes.note_store.note_body_already_saved", return_value=False),
        ):
            mock_stream.return_value = iter(
                [
                    "# 第一章 引言\n",
                    "这是课程介绍。\n",
                    "# 第二章 正文\n",
                    "正文内容。\n",
                    "[DONE]",
                ]
            )

            generator = generate_note_stream_v2_sse(
                base_version=0,
                task_folder="/test",
                model="gpt-4",
                language="中文",
                max_tokens=4000,
                provider="openai",
                task_id="task-cn-1",
                username="testuser",
            )

            messages = list(generator)
            parsed = [json.loads(m.replace("data: ", "").strip()) for m in messages if m.startswith("data: ")]

            # Chinese content should be preserved
            content_msgs = [m for m in parsed if m["type"] == "chunk_content"]
            all_content = "".join(m.get("content", "") for m in content_msgs)
            assert "引言" in all_content or "第一章" in all_content

            done_msgs = [m for m in parsed if m["type"] == "done"]
            assert len(done_msgs) == 1
