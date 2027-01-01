"""The HTTP dispatch boundary rejects stale selections before work or billing starts."""

import json
from dataclasses import replace
from unittest.mock import Mock

import pytest
from sqlmodel import Session

from app.auth.dependencies import CurrentUser, get_current_user
from app.core.db import engine
from app.core.db_models import TaskJob
from app.document_parsing import note_routes, streaming
from app.document_parsing.task_service import TaskStatus, TaskType, task_manager
from app.kernel.note_source import NoteText
from app.learning.chapters import note_chapters
from app.learning.progress_merge import note_digest
from app.llm import agent_provider_registry
from app.llm import endpoint_config_service as endpoints
from app.llm.agent_provider_registry import AgentProvider, CatalogModel, ProviderCapabilities
from app.llm.model_defaults_service import (
    ResolvedModelDefault,
    resolve_model_default,
    resolve_model_defaults,
    save_model_default,
)
from app.main import app
from app.note_generation.chaptered.models import Usage
from app.note_generation.chaptered.pipeline import OutlinePlan
from app.note_generation.stepwise import pipeline as stepwise
from tests.note_generation.test_chaptered_writer import TEXTS, _index, _outline
from tests.notes.test_stepwise_regenerate_api import _recording_dispatch, _slides_dispatch

PARSER = "/api/file_parser"
REVIEW = f"{PARSER}/notes/dispatch/outline-review"
RETRY = f"{PARSER}/generate-note-stream/notes/dispatch/outline-review/retry"
STEPS = f"{PARSER}/generate-note-stream/notes/dispatch/regenerate"
STALE = {"provider": "old", "model": "removed"}
NEW = {"provider": "new", "model": "chosen"}
EXPECTED_SELECTION = {**NEW, "mode": "chaptered"}


@pytest.fixture
def generation(client, created_test_user, tmp_path, monkeypatch, self_hosted_edition):
    user = CurrentUser(f"clerk_{created_test_user}", created_test_user, "admin")
    monkeypatch.setitem(app.dependency_overrides, get_current_user, lambda: user)
    monkeypatch.setattr("app.shared.path_helper.use_object_storage", lambda: False)
    folder = tmp_path / "dispatch"
    (folder / "slides_img").mkdir(parents=True)
    (folder / "slides_img/all_pages.json").write_text(
        json.dumps({key: {"detailed_markdown": text} for key, text in TEXTS.items()})
    )
    (folder / "note.md").write_text("# Original")
    (folder / "transcription.txt").write_text("Original lecture")
    (folder / "note_parts").mkdir()
    (folder / "note_parts/outline.json").write_text(_outline().model_dump_json())
    for chapter in _outline().chapters:
        (folder / f"note_parts/ch_{chapter.id:02d}.md").write_text(f"## {chapter.title}")
    monkeypatch.setattr(note_routes, "resolve_task_folder_or_raise", lambda *_: str(folder))
    monkeypatch.setattr("app.note_generation.step_inputs.resolve_task_folder_or_raise", lambda *_: str(folder))
    base = replace(
        endpoints._empty_builtin_endpoint(),
        endpoint_id="new",
        is_system=False,
        model_ids=["chosen"],
        api_key="test",
        base_url="https://example.test/v1",
    )
    configs = [base]
    monkeypatch.setattr(endpoints, "list_endpoint_configs", lambda _: configs)
    codex = AgentProvider(
        provider_id="codex",
        label="Codex",
        description="",
        extends="codex",
        enabled=True,
        available=True,
        unavailable_reason="",
        unavailable_code="",
        models=(CatalogModel(id="agent-model", label="agent-model", hidden=False),),
        modes=(),
        thinking_options=(),
        capabilities=ProviderCapabilities(images=True, structured_output="native", streaming=True),
    )
    monkeypatch.setattr(agent_provider_registry, "get_agent_provider", lambda clerk, pid: codex if pid == "codex" else None)
    yield client, user.clerk_user_id, folder, configs
    with Session(engine) as session:
        for task_id in task_manager.get_all_tasks(user.clerk_user_id):
            session.delete(session.get(TaskJob, task_id))
        session.commit()


def _task(uid, kind, status, result, model="removed"):
    task = task_manager.create_task(kind, model, "dispatch", uid, "dispatch", result=result)
    task_manager.update_task_status(task.id, status)
    return task.id


def _waiting(uid, external=False):
    review = {"language": "English", "provider": "old"}
    if external:
        review.update(provider="agent:codex", chapter_provider="old", chapter_model="removed")
    return _task(
        uid,
        TaskType.NOTE_GENERATION,
        TaskStatus.AWAITING_OUTLINE_REVIEW,
        {"outline_review": review},
        "agent-model" if external else "removed",
    )


def _plan(client, selected, override=None):
    catalog = client.get(f"{PARSER}/notes/dispatch/regenerate").json()
    steps = []
    for step in catalog["steps"]:
        regenerate = step["id"] == selected or not step["can_keep"]
        choice = {"id": step["id"], "action": "regenerate" if regenerate else "keep"}
        if step["id"] == selected and override:
            choice.update(override)
        steps.append(choice)
    return json.dumps({"steps": steps})


def _request(case, client, uid, folder, monkeypatch, *, use_saved=False):
    if case in ("generate-note", "generate-html-note", "generate-note-stream", "generate-note-stream-v2"):
        return f"{PARSER}/{case}", {"data": {"task_folder": "dispatch", **STALE}}
    if case == "external":
        return f"{PARSER}/generate-note-stream", {
            "data": {
                "task_folder": "dispatch",
                "mode": "chaptered",
                "provider": "agent:codex",
                "model": "agent-model",
                "chapter_model": "removed",
                "chapter_provider": "old",
            }
        }
    if case == "chapter":
        return f"{PARSER}/notes/dispatch/chapters/regenerate", {"data": {"chapter_title": _outline().chapters[0].title, "chapter_index": "1", **STALE}}
    if case == "enrich":
        return f"{PARSER}/notes/dispatch/enrich", {"data": STALE}
    if case == "stepwise":
        return STEPS, {"data": {"plan": _plan(client, "chapter:1"), **STALE}}
    if case in ("step-slides", "step-screenshots"):
        slides = case == "step-slides"
        (folder / ("slides.pdf" if slides else "recording.mp4")).write_bytes(b"lecture")
        _task(
            uid,
            TaskType.SLIDES if slides else TaskType.RECORDING,
            TaskStatus.COMPLETED,
            {"workflow": {"provider": "old"}},
        )
        return STEPS, {"data": {"plan": _plan(client, "slides" if slides else "screenshots"), **NEW}}
    if case in ("submit", "retry-outline"):
        return (REVIEW if case == "submit" else RETRY), {
            "data": {
                "task_id": _waiting(uid),
                "outline": _outline().model_dump_json(),
            }
        }
    if case == "retry-images":
        task_id = _task(uid, TaskType.SLIDES, TaskStatus.COMPLETED, {"failed_images": [{"page_key": "one"}]})
        return f"{PARSER}/task/{task_id}/retry-images", {"json": {"image_keys": ["one"], **STALE}}
    if case == "retry":
        task_id = _task(uid, TaskType.SLIDES, TaskStatus.FAILED, {"inputs": {"keys": ["slides.pdf"]}})
        return f"{PARSER}/task/{task_id}/retry", {"data": STALE}
    if case in ("slides", "recording"):
        return f"{PARSER}/{case}", {"data": STALE}
    if case == "transcript-note":
        return f"{PARSER}/recording", {
            "data": {
                "model": "unused",
                "provider": "old",
                "note_model": "removed",
                "selected_sources": "transcript",
            }
        }
    if case in ("slides-note", "recording-note"):
        return f"{PARSER}/{case.split('-')[0]}", {"data": {**NEW, "note_model": "removed", "note_provider": "old"}}
    if case == "combined":
        return f"{PARSER}/slides-and-recording", {
            "data": STALE,
            "files": {
                "slides_files": ("slides.pdf", b"pdf"),
                "recording_file": ("video.mp4", b"video"),
            },
        }
    if case == "cheatsheet":
        return "/api/cheatsheets", {"json": {"scope": {"type": "note", "id": "dispatch"}, **({} if use_saved else STALE)}}

    saved = ResolvedModelDefault("old", "removed", "saved")
    if case == "relation":
        monkeypatch.setattr("app.knowledge_map.relation_routes._require_scope", lambda *_: None)
        if not use_saved:
            monkeypatch.setattr("app.knowledge_map.relation_routes.resolve_model_default", lambda *a, **kw: saved)
        return "/api/knowledge-map/relation-searches", {"json": {"scope_type": "note", "scope_id": "dispatch"}}
    if case == "quiz":
        if not use_saved:
            monkeypatch.setattr("app.learning.model_call.resolve_model_default", lambda *a, **kw: saved)
        text = "## Intro\nA lecture."
        monkeypatch.setattr(
            "app.learning.quiz_service.QuizService._note", lambda _, task_id: NoteText(task_id, "Intro", text)
        )
        return "/api/quiz/notes/dispatch/chapters/0/sets", {
            "json": {"note_digest": note_digest(text), "chapter_count": len(note_chapters(text, "Intro"))}
        }
    raise AssertionError(f"Unknown dispatch case: {case}")


@pytest.mark.parametrize("code", ["endpoint_missing", "endpoint_disabled", "model_unavailable"])
@pytest.mark.parametrize(
    "case",
    [
        "generate-note",
        "generate-html-note",
        "generate-note-stream",
        "generate-note-stream-v2",
        "external",
        "chapter",
        "enrich",
        "stepwise",
        "step-slides",
        "step-screenshots",
        "submit",
        "retry-outline",
        "retry",
        "retry-images",
        "slides",
        "recording",
        "slides-note",
        "recording-note",
        "transcript-note",
        "combined",
        "cheatsheet",
        "quiz",
        "relation",
    ],
)
def test_rejected_before_dispatch(generation, monkeypatch, case, code):
    client, uid, folder, configs = generation
    if code != "endpoint_missing":
        configs.append(replace(configs[0], endpoint_id="old", enabled=code != "endpoint_disabled", is_active=False))
    url, params = _request(case, client, uid, folder, monkeypatch)
    before = task_manager.get_all_tasks(uid)
    files = {p: p.read_bytes() for p in folder.rglob("*") if p.is_file()}
    work = Mock(side_effect=AssertionError("Unexpected write, dispatch or upstream request"))
    for target in (
        "document_parsing.upload_routes.save_file",
        "document_parsing.routes.save_file",
        "document_parsing.routes.dispatch_combined_workflow",
        "document_parsing.task_routes.dispatch_slides_task",
        "document_parsing.upload_routes.dispatch_recording_task",
        "document_parsing.upload_routes.dispatch_slides_task",
        "document_parsing.slides_recipe.run_slides",
        "document_parsing.recording_recipes.run_screenshots",
        "document_parsing.recording_recipes.run_transcript",
        "note_generation.enrichment.operations.dispatch_note_enrichment",
        "document_parsing.note_routes.generate_note_stream_sse",
        "document_parsing.note_routes.generate_chaptered_note_stream_sse",
        "document_parsing.note_routes.generate_note_stream_v2_sse",
        "document_parsing.note_routes.retry_outline_review_stream_sse",
        "document_parsing.note_routes.generate_stepwise_note_stream_sse",
        "document_parsing.note_routes.regenerate_chapter_stream_sse",
        "gateway.protocols.new_client",
        "gateway.catalog._list_models_from_url",
        "cheatsheet.routes.start_generation",
        "knowledge_map.relation_routes.start_search",
        "learning.quiz_service.call_model",
        "llm.gpt_handler.gpt_handler.generate_response",
    ):
        monkeypatch.setattr(f"app.{target}", work)
    monkeypatch.setattr(task_manager, "create_task", work)
    response = client.post(url, **params)
    assert response.status_code == 422, response.text
    detail = response.json()["detail"]
    assert detail == {"code": code, "message": detail["message"], "endpoint_id": "old", "model": "removed"}
    assert detail["message"]
    assert task_manager.get_all_tasks(uid) == before
    assert {p: p.read_bytes() for p in folder.rglob("*") if p.is_file()} == files
    work.assert_not_called()


@pytest.mark.parametrize(("external", "retry"), [(False, False), (True, True)])
def test_review_reselection_survives_refresh(generation, monkeypatch, external, retry):
    client, uid, folder, _ = generation
    task_id = _waiting(uid, external)
    data = {"task_id": task_id, "outline": _outline().model_dump_json()}
    url = RETRY if retry else REVIEW
    original = (folder / "note_parts/outline.json").read_bytes()
    plan = OutlinePlan(_index(), TEXTS, _outline(), Usage(), reused=False)

    def save_plan(*args, **kwargs):
        if publish := kwargs.get("publish"):
            publish(plan)
        return plan

    planner = Mock(side_effect=save_plan)
    writer = Mock(return_value=("# Written", None))
    monkeypatch.setattr(streaming, "plan_outline", planner)
    monkeypatch.setattr(streaming, "generate_chaptered_note", writer)
    saved = Mock(version=1, file_name="note.md", kept_current=False)
    monkeypatch.setattr(streaming.generated_notes, "save_generated_note", Mock(return_value=saved))
    rejected = client.post(url, data=data)
    assert rejected.status_code == 422
    assert rejected.json()["detail"]["code"] == "endpoint_missing"
    assert task_manager.get_task(task_id).status == TaskStatus.AWAITING_OUTLINE_REVIEW
    assert (folder / "note_parts/outline.json").read_bytes() == original
    planner.assert_not_called()
    writer.assert_not_called()

    accepted = client.post(url, data={**data, **NEW})
    assert accepted.status_code == 200, accepted.text
    if retry:
        task = task_manager.get_task(task_id)
        assert task.status == TaskStatus.AWAITING_OUTLINE_REVIEW, accepted.text
        assert task.result["note_selection"] == EXPECTED_SELECTION
        assert task.model == planner.call_args.args[1] == ("agent-model" if external else "chosen")
        assert planner.call_args.kwargs["provider"] == ("agent:codex" if external else "new")
        if external:
            assert task.result["outline_review"]["chapter_provider"] == "new"
            assert task.result["outline_review"]["chapter_model"] == "chosen"
        # A fresh form submission uses the persisted choice.
        accepted = client.post(REVIEW, data=data)
        assert accepted.status_code == 200, accepted.text
    task = task_manager.get_task(task_id)
    assert task.status == TaskStatus.COMPLETED, accepted.text
    assert task.result["note_selection"] == EXPECTED_SELECTION
    assert task.model == writer.call_args.args[1] == "chosen"
    assert writer.call_args.kwargs["provider"] == "new"


@pytest.mark.parametrize("step", ["slides", "screenshots"])
def test_source_reselection_reaches_the_parse_worker(generation, monkeypatch, step):
    client, uid, folder, _ = generation
    seen = {}
    if step == "slides":
        filename = "slides.pdf"
        kind = TaskType.SLIDES
        dispatch = _slides_dispatch(folder, [], seen=seen)
        target = "dispatch_slides_task"
    else:
        filename = "recording.mp4"
        kind = TaskType.RECORDING
        dispatch = _recording_dispatch(folder, [], kind="screenshot", seen=seen)
        target = "dispatch_recording_task"
    (folder / filename).write_bytes(b"lecture")
    _task(uid, kind, TaskStatus.COMPLETED, {"workflow": {"provider": "old"}})
    monkeypatch.setattr(stepwise, target, dispatch)
    rejected = client.post(STEPS, data={"plan": _plan(client, step), **NEW})
    assert rejected.status_code == 422, rejected.text
    assert rejected.json()["detail"]["endpoint_id"] == "old"
    assert not seen
    accepted = client.post(STEPS, data={"plan": _plan(client, step, NEW), **STALE})
    assert accepted.status_code == 200, accepted.text
    assert '"type": "done"' in accepted.text, accepted.text
    assert (seen["model"], seen["provider"]) == ("chosen", "new")
    assert seen["task_workflow"]["provider"] == "new"


def test_step_overrides_apply_to_parsing_models_only(generation):
    client, uid, _, _ = generation
    plan = _plan(client, "chapter:1", NEW)
    response = client.post(STEPS, data={"plan": plan, **NEW})
    assert response.status_code == 422
    assert "chapter:1" in response.json()["detail"]
    assert not task_manager.get_all_tasks(uid)


def test_outline_regeneration_rejects_an_external_agent_before_any_model_call(generation, monkeypatch):
    client, uid, _, _ = generation
    before = task_manager.get_all_tasks(uid)
    model_calls = Mock(side_effect=AssertionError("Unexpected model call"))
    monkeypatch.setattr("app.gateway.protocols.new_client", model_calls)
    monkeypatch.setattr("app.kernel.recipe_runner.run_agent_stream", model_calls)
    monkeypatch.setattr("app.kernel.recipe_runner.complete", model_calls)
    response = client.post(
        STEPS,
        data={"plan": _plan(client, "outline"), "provider": "agent:codex", "model": "agent-model"},
    )

    assert response.status_code == 422, response.text
    body = response.json()
    assert body["error"]["code"] == "capability_unsupported"
    assert "built-in agent" in body["detail"]
    assert task_manager.get_all_tasks(uid) == before
    model_calls.assert_not_called()


@pytest.mark.parametrize("route", ["slides", "recording", "slides-and-recording"])
def test_upload_checks_the_note_on_the_parse_endpoint(generation, route):
    client, _, _, _ = generation
    data = {**NEW, "note_model": "removed"}
    files = {"slides_files": ("slides.pdf", b"pdf"), "recording_file": ("video.mp4", b"video")}
    response = client.post(f"{PARSER}/{route}", data=data, files=files)
    assert response.status_code == 422, response.text
    assert response.json()["detail"]["model"] == "removed"
    assert response.json()["detail"]["endpoint_id"] == "new"


def test_combined_checks_recording_model_only_for_screenshots(generation):
    client, _, _, _ = generation
    data = {**NEW, "recording_model": "removed"}
    files = {"slides_files": ("slides.pdf", b"pdf"), "recording_file": ("video.mp4", b"video")}
    url = f"{PARSER}/slides-and-recording"
    response = client.post(url, data=data, files=files)
    assert response.status_code == 422
    assert response.json()["detail"]["model"] == "removed"
    data.update(selected_sources="transcript", note_model="other")
    response = client.post(url, data=data, files=files)
    assert response.status_code == 422
    assert response.json()["detail"]["model"] == "other"


def test_source_without_a_saved_endpoint_is_checked_on_the_request_endpoint(generation):
    client, uid, folder, _ = generation
    (folder / "slides.pdf").write_bytes(b"lecture")
    _task(uid, TaskType.SLIDES, TaskStatus.COMPLETED, {})
    steps = [
        {"id": step, "action": "regenerate" if step == "slides" else "keep"}
        for step in ("slides", "transcript", "outline", "chapter:1", "chapter:2", "repair")
    ]
    response = client.post(STEPS, data={"plan": json.dumps({"steps": steps}), **NEW})
    assert response.status_code == 422, response.text
    detail = response.json()["detail"]
    assert (detail["code"], detail["endpoint_id"], detail["model"]) == ("model_unavailable", "new", "removed")


@pytest.mark.parametrize("url", [REVIEW, RETRY])
def test_review_reselection_requires_both_model_and_endpoint(generation, url):
    client, uid, _, _ = generation
    task_id = _waiting(uid)
    response = client.post(url, data={"task_id": task_id, "outline": _outline().model_dump_json(), "model": "chosen"})
    assert response.status_code == 422
    assert task_manager.get_task(task_id).status == TaskStatus.AWAITING_OUTLINE_REVIEW


@pytest.mark.parametrize("step", ["slides", "screenshots"])
def test_step_pins_omitted_endpoint_for_source_and_note(generation, monkeypatch, step):
    client, uid, folder, configs = generation
    seen = {}
    slides = step == "slides"
    (folder / ("slides.pdf" if slides else "recording.mp4")).write_bytes(b"lecture")
    _task(uid, TaskType.SLIDES if slides else TaskType.RECORDING, TaskStatus.COMPLETED, {}, "chosen")
    dispatch = (
        _slides_dispatch(folder, [], seen=seen)
        if slides
        else _recording_dispatch(folder, [], kind="screenshot", seen=seen)
    )
    monkeypatch.setattr(stepwise, "dispatch_slides_task" if slides else "dispatch_recording_task", dispatch)
    response = client.post(STEPS, data={"plan": _plan(client, step), "model": "chosen"})
    assert response.status_code == 200 and '"type": "done"' in response.text, response.text
    assert seen["provider"] == seen["task_workflow"]["provider"] == configs[0].endpoint_id
    task = task_manager.get_task(response.headers["X-Task-Id"])
    assert task.result["regenerate"]["provider"] == configs[0].endpoint_id


@pytest.mark.parametrize(("case", "deleted"), [("cheatsheet", True), ("relation", False), ("quiz", True)])
def test_invalid_saved_endpoint_blocks_dispatch_until_restored(
    case, deleted, client, created_test_user, monkeypatch, self_hosted_edition, store_endpoint
):
    user = CurrentUser(f"clerk_{created_test_user}", created_test_user, "admin")
    uid = user.clerk_user_id
    monkeypatch.setitem(app.dependency_overrides, get_current_user, lambda: user)
    purpose = "note_generation" if case in ("relation", "quiz") else case
    store_endpoint(uid, "other", is_active=True, model_ids=["chosen"])
    store_endpoint(uid, "saved", model_ids=["chosen"])
    save_model_default(uid, user.username, purpose, "saved", "chosen", role="admin")
    if deleted:
        endpoints.delete_endpoint_config(uid, "saved")
    else:
        endpoints.set_endpoint_enabled(uid, "saved", False)

    candidate = resolve_model_defaults(uid, user.username, role="admin")[purpose]
    assert candidate.endpoint_id == "other"
    code = "endpoint_missing" if deleted else "endpoint_disabled"
    assert candidate.invalidated.reason == code
    url, params = _request(case, client, uid, None, monkeypatch, use_saved=True)
    work = Mock(side_effect=AssertionError("Unexpected request to fallback endpoint"))
    for target in ("cheatsheet.routes.start_generation", "knowledge_map.relation_routes.start_search",
                   "learning.quiz_service.call_model", "llm.gpt_handler.gpt_handler.generate_response"):
        monkeypatch.setattr(f"app.{target}", work)
    response = client.post(url, **params)
    assert response.status_code == 422, response.text
    detail = response.json()["detail"]
    assert detail["code"] == code and detail["endpoint_id"] == "saved"
    assert ("in the Trash" if deleted else "is disabled") in detail["message"]
    work.assert_not_called()

    if deleted:
        assert client.post("/api/html_notes/trash/endpoint/saved/restore").status_code == 200
    else:
        endpoints.set_endpoint_enabled(uid, "saved", True)
    assert resolve_model_default(uid, user.username, purpose, role="admin").endpoint_id == "saved"


def test_restored_during_dispatch_uses_the_saved_endpoint(
    created_test_user, store_endpoint, monkeypatch, self_hosted_edition
):
    from app.llm import model_catalog

    uid = f"clerk_{created_test_user}"
    store_endpoint(uid, "other", is_active=True, model_ids=["chosen"])
    store_endpoint(uid, "saved", model_ids=["chosen"])
    save_model_default(uid, created_test_user, "cheatsheet", "saved", "chosen", role="admin")
    endpoints.set_endpoint_enabled(uid, "saved", False)

    def read_then_restore(user_id):
        snapshot = endpoints.allowed_endpoints(user_id)
        endpoints.set_endpoint_enabled(user_id, "saved", True)
        return snapshot

    monkeypatch.setattr(model_catalog, "allowed_endpoints", read_then_restore)
    resolved = resolve_model_default(uid, created_test_user, "cheatsheet", role="admin")
    assert (resolved.endpoint_id, resolved.source) == ("saved", "saved")
    assert resolved.profile.endpoint_id == "saved"
