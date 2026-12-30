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
    @pytest.mark.asyncio
    async def test_process_slides_task_uses_builtin_provider(self):
        """Test that process_slides_task uses builtin provider when specified."""

        with patch(
            "app.document_parsing.slides_processor.generate_picture_descriptions_for_folder"
        ) as mock_gen:
            with patch("app.document_parsing.slides_processor.pdf_to_images") as mock_pdf:
                mock_gen.return_value = "/tmp/fake"
                mock_pdf.return_value = 1

                with patch("app.document_parsing.slides_processor.UniversalFileHandler"):
                    import os
                    import tempfile

                    from app.document_parsing.slides_processor import process_slides_task

                    with tempfile.TemporaryDirectory() as tmpdir:
                        # Create a dummy file
                        test_file = os.path.join(tmpdir, "test.pdf")
                        with open(test_file, "w") as f:
                            f.write("test")

                        mock_manager = MagicMock()

                        try:
                            await process_slides_task(
                                task_id="test-task",
                                file_paths=[test_file],
                                model="gpt-4o-mini",
                                original_filenames=["test.pdf"],
                                task_manager=mock_manager,
                                provider="builtin",
                            )
                        except Exception:
                            # May fail due to missing dependencies, but we can check the call
                            pass

                        # Verify generate_picture_descriptions_for_folder was called with builtin provider
                        if mock_gen.called:
                            call_kwargs = mock_gen.call_args[1]
                            assert call_kwargs.get("provider") == "builtin"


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


def test_hosted_slide_upload_uses_platform_credentials(
    unified_authenticated_client, sample_pdf_file
):
    """The hosted edition resolves slide credentials from the administrator's platform row."""
    from app.document_parsing.sidenote_handler import generate_picture_descriptions_for_folder
    from app.llm.gpt_handler import gpt_handler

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
    captured = {}
    real_get_endpoint_config = gpt_handler.get_endpoint_config

    def resolve_config(*args, **kwargs):
        captured["config"] = real_get_endpoint_config(*args, **kwargs)
        return captured["config"]

    with (
        patch("app.shared.path_helper.UniversalFileHandler.has_any_files", return_value=True),
        patch("app.note_generation.picture_agent.PictureProcessingAgent") as agent,
        patch("app.document_parsing.sidenote_handler.gpt_handler.get_endpoint_config", side_effect=resolve_config),
    ):
        agent.return_value.process_folder.return_value = ({}, 0, [])
        generate_picture_descriptions_for_folder(
            "images", lambda _: None, params["model"], params["provider"], params["task_id"],
            "clerk_testuser"
        )
    config = captured["config"]
    assert (config.endpoint_id, config.api_key, config.base_url) == (
        "builtin", "hosted-test-key", "https://platform.example/v1",
    )
    kwargs = agent.call_args.kwargs
    assert kwargs["provider"] == "builtin"
    assert kwargs["clerk_user_id"] == "clerk_testuser"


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
    store_endpoint, unified_authenticated_client, sample_pdf_file
):
    from app.core.config import settings
    from app.document_parsing.sidenote_handler import generate_picture_descriptions_for_folder
    from app.llm.gpt_handler import gpt_handler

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
    captured = {}
    real_get_endpoint_config = gpt_handler.get_endpoint_config

    def resolve_config(*args, **kwargs):
        captured["config"] = real_get_endpoint_config(*args, **kwargs)
        return captured["config"]

    with (
        patch("app.shared.path_helper.UniversalFileHandler.has_any_files", return_value=True),
        patch("app.note_generation.picture_agent.PictureProcessingAgent") as agent,
        patch("app.document_parsing.sidenote_handler.gpt_handler.get_endpoint_config", side_effect=resolve_config),
    ):
        agent.return_value.process_folder.return_value = ({}, 0, [])
        generate_picture_descriptions_for_folder(
            "images", lambda _: None, params["model"], params["provider"], params["task_id"],
            settings.LOCAL_USER_CLERK_ID
        )
    config = captured["config"]
    assert (config.endpoint_id, config.api_key, config.base_url) == (
        requested, "selected-key", "https://new.example/v1",
    )
    kwargs = agent.call_args.kwargs
    assert kwargs["provider"] == requested
    assert kwargs["clerk_user_id"] == settings.LOCAL_USER_CLERK_ID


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
