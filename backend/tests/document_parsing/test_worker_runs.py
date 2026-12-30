"""Worker run IDs: a superseded run stops without writing, uploading or saving notes."""

import threading
import uuid
from contextlib import contextmanager
from functools import partial
from pathlib import Path
from types import SimpleNamespace

import pytest
from sqlmodel import Session

from app.core.db import engine
from app.core.db_models import TaskJob
from app.document_parsing import celery_tasks, execution, helpers, processors
from app.document_parsing.task_service import (
    TaskStatus,
    TaskStoreUnavailableError,
    TaskType,
    task_manager,
)
from tests.conftest import UNIFIED_TEST_USER_CLERK_ID
from tests.note_generation.test_chaptered_writer import _outline, _slides_task
from tests.note_generation.test_generation_recipe import Model, patched_model

USERNAME = "testuser"


class FakeS3:
    bucket_name = "fake-bucket"

    def __init__(self):
        self.uploaded: dict[str, bytes] = {}

    def upload_file(self, local_path, key, content_type=None, **_kwargs) -> bool:
        self.uploaded[key] = Path(local_path).read_bytes()
        return True


class Worker:
    """Wires real Celery task bodies to a tmp work dir, a fake store and fake processors."""

    def __init__(self, monkeypatch, tmp_path):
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

    def store_run(self, task_id: str, run_id: str, *, status: TaskStatus = TaskStatus.PENDING) -> None:
        assert task_manager.update_task_status(
            task_id, status, result={"execution": {"backend": "celery", "run_id": run_id}}
        )

    def _download(self, s3, key, dest_dir, **_kwargs) -> str:
        self.downloads.append(key)
        Path(dest_dir).mkdir(parents=True, exist_ok=True)
        path = Path(dest_dir) / Path(key).name
        path.write_bytes(b"input")
        return str(path)

    async def _process(self, task_id, *_args, **_kwargs):
        await self.processor_behavior(task_id)

    async def finish_deferred(self, task_id):
        (self.work_dir / "frames").mkdir(parents=True, exist_ok=True)
        (self.work_dir / "frames" / "frame_1.png").write_bytes(b"png")
        (self.work_dir / "transcript.json").write_bytes(b"{}")
        task_manager.update_task_status(task_id, TaskStatus.PROCESSING, progress=99)

    def _kwargs(self, run: str, task_id: str) -> dict:
        if run == "run_recording":
            return {
                "task_id": task_id,
                "file_key": f"users/{USERNAME}/tasks/{self.folder}/files/lecture.mp4",
                "model": "gpt-4",
                "original_filename": "lecture.mp4",
                "subtitle_key": None,
                "username": USERNAME,
                "task_folder": self.folder,
                "provider": "builtin",
            }
        return {
            "task_id": task_id,
            "file_keys": [f"users/{USERNAME}/tasks/{self.folder}/files/slides.pdf"],
            "model": "gpt-4",
            "original_filenames": ["slides.pdf"],
            "username": USERNAME,
            "task_folder": self.folder,
            "provider": "builtin",
        }

    def apply(self, run: str, task_id: str, message_id: str) -> str:
        task = (
            celery_tasks.celery_process_recording_task
            if run == "run_recording"
            else celery_tasks.celery_process_slides_task
        )
        return task.apply(kwargs=self._kwargs(run, task_id), task_id=message_id).get()

    def cleanup(self):
        with Session(engine) as session:
            for task_id in self.created:
                job = session.get(TaskJob, task_id)
                if job:
                    session.delete(job)
            session.commit()


@pytest.fixture
def worker(monkeypatch, tmp_path, unified_test_user):
    harness = Worker(monkeypatch, tmp_path)
    yield harness
    harness.cleanup()


def _stored(task_id: str):
    return task_manager.get_task(task_id)


def _store_new_run_from_another_process(task_id: str, run_id: str) -> None:
    """Write a retry's execution row directly, as the API process does."""
    with Session(engine) as session:
        job = session.get(TaskJob, task_id)
        assert job is not None
        job.status = TaskStatus.PENDING.value
        job.progress = 0
        job.error_message = None
        job.result = {**(job.result or {}), "execution": {"backend": "celery", "run_id": run_id}}
        session.add(job)
        session.commit()


class TestSupersededRun:
    def test_an_old_message_id_does_no_work_when_a_new_run_is_stored(self, worker):
        task_id = worker.new_task()
        worker.store_run(task_id, "run-new")
        ran = []

        async def should_not_run(_task):
            ran.append(1)

        worker.processor_behavior = should_not_run

        worker.apply("run_recording", task_id, "run-old")

        stored = _stored(task_id)
        assert ran == []
        assert worker.downloads == []
        assert worker.s3.uploaded == {}
        assert (stored.status, stored.progress) == (TaskStatus.PENDING, 0)
        assert stored.result["execution"]["run_id"] == "run-new"

    @pytest.mark.parametrize("run", ["run_recording", "run_slides"])
    def test_an_old_worker_stops_midway_without_uploading_or_writing(self, worker, run):
        task_type = TaskType.RECORDING if run == "run_recording" else TaskType.SLIDES
        task_id = worker.new_task(task_type)
        worker.store_run(task_id, "run-old")
        observed = {}

        async def retried_mid_run(task):
            (worker.work_dir / "partial.json").write_bytes(b"{}")
            _store_new_run_from_another_process(task, "run-new")
            observed["stopped"] = task_manager.should_stop(task)
            observed["late_write"] = task_manager.update_task_status(
                task, TaskStatus.FAILED, error_message="late failure"
            )
            task_manager.update_task_status(task, TaskStatus.COMPLETED, progress=100)
            task_manager.update_task_status(task, TaskStatus.CANCELLED)

        worker.processor_behavior = retried_mid_run

        worker.apply(run, task_id, "run-old")

        stored = _stored(task_id)
        assert worker.s3.uploaded == {}
        assert (worker.work_dir / "partial.json").exists()
        assert observed == {"stopped": True, "late_write": False}
        assert (stored.status, stored.progress, stored.error_message) == (TaskStatus.PENDING, 0, None)
        assert stored.result["execution"]["run_id"] == "run-new"


class TestCurrentRun:
    def test_the_current_message_id_completes_and_uploads(self, worker):
        task_id = worker.new_task()
        worker.store_run(task_id, "run-1")

        worker.apply("run_recording", task_id, "run-1")

        stored = _stored(task_id)
        assert (stored.status, stored.progress) == (TaskStatus.COMPLETED, 100)
        prefix = f"users/{USERNAME}/tasks/{worker.folder}/"
        assert set(worker.s3.uploaded) >= {f"{prefix}frames/frame_1.png", f"{prefix}transcript.json"}
        assert stored.result["execution"]["run_id"] == "run-1"

    def test_a_redelivered_message_resumes_the_same_run_and_completes(self, worker):
        task_id = worker.new_task()
        worker.store_run(task_id, "run-1", status=TaskStatus.PROCESSING)
        (worker.work_dir / "frames").mkdir(parents=True)
        (worker.work_dir / "frames" / "frame_1.png").write_bytes(b"killed-worker-artifact")
        seen = []

        async def resume(task_id):
            seen.append((worker.work_dir / "frames" / "frame_1.png").exists())
            (worker.work_dir / "transcript.json").write_bytes(b"{}")
            task_manager.update_task_status(task_id, TaskStatus.PROCESSING, progress=99)

        worker.processor_behavior = resume

        worker.apply("run_recording", task_id, "run-1")

        stored = _stored(task_id)
        assert seen == [True]
        assert stored.status == TaskStatus.COMPLETED
        prefix = f"users/{USERNAME}/tasks/{worker.folder}/"
        assert worker.s3.uploaded[f"{prefix}frames/frame_1.png"] == b"killed-worker-artifact"
        assert f"{prefix}transcript.json" in worker.s3.uploaded


class TestNoteGenerationRun:
    def _note_case(self, worker, monkeypatch):
        note_id = worker.new_task(TaskType.NOTE_GENERATION)
        slides_id = worker.new_task(TaskType.SLIDES, status=TaskStatus.COMPLETED)
        recording_id = worker.new_task(TaskType.RECORDING, status=TaskStatus.COMPLETED)
        worker.store_run(note_id, "run-old")
        folder = str(worker.tmp_path / f"note-{uuid.uuid4().hex[:6]}")
        Path(folder).mkdir(parents=True)
        (Path(folder) / "note_parts").mkdir()
        (Path(folder) / "note_parts" / "ch_01.md").write_text("## Chapter 1\n")
        saved = []
        monkeypatch.setattr(helpers, "get_user_id_by_username", lambda _name: UNIFIED_TEST_USER_CLERK_ID)
        monkeypatch.setattr(processors, "needs_s3_download", lambda _folder: False)
        monkeypatch.setattr(
            processors.gpt_handler, "get_endpoint_config", lambda *_a, **_k: SimpleNamespace(endpoint_id="builtin")
        )
        monkeypatch.setattr(processors.note_store, "save_note_in_folder", lambda *args, **kwargs: saved.append(args))
        monkeypatch.setattr(processors.note_store, "save_note", lambda *args, **kwargs: saved.append(args))
        return note_id, slides_id, recording_id, folder, saved

    def _apply_note(self, note_id, slides_id, recording_id, folder, mode):
        return celery_tasks.celery_generate_notes_task.apply(
            kwargs={
                "slides_task_id": slides_id,
                "recording_task_id": recording_id,
                "task_folder": folder,
                "model": "gpt-4",
                "username": USERNAME,
                "language": "中文",
                "note_task_id": note_id,
                "mode": mode,
            },
            task_id="run-old",
        ).get()

    def test_a_superseded_note_stops_between_chapters_and_saves_nothing(self, worker, monkeypatch):
        note_id, slides_id, recording_id, folder, saved = self._note_case(worker, monkeypatch)
        _slides_task(Path(folder))
        model = Model(_outline())

        def retry_after_first_chapter(event):
            if event["type"] == "chapter_done" and event["chapter_id"] == 1:
                _store_new_run_from_another_process(note_id, "run-new")

        # Keep chapter two queued until the retry has replaced the running task.
        monkeypatch.setattr(
            processors,
            "generate_chaptered_note",
            partial(processors.generate_chaptered_note, concurrency=1, on_event=retry_after_first_chapter),
        )
        with patched_model(model):
            result = self._apply_note(note_id, slides_id, recording_id, folder, "chaptered")

        stored = _stored(note_id)
        assert "cancelled" in result
        assert model.calls() == ["Intro"]
        assert model.counts() == (1, 1, 0)
        assert saved == []
        assert "Intro body" in (Path(folder) / "note_parts" / "ch_01.md").read_text()
        assert not (Path(folder) / "note_parts" / "ch_02.md").exists()
        assert not (Path(folder) / "note.md").exists()
        assert (stored.status, stored.progress) == (TaskStatus.PENDING, 0)
        assert stored.result["execution"]["run_id"] == "run-new"

    def test_a_superseded_single_mode_note_is_not_saved(self, worker, monkeypatch):
        note_id, slides_id, recording_id, folder, saved = self._note_case(worker, monkeypatch)

        def fake_single(**_kwargs):
            _store_new_run_from_another_process(note_id, "run-new")
            return "# Paid note\n"

        monkeypatch.setattr(processors, "generate_markdown_note_from_task", fake_single)

        result = self._apply_note(note_id, slides_id, recording_id, folder, "single")

        stored = _stored(note_id)
        assert "cancelled" in result
        assert saved == []
        assert not (Path(folder) / "note.md").exists()
        assert (stored.status, stored.result["execution"]["run_id"]) == (TaskStatus.PENDING, "run-new")

    def test_the_current_note_run_saves_the_note(self, worker, monkeypatch):
        note_id, slides_id, recording_id, folder, saved = self._note_case(worker, monkeypatch)
        seen: dict = {}

        def fake_chaptered(*_args, should_stop=None, **_kwargs):
            seen["should_stop"] = should_stop
            assert should_stop is not None and not should_stop()
            return "# Chaptered note\n", SimpleNamespace(generation="run-old")

        monkeypatch.setattr(processors, "generate_chaptered_note", fake_chaptered)

        self._apply_note(note_id, slides_id, recording_id, folder, "chaptered")

        stored = _stored(note_id)
        assert callable(seen["should_stop"])
        assert stored.status == TaskStatus.COMPLETED
        assert saved == [(folder, "# Chaptered note\n")]
        assert stored.result["execution"]["run_id"] == "run-old"

    def test_a_task_store_read_failure_during_cancellation_check_keeps_generating(self, worker, monkeypatch):
        note_id, slides_id, recording_id, folder, saved = self._note_case(worker, monkeypatch)
        original_get_task = task_manager.get_task
        failures = {"armed": False, "seen": 0}

        def failing_get_task(task_id, *, strict=False):
            if failures["armed"]:
                failures["seen"] += 1
                raise RuntimeError("task store unavailable")
            return original_get_task(task_id, strict=strict)

        monkeypatch.setattr(task_manager, "get_task", failing_get_task)
        checked = []

        def fake_chaptered(*_args, should_stop=None, **_kwargs):
            assert should_stop is not None
            failures["armed"] = True
            try:
                checked.append(should_stop())
                checked.append(should_stop())
            finally:
                failures["armed"] = False
            return "# Chaptered note\n", SimpleNamespace(generation="run-old")

        monkeypatch.setattr(processors, "generate_chaptered_note", fake_chaptered)

        self._apply_note(note_id, slides_id, recording_id, folder, "chaptered")

        assert failures["seen"] == 2
        assert checked == [False, False]
        assert _stored(note_id).status == TaskStatus.COMPLETED
        assert saved == [(folder, "# Chaptered note\n")]


class FakeChord:
    def __init__(self, header, body, error=None):
        self.header = header
        self.body = body
        self.error = error
        self.applied = 0

    def apply_async(self):
        self.applied += 1
        if self.error is not None:
            raise self.error


class TestCombinedSubtaskRuns:
    def _dispatch(self, worker, slides_id: str, recording_id: str, note_id: str, task_id: str) -> str:
        kwargs = {
            "slides_task_id": slides_id,
            "recording_task_id": recording_id,
            "note_task_id": note_id,
            "slides_file_keys": [f"users/{USERNAME}/tasks/{worker.folder}/files/slides.pdf"],
            "recording_file_key": f"users/{USERNAME}/tasks/{worker.folder}/files/lecture.mp4",
            "subtitle_key": None,
            "model": "gpt-4",
            "username": USERNAME,
            "language": "中文",
            "task_folder": worker.folder,
            "use_subtask_dispatch": True,
        }
        return celery_tasks.celery_process_slides_and_recording_task.apply(kwargs=kwargs, task_id=task_id).get()

    def test_subtask_message_ids_match_the_stored_run_ids_and_parent_redelivery_stops(self, worker, monkeypatch):
        slides_id = worker.new_task(TaskType.SLIDES)
        recording_id = worker.new_task(TaskType.RECORDING)
        note_id = worker.new_task(TaskType.NOTE_GENERATION)
        parent_run_id = execution.start_run("celery", slides_id, recording_id, note_id)
        chords: list[FakeChord] = []
        monkeypatch.setattr(celery_tasks, "group", lambda *signatures: list(signatures))
        monkeypatch.setattr(
            celery_tasks, "chord", lambda header, body: chords.append(FakeChord(header, body)) or chords[-1]
        )

        self._dispatch(worker, slides_id, recording_id, note_id, parent_run_id)

        assert len(chords) == 1
        assert chords[0].applied == 1
        slides_run = _stored(slides_id).result["execution"]["run_id"]
        recording_run = _stored(recording_id).result["execution"]["run_id"]
        note_run = _stored(note_id).result["execution"]["run_id"]
        assert {slides_run, recording_run, note_run} != {parent_run_id}
        assert len({slides_run, recording_run, note_run}) == 3
        slides_sig, recording_sig = chords[0].header
        assert slides_sig.options["task_id"] == slides_run
        assert recording_sig.options["task_id"] == recording_run
        assert chords[0].body.options["task_id"] == note_run

        self._dispatch(worker, slides_id, recording_id, note_id, parent_run_id)

        assert len(chords) == 1
        assert chords[0].applied == 1
        assert _stored(slides_id).result["execution"]["run_id"] == slides_run
        assert _stored(recording_id).result["execution"]["run_id"] == recording_run
        assert _stored(note_id).result["execution"]["run_id"] == note_run

    def test_a_dispatch_failure_fails_every_unfinished_subtask(self, worker, monkeypatch):
        slides_id = worker.new_task(TaskType.SLIDES)
        recording_id = worker.new_task(TaskType.RECORDING)
        note_id = worker.new_task(TaskType.NOTE_GENERATION)
        parent_run_id = execution.start_run("celery", slides_id, recording_id, note_id)
        monkeypatch.setattr(celery_tasks, "group", lambda *signatures: list(signatures))
        monkeypatch.setattr(
            celery_tasks,
            "chord",
            lambda header, body: FakeChord(header, body, error=ConnectionError("broker unreachable")),
        )

        result = self._dispatch(worker, slides_id, recording_id, note_id, parent_run_id)

        assert "failed" in result
        for task_id in (slides_id, recording_id, note_id):
            stored = _stored(task_id)
            assert stored.status == TaskStatus.FAILED
            assert stored.error_message == "broker unreachable"
            assert stored.result["execution"]["run_id"] != parent_run_id

    def test_real_celery_chord_sends_each_subtask_with_its_stored_run_id(self, worker, monkeypatch):
        from celery import chord as real_chord

        slides_id = worker.new_task(TaskType.SLIDES)
        recording_id = worker.new_task(TaskType.RECORDING)
        note_id = worker.new_task(TaskType.NOTE_GENERATION)
        parent_run_id = execution.start_run("celery", slides_id, recording_id, note_id)
        message_ids: dict[str, tuple[str, str, str]] = {}

        class FrozenChord:
            def __init__(self, canvas):
                self.canvas = canvas

            def apply_async(self):
                header_ids = tuple(sig.freeze().id for sig in self.canvas.tasks)
                body_id = self.canvas.body.freeze().id
                message_ids["dispatched"] = (*header_ids, body_id)

        monkeypatch.setattr(
            celery_tasks, "chord", lambda header, body: FrozenChord(real_chord(header, body))
        )

        self._dispatch(worker, slides_id, recording_id, note_id, parent_run_id)

        stored_ids = tuple(
            _stored(task_id).result["execution"]["run_id"] for task_id in (slides_id, recording_id, note_id)
        )
        assert message_ids["dispatched"] == stored_ids
        assert len(set(stored_ids)) == 3
        assert parent_run_id not in stored_ids


class TestGuardedRunLiveness:
    def test_a_timed_out_task_is_cancelled_at_the_worker_gate(self, worker):
        task_id = worker.new_task()
        worker.store_run(task_id, "run-1", status=TaskStatus.TIMED_OUT)
        ran = []

        async def should_not_run(_task):
            ran.append(1)

        worker.processor_behavior = should_not_run

        with pytest.raises(celery_tasks.TaskCancelled):
            celery_tasks._get_task_or_cancel(task_id)

        worker.apply("run_recording", task_id, "run-1")

        assert ran == []
        assert _stored(task_id).status == TaskStatus.TIMED_OUT

    def test_a_duplicate_delivery_skips_while_the_first_worker_runs(self, worker, monkeypatch):
        monkeypatch.setattr(celery_tasks, "RUN_LOCK_WAIT_SECONDS", 0.05)
        task_id = worker.new_task()
        worker.store_run(task_id, "run-dup")
        started = threading.Event()
        release = threading.Event()
        calls: list[str] = []
        actual = worker.finish_deferred

        async def slow(task_id):
            calls.append(task_id)
            started.set()
            assert release.wait(10)
            await actual(task_id)

        worker.processor_behavior = slow
        first_result: list[str] = []
        second_result: list[str] = []
        errors: list[BaseException] = []

        def run_apply(result: list[str]) -> None:
            try:
                result.append(worker.apply("run_recording", task_id, "run-dup"))
            except BaseException as exc:
                errors.append(exc)

        first = threading.Thread(target=run_apply, args=(first_result,))
        second = threading.Thread(target=run_apply, args=(second_result,))
        first.start()
        try:
            assert started.wait(10)
            second.start()
            second.join(5)
            assert not second.is_alive()
            assert calls == [task_id]
            assert errors == []
        finally:
            release.set()
            first.join(10)
            if second.is_alive():
                second.join(5)

        assert errors == []
        assert calls == [task_id]
        assert _stored(task_id).status == TaskStatus.COMPLETED
        assert second_result and "duplicate" in second_result[0]

    def test_a_transient_store_outage_before_the_first_read_retries_and_runs_once(
        self, worker, monkeypatch
    ):
        monkeypatch.setattr(celery_tasks, "STORE_RETRY_INITIAL_DELAY_SECONDS", 0.01)
        monkeypatch.setattr(celery_tasks, "STORE_RETRY_TOTAL_SECONDS", 1.0)
        task_id = worker.new_task()
        worker.store_run(task_id, "run-start")
        original_get_task = task_manager.get_task
        failures = {"remaining": 1}

        def flaky_get_task(task_id, *, strict=False):
            if strict and failures["remaining"] > 0:
                failures["remaining"] -= 1
                raise TaskStoreUnavailableError("task store unavailable")
            return original_get_task(task_id, strict=strict)

        monkeypatch.setattr(task_manager, "get_task", flaky_get_task)
        calls: list[str] = []
        actual = worker.finish_deferred

        async def count(task_id):
            calls.append(task_id)
            await actual(task_id)

        worker.processor_behavior = count

        worker.apply("run_recording", task_id, "run-start")

        assert failures["remaining"] == 0
        assert calls == [task_id]
        assert _stored(task_id).status == TaskStatus.COMPLETED

    def test_a_transient_store_outage_while_taking_the_run_lock_retries_once(
        self, worker, monkeypatch
    ):
        monkeypatch.setattr(celery_tasks, "STORE_RETRY_INITIAL_DELAY_SECONDS", 0.01)
        monkeypatch.setattr(celery_tasks, "STORE_RETRY_TOTAL_SECONDS", 1.0)
        task_id = worker.new_task()
        worker.store_run(task_id, "run-lock")
        real_held_lock = celery_tasks.held_lock
        attempts = {"count": 0}

        @contextmanager
        def flaky_held_lock(*args, **kwargs):
            attempts["count"] += 1
            if attempts["count"] == 1:
                raise TaskStoreUnavailableError("database unavailable")
            with real_held_lock(*args, **kwargs):
                yield

        monkeypatch.setattr(celery_tasks, "held_lock", flaky_held_lock)
        calls: list[str] = []
        actual = worker.finish_deferred

        async def count(task_id):
            calls.append(task_id)
            await actual(task_id)

        worker.processor_behavior = count

        worker.apply("run_recording", task_id, "run-lock")

        assert attempts["count"] == 2
        assert calls == [task_id]
        assert _stored(task_id).status == TaskStatus.COMPLETED
