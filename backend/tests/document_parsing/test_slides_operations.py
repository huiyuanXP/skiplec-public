"""Source jobs share ownership, conflict, retry and checkpoint semantics with note jobs."""

import shutil
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from threading import Barrier
from unittest.mock import Mock, patch
from uuid import uuid4

import pytest

from app.auth.dependencies import CurrentUser
from app.document_parsing import execution, slides_processor, source_jobs
from app.document_parsing.task_service import TaskStatus, TaskType, task_manager
from app.document_parsing.task_specs import SlidesSpec
from app.gateway.capabilities import Capability
from app.kernel.artifacts import (
    get_artifact_store,
    input_lineage_of,
    record_reference_artifact,
    workspace_for_task_folder,
)
from app.kernel.operations import OperationCall, OperationCaller, OperationError, execute_operation
from app.note_generation import step_inputs, step_jobs
from app.notes import source_materials_state as materials
from app.notes.trash_store import get_trash_store
from app.shared.path_helper import StorageWriteError, UniversalFileHandler
from app.shared.user_paths import resolve_user_task_folder
from tests.conftest import UNIFIED_TEST_USER, UNIFIED_TEST_USER_CLERK_ID
from tests.document_parsing import test_image_metering as metering
from tests.pdf_factory import Page, make_pdf

OWNER = CurrentUser(username=UNIFIED_TEST_USER, clerk_user_id=UNIFIED_TEST_USER_CLERK_ID, role="user")
CALLER = OperationCaller(OWNER, frozenset({"*"}), writer_type="run", writer_id="agent", run_id="run-1")
RENDER = "slides.render_pages"
EXTRACT = "slides.extract_text"
DESCRIBE = "slides.describe_pages"
upstream = metering.upstream


@pytest.fixture
def folder(configured_platform_provider):
    path = Path(resolve_user_task_folder(OWNER.username, uuid4().hex))
    path.mkdir()
    UniversalFileHandler.write_checkpoint(str(path / "pdf_manifest.json"), "{}")
    yield path
    task_manager.delete_tasks_by_folder(path.name, OWNER.clerk_user_id)
    get_artifact_store().delete_workspaces([workspace_for_task_folder(str(path))])
    shutil.rmtree(path)


def _slide(text: str) -> Page:
    return Page(text=[(10, 20, text)], size=(130, 80))


@pytest.fixture
def note(folder):
    (folder / "slides.pdf").write_bytes(make_pdf([_slide("Lesson")]))
    return folder


@pytest.fixture(autouse=True)
def dispatch(monkeypatch):
    launch = Mock(side_effect=lambda task_id: execution.start_run("lambda", task_id))
    monkeypatch.setattr(source_jobs, "dispatch_source_step", launch)
    return launch


def _call(note, name=RENDER, caller=CALLER, **params):
    payload = {"task_id": note.name, **params}
    if name in (RENDER, DESCRIBE):
        return execute_operation("job.start", {"operation": name, "input": payload}, caller).job_id
    return execute_operation(name, payload, caller)


def _run(note, expected=TaskStatus.COMPLETED, name=RENDER, **params):
    job_id = _call(note, name, **params)
    return _finish(job_id, expected)


def _finish(job_id, expected=TaskStatus.COMPLETED):
    source_jobs.run_source_step(job_id)
    task = execute_operation("job.get", {"job_id": job_id}, CALLER)
    assert task.status == expected, task.error_message
    return task


@pytest.mark.parametrize("name", [RENDER, EXTRACT])
def test_scope_inputs_and_ownership(folder, dispatch, name):
    def denied(status, caller=CALLER, **params):
        with pytest.raises(OperationError) as error:
            _call(folder, name, caller, **params)
        assert error.value.status_code == status
        return error.value.detail

    denied(403, OperationCaller(OWNER, frozenset({"jobs:run", "sources:read"})))
    denied(404, OperationCaller.session(CurrentUser(username="other", clerk_user_id="other", role="user")))
    denied(422, path="other.pdf")
    assert "Upload" in denied(409)
    with patch.object(step_inputs, "paper_document_ids", return_value={folder.name}):
        denied(404)
    trash = get_trash_store()
    assert trash.trash(OWNER.clerk_user_id, "note", folder.name)
    try:
        denied(404)
    finally:
        trash.restore(OWNER.clerk_user_id, "note", folder.name)
    dispatch.assert_not_called()


def test_render_records_job_group_and_reuses_current_pages(note):
    task = _run(note)
    assert task.type == TaskType.NOTE_STEP
    assert task.result["workflow"] == {"task_folder": note.name, "step": RENDER, "family": "slides", "input": {}}
    store = get_artifact_store()
    workspace = workspace_for_task_folder(str(note))
    head = store.head(workspace, "slides.pages", "page_001")
    assert task.result["step"] == {
        "artifacts": [{"kind": "slides.pages", "key": "page_001", "version": head.version}],
        "reused": False,
        "usage": {"total_tokens": 0},
    }
    records = store.list_group_checkpoints(workspace, task.result["operation"]["group_id"])
    record = next(item for item in records if item.artifact_id == head.id)
    assert (record.writer_type, record.writer_id, record.run_id) == ("run", "agent", "run-1")
    assert _run(note).result["step"] == {**task.result["step"], "reused": True}


def test_extract_uses_current_references_in_material_order_and_original_names(folder):
    store = get_artifact_store()
    entries, heads = [], []
    for name, original in [("z.pdf", "First.pdf"), ("a.pdf", "Next.pdf")]:
        (folder / name).write_bytes(make_pdf([_slide(name), _slide("")]))
        entries.append(materials.MaterialEntry("slides", name, original, (name,)))
        heads.append(record_reference_artifact(str(folder), "source.slides", name, name))
    (folder / "unlisted.pdf").write_bytes(make_pdf([_slide("Unlisted")]))
    entries.append(materials.MaterialEntry("slides", "unused.pdf", "unused.pdf", ("unused.pdf",)))
    assert materials.write_state(str(folder), entries)

    result = _call(folder, EXTRACT)
    assert result.page_count == 4
    first, second = (materials.pdf_hash_for_name(e.original_name) for e in entries[:2])
    assert result.blank_pages == [f"{first}_002", f"{second}_002"]
    head = store.head(heads[0].workspace, "slides.page_text", "all_pages")
    assert result.artifact.version == head.version
    assert execute_operation("artifact.get", result.artifact.model_dump(), CALLER).content == {
        f"{first}_001": "z.pdf",
        f"{first}_002": "",
        f"{second}_001": "a.pdf",
        f"{second}_002": "",
    }
    assert head.input_lineage == input_lineage_of(*heads)
    assert _call(folder, EXTRACT) == result
    heads[0] = record_reference_artifact(str(folder), "source.slides", "z.pdf", "z.pdf")
    changed = _call(folder, EXTRACT)
    assert changed.artifact.version == head.version + 1
    assert store.head(head.workspace, head.kind, head.key).input_lineage == input_lineage_of(*heads)


def test_missing_head_is_registered_before_processing_both_pdfs(folder):
    for name in ("first.pdf", "second.pdf"):
        (folder / name).write_bytes(make_pdf([_slide(name)]))
    first = record_reference_artifact(str(folder), "source.slides", "first.pdf", "first.pdf")
    store = get_artifact_store()
    assert len(_run(folder).result["step"]["artifacts"]) == 2
    second = store.head(first.workspace, "source.slides", "second.pdf")
    assert second.content_ref["sha256"] and second.content_ref["size"] == (folder / "second.pdf").stat().st_size
    assert len(_run(folder).result["step"]["artifacts"]) == 2
    result = _call(folder, EXTRACT)
    assert execute_operation("artifact.get", result.artifact.model_dump(), CALLER).content == {
        f"{materials.pdf_hash_for_name(name)}_001": name for name in ("first.pdf", "second.pdf")
    }
    assert store.head(first.workspace, "slides.page_text", "all_pages").input_lineage == input_lineage_of(first, second)


def test_missing_reference_registration_failure_stops_dispatch(note, dispatch):
    (note / "next.pdf").write_bytes(make_pdf([_slide("Next")]))
    record_reference_artifact(str(note), "source.slides", "slides.pdf", "slides.pdf")
    with patch.object(source_jobs, "register_source_artifacts", side_effect=StorageWriteError("index failed")):
        with pytest.raises(OperationError) as error:
            _call(note)
    assert error.value.status_code == 503
    dispatch.assert_not_called()


def test_failed_render_keeps_previous_pages_then_retries(note):
    first = _run(note)
    page = note / "slides_img/page_001.png"
    old = page.read_bytes()
    (note / "slides.pdf").write_bytes(make_pdf([_slide("Updated")]))
    record_reference_artifact(str(note), "source.slides", "slides.pdf", "slides.pdf")
    with patch.object(slides_processor, "pdf_to_images", side_effect=RuntimeError("broken render")):
        assert _run(note, TaskStatus.FAILED).error_message == "broken render"
    assert page.read_bytes() == old
    assert _run(note).result["step"]["artifacts"] != first.result["step"]["artifacts"]
    assert page.read_bytes() != old


def test_cancel_during_render_stays_cancelled_and_can_retry(note):
    job_id = _call(note)

    def cancel(*args, progress_callback, **kwargs):
        execute_operation("job.cancel", {"job_id": job_id}, CALLER)
        progress_callback(10)
        pytest.fail("render continued after cancellation")

    with patch.object(slides_processor, "pdf_to_images", cancel):
        source_jobs.run_source_step(job_id)
        source_jobs.run_source_step(job_id)
    assert task_manager.get_task(job_id).status == TaskStatus.CANCELLED
    assert not (note / "slides_img/page_001.png").exists()
    _run(note)


def test_dispatch_failure_releases_slot(note, dispatch):
    launch = dispatch.side_effect
    dispatch.side_effect = RuntimeError("queue down")
    with pytest.raises(OperationError) as error:
        _call(note)
    assert error.value.status_code == 500
    task = task_manager.get_task(dispatch.call_args.kwargs["task_id"])
    assert task.status == TaskStatus.FAILED and task.error_message == "queue down"
    dispatch.side_effect = launch
    _run(note)


def test_double_click_creates_one_job_and_blocks_text_extraction(note, dispatch):
    barrier = Barrier(2, timeout=15)

    def start(_):
        barrier.wait()
        try:
            return _call(note)
        except OperationError as exc:
            return exc.status_code

    with ThreadPoolExecutor(max_workers=2) as pool:
        results = list(pool.map(start, range(2)))
    dispatch.assert_called_once()
    active = task_manager.get_incomplete_tasks_by_folder(note.name, OWNER.clerk_user_id)
    assert len(active) == 1 and set(results) == {409, active[0].id}
    workspace = workspace_for_task_folder(str(note))
    assert len(get_artifact_store().history(workspace, "source.slides", "slides.pdf")) == 1
    with pytest.raises(OperationError) as error:
        _call(note, EXTRACT)
    assert error.value.status_code == 409


@pytest.mark.parametrize(
    "task_type",
    [
        TaskType.SLIDES,
        TaskType.RECORDING,
        TaskType.NOTE_GENERATION,
        TaskType.NOTE_ENRICHMENT,
    ],
)
def test_active_pipeline_blocks_source_job(note, task_type):
    task = task_manager.create_task(task_type, "", "input", OWNER.clerk_user_id, note.name)
    with pytest.raises(OperationError) as error:
        _call(note)
    assert error.value.status_code == 409
    if task_type == TaskType.NOTE_GENERATION:
        task_manager.update_task_status(task.id, TaskStatus.AWAITING_OUTLINE_REVIEW)
        _call(note)


@pytest.mark.parametrize(
    ("first", "second", "blocked"),
    [
        ("slides", "slides", True),
        ("frames", "frames", True),
        ("transcript", "transcript", True),
        ("slides", "frames", False),
        ("slides", "transcript", False),
        ("frames", "transcript", False),
        ("outline", "slides", True),
        ("frames", "outline", True),
        ("transcript", "ch_01", False),
        ("repair", "slides", False),
        ("ch_01", "ch_01", True),
        ("ch_01", "ch_02", False),
        ("outline", "ch_01", True),
    ],
)
def test_conflict_groups(folder, first, second, blocked):
    def launch(family, suffix):
        source = family in {"slides", "frames", "transcript"}
        return step_jobs.start_step_job(
            folder.name,
            OWNER.clerk_user_id,
            f"fake.{suffix}" if source else family,
            dict,
            Mock(),
            family=family if source else None,
        )

    launch(first, "first")
    if blocked:
        with pytest.raises(OperationError) as error:
            launch(second, "second")
        assert error.value.status_code == 409
    else:
        launch(second, "second")


def test_paid_vision_checks_endpoint_then_access_then_balance(monkeypatch):
    checks = Mock()
    checks.endpoint.return_value = "resolved"
    monkeypatch.setattr(source_jobs, "resolve_endpoint_for_dispatch", checks.endpoint)
    monkeypatch.setattr(source_jobs, "validate_user_model_access", checks.access)
    monkeypatch.setattr(source_jobs, "check_negative_balance", checks.balance)
    call = OperationCall(CALLER, None, None)
    assert source_jobs.check_paid_vision(call, "model", "api", "slide_parsing") == "resolved"
    assert checks.mock_calls == [
        ("endpoint", (OWNER.clerk_user_id, "api", "model"), {"needs": Capability.VISION}),
        ("access", (OWNER.effective_role, "model", "slide_parsing", "resolved"), {}),
        ("balance", (OWNER.clerk_user_id,), {}),
    ]


@pytest.fixture
def vision(upstream):
    metering._set_balance(OWNER.clerk_user_id, 1000)
    yield upstream
    metering._clear_usage(OWNER.clerk_user_id)


def _describe(folder, expected=TaskStatus.COMPLETED, **params):
    return _run(folder, expected, DESCRIBE, model=metering.MODEL, **params)


@pytest.mark.parametrize("params", [
    {},
    {"model": "  "},
    {"model": metering.MODEL, "similarity_threshold": -1},
    {"model": metering.MODEL, "similarity_threshold": True},
    {"model": metering.MODEL, "provider": 10},
])
def test_describe_validates_input_before_dispatch(note, dispatch, params):
    with pytest.raises(OperationError) as error:
        _call(note, DESCRIBE, **params)
    assert error.value.status_code == 422
    dispatch.assert_not_called()


def test_describe_requires_current_render_at_start_and_in_worker(note, vision):
    def needs_render():
        with pytest.raises(OperationError) as error:
            _call(note, DESCRIBE, model=metering.MODEL)
        assert error.value.status_code == 409 and RENDER in error.value.detail

    needs_render()
    _run(note)
    job_id = _call(note, DESCRIBE, model=metering.MODEL)
    with pytest.raises(OperationError) as error:
        _call(note, DESCRIBE, model=metering.MODEL)
    assert error.value.status_code == 409
    (note / "slides.pdf").write_bytes(make_pdf([_slide("Replaced")]))
    record_reference_artifact(str(note), "source.slides", "slides.pdf", "slides.pdf")
    assert RENDER in _finish(job_id, TaskStatus.FAILED).error_message
    needs_render()
    assert vision.sent == []
    _run(note)
    _describe(note)
    assert vision.sent == ["page_001"]


def test_describe_uses_lineage_for_older_pages_without_a_marker(note, vision):
    _run(note)
    assert UniversalFileHandler.remove(str(note / "slides_img/pages.input.json"), strict=True)
    _describe(note)
    (note / "slides.pdf").write_bytes(make_pdf([_slide("Replaced")]))
    record_reference_artifact(str(note), "source.slides", "slides.pdf", "slides.pdf")
    with pytest.raises(OperationError) as error:
        _call(note, DESCRIBE, model=metering.MODEL)
    assert error.value.status_code == 409 and RENDER in error.value.detail
    assert vision.sent == ["page_001"]


def test_describe_deduplicates_maps_original_names_and_attributes_usage(folder, vision):
    (folder / "stored.pdf").write_bytes(make_pdf([_slide("Lecture"), _slide("Lecture")]))
    assert materials.write_state(
        str(folder), [materials.MaterialEntry("slides", "stored.pdf", "Original.pdf", ("stored.pdf",))]
    )
    _run(folder)
    task = _describe(folder, provider="builtin")
    assert task.result["workflow"]["input"]["similarity_threshold"] == SlidesSpec().similarity_threshold
    store = get_artifact_store()
    workspace = workspace_for_task_folder(str(folder))
    head = store.head(workspace, "slides.page_analysis", "all_pages")
    assert task.result["step"] == {
        "artifacts": [{"kind": head.kind, "key": head.key, "version": head.version}],
        "reused": False,
        "usage": {"total_tokens": metering.PROMPT_TOKENS + metering.COMPLETION_TOKENS},
        "failed_images": [],
        "warnings": [],
    }
    assert list(store.read_json(head)) == [f"{materials.pdf_hash_for_name('Original.pdf')}_001"]
    records = store.list_group_checkpoints(workspace, task.result["operation"]["group_id"])
    record = next(item for item in records if item.artifact_id == head.id)
    assert (record.writer_type, record.writer_id, record.run_id) == ("run", "agent", "run-1")
    repeated = _describe(folder)
    assert repeated.result["step"] == {**task.result["step"], "reused": True, "usage": {"total_tokens": 0}}
    assert vision.sent == ["page_001"]
    metering._assert_metered(OWNER.clerk_user_id, task.task_id, 1)


def test_describe_reuses_upload_pipeline_results(note, vision):
    task = task_manager.create_task(TaskType.SLIDES, metering.MODEL, "slides.pdf", OWNER.clerk_user_id, note.name)
    metering._parse_pdf(task.id, note, note / "slides.pdf")
    assert task_manager.get_task(task.id).status == TaskStatus.COMPLETED
    assert vision.sent == ["page_001"]
    result = _describe(note).result["step"]
    assert result["reused"] and result["usage"]["total_tokens"] == 0
    assert vision.sent == ["page_001"]
    metering._assert_metered(OWNER.clerk_user_id, task.id, 1)


def test_describe_image_only_note_retries_just_the_failed_image(folder, vision):
    metering._add_pages(folder, 2)

    def fail_second():
        if len(vision.sent) == 2:
            raise RuntimeError("model unavailable")

    vision.on_send = fail_second
    partial = _describe(folder).result["step"]
    assert [image["page_key"] for image in partial["failed_images"]] == ["page_002"]
    result = _describe(folder).result["step"]
    assert result["failed_images"] == [] and not result["reused"]
    assert vision.sent == ["page_001", "page_002", "page_002"]
    assert list(metering._all_pages(folder / "slides_img")) == ["page_001", "page_002"]


def test_describe_cancel_keeps_inflight_page_for_next_job(folder, vision):
    metering._add_pages(folder, 2)
    job_id = _call(folder, DESCRIBE, model=metering.MODEL)

    def cancel_first():
        if len(vision.sent) == 1:
            execute_operation("job.cancel", {"job_id": job_id}, CALLER)

    vision.on_send = cancel_first
    _finish(job_id, TaskStatus.CANCELLED)
    assert vision.sent == ["page_001"]
    _describe(folder)
    assert vision.sent == ["page_001", "page_002"]


def test_describe_worker_redelivery_resumes_after_first_checkpoint(folder, vision):
    from app.document_parsing import image_descriptions

    metering._add_pages(folder, 2)
    job_id = _call(folder, DESCRIBE, model=metering.MODEL)
    real_create = image_descriptions.BaseGPTService.create_messages

    def interrupted(picture_files=None, prompt=""):
        if Path(picture_files[0]).stem == "page_002":
            raise metering.WorkerKilled
        return real_create(picture_files=picture_files, prompt=prompt)

    with patch.object(image_descriptions.BaseGPTService, "create_messages", interrupted):
        with pytest.raises(metering.WorkerKilled):
            source_jobs.run_source_step(job_id)
    assert task_manager.get_task(job_id).status == TaskStatus.PROCESSING
    assert vision.sent == ["page_001"]
    metering._move_to_storage(folder / "slides_img")
    _finish(job_id)
    assert vision.sent == ["page_001", "page_002"]
    metering._assert_metered(OWNER.clerk_user_id, job_id, 2)


def test_worker_rechecks_source_availability_before_rendering(note):
    job_id = _call(note)
    with patch.object(UniversalFileHandler, "ensure_file", return_value=False):
        source_jobs.run_source_step(job_id)
        with pytest.raises(OperationError) as error:
            _call(note)
    assert error.value.status_code == 409
    task = task_manager.get_task(job_id)
    assert task.status == TaskStatus.FAILED and "slides.pdf" in task.error_message
    assert not (note / "slides_img/page_001.png").exists()
    _run(note)
