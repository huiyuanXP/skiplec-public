"""A cancelled picture run and its retry behind it pay for each page once.

Both runs go through the real folder pipeline; only the model service and task
metadata are replaced.
"""

from __future__ import annotations

import asyncio
import json
import threading
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

import pytest

from app.core.config import settings
from app.document_parsing import sidenote_handler
from app.gateway.errors import UpstreamError
from app.kernel.artifacts import get_artifact_store, read_json_artifact, workspace_for_task_folder
from app.note_generation import picture_agent
from app.note_generation.step_inputs import load_note_sources
from app.shared.path_helper import StorageReadError, StorageWriteError, UniversalFileHandler

PAGES = ("page_001", "page_002", "page_003")
BLOCKING_PAGE = "page_003"


def _splitter(filename: str) -> tuple[int, str] | None:
    if filename.endswith(".png"):
        return int(filename.removeprefix("page_").removesuffix(".png")), filename
    return None


class FakeModel:
    """Model boundary that records calls per page and can hold one call open."""

    def __init__(self, fail_first: Exception | None = None):
        self.fail_first = fail_first
        self.lock = threading.Lock()
        self.attempts = {page: 0 for page in PAGES}
        self.successes = {page: 0 for page in PAGES}
        self.failures = {page: 0 for page in PAGES}
        self.paid = {}
        self.blocked = threading.Event()
        self.release = threading.Event()

    def describe(self, page: str) -> dict:
        with self.lock:
            self.attempts[page] += 1
            attempt = self.attempts[page]
            block = page == BLOCKING_PAGE and attempt == 1
        if block:
            self.blocked.set()
            assert self.release.wait(timeout=10), "the blocked call was never released"
        if page == BLOCKING_PAGE and attempt == 1 and self.fail_first is not None:
            with self.lock:
                self.failures[page] += 1
            raise self.fail_first
        with self.lock:
            self.successes[page] += 1
            content = f"paid description for {page} (call {attempt})"
            self.paid[page] = content
        return {
            "choices": [{"message": {"role": "assistant", "content": content}}],
            "usage": {"total_tokens": 7},
        }


class FakeChatService:
    def __init__(self, model: FakeModel):
        self.model = model
        self.provider_id = "builtin"

    def create_messages(self, *, picture_files, prompt):
        return [{"role": "user", "content": Path(picture_files[0]).stem}]

    def generate_response(self, *, messages, model):
        return self.model.describe(messages[0]["content"])


class FakeTaskManager:
    def get_task(self, task_id: str):
        return SimpleNamespace(clerk_user_id="clerk_owner")

    def update_task_status(self, task_id: str, status, **kwargs):
        return True


@pytest.fixture
def pipeline(monkeypatch):
    monkeypatch.setattr(settings, "PICTURE_AGENT_MAX_CONCURRENCY", 1)
    monkeypatch.setattr(settings, "PICTURE_AGENT_MAX_RETRIES", 2)
    monkeypatch.setattr(picture_agent.time, "sleep", lambda _seconds: None)
    monkeypatch.setattr(
        sidenote_handler.gpt_handler,
        "get_endpoint_config",
        lambda *_args, **_kwargs: SimpleNamespace(
            endpoint_id="builtin", driver="openai_chat", api_key="", base_url="http://llm.invalid"
        ),
    )

    def install(model: FakeModel) -> None:
        monkeypatch.setattr(picture_agent, "get_chat_service", lambda *_args, **_kwargs: FakeChatService(model))

    return install


@pytest.fixture
def folder(data_tmp_path):
    created: list[Path] = []

    def build(name: str) -> Path:
        task_folder = data_tmp_path / "task"
        image_folder = task_folder / name
        image_folder.mkdir(parents=True, exist_ok=True)
        for page in PAGES:
            (image_folder / f"{page}.png").write_bytes(f"image bytes for {page}".encode())
        created.append(task_folder)
        return image_folder

    yield build
    get_artifact_store().delete_workspaces(
        [workspace_for_task_folder(str(task_folder)) for task_folder in created]
    )


@pytest.fixture
def stage_entries(monkeypatch):
    """Released each time a run reaches the paid-stage lock."""
    entries = threading.Semaphore(0)
    real_lock = sidenote_handler.paid_stage_lock

    def observed(*args, **kwargs):
        entries.release()
        return real_lock(*args, **kwargs)

    monkeypatch.setattr(sidenote_handler, "paid_stage_lock", observed)
    return entries


def _wait_for_both_runs(entries: threading.Semaphore) -> None:
    assert entries.acquire(timeout=10) and entries.acquire(timeout=10)


def _start_run(image_folder: Path, should_cancel):
    results: list[tuple] = []
    errors: list[BaseException] = []
    started = threading.Event()

    def run() -> None:
        started.set()
        try:
            results.append(
                sidenote_handler.generate_picture_descriptions_for_folder(
                    str(image_folder),
                    _splitter,
                    model="vision-model",
                    provider="builtin",
                    task_id="task-1",
                    clerk_user_id="clerk_owner",
                    task_mgr=FakeTaskManager(),
                    should_cancel=should_cancel,
                )
            )
        except BaseException as exc:
            errors.append(exc)

    thread = threading.Thread(target=run, daemon=True)
    thread.start()
    assert started.wait(timeout=5)
    return thread, results, errors


def _wait_until_blocked(model: FakeModel) -> None:
    assert model.blocked.wait(timeout=10), "page 3 call never started"


def _all_pages(image_folder: Path) -> dict:
    return json.loads((image_folder / "all_pages.json").read_text(encoding="utf-8"))


@pytest.mark.parametrize(
    ("folder_name", "kind", "failure"),
    [
        ("slides_img", "slides.page_analysis", "pending_registration"),
        ("frames", "recording.page_analysis", "registration"),
    ],
)
def test_page_analysis_recovers_descriptions(pipeline, folder, folder_name, kind, failure, failing_storage):
    model = FakeModel()
    model.release.set()
    pipeline(model)
    images = folder(folder_name)
    store = get_artifact_store()
    workspace = workspace_for_task_folder(str(images.parent))
    old = store.put_json(workspace, kind, "all_pages", {"page_001": {"detailed_markdown": "old"}})

    def describe():
        return sidenote_handler.generate_picture_descriptions_for_folder(
            str(images),
            _splitter,
            "vision-model",
            "builtin",
            "task-1",
            "clerk_owner",
            task_mgr=FakeTaskManager(),
        )

    if failure == "registration":
        with patch.object(store, "put_json", side_effect=OSError("store down")) as register:
            _, tokens, failed, _ = describe()
        register.assert_called_once()
        assert tokens == 7 * len(PAGES) and failed == []
        assert store.head(workspace, kind, "all_pages").version == old.version
    else:
        with (
            failing_storage("PutObject", f".artifacts/pending/{kind}/all_pages.json"),
            patch.object(store, "put_json", side_effect=OSError("store down")),
            pytest.raises(StorageWriteError),
        ):
            describe()
        assert store.head(workspace, kind, "all_pages").version == old.version
        _, tokens, failed, _ = describe()
        assert tokens == 0 and failed == []
    sources = load_note_sources(str(images.parent))
    assert (sources.slides if folder_name == "slides_img" else sources.frames) == model.paid
    assert model.attempts == {page: 1 for page in PAGES}
    head, pages = read_json_artifact(str(images.parent), kind, "all_pages")
    assert head.version == old.version + 1
    assert {key: page["detailed_markdown"] for key, page in pages.items()} == model.paid


@pytest.mark.parametrize(("content", "error"), [(None, StorageReadError), ("{", ValueError), ("[]", ValueError)])
def test_page_analysis_registration_requires_readable_object(data_tmp_path, content, error):
    images = data_tmp_path / "slides_img"
    if content is not None:
        assert UniversalFileHandler.write_file(str(images / "all_pages.json"), content, require_s3_sync=True)
    with pytest.raises(error):
        sidenote_handler._register_page_analysis(str(images))


def test_cancel_and_retry_describes_each_page_once(pipeline, folder, stage_entries):
    model = FakeModel()
    pipeline(model)
    image_folder = folder("slides_img")
    old_cancel = threading.Event()

    old_thread, _old_results, old_errors = _start_run(image_folder, old_cancel.is_set)
    _wait_until_blocked(model)
    old_cancel.set()
    new_thread, new_results, new_errors = _start_run(image_folder, lambda: False)
    _wait_for_both_runs(stage_entries)

    model.release.set()
    old_thread.join(timeout=10)
    new_thread.join(timeout=10)
    assert not old_thread.is_alive() and not new_thread.is_alive()

    assert len(old_errors) == 1 and isinstance(old_errors[0], asyncio.CancelledError)
    assert new_errors == []
    _image_folder, tokens, failed, _warnings = new_results[0]
    assert failed == []
    assert tokens == 0
    assert model.successes == {page: 1 for page in PAGES}
    assert model.attempts == {page: 1 for page in PAGES}
    pages = _all_pages(image_folder)
    assert list(pages) == list(PAGES)
    assert pages[BLOCKING_PAGE]["detailed_markdown"] == model.paid[BLOCKING_PAGE]


def test_a_cancelled_failed_call_is_not_retried_and_the_retry_calls_it_again(pipeline, folder):
    model = FakeModel(fail_first=UpstreamError("rate limited", upstream_status=429))
    pipeline(model)
    image_folder = folder("slides_img")
    old_cancel = threading.Event()

    old_thread, _old_results, old_errors = _start_run(image_folder, old_cancel.is_set)
    _wait_until_blocked(model)
    old_cancel.set()
    model.release.set()
    old_thread.join(timeout=10)
    assert not old_thread.is_alive()

    assert len(old_errors) == 1 and isinstance(old_errors[0], asyncio.CancelledError)
    assert model.attempts[BLOCKING_PAGE] == 1
    assert model.failures[BLOCKING_PAGE] == 1
    assert model.successes[BLOCKING_PAGE] == 0

    new_thread, new_results, new_errors = _start_run(image_folder, lambda: False)
    new_thread.join(timeout=10)
    assert not new_thread.is_alive()

    assert new_errors == []
    _image_folder, tokens, failed, _warnings = new_results[0]
    assert failed == []
    assert tokens == 7
    assert model.attempts[BLOCKING_PAGE] == 2
    assert model.successes == {page: 1 for page in PAGES}
    pages = _all_pages(image_folder)
    assert list(pages) == list(PAGES)
    assert pages[BLOCKING_PAGE]["detailed_markdown"] == model.paid[BLOCKING_PAGE]


def test_a_retry_cancelled_while_waiting_makes_no_model_call_and_raises_cancelled(pipeline, folder, stage_entries):
    model = FakeModel()
    pipeline(model)
    image_folder = folder("slides_img")
    old_cancel = threading.Event()

    old_thread, _old_results, old_errors = _start_run(image_folder, old_cancel.is_set)
    _wait_until_blocked(model)
    new_cancel = threading.Event()
    new_thread, _new_results, new_errors = _start_run(image_folder, new_cancel.is_set)
    try:
        _wait_for_both_runs(stage_entries)
        new_cancel.set()
        new_thread.join(timeout=10)

        assert not new_thread.is_alive()
        assert len(new_errors) == 1 and isinstance(new_errors[0], asyncio.CancelledError)
        assert model.attempts[BLOCKING_PAGE] == 1
        assert old_thread.is_alive()
    finally:
        old_cancel.set()
        model.release.set()
        old_thread.join(timeout=10)
        new_thread.join(timeout=10)

    assert not old_thread.is_alive()
    assert len(old_errors) == 1 and isinstance(old_errors[0], asyncio.CancelledError)
    assert model.successes[BLOCKING_PAGE] == 1
    assert model.attempts[BLOCKING_PAGE] == 1
