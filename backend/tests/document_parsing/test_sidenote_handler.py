"""Tests for sidenote_handler S3-aware file operations."""

from types import SimpleNamespace
from unittest.mock import MagicMock, call, patch

import pytest
from PIL import Image

from app.core.config import settings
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


class TestPictureDescriptions:
    """The image description recipes resolve the account and endpoint from their run options."""

    def test_recording_descriptions_resolve_the_endpoint_from_the_account_and_provider(self, data_tmp_path):
        from dataclasses import replace

        from app.document_parsing.helpers import frame_splitter
        from app.document_parsing.image_descriptions import Selection, image_options
        from app.document_parsing.recording_recipes import RecordingInputs, run_screenshots
        from app.document_parsing.task_specs import ScreenshotSpec
        from app.gateway.capabilities import Capability
        from app.llm import gpt_handler as gpt_module

        task = data_tmp_path / "task"
        frames = task / "frames"
        frames.mkdir(parents=True)
        _write_noise_jpeg(frames / "frame_00_00.jpg", 1)
        provider_config = SimpleNamespace(
            endpoint_id="builtin",
            driver="openai_chat",
            api_key="configured-key",
            base_url="http://host.docker.internal:8317/v1",
        )
        service = MagicMock(provider_id="builtin")
        service.generate_response.return_value = {
            "choices": [{"message": {"content": "Description"}}],
            "usage": {"prompt_tokens": 10, "completion_tokens": 7},
        }
        options = replace(
            image_options(
                clerk_user_id="clerk_local",
                task_id="task-1",
                model="gemini-3.1-flash-lite",
                provider="apiproxy",
            ),
            retry_wait=0,
        )

        with (
            patch.object(gpt_module, "get_endpoint_config", return_value=provider_config) as get_endpoint_config,
            patch.object(gpt_module, "get_chat_service", return_value=service) as get_chat_service,
        ):
            result = run_screenshots(
                RecordingInputs(str(task / "lecture.mp4"), ScreenshotSpec()),
                options,
                given={"select": Selection(str(frames), frame_splitter, ["frame_00_00.jpg"])},
            )

        assert result.total_tokens == 17
        get_endpoint_config.assert_called_once_with("clerk_local", "apiproxy", "gemini-3.1-flash-lite")
        get_chat_service.assert_called_once()
        args = get_chat_service.call_args
        assert args.args == ("clerk_local", "builtin", "gemini-3.1-flash-lite", Capability.VISION)
        attribution = args.kwargs["attribution"]
        assert (attribution.purpose, attribution.task_id) == ("recording_parse", "task-1")

    def test_describing_a_folder_without_slides_raises_value_error(self, tmp_path):
        from dataclasses import replace

        from app.document_parsing.image_descriptions import image_options
        from app.document_parsing.slides_recipe import SlidesInputs, run_slides
        from app.document_parsing.task_specs import SlidesSpec

        task = tmp_path / "task"
        (task / "slides_img").mkdir(parents=True)
        options = replace(
            image_options(clerk_user_id="owner", task_id="t1", model="gpt-4o", provider="openai"),
            retry_wait=0,
        )

        with pytest.raises(ValueError, match="No files found"):
            run_slides(SlidesInputs(str(task), [], [], SlidesSpec()), options)


def test_slide_descriptions_use_the_explicit_account_without_reading_the_task_row(data_tmp_path):
    from dataclasses import replace

    from app.document_parsing.helpers import slide_splitter
    from app.document_parsing.image_descriptions import Selection, image_options
    from app.document_parsing.slides_recipe import SlidesInputs, run_slides
    from app.document_parsing.task_service import task_manager
    from app.document_parsing.task_specs import SlidesSpec
    from app.llm import gpt_handler as gpt_module

    task = data_tmp_path / "task"
    slides = task / "slides_img"
    slides.mkdir(parents=True)
    (slides / "page_001.png").write_bytes(b"image")
    service = MagicMock(provider_id="openrouter")
    service.generate_response.return_value = {
        "choices": [{"message": {"content": "Description"}}],
        "usage": {"prompt_tokens": 1, "completion_tokens": 1},
    }
    options = replace(
        image_options(clerk_user_id="clerk_owner", task_id="missing", model="m", provider="openrouter"),
        retry_wait=0,
    )
    with (
        patch.object(
            task_manager, "get_task", side_effect=AssertionError("the task row is not read")
        ) as get_task,
        patch.object(
            gpt_module, "get_endpoint_config", return_value=SimpleNamespace(endpoint_id="openrouter")
        ) as get_endpoint_config,
        patch.object(gpt_module, "get_chat_service", return_value=service) as get_chat_service,
    ):
        run_slides(
            SlidesInputs(str(task), [], [], SlidesSpec()),
            options,
            given={"select": Selection(str(slides), slide_splitter, ["page_001.png"])},
        )
        get_task.assert_not_called()

    get_endpoint_config.assert_called_once_with("clerk_owner", "openrouter", "m")
    assert get_chat_service.call_args.args[:2] == ("clerk_owner", "openrouter")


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
    import threading
    from dataclasses import replace
    from pathlib import Path

    from app.document_parsing.image_descriptions import Selection, image_options
    from app.document_parsing.slides_recipe import SlidesInputs, run_slides
    from app.document_parsing.task_specs import SlidesSpec
    from app.kernel.artifacts import workspace_for_task_folder
    from app.kernel.checkpoints import rewind_checkpoint
    from app.llm import gpt_handler as gpt_module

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

    def blocking_generate_response(*_args, **_kwargs):
        llm_entered.set()
        release_llm.wait(timeout=10)
        return {
            "choices": [{"message": {"content": "new"}}],
            "usage": {"prompt_tokens": 1, "completion_tokens": 2},
        }

    service = SimpleNamespace(provider_id="builtin", generate_response=MagicMock(side_effect=blocking_generate_response))
    monkeypatch.setattr(gpt_module, "get_endpoint_config", lambda *_a, **_k: SimpleNamespace(endpoint_id="builtin"))
    monkeypatch.setattr(gpt_module, "get_chat_service", lambda *_a, **_k: service)
    options = replace(
        image_options(
            clerk_user_id="clerk_alice",
            task_id="task-1",
            model="model",
            provider="builtin",
        ),
        retry_wait=0,
    )

    def run_writer():
        try:
            run_slides(
                SlidesInputs(str(folder), [], [], SlidesSpec()),
                options,
                given={
                    "select": Selection(
                        str(image_folder),
                        lambda name: (1, name) if name.endswith(".jpg") else None,
                        ["page_001.jpg"],
                    )
                },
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
