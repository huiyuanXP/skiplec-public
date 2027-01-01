import json
from types import SimpleNamespace

import pytest

from app.auth.local_mode import ensure_local_user

"""Tests for streaming note generation API endpoints."""

from unittest.mock import patch

from fastapi import HTTPException

pytestmark = pytest.mark.usefixtures("configured_platform_provider")


def _clear_local_endpoints(clerk_user_id: str) -> None:
    from sqlmodel import Session, select

    from app.core.db import engine
    from app.core.db_models import LLMProviderConfig

    with Session(engine) as session:
        for row in session.exec(
            select(LLMProviderConfig).where(LLMProviderConfig.clerk_user_id == clerk_user_id)
        ).all():
            session.delete(row)
        session.commit()


class TestStreamingNoteGeneration:
    """Test suite for streaming note generation endpoints."""

    def test_generate_note_stream_success(self, authenticated_client, test_data_dir):
        """Test streaming note generation with valid task folder."""
        # Create a task folder structure
        task_folder = test_data_dir / "task" / "test-task"
        task_folder.mkdir(parents=True, exist_ok=True)
        (task_folder / "slides_img").mkdir(exist_ok=True)
        (task_folder / "frames").mkdir(exist_ok=True)
        (task_folder / "transcription.txt").write_text("Test transcription", encoding="utf-8")

        with patch("app.document_parsing.note_routes.resolve_task_folder_or_raise") as mock_resolve:
            with patch("app.document_parsing.streaming.generate_markdown_note_stream") as mock_stream:
                mock_resolve.return_value = str(task_folder)
                # Mock the generator to yield chunks
                mock_stream.return_value = iter(["# Test Note\n", "Content here", "[DONE]"])

                response = authenticated_client.post(
                    "/api/file_parser/generate-note-stream",
                    data={"task_folder": "test-task", "model": "gpt-6-luna", "language": "English", "max_tokens": "10000"},
                )

                assert response.status_code == 200
                assert response.headers.get("content-type") == "text/event-stream; charset=utf-8"
                assert response.headers.get("Cache-Control") == "no-cache"
                assert "X-Task-Id" in response.headers
                assert "X-Task-Folder" in response.headers

    def test_generate_note_stream_invalid_folder(self, authenticated_client):
        """Test streaming note generation with invalid folder."""
        with patch("app.document_parsing.note_routes.resolve_task_folder_or_raise") as mock_resolve:
            mock_resolve.side_effect = HTTPException(status_code=400, detail="Invalid folder")

            response = authenticated_client.post(
                "/api/file_parser/generate-note-stream", data={"task_folder": "nonexistent-folder", "model": "gpt-6-luna"}
            )

            assert response.status_code == 400

    def test_generate_note_stream_unauthenticated(self, client):
        """Test streaming note generation without authentication."""
        response = client.post(
            "/api/file_parser/generate-note-stream", data={"task_folder": "test-task", "model": "gpt-6-luna"}
        )
        assert response.status_code == 401

    def test_generate_note_stream_max_tokens_validation(self, authenticated_client, test_data_dir):
        """Test streaming note generation with max_tokens validation."""
        task_folder = test_data_dir / "task" / "test-task"
        task_folder.mkdir(parents=True, exist_ok=True)
        (task_folder / "transcription.txt").write_text("Test", encoding="utf-8")

        with patch("app.document_parsing.note_routes.resolve_task_folder_or_raise") as mock_resolve:
            mock_resolve.return_value = str(task_folder)

            # Test with too small max_tokens (should fail validation: ge=1000)
            response = authenticated_client.post(
                "/api/file_parser/generate-note-stream",
                data={
                    "task_folder": "test-task",
                    "model": "gpt-6-luna",
                    "max_tokens": "100",  # Below minimum of 1000
                },
            )
            # FastAPI should return 422 for validation error
            assert response.status_code == 422

    def test_generate_note_stream_max_tokens_upper_limit(self, authenticated_client, test_data_dir):
        """Test streaming note generation with max_tokens upper limit."""
        task_folder = test_data_dir / "task" / "test-task"
        task_folder.mkdir(parents=True, exist_ok=True)
        (task_folder / "transcription.txt").write_text("Test", encoding="utf-8")

        with patch("app.document_parsing.note_routes.resolve_task_folder_or_raise") as mock_resolve:
            mock_resolve.return_value = str(task_folder)

            # Test with too large max_tokens (should fail validation: le=200000)
            response = authenticated_client.post(
                "/api/file_parser/generate-note-stream",
                data={
                    "task_folder": "test-task",
                    "model": "gpt-6-luna",
                    "max_tokens": "500000",  # Above maximum of 200000
                },
            )
            # FastAPI should return 422 for validation error
            assert response.status_code == 422

    def test_generate_note_stream_openrouter_provider(self, authenticated_client, test_data_dir):
        """Test streaming note generation with OpenRouter provider inference."""
        task_folder = test_data_dir / "task" / "test-task"
        task_folder.mkdir(parents=True, exist_ok=True)
        (task_folder / "transcription.txt").write_text("Test", encoding="utf-8")

        with patch("app.document_parsing.note_routes.resolve_task_folder_or_raise") as mock_resolve:
            with patch("app.document_parsing.helpers.validate_user_model_access") as mock_validate:
                with patch("app.document_parsing.streaming.generate_markdown_note_stream") as mock_stream:
                    mock_resolve.return_value = str(task_folder)
                    mock_validate.return_value = None
                    mock_stream.return_value = iter(["# Note", "[DONE]"])

                    # Model with '/' indicates OpenRouter
                    response = authenticated_client.post(
                        "/api/file_parser/generate-note-stream",
                        data={"task_folder": "test-task", "model": "openai/gpt-5.1", "language": "Chinese"},
                    )
                    assert response.status_code == 200


class TestStreamingNoteSSEFormat:
    """Test SSE format of streaming responses."""

    def test_sse_start_event_format(self, authenticated_client, test_data_dir):
        """Test that streaming starts with correct SSE event."""
        task_folder = test_data_dir / "task" / "test-task"
        task_folder.mkdir(parents=True, exist_ok=True)
        (task_folder / "transcription.txt").write_text("Test", encoding="utf-8")

        with patch("app.document_parsing.note_routes.resolve_task_folder_or_raise") as mock_resolve:
            with patch("app.document_parsing.streaming.generate_markdown_note_stream") as mock_stream:
                mock_resolve.return_value = str(task_folder)
                # Return empty to just test start event
                mock_stream.return_value = iter(["[DONE]"])

                response = authenticated_client.post(
                    "/api/file_parser/generate-note-stream", data={"task_folder": "test-task", "model": "gpt-6-luna"}
                )

                assert response.status_code == 200
                content = response.text
                # First event should be start
                assert 'data: {"type": "start"' in content

    def test_sse_error_event_format(self, authenticated_client, test_data_dir):
        """Test that errors generate correct SSE error events."""
        task_folder = test_data_dir / "task" / "test-task"
        task_folder.mkdir(parents=True, exist_ok=True)
        (task_folder / "transcription.txt").write_text("Test", encoding="utf-8")

        with patch("app.document_parsing.note_routes.resolve_task_folder_or_raise") as mock_resolve:
            with patch("app.document_parsing.streaming.generate_markdown_note_stream") as mock_stream:
                mock_resolve.return_value = str(task_folder)
                # Return error marker
                mock_stream.return_value = iter(["[ERROR]: Test error message"])

                response = authenticated_client.post(
                    "/api/file_parser/generate-note-stream", data={"task_folder": "test-task", "model": "gpt-6-luna"}
                )

                assert response.status_code == 200
                content = response.text
                # Should contain error event
                assert '"type": "error"' in content
                assert "Test error message" in content


class TestStreamingNoteGenerationModes:
    def test_chaptered_mode_streams_pipeline_events(self, authenticated_client, test_data_dir):
        task_folder = test_data_dir / "task" / "test-task"
        task_folder.mkdir(parents=True, exist_ok=True)

        def fake_pipeline(folder, model, **kwargs):
            kwargs["on_event"]({"type": "outline", "lecture_title": "L", "chapters": []})
            return "# L", None

        with (
            patch("app.document_parsing.note_routes.resolve_task_folder_or_raise", return_value=str(task_folder)),
            patch("app.document_parsing.streaming.generate_chaptered_note", side_effect=fake_pipeline),
            patch("app.document_parsing.streaming.generate_markdown_note_stream") as single,
            patch("app.document_parsing.streaming.UniversalFileHandler.write_file", return_value=True),
        ):
            response = authenticated_client.post(
                "/api/file_parser/generate-note-stream",
                data={"task_folder": "test-task", "model": "gpt-6-luna", "mode": "chaptered"},
            )
        assert response.status_code == 200
        assert '"type": "outline"' in response.text
        assert '"type": "done"' in response.text
        single.assert_not_called()

    def test_chaptered_mode_names_the_lecture_after_its_recording(self, authenticated_client, test_data_dir):
        task_folder = test_data_dir / "task" / "test-task"
        task_folder.mkdir(parents=True, exist_ok=True)
        (task_folder / "EX1001 L3 Measuring Queues.m4a").write_bytes(b"audio")
        seen: dict = {}

        def fake_pipeline(folder, model, **kwargs):
            seen.update(kwargs)
            return "# L", None

        with (
            patch("app.document_parsing.note_routes.resolve_task_folder_or_raise", return_value=str(task_folder)),
            patch("app.document_parsing.streaming.generate_chaptered_note", side_effect=fake_pipeline),
            patch("app.document_parsing.streaming.UniversalFileHandler.write_file", return_value=True),
        ):
            authenticated_client.post(
                "/api/file_parser/generate-note-stream",
                data={"task_folder": "test-task", "model": "gpt-6-luna", "mode": "chaptered"},
            )
        assert seen["lecture_name"] == "EX1001 L3 Measuring Queues"

    def test_unknown_mode_is_rejected(self, authenticated_client):
        response = authenticated_client.post(
            "/api/file_parser/generate-note-stream",
            data={"task_folder": "test-task", "model": "gpt-6-luna", "mode": "parallel"},
        )
        assert response.status_code == 400


class TestRegenerateChapterRoute:
    URL = "/api/file_parser/notes/test-task/chapters/regenerate"

    def _task(self, test_data_dir, with_outline: bool = True):
        from app.note_generation.chaptered.models import Chapter, Outline

        folder = test_data_dir / "task" / "test-task"
        (folder / "note_parts").mkdir(parents=True, exist_ok=True)
        if with_outline:
            outline = Outline(
                lecture_title="L",
                summary="",
                chapters=[
                    Chapter(id=1, title="Intro", summary="", slide_keys=["aaaa0000_001"], max_chars=900),
                    Chapter(id=2, title="Graphs", summary="", slide_keys=["aaaa0000_002"], max_chars=900),
                ],
            )
            (folder / "note_parts" / "outline.json").write_text(outline.model_dump_json(), encoding="utf-8")
        return folder

    def test_note_without_outline_is_409(self, authenticated_client, test_data_dir):
        folder = self._task(test_data_dir, with_outline=False)
        with patch("app.document_parsing.note_routes.resolve_task_folder_or_raise", return_value=str(folder)):
            response = authenticated_client.post(self.URL, data={"chapter_title": "Intro", "chapter_index": "1"})
        assert response.status_code == 409
        assert "chapter" in response.json()["detail"].lower()

    def test_unknown_chapter_is_404(self, authenticated_client, test_data_dir):
        folder = self._task(test_data_dir)
        with patch("app.document_parsing.note_routes.resolve_task_folder_or_raise", return_value=str(folder)):
            response = authenticated_client.post(self.URL, data={"chapter_title": "Nope", "chapter_index": "7"})
        assert response.status_code == 404

    def test_streams_the_resolved_chapter(self, authenticated_client, test_data_dir):
        folder = self._task(test_data_dir)
        seen: dict = {}

        def fake_sse(**kwargs):
            seen.update(kwargs)
            yield 'data: {"type": "start", "chapter_id": 2}\n\n'

        with (
            patch("app.document_parsing.note_routes.resolve_task_folder_or_raise", return_value=str(folder)),
            patch("app.document_parsing.note_routes.regenerate_chapter_stream_sse", side_effect=fake_sse),
        ):
            response = authenticated_client.post(
                self.URL, data={"chapter_title": "graphs", "chapter_index": "1", "model": "gpt-6-luna"}
            )
        assert response.status_code == 200
        assert response.headers["content-type"].startswith("text/event-stream")
        assert '"chapter_id": 2' in response.text
        assert seen["chapter"].id == 2 and seen["model"] == "gpt-6-luna"
        assert seen["task_folder"] == str(folder)
        assert seen["language"] == "中文"  # no run.json: default language

    def test_chapter_rewrite_usage_is_available_under_the_stream_task(self, authenticated_client, test_data_dir):
        from uuid import uuid4

        from sqlmodel import Session

        from app.core.db import engine
        from app.core.db_models import TaskJob, UsageEvent
        from app.note_generation.chaptered.models import Usage

        folder = self._task(test_data_dir)
        call_id = str(uuid4())
        seen: dict = {}

        def fake_regenerate(task_folder, outline, chapter, model, **kwargs):
            seen.update(
                task_id=kwargs["task_id"],
                model=model,
                provider=kwargs["provider"],
                clerk_user_id=kwargs["clerk_user_id"],
            )
            with Session(engine) as session:
                session.add(
                    UsageEvent(
                        call_id=call_id,
                        clerk_user_id=kwargs["clerk_user_id"],
                        purpose="note_generation",
                        task_id=kwargs["task_id"],
                        model=model,
                        endpoint=kwargs["provider"],
                        status="success",
                        input_tokens=7,
                        output_tokens=3,
                    )
                )
                session.commit()
            return SimpleNamespace(markdown="## Intro\n\nnew intro", usage=Usage())

        response = None
        try:
            with (
                patch("app.document_parsing.note_routes.resolve_task_folder_or_raise", return_value=str(folder)),
                patch("app.document_parsing.streaming.regenerate_chapter", side_effect=fake_regenerate),
            ):
                response = authenticated_client.post(
                    self.URL, data={"chapter_title": "Intro", "chapter_index": "1", "model": "gpt-6-luna"}
                )
            assert response.status_code == 200, response.text
            events = [json.loads(line[6:]) for line in response.text.splitlines() if line.startswith("data: ")]
            assert [event["type"] for event in events] == ["start", "done"]
            task_id = events[0]["task_id"]
            assert task_id == response.headers["X-Task-Id"] == seen["task_id"]
            calls = authenticated_client.get("/api/config/task-calls", params={"task_id": task_id})
            assert calls.status_code == 200, calls.text
            assert calls.json() == {
                "calls": [
                    {
                        "task_id": task_id,
                        "model": "gpt-6-luna",
                        "endpoint": seen["provider"],
                        "estimated": False,
                        "tokens": 10,
                    }
                ]
            }
        finally:
            task_id = (response.headers.get("X-Task-Id") if response is not None else None) or seen.get("task_id")
            with Session(engine) as session:
                if task_id and (job := session.get(TaskJob, task_id)):
                    session.delete(job)
                if usage := session.get(UsageEvent, call_id):
                    session.delete(usage)
                session.commit()

    @pytest.mark.usefixtures("self_hosted_edition")
    def test_chapter_rewrite_without_provider_uses_the_configured_active_provider(
        self, authenticated_client_with_user, test_data_dir, monkeypatch, store_endpoint
    ):
        from app.document_parsing import streaming as streaming_mod
        from app.note_generation.chaptered.models import Usage
        from app.shared import path_helper
        from tests.notes.test_stepwise_regenerate_api import _chaptered_folder

        client, _ = authenticated_client_with_user
        monkeypatch.setattr(path_helper, "use_object_storage", lambda: False)
        folder = _chaptered_folder(test_data_dir)
        (folder / "note_parts" / "run.json").write_text(
            json.dumps({"models": {"writer": "claude-opus-5-5"}, "language": "English"}), encoding="utf-8"
        )
        store_endpoint(ensure_local_user().clerk_user_id, "mine", is_active=True, model_ids=["claude-opus-5-5"])
        seen: dict = {}

        def fake_regenerate(*args, **kwargs):
            seen["provider"] = kwargs["provider"]
            return SimpleNamespace(markdown="## Graphs\n\nnew graphs", usage=Usage())

        with (
            patch("app.document_parsing.note_routes.resolve_task_folder_or_raise", return_value=str(folder)),
            patch.object(streaming_mod, "regenerate_chapter", side_effect=fake_regenerate),
        ):
            response = client.post(self.URL, data={"chapter_title": "Graphs", "chapter_index": "1"})

        assert response.status_code == 200, response.text
        events = [json.loads(line[6:]) for line in response.text.splitlines() if line.startswith("data: ")]
        assert [event["type"] for event in events] == ["start", "done"]
        assert seen["provider"] == "mine"

    @pytest.mark.usefixtures("self_hosted_edition")
    def test_chapter_rewrite_without_provider_uses_the_endpoint_that_wrote_the_note(
        self, authenticated_client_with_user, test_data_dir, monkeypatch, store_endpoint
    ):
        from sqlmodel import Session, select

        from app.core.db import engine
        from app.core.db_models import LLMProviderConfig, TaskJob
        from app.document_parsing import streaming as streaming_mod
        from app.document_parsing.task_service import TaskStatus, TaskType, task_manager
        from app.note_generation.chaptered.models import Usage
        from app.shared import path_helper
        from tests.notes.test_stepwise_regenerate_api import _chaptered_folder

        client, _ = authenticated_client_with_user
        monkeypatch.setattr(path_helper, "use_object_storage", lambda: False)
        folder = _chaptered_folder(test_data_dir)
        (folder / "note_parts" / "run.json").write_text(
            json.dumps({"models": {"writer": "claude-opus-5-5"}, "language": "English"}), encoding="utf-8"
        )
        clerk_user_id = ensure_local_user().clerk_user_id
        store_endpoint(clerk_user_id, "default-endpoint", is_active=True, model_ids=["claude-opus-5-5"])
        store_endpoint(clerk_user_id, "second-endpoint", is_active=False, model_ids=["claude-opus-5-5"])
        task = task_manager.create_task(
            task_type=TaskType.NOTE_GENERATION,
            model="claude-opus-5-5",
            original_filename="slides.pdf",
            clerk_user_id=clerk_user_id,
            short_id="test-task",
        )
        task_manager.update_task_status(
            task.id,
            TaskStatus.COMPLETED,
            result={
                "note_selection": {
                    "model": "claude-opus-5-5",
                    "provider": "second-endpoint",
                    "mode": "chaptered",
                }
            },
        )
        seen: dict = {}

        def fake_regenerate(*args, **kwargs):
            seen["provider"] = kwargs["provider"]
            return SimpleNamespace(markdown="## Graphs\n\nnew graphs", usage=Usage())

        try:
            with (
                patch("app.document_parsing.note_routes.resolve_task_folder_or_raise", return_value=str(folder)),
                patch.object(streaming_mod, "regenerate_chapter", side_effect=fake_regenerate),
            ):
                response = client.post(self.URL, data={"chapter_title": "Graphs", "chapter_index": "1"})

            assert response.status_code == 200, response.text
            assert seen["provider"] == "second-endpoint"
        finally:
            with Session(engine) as session:
                job = session.get(TaskJob, task.id)
                if job:
                    session.delete(job)
                for row in session.exec(
                    select(LLMProviderConfig).where(
                        LLMProviderConfig.clerk_user_id == clerk_user_id,
                        LLMProviderConfig.provider_id.in_(["default-endpoint", "second-endpoint"]),
                    )
                ).all():
                    session.delete(row)
                session.commit()

    def test_language_defaults_to_the_note_language_recorded_in_run_json(self, authenticated_client, test_data_dir):
        folder = self._task(test_data_dir)
        (folder / "note_parts" / "run.json").write_text(
            '{"models": {"writer": "gpt-6-luna"}, "language": "en"}', encoding="utf-8"
        )
        seen: dict = {}

        def fake_sse(**kwargs):
            seen.update(kwargs)
            yield 'data: {"type": "start", "chapter_id": 1}\n\n'

        with (
            patch("app.document_parsing.note_routes.resolve_task_folder_or_raise", return_value=str(folder)),
            patch("app.document_parsing.note_routes.regenerate_chapter_stream_sse", side_effect=fake_sse),
        ):
            response = authenticated_client.post(self.URL, data={"chapter_title": "Intro"})
        assert response.status_code == 200
        assert (seen["language"], seen["model"]) == ("en", "gpt-6-luna")

    @pytest.mark.usefixtures("self_hosted_edition")
    def test_chapter_rewrite_omits_model_and_provider_to_the_writer_pair(
        self, authenticated_client_with_user, test_data_dir, store_endpoint
    ):
        from sqlmodel import Session, select

        from app.core.db import engine
        from app.core.db_models import LLMProviderConfig, TaskJob
        from app.document_parsing.task_service import TaskStatus, TaskType, task_manager

        client, _ = authenticated_client_with_user
        folder = self._task(test_data_dir)
        (folder / "note_parts" / "run.json").unlink(missing_ok=True)
        clerk_user_id = ensure_local_user().clerk_user_id
        _clear_local_endpoints(clerk_user_id)
        store_endpoint(clerk_user_id, "endpoint-a", is_active=True, model_ids=["shared-model"])
        store_endpoint(clerk_user_id, "endpoint-b", is_active=False, model_ids=["shared-model"])
        writer = task_manager.create_task(
            task_type=TaskType.NOTE_GENERATION,
            model="shared-model",
            original_filename="slides.pdf",
            clerk_user_id=clerk_user_id,
            short_id="test-task",
            result={"note_selection": {"model": "shared-model", "provider": "endpoint-b"}},
        )
        task_manager.update_task_status(writer.id, TaskStatus.COMPLETED)
        seen: dict = {}

        def fake_sse(**kwargs):
            seen.update(kwargs)
            yield 'data: {"type": "start", "chapter_id": 1}\n\n'

        try:
            with (
                patch("app.document_parsing.note_routes.resolve_task_folder_or_raise", return_value=str(folder)),
                patch("app.document_parsing.note_routes.regenerate_chapter_stream_sse", side_effect=fake_sse),
            ):
                response = client.post(self.URL, data={"chapter_title": "Intro", "chapter_index": "1"})

            assert response.status_code == 200, response.text
            assert (seen["model"], seen["provider"]) == ("shared-model", "endpoint-b")
        finally:
            with Session(engine) as session:
                row = session.get(TaskJob, writer.id)
                if row is not None:
                    session.delete(row)
                for row in session.exec(
                    select(LLMProviderConfig).where(
                        LLMProviderConfig.clerk_user_id == clerk_user_id,
                        LLMProviderConfig.provider_id.in_(["endpoint-a", "endpoint-b"]),
                    )
                ).all():
                    session.delete(row)
                session.commit()

    @pytest.mark.usefixtures("self_hosted_edition")
    def test_chapter_rewrite_uses_the_model_default_without_a_writer_record(
        self, authenticated_client_with_user, test_data_dir, store_endpoint
    ):
        from sqlmodel import Session, select

        from app.core.db import engine
        from app.core.db_models import LLMProviderConfig

        client, _ = authenticated_client_with_user
        folder = self._task(test_data_dir)
        (folder / "note_parts" / "run.json").unlink(missing_ok=True)
        clerk_user_id = ensure_local_user().clerk_user_id
        _clear_local_endpoints(clerk_user_id)
        store_endpoint(clerk_user_id, "endpoint-a", is_active=True, model_ids=["catalog-default"])
        seen: dict = {}

        def fake_sse(**kwargs):
            seen.update(kwargs)
            yield 'data: {"type": "start", "chapter_id": 1}\n\n'

        try:
            with (
                patch("app.document_parsing.note_routes.resolve_task_folder_or_raise", return_value=str(folder)),
                patch("app.document_parsing.note_routes.regenerate_chapter_stream_sse", side_effect=fake_sse),
            ):
                response = client.post(self.URL, data={"chapter_title": "Intro", "chapter_index": "1"})

            assert response.status_code == 200, response.text
            assert (seen["model"], seen["provider"]) == ("catalog-default", "endpoint-a")
        finally:
            with Session(engine) as session:
                for row in session.exec(
                    select(LLMProviderConfig).where(
                        LLMProviderConfig.clerk_user_id == clerk_user_id,
                        LLMProviderConfig.provider_id == "endpoint-a",
                    )
                ).all():
                    session.delete(row)
                session.commit()

    @pytest.mark.usefixtures("self_hosted_edition")
    def test_chapter_rewrite_without_a_usable_model_is_422_and_creates_no_task(
        self, authenticated_client_with_user, test_data_dir, monkeypatch
    ):
        from app.document_parsing.task_service import task_manager
        from app.llm import endpoint_config_service

        client, _ = authenticated_client_with_user
        folder = self._task(test_data_dir)
        (folder / "note_parts" / "run.json").unlink(missing_ok=True)
        clerk_user_id = ensure_local_user().clerk_user_id
        before = set(task_manager.get_all_tasks(clerk_user_id))
        monkeypatch.setattr(endpoint_config_service, "list_endpoint_configs", lambda *_: [])

        with (
            patch("app.document_parsing.note_routes.resolve_task_folder_or_raise", return_value=str(folder)),
            patch(
                "app.document_parsing.note_routes.regenerate_chapter_stream_sse",
                side_effect=AssertionError("Unexpected model call"),
            ),
        ):
            response = client.post(self.URL, data={"chapter_title": "Intro", "chapter_index": "1"})

        assert response.status_code == 422, response.text
        assert response.json()["detail"]["code"] == "model_not_configured"
        assert set(task_manager.get_all_tasks(clerk_user_id)) == before

    @pytest.mark.usefixtures("self_hosted_edition")
    def test_chapter_rewrite_reports_a_disabled_writer_endpoint(
        self, authenticated_client_with_user, test_data_dir, store_endpoint
    ):
        from sqlmodel import Session, select

        from app.core.db import engine
        from app.core.db_models import LLMProviderConfig, TaskJob
        from app.document_parsing.task_service import TaskStatus, TaskType, task_manager

        client, _ = authenticated_client_with_user
        folder = self._task(test_data_dir)
        (folder / "note_parts" / "run.json").unlink(missing_ok=True)
        clerk_user_id = ensure_local_user().clerk_user_id
        _clear_local_endpoints(clerk_user_id)
        store_endpoint(clerk_user_id, "endpoint-a", is_active=True, model_ids=["shared-model"])
        store_endpoint(
            clerk_user_id, "endpoint-b", is_active=False, enabled=False, model_ids=["shared-model"]
        )
        writer = task_manager.create_task(
            task_type=TaskType.NOTE_GENERATION,
            model="shared-model",
            original_filename="slides.pdf",
            clerk_user_id=clerk_user_id,
            short_id="test-task",
            result={"note_selection": {"model": "shared-model", "provider": "endpoint-b"}},
        )
        task_manager.update_task_status(writer.id, TaskStatus.COMPLETED)
        before = set(task_manager.get_all_tasks(clerk_user_id))
        try:
            with (
                patch("app.document_parsing.note_routes.resolve_task_folder_or_raise", return_value=str(folder)),
                patch(
                    "app.document_parsing.note_routes.regenerate_chapter_stream_sse",
                    side_effect=AssertionError("Unexpected model call"),
                ),
            ):
                response = client.post(self.URL, data={"chapter_title": "Intro", "chapter_index": "1"})

            assert response.status_code == 422, response.text
            detail = response.json()["detail"]
            assert (detail["code"], detail["endpoint_id"]) == ("endpoint_disabled", "endpoint-b")
            assert "disabled" in detail["message"]
            assert set(task_manager.get_all_tasks(clerk_user_id)) == before
        finally:
            with Session(engine) as session:
                row = session.get(TaskJob, writer.id)
                if row is not None:
                    session.delete(row)
                for row in session.exec(
                    select(LLMProviderConfig).where(
                        LLMProviderConfig.clerk_user_id == clerk_user_id,
                        LLMProviderConfig.provider_id.in_(["endpoint-a", "endpoint-b"]),
                    )
                ).all():
                    session.delete(row)
                session.commit()
