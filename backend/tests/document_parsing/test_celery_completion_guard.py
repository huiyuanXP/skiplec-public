"""Celery worker outcomes: a task is COMPLETED only after its artifacts are stored.

The tests run the real Celery task functions against the real task store, with a fake
object store (no patching of the upload helper) and a fake processor that writes
artifacts into the real work directory.
"""

import uuid
from pathlib import Path

import pytest
from sqlmodel import Session

from app.core.db import engine
from app.core.db_models import TaskJob
from app.document_parsing import celery_tasks, helpers, processors
from app.document_parsing.task_service import TaskStatus, TaskType, task_manager
from tests.conftest import UNIFIED_TEST_USER_CLERK_ID

USERNAME = "testuser"


class FakeS3:
    """Object store whose uploads can fail the way S3Service reports it (False)."""

    bucket_name = "fake-bucket"

    def __init__(self, *, reject_suffix: str | None = None, raise_error: Exception | None = None):
        self.reject_suffix = reject_suffix
        self.raise_error = raise_error
        self.uploaded: dict[str, bytes] = {}

    def upload_file(self, local_path, key, content_type=None, **_kwargs) -> bool:
        if self.raise_error is not None:
            raise self.raise_error
        if self.reject_suffix and key.endswith(self.reject_suffix):
            return False
        self.uploaded[key] = Path(local_path).read_bytes()
        return True


class Worker:
    """Wires the Celery task functions to a tmp work dir, a fake store and fake processors."""

    def __init__(self, monkeypatch, tmp_path, unified_test_user):
        self.tmp_path = tmp_path
        self.folder = f"folder-{uuid.uuid4().hex[:8]}"
        self.s3 = FakeS3()
        self.downloads: list[str] = []
        self.created: list[str] = []
        self.processor_behavior = self.finish_deferred
        monkeypatch.setattr(celery_tasks, "get_data_dir", lambda: str(tmp_path))
        monkeypatch.setattr(celery_tasks, "S3Service", lambda *a, **k: self.s3)
        monkeypatch.setattr(celery_tasks, "_download_to_dir", self._download)
        monkeypatch.setattr(celery_tasks, "process_recording_task", self._process)
        monkeypatch.setattr(celery_tasks, "process_slides_task", self._process)

    @property
    def work_dir(self) -> Path:
        return self.tmp_path / "users" / USERNAME / "tasks" / self.folder

    def new_task(self, task_type=TaskType.RECORDING, status=TaskStatus.PENDING) -> str:
        task = task_manager.create_task(
            task_type=task_type,
            model="gpt-4",
            original_filename="lecture.mp4",
            clerk_user_id=UNIFIED_TEST_USER_CLERK_ID,
            short_id=self.folder,
        )
        self.created.append(task.id)
        task_manager.update_task_status(task.id, status)
        return task.id

    def _download(self, s3, key, dest_dir, **_kwargs) -> str:
        self.downloads.append(key)
        Path(dest_dir).mkdir(parents=True, exist_ok=True)
        path = Path(dest_dir) / Path(key).name
        path.write_bytes(b"input")
        return str(path)

    async def _process(self, task_id, *_args, **_kwargs):
        await self.processor_behavior(task_id)

    # Processor behaviours -------------------------------------------------
    async def finish_deferred(self, task_id):
        (self.work_dir / "frames").mkdir(parents=True, exist_ok=True)
        (self.work_dir / "frames" / "frame_1.png").write_bytes(b"png")
        (self.work_dir / "transcript.json").write_bytes(b"{}")
        task_manager.update_task_status(task_id, TaskStatus.PROCESSING, progress=99, result={"status": "success"})

    def run_recording(self, task_id: str) -> str:
        return celery_tasks.celery_process_recording_task(
            task_id=task_id,
            file_key=f"users/{USERNAME}/tasks/{self.folder}/files/lecture.mp4",
            model="gpt-4",
            original_filename="lecture.mp4",
            subtitle_key=None,
            username=USERNAME,
            task_folder=self.folder,
            provider="builtin",
        )

    def run_slides(self, task_id: str) -> str:
        return celery_tasks.celery_process_slides_task(
            task_id=task_id,
            file_keys=[f"users/{USERNAME}/tasks/{self.folder}/files/slides.pdf"],
            model="gpt-4",
            original_filenames=["slides.pdf"],
            username=USERNAME,
            task_folder=self.folder,
            provider="builtin",
        )

    def cleanup(self):
        with Session(engine) as session:
            for task_id in self.created:
                job = session.get(TaskJob, task_id)
                if job:
                    session.delete(job)
            session.commit()


@pytest.fixture
def worker(monkeypatch, tmp_path, unified_test_user):
    harness = Worker(monkeypatch, tmp_path, unified_test_user)
    yield harness
    harness.cleanup()


def _stored(task_id):
    return task_manager.get_task(task_id)


class TestCompletionGuard:
    """COMPLETED is written only at the deferred-processing checkpoint."""

    def test_does_not_mark_completed_when_progress_below_99(self, worker):
        task_id = worker.new_task()

        async def stalls_at_17(task):
            task_manager.update_task_status(task, TaskStatus.PROCESSING, progress=17)

        worker.processor_behavior = stalls_at_17

        worker.run_recording(task_id)

        assert _stored(task_id).status == TaskStatus.PROCESSING

    def test_marks_completed_and_releases_the_work_dir_after_a_full_upload(self, worker):
        task_id = worker.new_task()

        worker.run_recording(task_id)

        stored = _stored(task_id)
        assert stored.status == TaskStatus.COMPLETED
        assert stored.progress == 100
        prefix = f"users/{USERNAME}/tasks/{worker.folder}/"
        assert set(worker.s3.uploaded) >= {f"{prefix}frames/frame_1.png", f"{prefix}transcript.json"}
        assert not worker.work_dir.exists()

    @pytest.mark.parametrize("run", ["run_recording", "run_slides"])
    def test_a_redelivered_completed_task_keeps_the_stored_results(self, worker, monkeypatch, run):
        """The leftover work dir predates any image retry the user has made since."""
        task_id = worker.new_task(
            TaskType.RECORDING if run == "run_recording" else TaskType.SLIDES, status=TaskStatus.COMPLETED
        )
        worker.work_dir.mkdir(parents=True)
        (worker.work_dir / "all_pages.json").write_bytes(b"{}")
        reconciled = []
        monkeypatch.setattr(celery_tasks, "_maybe_trigger_note_generation", reconciled.append)

        async def already_completed(_task):
            return None

        worker.processor_behavior = already_completed

        getattr(worker, run)(task_id)

        assert worker.s3.uploaded == {}
        assert _stored(task_id).status == TaskStatus.COMPLETED
        assert not worker.work_dir.exists()
        assert reconciled == [task_id]


class TestUploadFailure:
    @pytest.mark.parametrize("run", ["run_recording", "run_slides"])
    def test_a_rejected_upload_fails_the_task_and_keeps_the_only_copy(self, worker, run):
        task_type = TaskType.RECORDING if run == "run_recording" else TaskType.SLIDES
        task_id = worker.new_task(task_type)
        worker.s3.reject_suffix = "transcript.json"

        getattr(worker, run)(task_id)

        stored = _stored(task_id)
        assert stored.status == TaskStatus.FAILED
        assert "upload" in stored.error_message.lower()
        assert (worker.work_dir / "transcript.json").read_bytes() == b"{}"
        assert (worker.work_dir / "frames" / "frame_1.png").exists()

    def test_an_exception_while_uploading_fails_the_task(self, worker):
        task_id = worker.new_task()
        worker.s3.raise_error = ConnectionError("S3 unreachable")

        worker.run_recording(task_id)

        stored = _stored(task_id)
        assert stored.status == TaskStatus.FAILED
        assert "S3 unreachable" in stored.error_message
        assert worker.work_dir.exists()


class TestUnexpectedFailure:
    @pytest.mark.parametrize("run", ["run_recording", "run_slides"])
    def test_any_exception_from_the_processor_fails_the_task(self, worker, run):
        task_type = TaskType.RECORDING if run == "run_recording" else TaskType.SLIDES
        task_id = worker.new_task(task_type)

        async def explodes(_task):
            (worker.work_dir / "partial.json").write_bytes(b"{}")
            raise KeyError("unexpected")

        worker.processor_behavior = explodes

        getattr(worker, run)(task_id)

        stored = _stored(task_id)
        assert stored.status == TaskStatus.FAILED
        assert stored.error_message
        assert worker.s3.uploaded == {}
        assert (worker.work_dir / "partial.json").exists()

    def test_a_failure_the_processor_already_recorded_keeps_the_work_dir_without_uploading(self, worker):
        task_id = worker.new_task()

        async def reports_failure(task):
            (worker.work_dir / "partial.json").write_bytes(b"{}")
            task_manager.update_task_status(task, TaskStatus.FAILED, error_message="LLM quota exhausted")

        worker.processor_behavior = reports_failure

        worker.run_recording(task_id)

        stored = _stored(task_id)
        assert stored.status == TaskStatus.FAILED
        assert stored.error_message == "LLM quota exhausted"
        assert worker.s3.uploaded == {}
        assert (worker.work_dir / "partial.json").exists()

    def test_a_failed_prerequisite_fails_the_note_task_of_the_workflow(self, worker):
        slides_id = worker.new_task(TaskType.SLIDES)
        recording_id = worker.new_task(TaskType.RECORDING)
        note_id = worker.new_task(TaskType.NOTE_GENERATION)
        workflow = {
            "workflow": {
                "slides_task_id": slides_id,
                "recording_task_id": recording_id,
                "note_task_id": note_id,
                "task_folder": worker.folder,
            }
        }
        for tid in (slides_id, recording_id, note_id):
            task_manager.update_task_status(tid, TaskStatus.PENDING, result=workflow)

        async def explodes(_task):
            raise ValueError("boom")

        worker.processor_behavior = explodes

        worker.run_recording(recording_id)

        assert _stored(recording_id).status == TaskStatus.FAILED
        assert _stored(note_id).status == TaskStatus.FAILED


class TestCancellation:
    def test_a_task_cancelled_while_processing_uploads_nothing_and_stays_cancelled(self, worker):
        task_id = worker.new_task()

        async def cancelled_mid_run(task):
            (worker.work_dir / "frames").mkdir(parents=True, exist_ok=True)
            (worker.work_dir / "frames" / "frame_1.png").write_bytes(b"png")
            task_manager.update_task_status(task, TaskStatus.CANCELLED)
            task_manager.update_task_status(task, TaskStatus.PROCESSING, progress=99)

        worker.processor_behavior = cancelled_mid_run

        worker.run_recording(task_id)

        stored = _stored(task_id)
        assert stored.status == TaskStatus.CANCELLED
        assert worker.s3.uploaded == {}

    def test_a_task_cancelled_before_the_worker_starts_is_not_run(self, worker):
        task_id = worker.new_task(status=TaskStatus.CANCELLED)
        ran = []

        async def should_not_run(task):
            ran.append(task)

        worker.processor_behavior = should_not_run

        worker.run_recording(task_id)

        assert ran == []
        assert worker.downloads == []
        assert _stored(task_id).status == TaskStatus.CANCELLED

    def test_a_task_cancelled_during_download_is_not_processed(self, worker, monkeypatch):
        task_id = worker.new_task()
        ran = []

        def download_then_cancel(s3, key, dest_dir, **_kwargs):
            task_manager.update_task_status(task_id, TaskStatus.CANCELLED)
            return worker._download(s3, key, dest_dir)

        async def should_not_run(task):
            ran.append(task)

        monkeypatch.setattr(celery_tasks, "_download_to_dir", download_then_cancel)
        worker.processor_behavior = should_not_run

        worker.run_recording(task_id)

        assert ran == []
        assert _stored(task_id).status == TaskStatus.CANCELLED

    def test_a_deleted_task_record_stops_the_worker_before_uploading(self, worker):
        task_id = worker.new_task()

        async def folder_deleted_mid_run(task):
            await worker.finish_deferred(task)
            with Session(engine) as session:
                session.delete(session.get(TaskJob, task))
                session.commit()

        worker.processor_behavior = folder_deleted_mid_run

        worker.run_recording(task_id)

        assert worker.s3.uploaded == {}


class TestNoteGenerationWorker:
    def test_an_exception_while_generating_fails_the_note_task(self, worker, monkeypatch):
        note_id = worker.new_task(TaskType.NOTE_GENERATION)
        slides_id = worker.new_task(TaskType.SLIDES)
        recording_id = worker.new_task(TaskType.RECORDING)

        async def explodes(*_args, **_kwargs):
            raise RuntimeError("note model unavailable")

        monkeypatch.setattr(celery_tasks, "generate_note_task", explodes)

        celery_tasks.celery_generate_notes_task(
            slides_task_id=slides_id,
            recording_task_id=recording_id,
            task_folder=worker.folder,
            model="gpt-4",
            username=USERNAME,
            language="中文",
            note_task_id=note_id,
        )

        stored = _stored(note_id)
        assert stored.status == TaskStatus.FAILED
        assert "note model unavailable" in stored.error_message

    def test_a_cancelled_note_task_is_not_generated(self, worker, monkeypatch):
        note_id = worker.new_task(TaskType.NOTE_GENERATION, status=TaskStatus.CANCELLED)
        ran = []

        async def should_not_run(*_args, **_kwargs):
            ran.append(1)

        monkeypatch.setattr(celery_tasks, "generate_note_task", should_not_run)

        celery_tasks.celery_generate_notes_task(
            slides_task_id="s",
            recording_task_id="r",
            task_folder=worker.folder,
            model="gpt-4",
            username=USERNAME,
            language="中文",
            note_task_id=note_id,
        )

        assert ran == []
        assert _stored(note_id).status == TaskStatus.CANCELLED


    def test_a_redelivered_completed_note_is_not_generated_again(self, worker, monkeypatch):
        note_id = worker.new_task(TaskType.NOTE_GENERATION, status=TaskStatus.COMPLETED)
        slides_id = worker.new_task(TaskType.SLIDES, status=TaskStatus.COMPLETED)
        recording_id = worker.new_task(TaskType.RECORDING, status=TaskStatus.COMPLETED)
        generated = []
        monkeypatch.setattr(processors, "needs_s3_download", lambda *_args: generated.append(1))
        monkeypatch.setattr(helpers, "get_user_id_by_username", lambda _name: UNIFIED_TEST_USER_CLERK_ID)

        celery_tasks.celery_generate_notes_task(
            slides_task_id=slides_id,
            recording_task_id=recording_id,
            task_folder=worker.folder,
            model="gpt-4",
            username=USERNAME,
            language="中文",
            note_task_id=note_id,
        )

        assert generated == []
        assert _stored(note_id).status == TaskStatus.COMPLETED


class TestMonolithicCombinedWorker:
    def test_an_upload_failure_fails_every_unfinished_task_and_keeps_the_work_dir(self, worker, monkeypatch):
        slides_id = worker.new_task(TaskType.SLIDES)
        recording_id = worker.new_task(TaskType.RECORDING)
        note_id = worker.new_task(TaskType.NOTE_GENERATION)
        worker.s3.reject_suffix = "transcript.json"

        async def note(*_args, **_kwargs):
            task_manager.update_task_status(note_id, TaskStatus.PROCESSING, progress=90)

        monkeypatch.setattr(celery_tasks.task_registry, "should_dispatch_subtasks", lambda _name: False)
        monkeypatch.setattr(celery_tasks, "wait_and_generate_note_task", note)

        celery_tasks.celery_process_slides_and_recording_task(
            slides_task_id=slides_id,
            recording_task_id=recording_id,
            note_task_id=note_id,
            slides_file_keys=[f"users/{USERNAME}/tasks/{worker.folder}/files/slides.pdf"],
            recording_file_key=f"users/{USERNAME}/tasks/{worker.folder}/files/lecture.mp4",
            subtitle_key=None,
            model="gpt-4",
            username=USERNAME,
            language="中文",
            task_folder=worker.folder,
        )

        for tid in (slides_id, recording_id, note_id):
            assert _stored(tid).status == TaskStatus.FAILED
        assert (worker.work_dir / "transcript.json").exists()

    def test_a_cancelled_workflow_is_not_processed(self, worker, monkeypatch):
        slides_id = worker.new_task(TaskType.SLIDES, status=TaskStatus.CANCELLED)
        recording_id = worker.new_task(TaskType.RECORDING, status=TaskStatus.CANCELLED)
        note_id = worker.new_task(TaskType.NOTE_GENERATION, status=TaskStatus.CANCELLED)
        monkeypatch.setattr(celery_tasks.task_registry, "should_dispatch_subtasks", lambda _name: False)

        celery_tasks.celery_process_slides_and_recording_task(
            slides_task_id=slides_id,
            recording_task_id=recording_id,
            note_task_id=note_id,
            slides_file_keys=["k.pdf"],
            recording_file_key="r.mp4",
            subtitle_key=None,
            model="gpt-4",
            username=USERNAME,
            language="中文",
            task_folder=worker.folder,
        )

        assert worker.downloads == []
        assert worker.s3.uploaded == {}
