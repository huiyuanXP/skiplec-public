"""Slide page images are reused only when they were rendered from the current PDFs."""

import base64
import json
from pathlib import Path
from types import SimpleNamespace

import pytest

from app.document_parsing import slides_processor, slides_recipe
from app.document_parsing.task_service import TaskStatus
from app.document_parsing.task_specs import SlidesSpec
from app.llm.gpt_handler import gpt_handler
from tests.pdf_factory import make_pdf


class FakeTaskManager:
    def __init__(self):
        self.last_status = TaskStatus.PENDING
        self.error: str | None = None

    def get_task(self, _task_id: str, *, strict: bool = False):
        return SimpleNamespace(status=TaskStatus.PROCESSING, clerk_user_id="owner")

    def update_task_status(self, _task_id: str, status: TaskStatus, **kwargs):
        self.last_status = status
        self.error = kwargs.get("error_message")
        return True

    def should_stop(self, _task_id: str) -> bool:
        return self.last_status in (TaskStatus.CANCELLED, TaskStatus.FAILED)


class FakeService:
    provider_id = "builtin"

    def __init__(self, images: dict[bytes, str], calls: list[str]):
        self.images = images
        self.calls = calls

    def generate_response(self, *, messages, model, **kwargs):
        data = None
        for message in messages:
            content = message.get("content")
            if isinstance(content, list):
                for part in content:
                    if part.get("type") == "image_url":
                        url = part["image_url"]["url"]
                        data = base64.b64decode(url.split(",", 1)[1])
        if data is not None:
            self.calls.append(self.images.get(data, "?"))
        return {
            "choices": [{"message": {"role": "assistant", "content": "described"}, "finish_reason": "stop"}],
            "usage": {"total_tokens": 5},
        }


class Runner:
    def __init__(self, monkeypatch):
        self.rendered: list[str] = []
        self.model_calls: list[str] = []
        self.deduped: list[str] = []
        self.fail_on_render = None
        self.images: dict[bytes, str] = {}
        self.task_manager = FakeTaskManager()
        self._real_pdf_to_images = slides_processor.pdf_to_images
        service = FakeService(self.images, self.model_calls)
        monkeypatch.setattr(slides_processor, "pdf_to_images", self._render)
        monkeypatch.setattr(slides_recipe, "dedup_slides", self._dedup)
        monkeypatch.setattr(slides_processor, "record_slide_pages", lambda *_args, **_kwargs: [])
        monkeypatch.setattr(slides_processor, "task_manager", self.task_manager)
        monkeypatch.setattr(gpt_handler, "get_endpoint_config", lambda *_a: SimpleNamespace(endpoint_id="builtin"))
        monkeypatch.setattr("app.llm.gpt_handler.get_chat_service", lambda *_a, **_k: service)

    def _render(self, file_path, out_dir, **kwargs):
        self.rendered.append(file_path)
        if self.fail_on_render is not None:
            self.fail_on_render(Path(out_dir), kwargs)
            raise RuntimeError("render interrupted")
        return self._real_pdf_to_images(file_path, out_dir, **kwargs)

    def _dedup(self, image_folder, _threshold, _task_id=""):
        self.deduped.append(image_folder)
        return sorted(path.name for path in Path(image_folder).glob("page_*.png")), []

    def run(self, task_folder: Path, pdfs: list[Path], *, stop_after_cpu: bool = False) -> None:
        image_folder = task_folder / "slides_img"
        self.images.clear()
        if image_folder.exists():
            for path in image_folder.glob("page_*.png"):
                self.images[path.read_bytes()] = path.stem
        slides_processor.process_slides_task(
            task_id="task-1",
            file_paths=[str(path) for path in pdfs],
            model="model",
            original_filenames=[path.name for path in pdfs],
            spec=SlidesSpec(),
            base_dir=str(task_folder),
            stop_after_cpu=stop_after_cpu,
        )


def test_rerun_with_the_same_pdf_reuses_page_images(data_tmp_path, monkeypatch):
    runner = Runner(monkeypatch)
    task_folder = data_tmp_path / "task-same"
    task_folder.mkdir(parents=True)
    pdf = task_folder / "slides.pdf"
    pdf.write_bytes(make_pdf(2))

    runner.run(task_folder, [pdf])
    assert len(runner.rendered) == 1
    assert len(runner.model_calls) == 2
    runner.run(task_folder, [pdf])

    assert len(runner.rendered) == 1
    assert len(runner.model_calls) == 2
    assert runner.task_manager.last_status == TaskStatus.COMPLETED
    image_folder = task_folder / "slides_img"
    assert sorted(path.name for path in image_folder.glob("page_*.png")) == ["page_001.png", "page_002.png"]
    assert (image_folder / "pages.input.json").exists()


def test_changed_pdf_rerenders_and_removes_extra_old_pages(data_tmp_path, monkeypatch):
    runner = Runner(monkeypatch)
    task_folder = data_tmp_path / "task-changed"
    task_folder.mkdir(parents=True)
    pdf = task_folder / "slides.pdf"
    pdf.write_bytes(make_pdf(3))

    runner.run(task_folder, [pdf])
    pdf.write_bytes(make_pdf())
    runner.run(task_folder, [pdf])

    assert len(runner.rendered) == 2
    image_folder = task_folder / "slides_img"
    assert sorted(path.name for path in image_folder.glob("page_*.png")) == ["page_001.png"]
    assert runner.task_manager.last_status == TaskStatus.COMPLETED


def test_interrupted_render_rerenders_every_page_on_retry(data_tmp_path, monkeypatch):
    runner = Runner(monkeypatch)
    task_folder = data_tmp_path / "task-interrupted"
    task_folder.mkdir(parents=True)
    pdf = task_folder / "slides.pdf"
    pdf.write_bytes(make_pdf(3))
    image_folder = task_folder / "slides_img"

    def write_partial(out_dir: Path, _kwargs):
        out_dir.mkdir(parents=True, exist_ok=True)
        (out_dir / "page_001.png").write_bytes(b"partial")

    runner.fail_on_render = write_partial
    runner.run(task_folder, [pdf])
    assert not (image_folder / "page_001.png").exists()
    assert not (image_folder / "pages.input.json").exists()
    assert list(task_folder.glob(".skiplec-slides-*")) == []
    assert runner.task_manager.last_status == TaskStatus.FAILED

    runner.fail_on_render = None
    runner.run(task_folder, [pdf])

    assert len(runner.rendered) == 2
    assert sorted(path.name for path in image_folder.glob("page_*.png")) == [
        "page_001.png",
        "page_002.png",
        "page_003.png",
    ]
    assert (image_folder / "pages.input.json").exists()
    assert runner.task_manager.last_status == TaskStatus.COMPLETED


def test_no_pdfs_uses_existing_page_images_directly(data_tmp_path, monkeypatch):
    runner = Runner(monkeypatch)
    task_folder = data_tmp_path / "task-pages-only"
    image_folder = task_folder / "slides_img"
    image_folder.mkdir(parents=True)
    (image_folder / "page_001.png").write_bytes(b"page one")
    (image_folder / "page_002.png").write_bytes(b"page two")

    runner.run(task_folder, [])

    assert runner.rendered == []
    assert runner.task_manager.last_status == TaskStatus.COMPLETED
    assert sorted(runner.model_calls) == ["page_001", "page_002"]
    assert sorted(path.name for path in image_folder.glob("page_*.png")) == ["page_001.png", "page_002.png"]
    all_pages = json.loads((image_folder / "all_pages.json").read_text(encoding="utf-8"))
    assert sorted(all_pages) == ["page_001", "page_002"]


def test_second_stage_after_stop_after_cpu_does_not_render_again(data_tmp_path, monkeypatch):
    runner = Runner(monkeypatch)
    task_folder = data_tmp_path / "task-two-stage"
    task_folder.mkdir(parents=True)
    pdf = task_folder / "slides.pdf"
    pdf.write_bytes(make_pdf(2))

    runner.run(task_folder, [pdf], stop_after_cpu=True)
    assert len(runner.rendered) == 1
    assert runner.model_calls == []

    runner.run(task_folder, [pdf])

    assert len(runner.rendered) == 1
    assert len(runner.model_calls) == 2
    assert runner.task_manager.last_status == TaskStatus.COMPLETED


def _snapshot(folder: Path) -> dict[str, bytes]:
    return {path.name: path.read_bytes() for path in sorted(folder.iterdir()) if path.is_file()}


def test_broken_pdf_keeps_old_pages_marker_and_descriptions_until_good_retry(data_tmp_path, monkeypatch):
    runner = Runner(monkeypatch)
    task_folder = data_tmp_path / "task-broken"
    task_folder.mkdir(parents=True)
    pdf = task_folder / "slides.pdf"
    pdf.write_bytes(make_pdf(2))

    runner.run(task_folder, [pdf])
    assert len(runner.rendered) == 1
    image_folder = task_folder / "slides_img"
    (image_folder / "all_pages.json").write_text('{"pages": {"page_001": "old"}}')
    (image_folder / "page_001.json").write_text('{"description": "old"}', encoding="utf-8")
    before = _snapshot(image_folder)
    calls_before = len(runner.model_calls)

    pdf.write_text("not a pdf", encoding="utf-8")
    runner.run(task_folder, [pdf])

    assert _snapshot(image_folder) == before
    assert list(task_folder.glob(".skiplec-slides-*")) == []
    assert len(runner.model_calls) == calls_before
    assert len(runner.rendered) == 2
    assert runner.task_manager.last_status == TaskStatus.FAILED

    pdf.write_bytes(make_pdf())
    runner.run(task_folder, [pdf])

    assert sorted(path.name for path in image_folder.glob("page_*.png")) == ["page_001.png"]
    assert (image_folder / "pages.input.json").exists()
    assert len(runner.rendered) == 3
    assert runner.task_manager.last_status == TaskStatus.COMPLETED


def test_failed_page_upload_retries_and_completes_every_page(data_tmp_path, monkeypatch):
    runner = Runner(monkeypatch)
    task_folder = data_tmp_path / "task-upload-retry"
    task_folder.mkdir(parents=True)
    pdf = task_folder / "slides.pdf"
    pdf.write_bytes(make_pdf(2))
    real_upload = slides_processor.UniversalFileHandler.upload_file
    failed = []

    def flaky_upload(path: str, content_type: str | None = None) -> bool:
        if path.endswith("page_002.png") and not failed:
            failed.append(path)
            return False
        return real_upload(path, content_type=content_type)

    monkeypatch.setattr(slides_processor.UniversalFileHandler, "upload_file", staticmethod(flaky_upload))

    runner.run(task_folder, [pdf])
    assert len(failed) == 1
    assert not (task_folder / "slides_img" / "pages.input.json").exists()
    assert runner.model_calls == []

    runner.run(task_folder, [pdf])

    image_folder = task_folder / "slides_img"
    assert sorted(path.name for path in image_folder.glob("page_*.png")) == [
        "page_001.png",
        "page_002.png",
    ]
    assert (image_folder / "pages.input.json").exists()
    assert len(runner.model_calls) == 2
    assert runner.task_manager.last_status == TaskStatus.COMPLETED


def test_render_slide_pages_returns_artifacts_and_reports_reuse(data_tmp_path, monkeypatch):
    task_folder = data_tmp_path / "task-render-api"
    task_folder.mkdir(parents=True)
    pdf = task_folder / "slides.pdf"
    pdf.write_bytes(make_pdf())
    calls: list[str] = []
    marker = object()

    def record(folder: str):
        calls.append(folder)
        return [marker]

    monkeypatch.setattr(slides_processor, "record_slide_pages", record)

    artifacts, reused = slides_processor.render_slide_pages(str(task_folder), [str(pdf)])
    assert artifacts == [marker]
    assert reused is False
    assert calls == [str(task_folder)]

    artifacts, reused = slides_processor.render_slide_pages(str(task_folder), [str(pdf)])
    assert artifacts == [marker]
    assert reused is True
    assert len(calls) == 2

    def unavailable(_folder: str):
        raise OSError("index down")

    monkeypatch.setattr(slides_processor, "record_slide_pages", unavailable)
    artifacts, reused = slides_processor.render_slide_pages(str(task_folder), [str(pdf)])
    assert artifacts == [] and reused is True
    with pytest.raises(OSError, match="index down"):
        slides_processor.render_slide_pages(str(task_folder), [str(pdf)], strict_record=True)
