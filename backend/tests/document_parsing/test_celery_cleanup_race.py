"""Regression tests for shared task-folder cleanup timing."""

from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

from app.document_parsing.task_service import TaskStatus, TaskType


class TestSafeCleanupWorkDir:
    """Ensure shared work dirs survive until sibling work is done."""

    def test_defers_cleanup_when_same_folder_has_active_sibling_without_workflow_links(self):
        from app.document_parsing.celery_tasks import _safe_cleanup_work_dir

        current_task = SimpleNamespace(
            id="slides-task",
            clerk_user_id="clerk_testuser",
            short_id="26-03-31-23-21-369389",
            status=TaskStatus.COMPLETED,
            type=TaskType.SLIDES,
            result={"workflow": {"task_folder": "26-03-31-23-21-369389"}},
        )
        active_sibling = SimpleNamespace(
            id="recording-task",
            status=TaskStatus.PROCESSING,
            type=TaskType.RECORDING,
        )

        with (
            patch("app.document_parsing.celery_tasks.task_manager.get_task", return_value=current_task),
            patch(
                "app.document_parsing.celery_tasks.task_manager.get_incomplete_tasks_by_folder",
                return_value=[active_sibling],
            ),
            patch("app.document_parsing.celery_tasks._cleanup_work_dir") as mock_cleanup,
        ):
            _safe_cleanup_work_dir("slides-task", "/tmp/shared-work-dir")

        mock_cleanup.assert_not_called()

    def test_cleans_up_when_same_folder_has_no_active_siblings(self):
        from app.document_parsing.celery_tasks import _safe_cleanup_work_dir

        current_task = SimpleNamespace(
            id="recording-task",
            clerk_user_id="clerk_testuser",
            short_id="26-03-31-23-21-369389",
            status=TaskStatus.COMPLETED,
            type=TaskType.RECORDING,
            result={"workflow": {"task_folder": "26-03-31-23-21-369389"}},
        )

        with (
            patch("app.document_parsing.celery_tasks.task_manager.get_task", return_value=current_task),
            patch(
                "app.document_parsing.celery_tasks.task_manager.get_incomplete_tasks_by_folder",
                return_value=[],
            ),
            patch("app.document_parsing.celery_tasks._cleanup_work_dir") as mock_cleanup,
        ):
            _safe_cleanup_work_dir("recording-task", "/tmp/shared-work-dir")

        mock_cleanup.assert_called_once_with("/tmp/shared-work-dir")

    def test_ignores_pending_note_generation_when_cleaning_parse_work_dir(self):
        from app.document_parsing.celery_tasks import _safe_cleanup_work_dir

        current_task = SimpleNamespace(
            id="recording-task",
            clerk_user_id="clerk_testuser",
            short_id="26-03-31-23-21-369389",
            status=TaskStatus.COMPLETED,
            type=TaskType.RECORDING,
            result={"workflow": {"task_folder": "26-03-31-23-21-369389"}},
        )

        with (
            patch("app.document_parsing.celery_tasks.task_manager.get_task", return_value=current_task),
            patch(
                "app.document_parsing.celery_tasks.task_manager.get_incomplete_tasks_by_folder",
                return_value=[],
            ) as mock_get_incomplete,
            patch("app.document_parsing.celery_tasks._cleanup_work_dir") as mock_cleanup,
        ):
            _safe_cleanup_work_dir("recording-task", "/tmp/shared-work-dir")

        mock_cleanup.assert_called_once_with("/tmp/shared-work-dir")
        assert mock_get_incomplete.call_args.kwargs["task_types"] == [TaskType.SLIDES, TaskType.RECORDING]


def test_the_work_dir_is_released_before_the_note_task_can_download_into_it(tmp_path):
    from app.document_parsing import celery_tasks

    work_dir = tmp_path / "task"
    work_dir.mkdir()
    task = SimpleNamespace(
        id="slides-task",
        clerk_user_id=None,
        short_id="task",
        status=TaskStatus.PROCESSING,
        progress=95,
        type=TaskType.SLIDES,
        result={},
    )
    present_at_trigger = []

    with (
        patch.object(celery_tasks.task_manager, "get_task", return_value=task),
        patch.object(celery_tasks.task_manager, "update_task_status"),
        patch.object(celery_tasks, "_get_task_or_cancel", return_value=task),
        patch.object(celery_tasks, "_upload_dir_to_s3"),
        patch.object(celery_tasks, "_update_task_storage"),
        patch.object(
            celery_tasks,
            "_maybe_trigger_note_generation",
            side_effect=lambda _task_id: present_at_trigger.append(work_dir.exists()),
        ),
    ):
        celery_tasks._finish_stage_task("slides-task", None, "prefix", str(work_dir), kind="Slides")

    assert present_at_trigger == [False]


def test_upload_skips_the_note_transcription_chunks_and_staged_media(tmp_path):
    from app.document_parsing import celery_tasks

    work_dir = tmp_path / "task"
    chunk = work_dir / ".artifacts" / "transcript_chunks" / "chunk_00000.json"
    chunk.parent.mkdir(parents=True)
    chunk.write_text("{}", encoding="utf-8")
    transcript = work_dir / "transcription.vtt"
    transcript.write_text("WEBVTT\n", encoding="utf-8")
    published = ["slides_img/page_001.png", "frames/frame_00_00.jpg", "My lecture.mp3", "slides_img/page.md"]
    # The note was renamed on the server; the copy from before the rename is still on this machine.
    renamed_away = ["note.md", "note.html"]
    interrupted = [
        ".skiplec-slides-old/page_001.png",
        "nested/.skiplec-frames-old/tmp_0001.jpg",
        ".skiplec-old.mp3",
        "nested/.skiplec-old.log",
    ]
    for name in published + renamed_away + interrupted:
        path = work_dir / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(b"media")
    uploaded: list[str] = []

    class FakeS3:
        def upload_file(self, local_path, key, content_type=None):
            uploaded.append(Path(local_path).relative_to(work_dir).as_posix())
            return True

    keys = celery_tasks._upload_dir_to_s3(FakeS3(), str(work_dir), "users/u/tasks/t")

    expected = sorted([*published, "transcription.vtt"])
    assert sorted(uploaded) == expected
    assert sorted(keys) == [f"users/u/tasks/t/{name}" for name in expected]
