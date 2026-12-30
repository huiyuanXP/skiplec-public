"""Slides commit-lock retries send each image to the model once, recorded under the parse task."""

from __future__ import annotations

import asyncio
import hashlib
import json
import os
from contextlib import contextmanager
from dataclasses import dataclass, field
from pathlib import Path
from types import SimpleNamespace

from app.document_parsing import sidenote_handler, slides_processor
from app.document_parsing.task_service import TaskStatus
from app.gateway.billing import CallAttribution
from app.kernel.artifacts import get_artifact_store, workspace_for_task_folder
from app.kernel.checkpoints import rewind_checkpoint
from app.note_generation import picture_agent
from app.persistence import locking
from app.persistence.locking import NamedLockTimeout


@dataclass
class Calls:
    """Model traffic of one task run: who it was recorded under and which images were sent."""

    attributions: list[CallAttribution] = field(default_factory=list)
    images: list[str] = field(default_factory=list)


class FakeTaskManager:
    def __init__(self, clerk_user_id: str = "clerk_test") -> None:
        self.clerk_user_id = clerk_user_id
        self.last_status: TaskStatus | None = None
        self.last_error: str | None = None

    def get_task(self, _task_id: str, *, strict: bool = False):
        return SimpleNamespace(clerk_user_id=self.clerk_user_id, status=TaskStatus.PROCESSING)

    def update_task_status(self, _task_id: str, status: TaskStatus, **kwargs) -> bool:
        self.last_status = status
        self.last_error = kwargs.get("error_message")
        return True

    def should_stop(self, _task_id: str) -> bool:
        return self.last_status in (TaskStatus.CANCELLED, TaskStatus.FAILED)


def _run_slides_task(data_tmp_path: Path, monkeypatch, persistent: bool, *, inspect: dict | None = None, keep: bool = False):
    task_folder = data_tmp_path / "task-1"
    image_folder = task_folder / "slides_img"
    image_folder.mkdir(parents=True)
    (image_folder / "page_001.png").write_bytes(b"image")
    pdf_path = task_folder / "slides.pdf"
    pdf_path.write_bytes(b"%PDF-1.4 fake")

    monkeypatch.setattr(locking, "WRITER_LOCK_RETRY_DELAY_SECONDS", 0)
    monkeypatch.setattr(slides_processor, "record_slide_pages", lambda *_args, **_kwargs: [])
    monkeypatch.setattr(slides_processor, "count_pdf_pages", lambda _path: 1)

    def fake_pdf_to_images(_file_path, out_dir, **_kwargs):
        Path(out_dir).mkdir(parents=True, exist_ok=True)
        (Path(out_dir) / "page_001.png").write_bytes(b"image")
        return 1

    monkeypatch.setattr(slides_processor, "pdf_to_images", fake_pdf_to_images)
    calls = Calls()

    def fake_get_chat_service(*_args, **kwargs):
        calls.attributions.append(kwargs["attribution"])
        return SimpleNamespace(provider_id="builtin")

    monkeypatch.setattr(picture_agent, "get_chat_service", fake_get_chat_service)

    def process_image(_self, state):
        page_key = os.path.splitext(os.path.basename(state["current_image_path"]))[0]
        calls.images.append(page_key)
        return state["current_image_index"], page_key, {"detailed_markdown": "slide"}, 120

    monkeypatch.setattr(picture_agent.PictureProcessingAgent, "_process_image_task", process_image)
    monkeypatch.setattr(
        sidenote_handler.gpt_handler,
        "get_endpoint_config",
        lambda *_args, **_kwargs: SimpleNamespace(driver="openai_chat", api_key="key", base_url="http://llm", endpoint_id="builtin"),
    )

    attempts = {"count": 0}
    real_lock = sidenote_handler.folder_projection_lock

    @contextmanager
    def flaky_lock(kind, folder):
        attempts["count"] += 1
        if persistent or attempts["count"] == 1:
            raise NamedLockTimeout(f"artifact-projection:{kind}:test")
        with real_lock(kind, folder):
            yield

    monkeypatch.setattr(sidenote_handler, "folder_projection_lock", flaky_lock)

    manager = FakeTaskManager()
    workspace = workspace_for_task_folder(str(task_folder))
    try:
        asyncio.run(
            slides_processor.process_slides_task(
                task_id="task-1",
                file_paths=[str(pdf_path)],
                model="model",
                original_filenames=["slides.pdf"],
                task_manager=manager,
                similarity_threshold=None,
                username="alice",
                provider="builtin",
            )
        )
        if inspect is not None:
            store = get_artifact_store()
            inspect["workspace"] = workspace
            inspect["task_folder"] = str(task_folder)
            inspect["history"] = store.history(workspace, "slides.page_analysis", "all_pages")
            inspect["head"] = store.head(workspace, "slides.page_analysis", "all_pages")
            inspect["checkpoints"] = [
                record
                for record in store.list_workspace_checkpoints(workspace)
                if record.artifact_kind == "slides.page_analysis"
            ]
            pages_path = image_folder / "all_pages.json"
            inspect["all_pages"] = json.loads(pages_path.read_text(encoding="utf-8")) if pages_path.exists() else None
    finally:
        if not keep:
            get_artifact_store().delete_workspaces([workspace])
    return attempts, calls, manager


def test_slides_commit_lock_first_timeout_retries_without_repeating_the_model_call(data_tmp_path, monkeypatch):
    attempts, calls, manager = _run_slides_task(data_tmp_path, monkeypatch, persistent=False)

    assert attempts["count"] == 2
    assert calls.attributions == [CallAttribution("slides_parse", task_id="task-1")]
    assert calls.images == ["page_001"]
    assert manager.last_status == TaskStatus.COMPLETED


def test_slides_commit_lock_persistent_timeout_fails_after_one_model_call(data_tmp_path, monkeypatch):
    attempts, calls, manager = _run_slides_task(data_tmp_path, monkeypatch, persistent=True)

    assert attempts["count"] == locking.WRITER_LOCK_MAX_ATTEMPTS
    assert calls.images == ["page_001"]
    assert manager.last_status == TaskStatus.FAILED
    assert "Timed out waiting for named lock" in (manager.last_error or "")


def test_slides_parse_writes_hash_keys_as_one_checkpoint_and_rewinds_to_it(data_tmp_path, monkeypatch):
    inspect: dict = {}
    _attempts, _calls, manager = _run_slides_task(
        data_tmp_path, monkeypatch, persistent=False, inspect=inspect, keep=True
    )
    workspace = inspect["workspace"]
    image_folder = Path(inspect["task_folder"]) / "slides_img"
    hash_key = f"{hashlib.sha256(b'slides.pdf').hexdigest()[:8]}_001"
    try:
        assert manager.last_status == TaskStatus.COMPLETED
        assert [artifact.version for artifact in inspect["history"]] == [1]
        assert list(inspect["all_pages"]) == [hash_key]
        checkpoints = inspect["checkpoints"]
        assert len(checkpoints) == 1
        assert (checkpoints[0].version_before, checkpoints[0].version_after) == (None, 1)

        rewind_checkpoint(checkpoints[0].id, workspace=workspace)

        head = get_artifact_store().head(workspace, "slides.page_analysis", "all_pages")
        assert head.version == 1
        assert list(get_artifact_store().read_json(head)) == [hash_key]
        assert list(json.loads((image_folder / "all_pages.json").read_text(encoding="utf-8"))) == [hash_key]
    finally:
        get_artifact_store().delete_workspaces([workspace])
