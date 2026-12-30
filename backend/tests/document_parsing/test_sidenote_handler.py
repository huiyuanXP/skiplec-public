"""Tests for sidenote_handler S3-aware file operations."""

from types import SimpleNamespace
from unittest.mock import MagicMock, call, patch

import pytest
from PIL import Image

from app.core.config import settings
from app.gateway.billing import CallAttribution
from app.kernel.artifacts import get_artifact_store, read_json_artifact, workspace_for_task_folder
from app.media_processing.image_comparator import DedupResult


@pytest.fixture
def mock_ufh():
    """Patch UniversalFileHandler and artifact registration in sidenote_handler."""
    with (
        patch("app.document_parsing.sidenote_handler.UniversalFileHandler") as mock,
        patch("app.document_parsing.sidenote_handler.record_frame_lists", return_value=(None, None)),
        patch("app.document_parsing.sidenote_handler.record_frame_files"),
        patch("app.document_parsing.sidenote_handler.record_recording_page_analysis"),
        patch("app.document_parsing.sidenote_handler.record_slide_page_analysis"),
    ):
        mock.has_any_files.return_value = True
        mock.list_files.return_value = [
            "/data/frames/frame_01.jpg",
            "/data/frames/frame_02.jpg",
            "/data/frames/frame_03.jpg",
        ]
        mock.ensure_file.return_value = True
        mock.upload_file.return_value = True
        yield mock


@pytest.fixture
def mock_filter():
    """Patch filter_similar_images to return predictable results."""
    with patch("app.document_parsing.sidenote_handler.filter_similar_images") as mock:
        mock.return_value = DedupResult(keep=["frame_01.jpg", "frame_03.jpg"])
        yield mock


@pytest.fixture
def mock_os_ops():
    """Patch os operations used for in-place filtering."""
    with patch("app.document_parsing.sidenote_handler.os.makedirs"):
        yield


class TestDedupFrames:
    """Frame dedup downloads, selects, uploads and keeps every recording frame."""

    def test_downloads_all_frames_before_filtering(self, mock_ufh, mock_filter, mock_os_ops):
        from app.document_parsing.sidenote_handler import dedup_frames

        dedup_frames("/data/frames", 5, task_id="t1")

        mock_ufh.list_files.assert_called_once_with("/data/frames", strict=True)
        ensure_calls = mock_ufh.ensure_file.call_args_list
        assert call("/data/frames/frame_01.jpg") in ensure_calls
        assert call("/data/frames/frame_02.jpg") in ensure_calls
        assert call("/data/frames/frame_03.jpg") in ensure_calls

    def test_uploads_unique_results_to_s3(self, mock_ufh, mock_filter, mock_os_ops):
        from app.document_parsing.sidenote_handler import dedup_frames

        dedup_frames("/data/frames", 5, task_id="t1")

        assert len(mock_ufh.upload_file.call_args_list) == 2  # frame_01 and frame_03

    def test_keeps_unselected_frame_files(self, mock_ufh, mock_filter, mock_os_ops):
        mock_ufh.remove.return_value = True
        from app.document_parsing.sidenote_handler import dedup_frames

        _artifact, selected, warnings = dedup_frames("/data/frames", 5, task_id="t1")

        assert warnings == []
        assert selected == ["frame_01.jpg", "frame_03.jpg"]
        mock_ufh.remove.assert_not_called()

    def test_skips_filter_when_no_frames(self, mock_ufh):
        mock_ufh.list_files.return_value = []

        from app.document_parsing.sidenote_handler import dedup_frames

        artifact, selected, warnings = dedup_frames("/data/empty", 5, task_id="t1")
        assert artifact is None and warnings == [] and selected == []
        mock_ufh.ensure_file.assert_not_called()

    def test_hash_failures_become_warnings(self, mock_ufh, mock_filter, mock_os_ops):
        mock_filter.return_value = DedupResult(
            keep=["frame_01.jpg", "frame_02.jpg"], failures=[("frame_02.jpg", "UnidentifiedImageError: bad")]
        )
        from app.document_parsing.sidenote_handler import dedup_frames

        _artifact, selected, warnings = dedup_frames("/data/frames", 5, task_id="t1")

        assert warnings == ["frame dedup: 1/3 images could not be hashed and were kept (frame_02.jpg: UnidentifiedImageError: bad)"]
        assert selected == ["frame_01.jpg", "frame_02.jpg"]
        mock_ufh.remove.assert_not_called()


class TestDedupSlides:
    """Slide dedup removes duplicate page files and reports removal failures."""

    def test_one_failed_slide_removal_does_not_stop_the_rest(self, mock_ufh, mock_os_ops):
        mock_ufh.list_files.return_value = [
            "/data/slides_img/slide_01.jpg",
            "/data/slides_img/slide_02.jpg",
        ]
        mock_ufh.remove.side_effect = [OSError("s3 down"), True]
        with patch(
            "app.document_parsing.sidenote_handler.filter_similar_images",
            return_value=DedupResult(keep=["slide_01.jpg"]),
        ):
            from app.document_parsing.sidenote_handler import dedup_slides

            selected, warnings = dedup_slides("/data/slides_img", 5, task_id="t1")

        assert mock_ufh.remove.call_count == 1
        assert warnings == ["frame dedup: 1 duplicate images could not be removed (slide_02.jpg: OSError: s3 down)"]
        assert selected == ["slide_01.jpg"]

    def test_deletes_duplicate_pages_and_uploads_kept_pages(self, mock_ufh, mock_os_ops):
        mock_ufh.list_files.return_value = [
            "/data/slides_img/page_001.png",
            "/data/slides_img/page_002.png",
        ]
        mock_ufh.remove.return_value = True
        with patch(
            "app.document_parsing.sidenote_handler.filter_similar_images",
            return_value=DedupResult(keep=["page_001.png"]),
        ):
            from app.document_parsing.sidenote_handler import dedup_slides

            selected, warnings = dedup_slides("/data/slides_img", 5, task_id="t1")

        assert selected == ["page_001.png"]
        assert warnings == []
        mock_ufh.remove.assert_called_once_with("/data/slides_img/page_002.png")
        mock_ufh.upload_file.assert_called_once_with("/data/slides_img/page_001.png")


class TestGeneratePictureDescriptions:
    """generate_picture_descriptions_for_folder should use has_any_files instead of os.path.isdir."""

    def test_resolves_dynamic_provider_from_task_owner(self, mock_ufh):
        """A stored provider id should resolve to its driver and credentials in the worker."""
        task_mgr = MagicMock()
        task_mgr.get_task.return_value = SimpleNamespace(clerk_user_id="clerk_local")
        provider_config = SimpleNamespace(
            endpoint_id="builtin",
            driver="openai_chat",
            api_key="configured-key",
            base_url="http://host.docker.internal:8317/v1",
        )

        with (
            patch(
                "app.llm.gpt_handler.gpt_handler.get_endpoint_config",
                return_value=provider_config,
            ) as get_endpoint_config,
            patch("app.note_generation.picture_agent.PictureProcessingAgent") as agent_cls,
        ):
            agent_cls.return_value.process_folder.return_value = ({}, 17, [])

            from app.document_parsing.sidenote_handler import (
                generate_picture_descriptions_for_folder,
            )

            result = generate_picture_descriptions_for_folder(
                image_folder="/data/slides",
                splitter=lambda filename: (1, filename),
                model="gemini-3.1-flash-lite",
                provider="apiproxy",
                task_id="task-1",
                clerk_user_id="clerk_local",
                task_mgr=task_mgr,
            )

        assert result == ("/data/slides", 17, [], None)
        get_endpoint_config.assert_called_once_with("clerk_local", "apiproxy", "gemini-3.1-flash-lite")
        agent_cls.assert_called_once_with(
            model_name="gemini-3.1-flash-lite",
            clerk_user_id="clerk_local",
            provider="builtin",
            task_id="task-1",
            task_manager=task_mgr,
            attribution=CallAttribution("recording_parse", task_id="task-1"),
        )

    def test_uses_has_any_files_for_validation(self, mock_ufh):
        """When no files exist, should raise ValueError."""
        mock_ufh.has_any_files.return_value = False

        from app.document_parsing.sidenote_handler import (
            generate_picture_descriptions_for_folder,
        )

        with pytest.raises(ValueError, match="No files found"):
            generate_picture_descriptions_for_folder(
                image_folder="/data/empty",
                splitter=lambda x: None,
                model="gpt-4o",
                provider="openai",
                task_id="t1",
                clerk_user_id="owner",
            )

        mock_ufh.has_any_files.assert_called_once_with("/data/empty", strict=True)


def test_explicit_clerk_user_id_is_used_without_reading_the_task_row(mock_ufh):
    from app.document_parsing.sidenote_handler import generate_picture_descriptions_for_folder

    manager = MagicMock()
    manager.get_task.side_effect = AssertionError("the task row is not read")
    with (
        patch(
            "app.llm.gpt_handler.gpt_handler.get_endpoint_config",
            return_value=SimpleNamespace(endpoint_id="openrouter"),
        ) as get_endpoint_config,
        patch("app.note_generation.picture_agent.PictureProcessingAgent") as agent,
    ):
        agent.return_value.process_folder.return_value = ({}, 0, [])
        generate_picture_descriptions_for_folder(
            "/data/frames", lambda f: (1, f), "m", "openrouter", "missing", "clerk_owner",
            task_mgr=manager,
        )
    get_endpoint_config.assert_called_once_with("clerk_owner", "openrouter", "m")
    assert agent.call_args.kwargs["clerk_user_id"] == "clerk_owner"
    manager.get_task.assert_not_called()


def _write_noise_jpeg(path, seed):
    import random

    rng = random.Random(seed)
    image = Image.new("L", (32, 32))
    image.putdata([rng.randrange(256) for _ in range(32 * 32)])
    image.convert("RGB").save(path, format="JPEG", quality=95)


class TestFrameDedupArtifacts:
    def _frames(self, tmp_path):
        frame_dir = tmp_path / "task-1" / "frames"
        frame_dir.mkdir(parents=True)
        _write_noise_jpeg(frame_dir / "frame_00_00.jpg", 1)
        _write_noise_jpeg(frame_dir / "frame_00_30.jpg", 1)
        _write_noise_jpeg(frame_dir / "frame_01_00.jpg", 2)
        return frame_dir, tmp_path / "task-1"

    @pytest.mark.parametrize("app_mode", ["clerk", "local"])
    def test_keeps_all_frame_files_and_registers_all_frames(self, tmp_path, monkeypatch, app_mode):
        monkeypatch.setattr(settings, "APP_MODE", app_mode)
        frame_dir, task_folder = self._frames(tmp_path)
        from app.document_parsing.sidenote_handler import dedup_frames
        from app.kernel.artifact_legacy import record_frame_lists

        record_frame_lists(
            str(task_folder),
            all_frames=["frame_00_00.jpg", "frame_00_30.jpg", "frame_01_00.jpg"],
        )
        registered, selected, warnings = dedup_frames(str(frame_dir), 5, task_id="t1")

        assert warnings == [] and selected == ["frame_00_00.jpg", "frame_01_00.jpg"]
        assert registered is not None
        assert sorted(path.name for path in frame_dir.glob("frame_*.jpg")) == [
            "frame_00_00.jpg",
            "frame_00_30.jpg",
            "frame_01_00.jpg",
        ]
        all_artifact, all_payload = read_json_artifact(str(task_folder), "recording.frames", "all")
        selected_artifact, selected_payload = read_json_artifact(str(task_folder), "recording.frames", "selected")
        assert all_payload == {"frames": ["frame_00_00.jpg", "frame_00_30.jpg", "frame_01_00.jpg"]}
        assert selected_payload == {"frames": ["frame_00_00.jpg", "frame_01_00.jpg"]}
        assert registered.id == selected_artifact.id
        assert any(
            ref.get("kind") == "recording.frames" and ref.get("key") == "all"
            for ref in selected_artifact.input_lineage["inputs"]
        )
        assert all_artifact.status == selected_artifact.status == "accepted"
        store = get_artifact_store()
        workspace = workspace_for_task_folder(str(task_folder))
        frames = store.list_heads(workspace, kind="recording.frame")
        assert sorted(artifact.key for artifact in frames) == ["frame_00_00.jpg", "frame_01_00.jpg"]
        assert store.head(workspace, "recording.frame", "frame_00_30.jpg") is None
        unselected = store.history(workspace, "recording.frame", "frame_00_30.jpg")
        assert len(unselected) == 1 and unselected[0].status == "superseded"


def test_frame_dedup_continues_when_artifact_registration_fails(tmp_path, monkeypatch):
    from app.document_parsing import sidenote_handler

    frame_dir = tmp_path / "task" / "frames"
    frame_dir.mkdir(parents=True)
    _write_noise_jpeg(frame_dir / "frame_00_00.jpg", 1)
    _write_noise_jpeg(frame_dir / "frame_00_30.jpg", 1)

    def fail(*_args, **_kwargs):
        raise RuntimeError("artifact store down")

    monkeypatch.setattr(settings, "APP_MODE", "local")
    monkeypatch.setattr(sidenote_handler, "record_frame_lists", fail)
    monkeypatch.setattr(sidenote_handler, "record_frame_files", fail)

    registered, selected, warnings = sidenote_handler.dedup_frames(str(frame_dir), 5, task_id="t1")

    assert registered is None
    assert warnings == []
    assert selected == ["frame_00_00.jpg"]
    assert sorted(path.name for path in frame_dir.glob("frame_*.jpg")) == [
        "frame_00_00.jpg",
        "frame_00_30.jpg",
    ]


def test_page_analysis_llm_stage_does_not_block_rewind(data_tmp_path, monkeypatch):
    import os
    import threading
    from pathlib import Path
    from types import SimpleNamespace
    from unittest.mock import MagicMock

    from app.document_parsing import sidenote_handler
    from app.kernel.artifacts import workspace_for_task_folder
    from app.kernel.checkpoints import rewind_checkpoint
    from app.note_generation import picture_agent

    store = get_artifact_store()
    folder = data_tmp_path / "task-1"
    workspace = workspace_for_task_folder(str(folder))
    image_folder = Path(folder) / "slides_img"
    image_folder.mkdir(parents=True)
    (image_folder / "page_001.jpg").write_bytes(b"image")

    v1 = {"page_001": {"summary": "v1"}}
    v2 = {"page_001": {"summary": "v2"}}
    store.put_json(workspace, "slides.page_analysis", "all_pages", v1, writer_type="user", writer_id="alice")
    checkpoint = next(
        record
        for record in store.list_workspace_checkpoints(workspace)
        if record.artifact_kind == "slides.page_analysis" and record.version_after == 1
    )
    store.put_json(workspace, "slides.page_analysis", "all_pages", v2, writer_type="user", writer_id="alice")

    llm_entered = threading.Event()
    release_llm = threading.Event()
    errors: list[BaseException] = []

    def blocking_process_image(self, state):
        llm_entered.set()
        release_llm.wait(timeout=10)
        page_key = os.path.splitext(os.path.basename(state["current_image_path"]))[0]
        return state["current_image_index"], page_key, {"detailed_markdown": "new"}, 3

    monkeypatch.setattr(
        picture_agent,
        "get_chat_service",
        lambda *_a, **_k: SimpleNamespace(provider_id="builtin"),
    )
    monkeypatch.setattr(picture_agent.PictureProcessingAgent, "_process_image_task", blocking_process_image)
    monkeypatch.setattr(
        sidenote_handler.gpt_handler,
        "get_endpoint_config",
        lambda *_a, **_k: SimpleNamespace(driver="openai_chat", api_key="key", base_url="http://llm", endpoint_id="builtin"),
    )
    task_manager = MagicMock()
    task_manager.get_task.return_value = SimpleNamespace(clerk_user_id="clerk_alice")

    def run_writer():
        try:
            sidenote_handler.generate_picture_descriptions_for_folder(
                str(image_folder),
                lambda name: (1, name) if name.endswith(".jpg") else None,
                "model",
                "builtin",
                "task-1",
                "clerk_alice",
                task_mgr=task_manager,
            )
        except BaseException as exc:
            errors.append(exc)

    writer = threading.Thread(target=run_writer)
    writer.start()
    assert llm_entered.wait(timeout=5)

    rewind_done = threading.Event()
    rewind_errors: list[BaseException] = []

    def run_rewind():
        try:
            rewind_checkpoint(checkpoint.id, workspace=workspace)
        except BaseException as exc:
            rewind_errors.append(exc)
        finally:
            rewind_done.set()

    rewind_thread = threading.Thread(target=run_rewind)
    rewind_thread.start()
    completed_during_llm = rewind_done.wait(timeout=1)
    release_llm.set()
    writer.join(timeout=10)
    rewind_thread.join(timeout=10)

    try:
        assert completed_during_llm, "rewind must not wait for the page-analysis LLM stage"
        assert errors == []
        assert rewind_errors == []
    finally:
        store.delete_workspaces([workspace])
