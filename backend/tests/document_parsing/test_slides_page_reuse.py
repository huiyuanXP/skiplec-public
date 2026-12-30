"""Slide page images are reused only when they were rendered from the current PDFs."""

import asyncio
from pathlib import Path
from types import SimpleNamespace

import pytest

from app.document_parsing import slides_processor
from app.document_parsing.task_service import TaskStatus
from tests.pdf_factory import make_pdf


class FakeTaskManager:
    def get_task(self, _task_id: str, *, strict: bool = False):
        return SimpleNamespace(status=TaskStatus.PROCESSING, clerk_user_id="owner")

    def update_task_status(self, _task_id: str, _status: TaskStatus, **_kwargs):
        return True


class Runner:
    def __init__(self, monkeypatch):
        self.rendered: list[str] = []
        self.generated: list[str] = []
        self.deduped: list[str] = []
        self.fail_on_render = None
        self._real_pdf_to_images = slides_processor.pdf_to_images
        monkeypatch.setattr(slides_processor, "pdf_to_images", self._render)
        monkeypatch.setattr(slides_processor, "generate_picture_descriptions_for_folder", self._generate)
        monkeypatch.setattr(slides_processor, "dedup_slides", self._dedup)
        monkeypatch.setattr(slides_processor, "record_slide_pages", lambda *_args, **_kwargs: [])

    def _render(self, file_path, out_dir, **kwargs):
        self.rendered.append(file_path)
        if self.fail_on_render is not None:
            self.fail_on_render(Path(out_dir), kwargs)
            raise RuntimeError("render interrupted")
        return self._real_pdf_to_images(file_path, out_dir, **kwargs)

    def _dedup(self, image_folder, _threshold, _task_id):
        self.deduped.append(image_folder)
        return sorted(path.name for path in Path(image_folder).glob("page_*.png")), []

    def _generate(self, **kwargs):
        self.generated.append(kwargs["image_folder"])
        return ("folder", 0, [], None)

    def run(self, task_folder: Path, pdfs: list[Path], *, stop_after_cpu: bool = False) -> None:
        asyncio.run(
            slides_processor.process_slides_task(
                task_id="task-1",
                file_paths=[str(path) for path in pdfs],
                model="model",
                original_filenames=[path.name for path in pdfs],
                task_manager=FakeTaskManager(),
                base_dir=str(task_folder),
                stop_after_cpu=stop_after_cpu,
            )
        )


def test_rerun_with_the_same_pdf_reuses_page_images(data_tmp_path, monkeypatch):
    runner = Runner(monkeypatch)
    task_folder = data_tmp_path / "task-same"
    task_folder.mkdir(parents=True)
    pdf = task_folder / "slides.pdf"
    pdf.write_bytes(make_pdf(2))

    runner.run(task_folder, [pdf])
    runner.run(task_folder, [pdf])

    assert len(runner.rendered) == 1
    assert len(runner.generated) == 2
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

    runner.fail_on_render = None
    runner.run(task_folder, [pdf])

    assert len(runner.rendered) == 2
    assert sorted(path.name for path in image_folder.glob("page_*.png")) == [
        "page_001.png",
        "page_002.png",
        "page_003.png",
    ]
    assert (image_folder / "pages.input.json").exists()


def test_no_pdfs_uses_existing_page_images_directly(data_tmp_path, monkeypatch):
    runner = Runner(monkeypatch)
    task_folder = data_tmp_path / "task-pages-only"
    image_folder = task_folder / "slides_img"
    image_folder.mkdir(parents=True)
    (image_folder / "page_001.png").write_bytes(b"page one")
    (image_folder / "page_002.png").write_bytes(b"page two")

    runner.run(task_folder, [])

    assert runner.rendered == []
    assert runner.generated == [str(image_folder)]
    assert sorted(path.name for path in image_folder.glob("page_*.png")) == ["page_001.png", "page_002.png"]


def test_second_stage_after_stop_after_cpu_does_not_render_again(data_tmp_path, monkeypatch):
    runner = Runner(monkeypatch)
    task_folder = data_tmp_path / "task-two-stage"
    task_folder.mkdir(parents=True)
    pdf = task_folder / "slides.pdf"
    pdf.write_bytes(make_pdf(2))

    runner.run(task_folder, [pdf], stop_after_cpu=True)
    assert len(runner.rendered) == 1
    assert runner.generated == []

    runner.run(task_folder, [pdf])

    assert len(runner.rendered) == 1
    assert len(runner.generated) == 1

def _snapshot(folder: Path) -> dict[str, bytes]:
    return {path.name: path.read_bytes() for path in sorted(folder.iterdir()) if path.is_file()}


def test_broken_pdf_keeps_old_pages_marker_and_descriptions_until_good_retry(data_tmp_path, monkeypatch):
    runner = Runner(monkeypatch)
    task_folder = data_tmp_path / "task-broken"
    task_folder.mkdir(parents=True)
    pdf = task_folder / "slides.pdf"
    pdf.write_bytes(make_pdf(2))

    runner.run(task_folder, [pdf])
    image_folder = task_folder / "slides_img"
    (image_folder / "all_pages.json").write_text('{"pages": {"page_001": "old"}}')
    (image_folder / "page_001.json").write_text('{"description": "old"}', encoding="utf-8")
    before = _snapshot(image_folder)

    pdf.write_text("not a pdf", encoding="utf-8")
    runner.run(task_folder, [pdf])

    assert _snapshot(image_folder) == before
    assert list(task_folder.glob(".skiplec-slides-*")) == []
    assert len(runner.generated) == 1

    pdf.write_bytes(make_pdf())
    runner.run(task_folder, [pdf])

    assert sorted(path.name for path in image_folder.glob("page_*.png")) == ["page_001.png"]
    assert (image_folder / "pages.input.json").exists()
    assert len(runner.generated) == 2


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

    runner.run(task_folder, [pdf])

    image_folder = task_folder / "slides_img"
    assert sorted(path.name for path in image_folder.glob("page_*.png")) == [
        "page_001.png",
        "page_002.png",
    ]
    assert (image_folder / "pages.input.json").exists()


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
