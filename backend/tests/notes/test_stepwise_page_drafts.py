"""Continuing a failed step reuses paid image descriptions across source task ids."""

import asyncio
import base64
import json
import shutil
import subprocess
import threading
from pathlib import Path
from types import SimpleNamespace

import pytest

from app.core.config import settings
from app.document_parsing import recording_processor, slides_processor
from app.document_parsing.task_service import TaskStatus, TaskType, task_manager
from app.kernel.artifact_legacy import ensure_task_artifacts
from app.kernel.artifacts import get_artifact_store, workspace_for_task_folder
from app.note_generation.stepwise import pipeline
from app.shared.path_helper import UniversalFileHandler
from tests.document_parsing import test_image_metering as metering
from tests.notes import test_stepwise_regenerate_api as regeneration

account = metering.account
upstream = metering.upstream
api = regeneration.api
created = regeneration.created

PAGES = ("page_001", "page_002", "page_003")
BLOCKING_PAGE = "page_003"


def _splitter(filename: str) -> tuple[int, str] | None:
    if filename.endswith(".png"):
        return int(filename.removeprefix("page_").removesuffix(".png")), filename
    return None


def _image_page(messages: list[dict]) -> str:
    for message in messages:
        content = message["content"]
        if isinstance(content, list):
            for part in content:
                if part.get("type") == "image_url":
                    url = part["image_url"]["url"]
                    text = base64.b64decode(url.split(",", 1)[1]).decode()
                    return text.removeprefix("image bytes for ").split()[0]
    raise AssertionError("the request carried no image")


class Model:
    """Model boundary that records calls per page and can hold one call open."""

    def __init__(self, *, block: bool = False):
        self.block = block
        self.lock = threading.Lock()
        self.attempts = {page: 0 for page in PAGES}
        self.successes = {page: 0 for page in PAGES}
        self.paid: dict[str, str] = {}
        self.blocked = threading.Event()
        self.release = threading.Event()

    def describe(self, page: str) -> dict:
        with self.lock:
            self.attempts[page] += 1
            attempt = self.attempts[page]
            hold = self.block and page == BLOCKING_PAGE and attempt == 1
        if hold:
            self.blocked.set()
            assert self.release.wait(timeout=10), "the blocked call was never released"
        with self.lock:
            self.successes[page] += 1
            content = f"paid description for {page} (call {attempt})"
            self.paid[page] = content
        return {
            "choices": [{"message": {"role": "assistant", "content": content}}],
            "usage": {"prompt_tokens": 3, "completion_tokens": 4, "total_tokens": 7},
        }


class ChatService:
    provider_id = "builtin"

    def __init__(self, model: Model) -> None:
        self.model = model

    def generate_response(self, *, messages, model, **_kwargs):
        return self.model.describe(_image_page(messages))


def _install_model(monkeypatch, model: Model) -> None:
    from app.llm import gpt_handler as gpt_module

    monkeypatch.setattr(settings, "PICTURE_AGENT_MAX_CONCURRENCY", 1)
    monkeypatch.setattr(gpt_module, "get_endpoint_config", lambda *_a, **_k: SimpleNamespace(endpoint_id="builtin"))
    monkeypatch.setattr(gpt_module, "get_chat_service", lambda *_a, **_k: ChatService(model))


@pytest.fixture
def folder(data_tmp_path):
    return regeneration._stored_chaptered_folder(data_tmp_path)


@pytest.fixture
def regenerate(api, account, created, upstream, monkeypatch):
    client, _, base = api
    source_ids = []

    def dispatch(*, task_id, task_folder, model, provider, spec, **inputs):
        created.append(task_id)
        source_ids.append(task_id)
        staging = base.parent / task_folder
        staging.mkdir(parents=True, exist_ok=True)
        if "file_keys" in inputs:
            slides_processor.process_slides_task(
                task_id=task_id,
                file_paths=[str(base / Path(key).name) for key in inputs["file_keys"]],
                original_filenames=inputs["original_filenames"],
                model=model,
                provider=provider,
                spec=spec,
                base_dir=str(staging),
            )
        else:
            video = Path(inputs["file_key"]).name
            shutil.copyfile(base / video, staging / video)
            recording_processor.process_recording_task(
                task_id=task_id,
                file_path=str(staging / video),
                original_filename=inputs["original_filename"],
                spec=spec,
                model=model,
                provider=provider,
            )

    monkeypatch.setattr(pipeline, "dispatch_slides_task", dispatch)
    monkeypatch.setattr(pipeline, "dispatch_recording_task", dispatch)

    def run(step):
        catalog = client.get(regeneration.CATALOG_URL).json()
        plan = json.loads(regeneration._plan(catalog, {step}))
        choice = next(item for item in plan["steps"] if item["id"] == step)
        choice.update(model=metering.MODEL, provider="builtin")
        response = regeneration._post(client, json.dumps(plan))
        assert response.status_code == 200, response.text
        created.append(response.headers["X-Task-Id"])
        return regeneration._events(response)[-1]

    return run, source_ids


def _slides(username, base, pages):
    task = task_manager.create_task(
        task_type=TaskType.SLIDES,
        model=metering.MODEL,
        original_filename="slides.pdf",
        clerk_user_id=f"clerk_{username}",
        short_id=base.name,
    )
    if pages:
        metering._write_slide_pdf(base / "slides.pdf", pages)
    else:
        metering._add_pages(base, 2)
    keys = [f"users/{username}/tasks/{base.name}/slides.pdf"] if pages else []
    task_manager.update_task_status(task.id, TaskStatus.COMPLETED, result={"inputs": {"keys": keys}})
    return task


@pytest.mark.parametrize(("source", "failure"), [("slides", "storage"), ("screenshots", "pending_registration")])
def test_source_failure_charges_once_per_image(
    api, account, regenerate, created, upstream, monkeypatch, source, failure
):
    _, username, base = api
    run, source_ids = regenerate
    if source == "screenshots":
        task = regeneration._seed_screenshot_source_task(username, base)
        subprocess.run(
            [
                "ffmpeg",
                "-v",
                "error",
                "-y",
                "-f",
                "lavfi",
                "-i",
                "testsrc2=size=320x180:rate=1:duration=20",
                str(base / "recording.mp4"),
            ],
            check=True,
        )
        step, directory, kind = "screenshots", "frames", "recording.page_analysis"
        images = ["frame_00_00", "frame_00_10"]
        purpose = "recording_parse"
    else:
        task = _slides(username, base, ["top", "left"])
        step, directory, kind = "slides", "slides_img", "slides.page_analysis"
        images = ["page_001", "page_002"]
        purpose = "slides_parse"
    created.append(task.id)
    ensure_task_artifacts(str(base))
    store = get_artifact_store()
    workspace = workspace_for_task_folder(str(base))
    old_head = store.head(workspace, kind, "all_pages")
    target = base / directory / "all_pages.json"
    old_pages = target.read_bytes()
    write_failed = False
    register_failed = False
    if failure == "storage":
        write_bytes = UniversalFileHandler.write_bytes

        def fail_write_once(path, *args, **kwargs):
            nonlocal write_failed
            if not write_failed and Path(path) == target.parent / "page_002.png":
                write_failed = True
                return False
            return write_bytes(path, *args, **kwargs)

        monkeypatch.setattr(UniversalFileHandler, "write_bytes", fail_write_once)
    else:
        write_file = UniversalFileHandler.write_file
        put_json = type(store).put_json

        def fail_pending_once(path, *args, **kwargs):
            nonlocal write_failed
            if not write_failed and Path(path) == base / ".artifacts" / "pending" / kind / "all_pages.json":
                write_failed = True
                return False
            return write_file(path, *args, **kwargs)

        def fail_registration_once(self, workspace_id, artifact_kind, *args, **kwargs):
            nonlocal register_failed
            if not register_failed and artifact_kind == kind and workspace_id == workspace:
                register_failed = True
                raise OSError("page registration failed")
            return put_json(self, workspace_id, artifact_kind, *args, **kwargs)

        monkeypatch.setattr(UniversalFileHandler, "write_file", fail_pending_once)
        monkeypatch.setattr(type(store), "put_json", fail_registration_once)
    event = run(step)
    assert (write_failed or register_failed) and upstream.sent == images, event
    if failure == "pending_registration":
        assert write_failed and register_failed
    assert event["type"] == "error" and event["step_id"] == step, event
    drafts = base / ".regenerate" / directory
    assert sorted(UniversalFileHandler.list_tree(str(drafts))) == [f"{key}.json" for key in images]
    shutil.rmtree(drafts)  # The next request sees only the stored drafts.
    assert target.read_bytes() == old_pages
    assert store.head(workspace, kind, "all_pages").id == old_head.id
    retry = run(step)
    assert retry["type"] == "done", retry
    assert upstream.sent == images
    metering._assert_metered(account[1], source_ids[0], len(images), purpose)
    pages = json.loads(target.read_text())
    assert len(pages) == len(images)
    assert all(page["detailed_markdown"] == upstream.content for page in pages.values())
    head = store.head(workspace, kind, "all_pages")
    assert head.id != old_head.id and store.read_json(head) == pages
    assert not (base / ".regenerate").exists()
    assert not UniversalFileHandler.list_tree(str(base / ".regenerate"))

    assert run(step)["type"] == "done"
    assert upstream.sent == images * 2


def test_continue_after_cancellation_describes_only_the_remaining_pages(api, regenerate, created, upstream):
    _, username, base = api
    run, source_ids = regenerate
    created.append(_slides(username, base, ["top", "left", "center"]).id)

    def cancel_on_second_page():
        if len(upstream.sent) == 2:
            task_manager.update_task_status(source_ids[-1], TaskStatus.CANCELLED)

    upstream.on_send = cancel_on_second_page
    assert run("slides")["type"] == "error"
    assert upstream.sent == ["page_001", "page_002"]
    assert run("slides")["type"] == "done"
    assert len(source_ids) == 2
    assert upstream.sent == ["page_001", "page_002", "page_003"]


def test_changed_page_keeps_the_new_description_when_staging_copies_differ(
    api, account, regenerate, created, upstream, failing_storage, monkeypatch
):
    from tests.notes import test_stepwise_stale_sources as stale

    _, username, base = api
    run, source_ids = regenerate
    stale._seed_slides_note(username, base, created)
    pdf = base / "slides.pdf"
    metering._write_slide_pdf(pdf, ["top"])
    stale._replace_source(base, "source.slides", pdf.name, pdf.read_bytes())
    dispatch = pipeline.dispatch_slides_task

    def interrupt(**kwargs):
        with failing_storage("PutObject", f"{kwargs['task_id']}/slides_img/page_001.json"):
            dispatch(**kwargs)

    with monkeypatch.context() as patch:
        patch.setattr(pipeline, "dispatch_slides_task", interrupt)
        event = run("slides")
    assert event["type"] == "error" and upstream.sent == ["page_001"], event
    assert run("slides")["type"] == "done"
    assert upstream.sent == ["page_001"]
    metering._assert_metered(account[1], source_ids[0], 1)
    pages = metering._all_pages(base / "slides_img")
    assert list(pages.values()) == [{"detailed_markdown": upstream.content}]


def test_cancelled_worker_and_next_stepwise_run_describe_each_page_once(data_tmp_path, monkeypatch):
    from app.document_parsing.image_descriptions import Selection, image_options
    from app.document_parsing.slides_recipe import SlidesInputs, run_slides
    from app.document_parsing.task_specs import SlidesSpec
    from app.kernel import recipe_runner

    model = Model(block=True)
    _install_model(monkeypatch, model)
    entries = threading.Semaphore(0)
    real_lock = recipe_runner.paid_stage_lock

    def observed(*args, **kwargs):
        if not kwargs.get("wait", True):
            entries.release()
        return real_lock(*args, **kwargs)

    monkeypatch.setattr(recipe_runner, "paid_stage_lock", observed)
    note = data_tmp_path / "task" / "note"
    folders = {}
    for name in ("old", "new"):
        stage = note / ".stepwise" / name / "slides_img"
        stage.mkdir(parents=True)
        for page in PAGES:
            (stage / f"{page}.png").write_bytes(f"image bytes for {page}".encode())
        folders[name] = stage

    def start(folder, should_cancel):
        results, errors = [], []
        started = threading.Event()

        def run():
            started.set()
            try:
                options = image_options(
                    clerk_user_id="clerk_owner",
                    task_id="task-1",
                    model="vision-model",
                    provider="builtin",
                    should_stop=should_cancel,
                )
                results.append(
                    run_slides(
                        SlidesInputs(str(folder.parent), [], [], SlidesSpec()),
                        options,
                        given={"select": Selection(str(folder), _splitter, None)},
                    )
                )
            except BaseException as exc:
                errors.append(exc)

        thread = threading.Thread(target=run, daemon=True)
        thread.start()
        assert started.wait(5)
        return thread, results, errors

    old_cancel = threading.Event()
    try:
        old_thread, _old_results, old_errors = start(folders["old"], old_cancel.is_set)
        assert model.blocked.wait(10)
        old_cancel.set()
        new_thread, new_results, new_errors = start(folders["new"], lambda: False)
        assert entries.acquire(timeout=10) and entries.acquire(timeout=10)
        assert new_results == [] and new_errors == []
        assert model.attempts == {page: 1 for page in PAGES}
        model.release.set()
        old_thread.join(10)
        new_thread.join(10)
        assert not old_thread.is_alive() and not new_thread.is_alive()
        assert len(old_errors) == 1 and isinstance(old_errors[0], asyncio.CancelledError)
        assert new_errors == []
        result = new_results[0]
        assert result.total_tokens == 0 and result.failed_images == []
        assert model.attempts == {page: 1 for page in PAGES}
        assert model.successes == {page: 1 for page in PAGES}
        pages = metering._all_pages(folders["new"])
        assert list(pages) == list(PAGES)
        assert [page["detailed_markdown"] for page in pages.values()] == [
            model.paid[page] for page in PAGES
        ]
        drafts = note / ".regenerate" / "slides_img"
        assert sorted(path.name for path in drafts.iterdir()) == [f"{page}.json" for page in PAGES]
    finally:
        old_cancel.set()
        model.release.set()
        get_artifact_store().delete_workspaces(
            [workspace_for_task_folder(str(path)) for path in (note, *folders.values())]
        )


def test_a_checkpoint_write_failure_stops_paid_calls_and_retry_reuses_the_finished_page(
    api, regenerate, created, upstream, failing_storage, folder
):
    _, username, base = api
    run, source_ids = regenerate
    created.append(_slides(username, base, []).id)

    with failing_storage("PutObject", ".regenerate/slides_img/page_001.json"):
        event = run("slides")
    assert event["type"] == "error" and event["step_id"] == "slides", event
    assert upstream.sent == ["page_001"]
    draft_file = base / ".regenerate" / "slides_img" / "page_001.json"
    assert json.loads(draft_file.read_text(encoding="utf-8"))["detailed_markdown"] == upstream.content

    retry = run("slides")

    assert retry["type"] == "done", retry
    assert upstream.sent == ["page_001", "page_002"]
    for page in ("page_001", "page_002"):
        assert (base / "slides_img" / f"{page}.json").exists()
    assert not (base / ".regenerate").exists()
    all_pages = json.loads((base / "slides_img" / "all_pages.json").read_text(encoding="utf-8"))
    assert [page["detailed_markdown"] for page in all_pages.values()] == [upstream.content] * 2


def test_explicit_regeneration_clears_old_drafts_and_requests_every_page(
    api, regenerate, created, upstream, folder
):
    from app.note_generation.prompts import picture_prompt
    from app.note_generation.stepwise import draft
    from app.shared.stage_inputs import file_sha256, input_sha256

    _, username, base = api
    run, source_ids = regenerate
    created.append(_slides(username, base, []).id)
    pages = ["page_001", "page_002"]
    drafts = base / ".regenerate" / "slides_img"
    drafts.mkdir(parents=True)
    for page in pages:
        image = base / "slides_img" / f"{page}.png"
        checkpoint = {
            "detailed_markdown": f"old paid {page}",
            "input_sha256": input_sha256(prompt=picture_prompt, image=file_sha256(str(image))),
        }
        (drafts / f"{page}.json").write_text(json.dumps(checkpoint), encoding="utf-8")
    draft.save_run(
        str(base),
        draft.DraftRun(
            steps={"slides": "keep"},
            model=metering.MODEL,
            provider="builtin",
            language="English",
        ),
    )

    event = run("slides")

    assert event["type"] == "done", event
    assert upstream.sent == pages
    for page in pages:
        saved = json.loads((base / "slides_img" / f"{page}.json").read_text(encoding="utf-8"))
        assert saved["detailed_markdown"] == upstream.content
    assert not (base / ".regenerate").exists()


def test_changed_image_or_prompt_re_requests_only_the_changed_pages(data_tmp_path, monkeypatch):
    from app.document_parsing import description_carryover, image_descriptions
    from app.document_parsing.image_descriptions import Selection, image_options
    from app.document_parsing.slides_recipe import SlidesInputs, run_slides
    from app.document_parsing.task_specs import SlidesSpec

    model = Model()
    model.release.set()
    _install_model(monkeypatch, model)
    note = data_tmp_path / "note"
    stage = note / ".stepwise" / "run"
    images = stage / "slides_img"
    images.mkdir(parents=True)
    for page in PAGES:
        (images / f"{page}.png").write_bytes(f"image bytes for {page}".encode())

    def describe():
        options = image_options(
            clerk_user_id="clerk_owner", task_id="task-1", model="vision-model", provider="builtin"
        )
        return run_slides(
            SlidesInputs(str(stage), [], [], SlidesSpec()),
            options,
            given={"select": Selection(str(images), _splitter, None)},
        )

    try:
        describe()
        assert model.attempts == {page: 1 for page in PAGES}

        (images / f"{PAGES[0]}.png").write_bytes(b"image bytes for page_001 changed")
        describe()
        assert model.attempts == {PAGES[0]: 2, PAGES[1]: 1, PAGES[2]: 1}

        monkeypatch.setattr(image_descriptions, "picture_prompt", "changed prompt")
        monkeypatch.setattr(description_carryover, "picture_prompt", "changed prompt")
        describe()
        assert model.attempts == {PAGES[0]: 3, PAGES[1]: 2, PAGES[2]: 2}
        assert model.successes == {PAGES[0]: 3, PAGES[1]: 2, PAGES[2]: 2}
    finally:
        get_artifact_store().delete_workspaces(
            [workspace_for_task_folder(str(path)) for path in (note, stage)]
        )
