"""Tests for provider parameter handling in file parser API endpoints.

This module tests that the provider parameter (builtin, openrouter) is correctly
passed through the entire flow from API endpoint to Celery task to processing functions.
"""

from unittest.mock import MagicMock, patch

import pytest

from app.auth.local_mode import ensure_local_user
from app.document_parsing import upload_routes

pytestmark = pytest.mark.usefixtures("configured_platform_provider")



@pytest.fixture(autouse=True)
def skip_pdf_hash_copy(monkeypatch):
    """Uploads here mock object storage, so the citation copy would find no source and sleep before retrying."""
    monkeypatch.setattr(upload_routes, "_rename_pdf_to_hash", lambda *_args: ("", ""))


class TestSlidesEndpointProviderPassing:
    """Test suite for /slides endpoint provider parameter handling."""

    def test_slides_preserve_explicit_provider_for_namespaced_model(self, authenticated_client, sample_pdf_file):
        """A slash in the model ID preserves the explicit selection."""
        from app.llm import endpoint_config_service as endpoints

        builtin = endpoints._hosted_endpoints()[0]
        with (
            patch.object(endpoints, "_hosted_endpoints", return_value=[
                endpoints.replace(builtin, model_ids=["anthropic/claude-3-opus"])
            ]),
            patch("app.document_parsing.upload_routes.dispatch_slides_task") as mock_dispatch,
            patch("app.shared.file_saver.S3Service") as mock_s3,
            patch("app.document_parsing.upload_routes.check_negative_balance"),
            patch("app.document_parsing.upload_routes.validate_user_model_access"),
        ):
            mock_s3.return_value.upload_file.return_value = True

            with open(sample_pdf_file, "rb") as f:
                response = authenticated_client.post(
                    "/api/file_parser/slides",
                    files=[("files", ("test.pdf", f, "application/pdf"))],
                    data={"model": "anthropic/claude-3-opus", "provider": "builtin"},
                )

            assert response.status_code == 200

            assert mock_dispatch.call_args.kwargs["provider"] == "builtin"


class TestRecordingEndpointProviderPassing:
    """Test suite for /recording endpoint provider parameter handling."""

    def test_recording_endpoint_passes_provider_to_celery(self, authenticated_client, sample_pdf_file):
        """Test that /recording endpoint passes provider to Celery task."""
        with (
            patch("app.document_parsing.upload_routes.dispatch_recording_task") as mock_dispatch,
            patch("app.shared.file_saver.S3Service") as mock_s3,
            patch("app.document_parsing.upload_routes.validate_user_model_access"),
        ):
            mock_s3.return_value.upload_file.return_value = True

            # Use PDF as a mock file (the endpoint accepts it for testing)
            with open(sample_pdf_file, "rb") as f:
                response = authenticated_client.post(
                    "/api/file_parser/recording",
                    files={"file": ("test.mp4", f, "video/mp4")},
                    data={"model": "gpt-4o-mini", "provider": "builtin"},
                )

            assert response.status_code == 200

            mock_dispatch.assert_called_once()
            assert mock_dispatch.call_args.kwargs["provider"] == "builtin"


class TestRetryEndpointProviderPassing:
    """Test suite for /task/{task_id}/retry endpoint provider parameter handling."""

    def test_retry_slides_passes_provider_to_celery(self, authenticated_client_with_user):
        """Test that retry endpoint passes provider for slides task."""
        from app.document_parsing.task_service import TaskStatus, TaskType

        client, username = authenticated_client_with_user

        mock_task = MagicMock(
            id="test-task-id",
            type=TaskType.SLIDES,
            status=TaskStatus.FAILED,
            clerk_user_id=f"clerk_{username}",
            original_filename="test.pdf",
            result={"workflow": {"task_folder": "test-folder"}, "inputs": {"keys": ["s3://bucket/test.pdf"]}},
        )

        with patch("app.document_parsing.task_routes.task_manager") as mock_manager:
            with patch("app.document_parsing.task_routes.dispatch_slides_task") as mock_dispatch:
                mock_manager.get_task.return_value = mock_task

                response = client.post(
                    "/api/file_parser/task/test-task-id/retry", data={"model": "gpt-6-luna", "provider": "builtin"}
                )

                assert response.status_code == 200

                mock_dispatch.assert_called_once()
                assert mock_dispatch.call_args.kwargs["provider"] == "builtin"

    def test_retry_recording_passes_provider_to_celery(self, authenticated_client_with_user):
        """Test that retry endpoint passes provider for recording task."""
        from app.document_parsing.task_service import TaskStatus, TaskType

        client, username = authenticated_client_with_user

        mock_task = MagicMock(
            id="test-task-id",
            type=TaskType.RECORDING,
            status=TaskStatus.FAILED,
            clerk_user_id=f"clerk_{username}",
            original_filename="test.mp4",
            result={
                "workflow": {"task_folder": "test-folder"},
                "inputs": {"file_key": "s3://bucket/test.mp4", "subtitle_key": None},
            },
        )

        with patch("app.document_parsing.task_routes.task_manager") as mock_manager:
            with patch("app.document_parsing.task_routes.dispatch_recording_task") as mock_dispatch:
                mock_manager.get_task.return_value = mock_task

                response = client.post(
                    "/api/file_parser/task/test-task-id/retry", data={"model": "gpt-6-luna", "provider": "builtin"}
                )

                assert response.status_code == 200

                mock_dispatch.assert_called_once()
                assert mock_dispatch.call_args.kwargs["provider"] == "builtin"


class TestProcessSlidesTaskProviderUsage:
    def test_process_slides_task_uses_builtin_provider(self, data_tmp_path, monkeypatch):
        """Test that process_slides_task resolves the model through the specified provider."""
        from contextlib import nullcontext
        from types import SimpleNamespace

        from app.document_parsing import image_descriptions, slides_processor, slides_recipe
        from app.document_parsing.task_service import TaskStatus
        from app.document_parsing.task_specs import SlidesSpec
        from app.llm.gpt_handler import gpt_handler

        task_folder = data_tmp_path / "slides-task"
        image_folder = task_folder / "slides_img"
        image_folder.mkdir(parents=True)
        (image_folder / "page_001.png").write_bytes(b"image")
        statuses: list[TaskStatus] = []

        class Manager:
            def get_task(self, _task_id, *, strict=False):
                return SimpleNamespace(clerk_user_id="clerk_testuser", status=TaskStatus.PROCESSING)

            def update_task_status(self, _task_id, status, **_kwargs):
                statuses.append(status)
                return True

            def should_stop(self, _task_id):
                return False

        class Service:
            provider_id = "builtin"

            def generate_response(self, *, messages, model, **_kwargs):
                return {
                    "choices": [{"message": {"role": "assistant", "content": "slide"}, "finish_reason": "stop"}],
                    "usage": {"total_tokens": 5},
                }

        monkeypatch.setattr(slides_processor, "task_manager", Manager())
        monkeypatch.setattr(slides_recipe, "dedup_slides", lambda folder, *_args, **_kwargs: (["page_001.png"], []))
        monkeypatch.setattr(slides_processor, "record_slide_pages", lambda *_args, **_kwargs: [])
        monkeypatch.setattr(image_descriptions, "folder_projection_lock", lambda *_args: nullcontext())
        monkeypatch.setattr(image_descriptions, "record_slide_page_analysis", lambda *_args: None)
        monkeypatch.setattr("app.llm.gpt_handler.get_chat_service", lambda *_args, **_kwargs: Service())
        captured = {}
        real_get_endpoint_config = gpt_handler.get_endpoint_config

        def resolve_config(*args, **kwargs):
            captured["args"] = args
            return real_get_endpoint_config(*args, **kwargs)

        monkeypatch.setattr(gpt_handler, "get_endpoint_config", resolve_config)

        slides_processor.process_slides_task(
            task_id="test-task",
            file_paths=[],
            model="gpt-4o-mini",
            original_filenames=["test.pdf"],
            spec=SlidesSpec(),
            provider="builtin",
            base_dir=str(task_folder),
        )

        assert captured["args"][1] == "builtin"
        assert statuses[-1] == TaskStatus.COMPLETED
        assert (image_folder / "all_pages.json").exists()


class TestCeleryTaskProviderParameter:
    def test_celery_slides_task_accepts_provider(self):
        """Test that celery_process_slides_task accepts provider parameter."""
        # Check function signature includes provider
        import inspect

        from app.document_parsing.celery_tasks import celery_process_slides_task

        sig = inspect.signature(celery_process_slides_task)
        params = list(sig.parameters.keys())
        assert "provider" in params

        # Check default value
        assert sig.parameters["provider"].default == ""

    def test_celery_recording_task_accepts_provider(self):
        """Test that celery_process_recording_task accepts provider parameter."""
        # Check function signature includes provider
        import inspect

        from app.document_parsing.celery_tasks import celery_process_recording_task

        sig = inspect.signature(celery_process_recording_task)
        params = list(sig.parameters.keys())
        assert "provider" in params

        # Check default value
        assert sig.parameters["provider"].default == ""

    def test_dispatch_subtasks_passes_provider(self):
        """Test that dispatch_slides_and_recording_subtasks passes provider."""
        # Check function signature includes provider
        import inspect

        from app.document_parsing.celery_tasks import dispatch_slides_and_recording_subtasks

        sig = inspect.signature(dispatch_slides_and_recording_subtasks)
        params = list(sig.parameters.keys())
        assert "provider" in params


class TestCombinedSubtaskSpecs:
    """Each subtask receives its own spec, by keyword."""

    def test_dispatch_combined_hands_each_subtask_its_own_spec(self):
        from app.document_parsing.celery_tasks import dispatch_slides_and_recording_subtasks

        slides_spec = {"similarity_threshold": 7}
        recording_spec = {"sources": ["screenshot"], "frame_interval_seconds": 30, "similarity_threshold": 5}
        with (
            patch("app.document_parsing.celery_tasks.celery_process_slides_task") as slides_task,
            patch("app.document_parsing.celery_tasks.celery_process_recording_task") as recording_task,
            patch("app.document_parsing.celery_tasks.celery_generate_notes_task"),
            patch("app.document_parsing.celery_tasks.chord"),
            patch("app.document_parsing.celery_tasks.group"),
        ):
            dispatch_slides_and_recording_subtasks(
                slides_task_id="s",
                recording_task_id="r",
                note_task_id="n",
                slides_file_keys=["k/a.pdf"],
                recording_file_key="k/a.mp4",
                subtitle_key=None,
                model="m",
                username="u",
                language="中文",
                task_folder="tf",
                slides_spec=slides_spec,
                recording_spec=recording_spec,
            )

        assert slides_task.s.call_args.args == ()
        assert slides_task.s.call_args.kwargs["slides_spec"] == slides_spec
        assert recording_task.s.call_args.args == ()
        assert recording_task.s.call_args.kwargs["recording_spec"] == recording_spec


def _describe_slides_with_provider(task_folder, model, provider, clerk_user_id):
    """Describe one slide page through the recipe and return the config and service it used."""
    from contextlib import nullcontext

    from app.document_parsing import image_descriptions, slides_recipe
    from app.document_parsing.helpers import slide_splitter
    from app.document_parsing.image_descriptions import Selection, image_options
    from app.document_parsing.slides_recipe import SlidesInputs
    from app.document_parsing.task_specs import SlidesSpec
    from app.llm.gpt_handler import gpt_handler

    image_folder = task_folder / "slides_img"
    image_folder.mkdir(parents=True, exist_ok=True)
    (image_folder / "page_001.png").write_bytes(b"image")
    captured = {}
    real_get_endpoint_config = gpt_handler.get_endpoint_config

    def resolve_config(*args, **kwargs):
        captured["config"] = real_get_endpoint_config(*args, **kwargs)
        return captured["config"]

    class Service:
        def __init__(self, provider_id):
            self.provider_id = provider_id

        def generate_response(self, *, messages, model, **_kwargs):
            return {
                "choices": [{"message": {"role": "assistant", "content": "slide"}, "finish_reason": "stop"}],
                "usage": {"total_tokens": 5},
            }

    def fake_get_chat_service(clerk_user_id, provider_id, model, *_args, **kwargs):
        captured["clerk_user_id"] = clerk_user_id
        captured["provider_id"] = provider_id
        return Service(provider_id)

    with (
        patch.object(image_descriptions, "folder_projection_lock", lambda *_args: nullcontext()),
        patch.object(image_descriptions, "record_slide_page_analysis", lambda *_args: None),
        patch.object(gpt_handler, "get_endpoint_config", side_effect=resolve_config),
        patch("app.llm.gpt_handler.get_chat_service", fake_get_chat_service),
    ):
        slides_recipe.run_slides(
            SlidesInputs(str(task_folder), [], [], SlidesSpec()),
            image_options(clerk_user_id=clerk_user_id, task_id="slide-task", model=model, provider=provider),
            given={
                "select": Selection(
                    str(image_folder), slide_splitter, ["page_001.png"], [], page_key=None, describe_keys=None
                )
            },
        )
    return captured


def test_hosted_slide_upload_uses_platform_credentials(
    unified_authenticated_client, sample_pdf_file, data_tmp_path
):
    """The hosted edition resolves slide credentials from the administrator's platform row."""

    with (
        patch("app.document_parsing.upload_routes.dispatch_slides_task") as dispatch,
        patch("app.shared.file_saver.S3Service") as s3,
        open(sample_pdf_file, "rb") as pdf,
    ):
        s3.return_value.upload_file.return_value = True
        response = unified_authenticated_client.post(
            "/api/file_parser/slides",
            files=[("files", ("test.pdf", pdf, "application/pdf"))],
            data={"model": "gpt-6-luna", "provider": "builtin"},
        )
    assert response.status_code == 200, response.text
    params = dispatch.call_args.kwargs
    assert params["provider"] == "builtin"
    captured = _describe_slides_with_provider(
        data_tmp_path / "hosted-slides", params["model"], params["provider"], "clerk_testuser"
    )
    config = captured["config"]
    assert (config.endpoint_id, config.api_key, config.base_url) == (
        "builtin", "hosted-test-key", "https://platform.example/v1",
    )
    assert captured["provider_id"] == "builtin"
    assert captured["clerk_user_id"] == "clerk_testuser"


@pytest.mark.parametrize("admin", [False, True])
def test_hosted_slide_upload_rejects_unmanaged_providers(
    admin, request, unified_authenticated_client, monkeypatch, sample_pdf_file
):
    """Only the platform provider accepts uploads in the hosted edition, admins included."""

    if admin:
        request.getfixturevalue("provider_admin")
    with (
        patch("app.document_parsing.upload_routes.dispatch_slides_task") as dispatch,
        patch("app.shared.file_saver.S3Service") as s3,
        open(sample_pdf_file, "rb") as pdf,
    ):
        s3.return_value.upload_file.return_value = True
        response = unified_authenticated_client.post(
            "/api/file_parser/slides",
            files=[("files", ("test.pdf", pdf, "application/pdf"))],
            data={"model": "gpt-6-luna", "provider": "unmanaged"},
        )
    assert response.status_code == 422, response.text
    assert response.json()["detail"]["code"] == "endpoint_missing"
    dispatch.assert_not_called()


@pytest.mark.usefixtures("self_hosted_edition")
def test_local_slide_upload_uses_selected_endpoint(
    store_endpoint, unified_authenticated_client, sample_pdf_file, data_tmp_path
):
    from app.core.config import settings

    requested = "slide-service"
    store_endpoint(ensure_local_user().clerk_user_id, requested, base_url="https://new.example/v1",
                   api_key="selected-key", model_ids=["gpt-6-luna"])
    with (
        patch("app.document_parsing.upload_routes.dispatch_slides_task") as dispatch,
        patch("app.shared.file_saver.S3Service") as s3,
        open(sample_pdf_file, "rb") as pdf,
    ):
        s3.return_value.upload_file.return_value = True
        response = unified_authenticated_client.post(
            "/api/file_parser/slides",
            files=[("files", ("test.pdf", pdf, "application/pdf"))],
            data={"model": "gpt-6-luna", "provider": requested},
        )
    assert response.status_code == 200, response.text
    params = dispatch.call_args.kwargs
    assert params["provider"] == requested
    captured = _describe_slides_with_provider(
        data_tmp_path / "local-slides", params["model"], params["provider"], settings.LOCAL_USER_CLERK_ID
    )
    config = captured["config"]
    assert (config.endpoint_id, config.api_key, config.base_url) == (
        requested, "selected-key", "https://new.example/v1",
    )
    assert captured["provider_id"] == requested
    assert captured["clerk_user_id"] == settings.LOCAL_USER_CLERK_ID


def test_hosted_note_route_uses_platform_credentials(
    unified_authenticated_client, tmp_path
):
    """The hosted edition resolves manual note credentials from the platform row."""
    from app.gateway.core import PreparedChat
    from app.gateway.core import resolve_chat_endpoint as real_resolve

    endpoints = []

    def record_resolve(*args, **kwargs):
        resolved = real_resolve(*args, **kwargs)
        endpoints.append(resolved)
        return resolved

    with (
        patch("app.gateway.endpoints.validate_provider_base_url"),
        patch("app.document_parsing.note_routes.resolve_task_folder_or_raise", return_value=str(tmp_path)),
        patch("app.document_parsing.note_routes.paper_document_ids", return_value=set()),
        patch("app.document_parsing.note_routes.task_manager") as manager,
        patch("app.gateway.core.resolve_chat_endpoint", side_effect=record_resolve),
        patch.object(PreparedChat, "complete", return_value={
            "choices": [{"message": {"content": "# Note"}}], "usage": {"total_tokens": 10},
        }),
    ):
        manager.create_task.return_value.id = "manual-note"
        response = unified_authenticated_client.post(
            "/api/file_parser/generate-note",
            data={"task_folder": "manual", "mode": "single", "model": "gpt-6-luna", "provider": "builtin"},
        )
    assert response.status_code == 200, response.text
    assert endpoints
    resolved = endpoints[-1]
    assert (resolved.provider_id, resolved.api_key, resolved.base_url) == (
        "builtin", "hosted-test-key", "https://platform.example/v1",
    )


@pytest.mark.parametrize("admin", [False, True])
def test_hosted_note_route_rejects_unmanaged_providers(
    admin, request, unified_authenticated_client, monkeypatch, tmp_path
):
    """Only the platform provider serves manual notes in the hosted edition, admins included."""
    from app.gateway.core import PreparedChat

    if admin:
        request.getfixturevalue("provider_admin")
    with (
        patch("app.document_parsing.note_routes.resolve_task_folder_or_raise", return_value=str(tmp_path)),
        patch("app.document_parsing.note_routes.paper_document_ids", return_value=set()),
        patch("app.document_parsing.note_routes.task_manager") as manager,
        patch.object(PreparedChat, "complete") as complete,
    ):
        manager.create_task.return_value.id = "manual-note"
        response = unified_authenticated_client.post(
            "/api/file_parser/generate-note",
            data={"task_folder": "manual", "mode": "single", "model": "gpt-6-luna", "provider": "unmanaged"},
        )
    assert response.status_code == 422, response.text
    assert response.json()["detail"]["code"] == "endpoint_missing"
    manager.create_task.assert_not_called()
    complete.assert_not_called()


@pytest.mark.usefixtures("self_hosted_edition")
def test_local_note_route_uses_selected_endpoint(
    store_endpoint, unified_authenticated_client, tmp_path
):
    from app.gateway.core import PreparedChat
    from app.gateway.core import resolve_chat_endpoint as real_resolve

    requested = "note-service"
    store_endpoint(ensure_local_user().clerk_user_id, requested, base_url="https://new.example/v1",
                   api_key="selected-key", model_ids=["gpt-6-luna"])
    endpoints = []

    def record_resolve(*args, **kwargs):
        resolved = real_resolve(*args, **kwargs)
        endpoints.append(resolved)
        return resolved

    with (
        patch("app.document_parsing.note_routes.resolve_task_folder_or_raise", return_value=str(tmp_path)),
        patch("app.document_parsing.note_routes.paper_document_ids", return_value=set()),
        patch("app.document_parsing.note_routes.task_manager") as manager,
        patch("app.gateway.core.resolve_chat_endpoint", side_effect=record_resolve),
        patch.object(PreparedChat, "complete", return_value={
            "choices": [{"message": {"content": "# Note"}}], "usage": {"total_tokens": 10},
        }),
    ):
        manager.create_task.return_value.id = "manual-note"
        response = unified_authenticated_client.post(
            "/api/file_parser/generate-note",
            data={"task_folder": "manual", "mode": "single", "model": "gpt-6-luna", "provider": requested},
        )
    assert response.status_code == 200, response.text
    assert endpoints
    resolved = endpoints[-1]
    assert (resolved.provider_id, resolved.api_key, resolved.base_url) == (
        requested, "selected-key", "https://new.example/v1",
    )


def test_hosted_manual_generation_rejects_the_unconfigured_platform_with_503(
    unified_authenticated_client, tmp_path
):
    """The hosted edition without administrator setup answers 503 before any task, billing
    or model work — the shared EndpointNotConfiguredError boundary, not a generic 500."""
    from sqlmodel import Session

    from app.core.db import engine
    from app.core.db_models import PlatformProviderConfig
    from app.gateway.core import PreparedChat

    with Session(engine) as session:
        row = session.get(PlatformProviderConfig, 1)
        if row is not None:
            session.delete(row)
            session.commit()
    with (
        patch("app.document_parsing.note_routes.resolve_task_folder_or_raise", return_value=str(tmp_path)),
        patch("app.document_parsing.note_routes.paper_document_ids", return_value=set()),
        patch("app.document_parsing.note_routes.task_manager") as manager,
        patch("app.document_parsing.note_routes.check_negative_balance") as balance,
        patch.object(PreparedChat, "complete") as complete,
    ):
        response = unified_authenticated_client.post(
            "/api/file_parser/generate-note",
            data={"task_folder": "manual", "mode": "single", "model": "gpt-6-luna", "provider": "builtin"},
        )
    assert response.status_code == 503, response.text
    assert "not configured" in response.json()["detail"]
    manager.create_task.assert_not_called()
    balance.assert_not_called()
    complete.assert_not_called()
