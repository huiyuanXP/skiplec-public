"""Recording enrichment shares one dispatch, paid stage and checkpoint identity per note."""

import hashlib
import json
import re
import shutil
from collections import Counter
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from threading import Barrier, Event
from unittest.mock import Mock, patch
from uuid import uuid4

import pytest
from sqlmodel import Session, select

from app.auth.dependencies import CurrentUser
from app.core.db import engine
from app.core.db_models import LLMProviderConfig
from app.document_parsing import enrichment_job, execution, job_operations, transcript_pipeline
from app.document_parsing.celery_tasks import celery_enrich_note_task
from app.document_parsing.task_service import TaskStatus, TaskType, task_manager
from app.gateway.errors import AgentProviderError
from app.kernel import recipe_runner
from app.kernel.artifacts import get_artifact_store, workspace_for_task_folder
from app.kernel.operations import OperationCaller, OperationError, execute_operation
from app.llm import agent_provider_registry, endpoint_config_service
from app.llm.agent_provider_registry import AgentProvider, CatalogModel, ProviderCapabilities
from app.llm.endpoint_config_service import DispatchSelectionError
from app.llm.usage import Usage
from app.note_generation import step_inputs
from app.note_generation.enrichment import operations
from app.notes import note_helpers, note_store
from app.notes.trash_store import get_trash_store
from app.persistence.locking import NamedLockTimeout
from app.shared.path_helper import UniversalFileHandler
from app.shared.user_paths import resolve_user_task_folder
from tests.conftest import UNIFIED_TEST_USER, UNIFIED_TEST_USER_CLERK_ID
from tests.note_generation.test_enrichment import ALIGNMENT, NOTE, VTT, FakeLLM

OWNER = CurrentUser(username=UNIFIED_TEST_USER, clerk_user_id=UNIFIED_TEST_USER_CLERK_ID, role="user")
CALLER = OperationCaller.session(OWNER)
EXPECTED_CALLS = Counter(["align", "## 一、Markov 基础", "## 二、Poisson 分布", "extra"])


@pytest.fixture
def task_folder(configured_platform_provider):
    folder = Path(resolve_user_task_folder(OWNER.username, uuid4().hex))
    folder.mkdir()
    yield folder
    shutil.rmtree(folder)
    get_artifact_store().delete_workspaces([workspace_for_task_folder(str(folder))])


@pytest.fixture
def note(task_folder):
    note_store.save_note(OWNER.username, task_folder.name, NOTE, source="generate", file_name="note.md")
    return task_folder


@pytest.fixture
def recording(note):
    assert UniversalFileHandler.write_file(str(note / "transcription.vtt"), VTT)
    return note


@pytest.fixture(autouse=True)
def dispatch(monkeypatch):
    launch = Mock(side_effect=lambda task_id: execution.start_run("lambda", task_id))
    monkeypatch.setattr(operations, "dispatch_note_enrichment", launch)
    return launch


@pytest.fixture
def model(monkeypatch):
    fake = FakeLLM(ALIGNMENT)
    monkeypatch.setattr(recipe_runner, "complete", fake)
    return fake


@pytest.fixture
def agent_registry(monkeypatch):
    provider = AgentProvider(
        provider_id="codex",
        label="Codex",
        description="",
        extends="codex",
        enabled=True,
        available=True,
        unavailable_reason="",
        unavailable_code="",
        models=tuple(
            CatalogModel(id=model, label=model, hidden=False) for model in ("codex-test", "gpt-6-luna")
        ),
        modes=(),
        thinking_options=(),
        capabilities=ProviderCapabilities(images=True, structured_output="native", streaming=True),
    )
    monkeypatch.setattr(agent_provider_registry, "get_agent_provider", lambda clerk, pid: provider if pid == "codex" else None)
    return provider


def _start(folder, caller=CALLER, **params):
    payload = {"operation": "note.enrich", "input": {"task_id": folder.name, **params}}
    return execute_operation("job.start", payload, caller)


def _body(folder):
    return UniversalFileHandler.read_current_file(str(folder / "note.md"))


def _version(folder):
    return note_helpers._get_note_version(OWNER.username, folder.name, strict=True)


def test_start_persists_workflow_and_dispatches_once(recording, dispatch):
    handle = _start(recording, model="gpt-6-luna", language="中文", recording_task_id="rec-1", force=True)
    task = task_manager.get_task(handle.job_id)
    assert handle.status == task.status.value == "pending"
    assert (task.type, task.short_id, task.clerk_user_id) == (TaskType.NOTE_ENRICHMENT, recording.name, OWNER.clerk_user_id)
    assert task.model == "gpt-6-luna"
    assert task.result["workflow"] == {
        "task_folder": recording.name,
        "model": "gpt-6-luna",
        "language": "中文",
        "provider": "",
        "recording_task_id": "rec-1",
        "force": True,
    }
    with pytest.raises(OperationError) as duplicate:
        _start(recording, model="invalid")
    with patch.object(operations, "named_lock", side_effect=NamedLockTimeout("busy")):
        with pytest.raises(OperationError) as busy:
            _start(recording)
    for error in (duplicate.value, busy.value):
        assert (error.status_code, error.detail) == (409, "An enrichment of this note is already running")
    dispatch.assert_called_once_with(task_id=task.id)


def _gateway_reply(fake, *, messages, model, **kwargs):
    schema = ((kwargs.get("response_format") or {}).get("json_schema") or {}).get("schema")
    text, usage = fake(messages, model, None, json_schema=schema)
    return {
        "choices": [{"message": {"content": text}}],
        "usage": {"input_tokens": usage.input_tokens, "output_tokens": usage.output_tokens},
    }


def test_daemon_shutdown_fails_job_and_retry_only_runs_interrupted_chapter(
    recording, self_hosted_edition, agent_registry
):
    fake = FakeLLM(ALIGNMENT)
    reason = "Skiplec daemon shut down before the run finished"
    chapter = "## 二、Poisson 分布"

    def gateway_generate(**kwargs):
        prompt = kwargs["messages"][-1]["content"]
        if kwargs.get("response_format") is None and chapter in prompt:
            raise AgentProviderError("cancelled", reason)
        return _gateway_reply(fake, **kwargs)

    gateway = Mock(side_effect=gateway_generate)
    with patch.object(recipe_runner.gpt_handler, "generate_response", gateway):
        first = _start(recording, provider="agent:codex", model="gpt-6-luna").job_id
        celery_enrich_note_task.run(first)
        task = task_manager.get_task(first)
        assert task.status == TaskStatus.FAILED
        assert "Poisson" in task.error_message
        assert _body(recording) == NOTE
        manifest = json.loads(UniversalFileHandler.read_current_file(str(recording / "note_parts" / "enrich.json")))
        assert manifest["chapters"][1]["error"] == reason
        assert gateway.call_count == 4
        assert Counter(fake.calls) == EXPECTED_CALLS - Counter([chapter])
        assert {c.kwargs["provider_id"] for c in gateway.call_args_list} == {"agent:codex"}

        gateway.side_effect = lambda **kwargs: _gateway_reply(fake, **kwargs)
        second = _start(recording, provider="agent:codex", model="gpt-6-luna").job_id
        celery_enrich_note_task.run(second)
        assert task_manager.get_task(second).status == TaskStatus.COMPLETED
        assert gateway.call_count == 5
        assert Counter(fake.calls) == EXPECTED_CALLS
        assert "老师强调" in _body(recording)


def test_local_auto_route_to_codex_endpoint_only_calls_gateway(recording, self_hosted_edition):
    endpoint_config_service.upsert_endpoint_config(
        clerk_user_id=OWNER.clerk_user_id,
        endpoint_id="codex",
        display_name="codex",
        driver="openai_chat",
        base_url="https://chat.example.com/v1",
        models_url="",
        api_key="test-key",
        default_model="gpt-6-luna",
        model_ids=["gpt-6-luna"],
        is_active=True,
    )
    fake = FakeLLM(ALIGNMENT)

    def generate(messages, model, **kwargs):
        text, _ = fake(messages, model, None, json_schema=kwargs.get("response_format"))
        return {"choices": [{"message": {"content": text}}]}

    with patch.object(recipe_runner.gpt_handler, "generate_response", side_effect=generate) as gateway:
        task_id = _start(recording, model="gpt-6-luna").job_id
        assert task_manager.get_task(task_id).result["workflow"]["provider"] == "codex"
        celery_enrich_note_task.run(task_id)
    assert task_manager.get_task(task_id).status == TaskStatus.COMPLETED
    assert gateway.call_count == 4
    assert {(c.kwargs["clerk_user_id"], c.kwargs["provider_id"], c.kwargs["model"]) for c in gateway.call_args_list} == {
        (OWNER.clerk_user_id, "codex", "gpt-6-luna")
    }
    assert Counter(fake.calls) == EXPECTED_CALLS


def test_local_agent_source_requires_a_model(recording, dispatch, self_hosted_edition, agent_registry):
    with pytest.raises(OperationError) as error:
        _start(recording, provider="agent:codex")
    assert (error.value.status_code, error.value.code) == (422, "invalid_input")
    assert "agent:codex" in error.value.detail
    dispatch.assert_not_called()


def test_hosted_enrichment_rejects_agent_sources(recording, dispatch):
    with pytest.raises(AgentProviderError) as error:
        _start(recording, provider="agent:codex", model="gpt-6-luna")
    assert error.value.code == "provider_unknown"
    assert "self-hosted edition only" in str(error.value)
    dispatch.assert_not_called()


def test_simultaneous_starts_create_one_job(recording, dispatch):
    ready = Barrier(2, timeout=10)

    def submit():
        ready.wait()
        try:
            return _start(recording).job_id
        except OperationError as exc:
            assert exc.status_code == 409
            return None

    with ThreadPoolExecutor(max_workers=2) as pool:
        attempts = [pool.submit(submit) for _ in range(2)]
        results = [attempt.result() for attempt in attempts]
    active = task_manager.get_incomplete_tasks_by_folder(
        recording.name, OWNER.clerk_user_id, task_types=[TaskType.NOTE_ENRICHMENT]
    )
    assert len(active) == 1
    assert set(results) == {None, active[0].id}
    dispatch.assert_called_once_with(task_id=active[0].id)


def test_dispatch_failure_releases_note_for_retry(recording, dispatch):
    launch = dispatch.side_effect
    dispatch.side_effect = RuntimeError("queue unavailable")
    with pytest.raises(OperationError) as error:
        _start(recording)
    assert (error.value.status_code, error.value.detail) == (500, "Failed to start note enrichment")
    failed = task_manager.get_task(dispatch.call_args.kwargs["task_id"])
    assert failed.status == TaskStatus.FAILED and failed.error_message == "queue unavailable"
    dispatch.side_effect = launch
    assert _start(recording).job_id != failed.id


def test_visibility_and_write_scope(recording, dispatch):
    def denied(caller, status):
        with pytest.raises(OperationError) as error:
            _start(recording, caller)
        assert error.value.status_code == status

    denied(OperationCaller(OWNER, frozenset({"jobs:run", "notes:read"})), 403)
    denied(OperationCaller.session(CurrentUser(username="other", clerk_user_id="other", role="user")), 404)
    with patch.object(step_inputs, "paper_document_ids", return_value={recording.name}):
        denied(CALLER, 404)
    assert get_trash_store().trash(OWNER.clerk_user_id, "note", recording.name)
    denied(CALLER, 404)
    dispatch.assert_not_called()


def test_transcript_required(note, dispatch):
    with pytest.raises(OperationError) as error:
        _start(note)
    assert error.value.status_code == 409
    assert "no recording transcript" in error.value.detail
    dispatch.assert_not_called()


def test_duplicate_legacy_recording_leaves_files_and_checkpoints_untouched(task_folder, dispatch):
    previous = {"status": "completed", "transcript_sha256": hashlib.sha256(VTT.encode()).hexdigest()}
    assert UniversalFileHandler.write_file(str(task_folder / "note.md"), NOTE)
    assert UniversalFileHandler.write_file(str(task_folder / "transcription.vtt"), VTT)
    assert UniversalFileHandler.write_file(str(task_folder / "note_parts" / "enrich.json"), json.dumps(previous))
    store = get_artifact_store()
    workspace = workspace_for_task_folder(str(task_folder))

    def snapshot():
        return {p: p.read_bytes() if p.is_file() else None for p in task_folder.rglob("*")}

    before = snapshot()
    with pytest.raises(OperationError) as duplicate:
        _start(task_folder)
    assert (duplicate.value.status_code, duplicate.value.detail) == (409, enrichment_job.ALREADY_ENRICHED)
    assert snapshot() == before
    assert not store.list_workspace_checkpoints(workspace)
    assert not store.list_heads(workspace)
    dispatch.assert_not_called()


def test_transcript_head_drives_dispatch_model_and_duplicate_check(note, model, dispatch):
    stale = VTT.replace("midterm", "stale exam")
    assert UniversalFileHandler.write_file(str(note / "transcription.vtt"), stale)
    previous = {"status": "completed", "transcript_sha256": hashlib.sha256(stale.encode()).hexdigest()}
    assert UniversalFileHandler.write_file(str(note / "note_parts" / "enrich.json"), json.dumps(previous))
    assert UniversalFileHandler.write_file(str(note / "transcription.vtt"), VTT)
    transcript_pipeline._record_transcript(str(note), str(note / "transcription.vtt"))
    assert UniversalFileHandler.write_file(str(note / "transcription.vtt"), stale)
    task_id = _start(note).job_id
    with patch.object(recipe_runner, "complete", wraps=model) as complete:
        enrichment_job.run_note_enrichment(task_id)
    assert task_manager.get_task(task_id).status == TaskStatus.COMPLETED
    prompts = [call.args[0][-1]["content"] for call in complete.call_args_list]
    assert "midterm" in prompts[0]
    assert any("midterm" in prompt for prompt in prompts[1:])
    assert all("stale exam" not in prompt for prompt in prompts)
    with pytest.raises(OperationError) as duplicate:
        _start(note)
    assert (duplicate.value.status_code, duplicate.value.detail) == (409, enrichment_job.ALREADY_ENRICHED)
    dispatch.assert_called_once_with(task_id=task_id)


def test_legacy_transcript_keeps_original_digest(note, model):
    filename = "transcription.srt"
    content = "1\n00:00:05,000 --> 00:00:20,000\n课堂举例\n"
    assert UniversalFileHandler.write_file(str(note / filename), content)
    task_id = _start(note).job_id
    with patch.object(recipe_runner, "complete", wraps=model) as complete:
        enrichment_job.run_note_enrichment(task_id)
    assert task_manager.get_task(task_id).status == TaskStatus.COMPLETED
    assert "课堂举例" in complete.call_args_list[0].args[0][-1]["content"]
    run = json.loads(UniversalFileHandler.read_current_file(str(note / "note_parts" / "enrich.json")))
    assert run["transcript_file"] == filename
    assert run["transcript_sha256"] == hashlib.sha256(content.encode()).hexdigest()


def test_rest_missing_folder_preserves_detail(unified_authenticated_client, dispatch):
    task_id = uuid4().hex
    response = unified_authenticated_client.post(f"/api/file_parser/notes/{task_id}/enrich")
    assert response.status_code == 404
    assert response.json()["detail"] == f"Task folder not found: {resolve_user_task_folder(OWNER.username, task_id)}"
    dispatch.assert_not_called()


def test_worker_preserves_start_group_and_can_rewind(recording, model):
    caller = OperationCaller(OWNER, frozenset({"*"}), writer_type="run", writer_id="agent", run_id="run-1")
    workspace = workspace_for_task_folder(str(recording))
    original = execute_operation("checkpoint.list", {"workspace": workspace}, caller).checkpoints[0]
    with patch.object(job_operations, "start_job", wraps=job_operations.start_job) as launch:
        task_id = _start(recording, caller).job_id
    context = launch.call_args.args[2].write
    enrichment_job.run_note_enrichment(task_id)
    assert task_manager.get_task(task_id).status == TaskStatus.COMPLETED
    assert Counter(model.calls) == EXPECTED_CALLS
    assert "老师强调" in _body(recording)
    checkpoints = execute_operation("checkpoint.list", {"workspace": workspace}, caller).checkpoints
    latest = checkpoints[0]
    assert latest.kind == "note.final" and latest.group_id == context.group_id
    assert [record for record in checkpoints if record.group_id == context.group_id] == [latest]
    assert (latest.writer_type, latest.writer_id, latest.run_id) == ("run", "agent", "run-1")
    execute_operation("checkpoint.rewind", {"checkpoint_id": original.id}, caller)
    assert _body(recording) == NOTE
    enrichment_job.run_note_enrichment(_start(recording, force=True).job_id)
    assert "老师强调" in _body(recording)


def test_retry_waits_for_inflight_results_and_pays_once(recording, model):
    first = _start(recording).job_id
    paused, resume, waiting = Event(), Event(), Event()
    should_stop = task_manager.should_stop

    def complete(*args, **kwargs):
        result = model(*args, **kwargs)
        if kwargs["task_id"] == first and "## 一、Markov 基础" in args[0][-1]["content"]:
            paused.set()
            assert resume.wait(30)
        return result

    def stopped(task_id):
        if task_id != first:
            waiting.set()
        return should_stop(task_id)

    with (
        patch.object(recipe_runner, "complete", complete),
        patch.object(note_store, "save_note", wraps=note_store.save_note) as saves,
        patch.object(task_manager, "should_stop", stopped),
        ThreadPoolExecutor(max_workers=2) as pool,
    ):
        running = pool.submit(celery_enrich_note_task.run, first)
        try:
            assert paused.wait(30)
            execute_operation("job.cancel", {"job_id": first}, CALLER)
            second = _start(recording).job_id
            retry = pool.submit(enrichment_job.run_note_enrichment, second)
            assert waiting.wait(15)
            assert _body(recording) == NOTE
        finally:
            resume.set()
        outcome = running.result(timeout=30)
        retry.result(timeout=30)
    assert task_manager.get_task(first).status == TaskStatus.CANCELLED
    assert outcome == f"Note enrichment task {first} cancelled"
    assert task_manager.get_task(second).status == TaskStatus.COMPLETED
    assert Counter(model.calls) == EXPECTED_CALLS
    assert saves.call_count == 1
    assert "老师强调" in _body(recording)


def test_cancel_stops_queued_chapters_before_they_are_paid(recording, model):
    body = "# Lecture\n\n" + "".join(f"## Part {i}\n\nText {i}\n\n" for i in range(1, 7))
    note_store.save_note(OWNER.username, recording.name, body, source="edit")
    task_id = _start(recording).job_id
    running = Barrier(4, timeout=30)
    paid = []
    model.alignment = {
        "chapters": [{"id": i, "ranges": [{"start": "00:00", "end": "03:00"}]} for i in range(1, 7)],
        "extra": ALIGNMENT["extra"],
    }

    def complete(messages, *args, **kwargs):
        match = re.search(r"## Part (\d+)", messages[-1]["content"])
        if kwargs.get("json_schema") or not match:
            return model(messages, *args, **kwargs)
        index = int(match[1])
        paid.append(index)
        # Hold the four in-flight calls until cancellation is visible to every worker.
        if running.wait() == 0:
            execute_operation("job.cancel", {"job_id": task_id}, CALLER)
        running.wait()
        return f"## Part {index}\n\nText {index}", Usage(output_tokens=5)

    with patch.object(recipe_runner, "complete", complete):
        assert celery_enrich_note_task.run(task_id) == f"Note enrichment task {task_id} cancelled"
    assert sorted(paid) == [1, 2, 3, 4]
    assert model.calls == ["align"]
    assert _body(recording) == body


def test_concurrent_edit_wins(recording, model):
    task_id = _start(recording).job_id
    edited = "# My edit\n"

    def complete(*args, **kwargs):
        if kwargs.get("json_schema"):
            note_store.save_note(OWNER.username, recording.name, edited, source="edit")
        return model(*args, **kwargs)

    with patch.object(recipe_runner, "complete", complete):
        enrichment_job.run_note_enrichment(task_id)
    task = task_manager.get_task(task_id)
    assert task.status == TaskStatus.FAILED
    assert task.error_message == "The note was edited while it was being enriched; it was left as edited. Run enrichment again."
    assert _body(recording) == edited

def _writer_task(folder, model: str, provider: str):
    task = task_manager.create_task(
        task_type=TaskType.NOTE_GENERATION,
        model=model,
        original_filename="slides.pdf",
        clerk_user_id=OWNER.clerk_user_id,
        short_id=folder.name,
        result={"note_selection": {"model": model, "provider": provider}},
    )
    task_manager.update_task_status(task.id, TaskStatus.COMPLETED)
    return task


def _remove_endpoints(*endpoint_ids: str) -> None:
    with Session(engine) as session:
        rows = session.exec(
            select(LLMProviderConfig).where(
                LLMProviderConfig.clerk_user_id == OWNER.clerk_user_id,
                LLMProviderConfig.provider_id.in_(endpoint_ids),
            )
        ).all()
        for row in rows:
            session.delete(row)
        session.commit()


def test_enrich_omits_model_and_provider_to_the_writer_pair(
    recording, dispatch, self_hosted_edition, store_endpoint
):
    store_endpoint(OWNER.clerk_user_id, "endpoint-a", is_active=True, model_ids=["shared-model"])
    store_endpoint(OWNER.clerk_user_id, "endpoint-b", is_active=False, model_ids=["shared-model"])
    _writer_task(recording, "shared-model", "endpoint-b")
    try:
        task = task_manager.get_task(_start(recording).job_id)
        assert task.model == "shared-model"
        assert task.result["workflow"]["provider"] == "endpoint-b"
        dispatch.assert_called_once_with(task_id=task.id)
    finally:
        _remove_endpoints("endpoint-a", "endpoint-b")


def test_enrich_uses_the_model_default_without_a_writer_record(recording, dispatch):
    task = task_manager.get_task(_start(recording).job_id)
    assert (task.model, task.result["workflow"]["provider"]) == ("gpt-4o-mini", "builtin")


def test_enrich_without_a_usable_model_is_refused_before_creating_a_task(
    recording, dispatch, self_hosted_edition, monkeypatch
):
    monkeypatch.setattr(endpoint_config_service, "list_endpoint_configs", lambda *_: [])
    before = set(task_manager.get_all_tasks(OWNER.clerk_user_id))
    with pytest.raises(DispatchSelectionError) as refused:
        _start(recording)
    assert refused.value.code == "model_not_configured"
    assert set(task_manager.get_all_tasks(OWNER.clerk_user_id)) == before
    dispatch.assert_not_called()


def test_enrich_reports_a_disabled_writer_endpoint(
    recording, dispatch, self_hosted_edition, store_endpoint
):
    store_endpoint(OWNER.clerk_user_id, "endpoint-a", is_active=True, model_ids=["shared-model"])
    store_endpoint(
        OWNER.clerk_user_id, "endpoint-b", is_active=False, enabled=False, model_ids=["shared-model"]
    )
    _writer_task(recording, "shared-model", "endpoint-b")
    before = set(task_manager.get_all_tasks(OWNER.clerk_user_id))
    try:
        with pytest.raises(DispatchSelectionError) as refused:
            _start(recording)
        assert refused.value.code == "endpoint_disabled"
        assert "endpoint-b" in str(refused.value) and "disabled" in str(refused.value)
        assert set(task_manager.get_all_tasks(OWNER.clerk_user_id)) == before
        dispatch.assert_not_called()
    finally:
        _remove_endpoints("endpoint-a", "endpoint-b")


def test_enrich_provider_only_takes_the_endpoint_default_model(
    recording, dispatch, self_hosted_edition, store_endpoint
):
    store_endpoint(
        OWNER.clerk_user_id,
        "endpoint-a",
        is_active=True,
        default_model="shared-model",
        model_ids=["shared-model"],
    )
    try:
        task = task_manager.get_task(_start(recording, provider="endpoint-a").job_id)
        assert (task.model, task.result["workflow"]["provider"]) == ("shared-model", "endpoint-a")
    finally:
        _remove_endpoints("endpoint-a")

