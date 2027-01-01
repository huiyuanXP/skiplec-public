"""Slides tasks run the slides recipe: CPU-only render, progress, partial failures and spec options."""

from __future__ import annotations

import base64
import hashlib
import json
from pathlib import Path
from types import SimpleNamespace

import pytest
from sqlmodel import Session

from app.core.db import engine
from app.core.db_models import TaskJob
from app.document_parsing import slides_processor, slides_recipe
from app.document_parsing.task_service import TaskStatus, TaskType, task_manager
from app.document_parsing.task_specs import SlidesSpec
from app.gateway.errors import UpstreamError
from app.kernel.artifacts import get_artifact_store, workspace_for_task_folder
from app.llm.gpt_handler import gpt_handler
from tests.pdf_factory import Page, make_pdf

pytestmark = pytest.mark.usefixtures("configured_platform_provider")


def _pages(count: int) -> bytes:
    colors = [(0.9, 0.1, 0.1), (0.1, 0.9, 0.1), (0.1, 0.1, 0.9), (0.8, 0.8, 0.1)]
    return make_pdf(
        [
            Page(rects=[((5 + index * 12, 5, 120 - index * 12, 70), colors[index % len(colors)])], size=(130, 80))
            for index in range(count)
        ]
    )


class TaskRecorder:
    """Records every status update the way the task store keeps progress and current_step."""

    def __init__(self) -> None:
        self.status = TaskStatus.PROCESSING
        self.progress = 0
        self.current_step: str | None = None
        self.result: dict = {}
        self.updates: list[SimpleNamespace] = []

    def get_task(self, _task_id: str, *, strict: bool = False):
        return SimpleNamespace(status=self.status, clerk_user_id="clerk_testuser", result=self.result)

    def update_task_status(self, _task_id: str, status: TaskStatus, **kwargs):
        self.status = status
        if kwargs.get("progress") is not None:
            self.progress = kwargs["progress"]
        if kwargs.get("current_step") is not None:
            self.current_step = kwargs["current_step"]
        if kwargs.get("result") is not None:
            self.result.update(kwargs["result"])
        self.updates.append(
            SimpleNamespace(
                status=status,
                progress=self.progress,
                current_step=self.current_step,
                error_message=kwargs.get("error_message"),
            )
        )
        return True

    def should_stop(self, _task_id: str) -> bool:
        return self.status in (TaskStatus.CANCELLED, TaskStatus.FAILED)


class ModelStub:
    def __init__(self, calls: list[str], images: dict[bytes, str], fail_page: str | None = None) -> None:
        self.calls = calls
        self.images = images
        self.fail_page = fail_page

    def generate_response(self, *, messages, model, **_kwargs):
        page = "?"
        for message in messages:
            content = message.get("content")
            if not isinstance(content, list):
                continue
            for part in content:
                if part.get("type") == "image_url":
                    data = base64.b64decode(part["image_url"]["url"].split(",", 1)[1])
                    page = self.images.get(data, "?")
        self.calls.append(page)
        if page == self.fail_page:
            raise UpstreamError(f"model rejected {page}", upstream_status=400)
        return {
            "choices": [{"message": {"role": "assistant", "content": "slide description"}, "finish_reason": "stop"}],
            "usage": {"total_tokens": 5},
        }


class SlidesRun:
    def __init__(self, monkeypatch, task_folder: Path):
        self.task_folder = task_folder
        self.image_folder = task_folder / "slides_img"
        self.rendered: list[str] = []
        self.dedup_calls: list[int] = []
        self.model_calls: list[str] = []
        self.images: dict[bytes, str] = {}
        self.fail_page: str | None = None
        self.recorder = TaskRecorder()
        self._real_pdf_to_images = slides_processor.pdf_to_images
        service = ModelStub(self.model_calls, self.images, self.fail_page)

        def generate_response(**kwargs):
            service.fail_page = self.fail_page
            return service.generate_response(**kwargs)

        monkeypatch.setattr(slides_processor, "pdf_to_images", self._render)
        monkeypatch.setattr(slides_recipe, "dedup_slides", self._dedup)
        monkeypatch.setattr(slides_processor, "record_slide_pages", lambda *_args, **_kwargs: [])
        monkeypatch.setattr(slides_processor, "task_manager", self.recorder)
        monkeypatch.setattr(gpt_handler, "get_endpoint_config", lambda *_args: SimpleNamespace(endpoint_id="builtin"))
        monkeypatch.setattr(
            "app.llm.gpt_handler.get_chat_service",
            lambda *_args, **_kwargs: SimpleNamespace(provider_id="builtin", generate_response=generate_response),
        )

    def _render(self, file_path, out_dir, **kwargs):
        self.rendered.append(file_path)
        return self._real_pdf_to_images(file_path, out_dir, **kwargs)

    def _dedup(self, image_folder, threshold, _task_id=""):
        self.dedup_calls.append(threshold)
        return sorted(path.name for path in Path(image_folder).glob("page_*.png")), []

    def run(self, pdfs: list[Path], *, spec: SlidesSpec | None = None, stop_after_cpu: bool = False):
        self.images.clear()
        if self.image_folder.exists():
            for path in self.image_folder.glob("page_*.png"):
                self.images[path.read_bytes()] = path.stem
        slides_processor.process_slides_task(
            task_id="task-1",
            file_paths=[str(path) for path in pdfs],
            model="gpt-6-luna",
            original_filenames=[path.name for path in pdfs],
            spec=spec or SlidesSpec(),
            provider="builtin",
            base_dir=str(self.task_folder),
            stop_after_cpu=stop_after_cpu,
        )
        return self.recorder


def test_stop_after_cpu_renders_only_and_the_full_run_reuses_the_pages(data_tmp_path, monkeypatch):
    task_folder = data_tmp_path / "cpu-only"
    task_folder.mkdir(parents=True)
    pdf = task_folder / "slides.pdf"
    pdf.write_bytes(_pages(2))
    run = SlidesRun(monkeypatch, task_folder)

    recorder = run.run([pdf], stop_after_cpu=True)

    assert len(run.rendered) == 1
    assert run.model_calls == []
    assert recorder.status == TaskStatus.PROCESSING
    assert recorder.progress == 30
    assert recorder.current_step == "cpu_done_awaiting_io"
    assert sorted(path.name for path in run.image_folder.glob("page_*.png")) == ["page_001.png", "page_002.png"]
    assert not (run.image_folder / "all_pages.json").exists()

    recorder = run.run([pdf])

    assert len(run.rendered) == 1
    assert sorted(run.model_calls) == ["page_001", "page_002"]
    assert recorder.status == TaskStatus.COMPLETED
    assert recorder.progress == 100
    pages = json.loads((run.image_folder / "all_pages.json").read_text(encoding="utf-8"))
    hash_id = hashlib.sha256(b"slides.pdf").hexdigest()[:8]
    assert sorted(pages) == [f"{hash_id}_001", f"{hash_id}_002"]
    head = get_artifact_store().head(workspace_for_task_folder(str(task_folder)), "slides.page_analysis", "all_pages")
    assert head is not None


def test_task_progress_is_monotonic_and_reports_each_slides_phase(data_tmp_path, monkeypatch):
    task_folder = data_tmp_path / "progress"
    task_folder.mkdir(parents=True)
    pdf = task_folder / "slides.pdf"
    pdf.write_bytes(_pages(2))
    run = SlidesRun(monkeypatch, task_folder)

    recorder = run.run([pdf])

    progress = [update.progress for update in recorder.updates]
    assert progress == sorted(progress)
    steps = [update.current_step for update in recorder.updates if update.current_step]
    ordered = [step for index, step in enumerate(steps) if index == 0 or steps[index - 1] != step]
    assert ordered == ["initializing", "converting_pdf", "analyzing_slides", "finalizing"]
    analyzing = [update.progress for update in recorder.updates if update.current_step == "analyzing_slides"]
    assert analyzing
    assert all(30 <= value <= 85 for value in analyzing)


def _create_slides_task(username: str, task_folder: Path, pdf: Path):
    task = task_manager.create_task(
        task_type=TaskType.SLIDES,
        model="gpt-6-luna",
        original_filename="slides.pdf",
        clerk_user_id=f"clerk_{username}",
        short_id=task_folder.name,
    )
    task_manager.update_task_status(
        task.id,
        TaskStatus.PENDING,
        result={"inputs": {"keys": [f"users/u/tasks/{task_folder.name}/{pdf.name}"]}},
    )
    return task


def _delete_task(task_id: str) -> None:
    with Session(engine) as session:
        job = session.get(TaskJob, task_id)
        if job:
            session.delete(job)
        session.commit()


def test_partial_page_failure_stays_completed_and_retry_describes_only_the_failed_page(
    authenticated_client_with_user, data_tmp_path, monkeypatch
):
    client, username = authenticated_client_with_user
    task_folder = data_tmp_path / "partial"
    task_folder.mkdir(parents=True)
    pdf = task_folder / "slides.pdf"
    pdf.write_bytes(_pages(2))
    image_folder = task_folder / "slides_img"
    task = _create_slides_task(username, task_folder, pdf)
    calls: list[str] = []
    workspace = workspace_for_task_folder(str(task_folder))
    try:
        images: dict[bytes, str] = {}

        def render_pdf(_file_path, out_dir, **kwargs):
            from app.document_parsing.helpers import pdf_to_images

            count = pdf_to_images(_file_path, out_dir, **kwargs)
            for path in Path(out_dir).glob("page_*.png"):
                images[path.read_bytes()] = path.stem
            return count

        fail = {"page": "page_002"}

        def generate_response(*, messages, model, **_kwargs):
            page = "?"
            for message in messages:
                content = message.get("content")
                if not isinstance(content, list):
                    continue
                for part in content:
                    if part.get("type") == "image_url":
                        data = base64.b64decode(part["image_url"]["url"].split(",", 1)[1])
                        page = images.get(data, "?")
            calls.append(page)
            if page == fail["page"]:
                raise UpstreamError(f"model rejected {page}", upstream_status=400)
            return {
                "choices": [{"message": {"role": "assistant", "content": "slide description"}, "finish_reason": "stop"}],
                "usage": {"total_tokens": 5},
            }

        monkeypatch.setattr(slides_processor, "pdf_to_images", render_pdf)
        monkeypatch.setattr(slides_processor, "record_slide_pages", lambda *_args, **_kwargs: [])
        monkeypatch.setattr(gpt_handler, "get_endpoint_config", lambda *_args: SimpleNamespace(endpoint_id="builtin"))
        monkeypatch.setattr(
            "app.llm.gpt_handler.get_chat_service",
            lambda *_args, **_kwargs: SimpleNamespace(provider_id="builtin", generate_response=generate_response),
        )

        slides_processor.process_slides_task(
            task_id=task.id,
            file_paths=[str(pdf)],
            model="gpt-6-luna",
            original_filenames=["slides.pdf"],
            spec=SlidesSpec(),
            provider="builtin",
            base_dir=str(task_folder),
        )

        stored = task_manager.get_task(task.id)
        assert stored.status == TaskStatus.COMPLETED
        assert [image["page_key"] for image in stored.result["failed_images"]] == ["page_002"]
        assert sorted(calls) == ["page_001", "page_002"]
        pages_path = image_folder / "all_pages.json"
        hash_id = hashlib.sha256(b"slides.pdf").hexdigest()[:8]
        assert list(json.loads(pages_path.read_text(encoding="utf-8"))) == [f"{hash_id}_001"]

        fail["page"] = None
        response = client.post(
            f"/api/file_parser/task/{task.id}/retry-images",
            json={"image_keys": ["page_002"], "model": "gpt-6-luna", "provider": "builtin"},
        )

        assert response.status_code == 200, response.text
        assert sorted(calls) == ["page_001", "page_002", "page_002"]
        stored = task_manager.get_task(task.id)
        assert stored.status == TaskStatus.COMPLETED
        assert stored.result["failed_images"] == []
        assert sorted(json.loads(pages_path.read_text(encoding="utf-8"))) == [f"{hash_id}_001", f"{hash_id}_002"]
    finally:
        _delete_task(task.id)
        get_artifact_store().delete_workspaces([workspace])


def test_slides_spec_similarity_threshold_reaches_dedup(data_tmp_path, monkeypatch):
    task_folder = data_tmp_path / "threshold"
    image_folder = task_folder / "slides_img"
    image_folder.mkdir(parents=True)
    (image_folder / "page_001.png").write_bytes(b"slide")
    run = SlidesRun(monkeypatch, task_folder)

    recorder = run.run([], spec=SlidesSpec(similarity_threshold=7))

    assert run.dedup_calls == [7]
    assert recorder.status == TaskStatus.COMPLETED
    assert len(run.model_calls) == 1
