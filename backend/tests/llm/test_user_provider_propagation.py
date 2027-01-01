"""A user-created provider (``provider_id="cli"``) serves note and paper calls with gateway-only Agent credentials."""

import os
from datetime import datetime
from types import SimpleNamespace
from unittest.mock import MagicMock, patch

import pytest

from app.core.config import settings
from app.document_parsing import enrichment_job, processors
from app.document_parsing.task_service import Task, TaskStatus, TaskType
from app.gateway.billing import CallAttribution
from app.gateway.errors import GatewayRequestError
from app.gateway.service import GatewayChatService
from app.llm import endpoint_config_service
from app.note_generation.chaptered.models import RunManifest
from tests.llm.test_translation import _translate

pytestmark = pytest.mark.usefixtures("self_hosted_edition")

BASE_URL = "https://gateway.example.test/v1"
API_KEY = "cli-key"
# The local edition serves every request as the fixed local account; direct worker
# reads use the same identity the HTTP saves wrote.
USER = settings.LOCAL_USER_CLERK_ID


@pytest.fixture
def cli_provider(unified_authenticated_client):
    """A saved ``cli`` provider is an explicit choice for note and paper calls."""
    _save_endpoint(unified_authenticated_client, "cli")


def _save_endpoint(client, endpoint_id, *, active=False):
    response = client.post(
        "/api/config/endpoints",
        json={
            "endpoint_id": endpoint_id,
            "display_name": endpoint_id,
            "driver": "openai_chat",
            "base_url": BASE_URL,
            "models_url": "",
            "api_key": API_KEY,
            "default_model": "claude-opus-5-5",
            "model_ids": ["claude-opus-5-5", "qwen3.8:27b"],
            "is_active": active,
        },
    )
    assert response.status_code == 200, response.text


@pytest.mark.parametrize("model", ["qwen3.8:27b", "claude-opus-5-5"])
def test_slide_and_recording_parsing_call_the_cli_endpoint(cli_provider, tmp_path, model):
    from dataclasses import replace

    from app.document_parsing.helpers import frame_splitter, slide_splitter
    from app.document_parsing.image_descriptions import Selection, image_options
    from app.document_parsing.recording_recipes import RecordingInputs, run_screenshots
    from app.document_parsing.slides_recipe import SlidesInputs, run_slides
    from app.document_parsing.task_specs import ScreenshotSpec, SlidesSpec

    task = tmp_path / "task"
    (task / "slides_img").mkdir(parents=True)
    (task / "slides_img/page_001.png").write_bytes(b"slide page")
    (task / "frames").mkdir()
    (task / "frames/frame_00_00.jpg").write_bytes(b"frame")
    reply = {
        "choices": [{"message": {"content": "Description"}}],
        "usage": {"prompt_tokens": 3, "completion_tokens": 4},
    }
    options = replace(
        image_options(clerk_user_id=USER, task_id="task-1", model=model, provider="cli"), retry_wait=0
    )
    with patch.object(GatewayChatService, "generate_response", autospec=True, return_value=reply) as call:
        run_slides(
            SlidesInputs(str(task), [], [], SlidesSpec()),
            options,
            given={"select": Selection(str(task / "slides_img"), slide_splitter, ["page_001.png"])},
            until="describe",
        )
        run_screenshots(
            RecordingInputs(str(task / "lecture.mp4"), ScreenshotSpec()),
            options,
            given={"select": Selection(str(task / "frames"), frame_splitter, ["frame_00_00.jpg"])},
            until="describe",
        )

    assert call.call_count == 2
    for entry in call.call_args_list:
        prepared = entry.args[0].prepared
        endpoint = prepared.endpoint
        assert (endpoint.provider_id, endpoint.base_url, endpoint.api_key) == ("cli", BASE_URL, API_KEY)
        assert (prepared.clerk_user_id, entry.kwargs["model"]) == (USER, model)
    purposes = {entry.args[0].prepared.attribution.purpose for entry in call.call_args_list}
    assert purposes == {"slides_parse", "recording_parse"}


@pytest.mark.asyncio
async def test_chaptered_note_task_passes_the_cli_endpoint_to_the_pipeline(cli_provider):
    tasks = {
        "note": SimpleNamespace(id="note", status=TaskStatus.PENDING),
        "slides": SimpleNamespace(id="slides", status=TaskStatus.COMPLETED),
        "recording": SimpleNamespace(id="recording", status=TaskStatus.COMPLETED),
    }
    task_mgr = MagicMock()
    task_mgr.get_task.side_effect = tasks.get
    task_mgr.should_stop.return_value = False
    manifest = RunManifest(run_id="run", mode="chaptered", task_folder="/data/local/task-folder", models={})
    with (
        patch.object(processors, "task_manager", task_mgr),
        patch("app.document_parsing.helpers.get_user_id_by_username", return_value=USER),
        patch.object(processors, "get_storage_info_from_tasks", return_value=None),
        patch.object(processors, "needs_s3_download", return_value=False),
        patch.object(processors, "get_lecture_name", return_value="lecture"),
        patch.object(processors, "generate_chaptered_note", return_value=("# n", manifest)) as pipeline,
        patch.object(processors.note_store, "save_note_in_folder"),
    ):
        await processors.generate_note_task(
            slides_task_id="slides",
            recording_task_id="recording",
            task_folder=manifest.task_folder,
            model="claude-opus-5-5",
            username="local",
            note_task_id="note",
            provider="cli",
            mode="chaptered",
        )

    assert pipeline.call_args.args[1] == "claude-opus-5-5"
    assert (pipeline.call_args.kwargs["clerk_user_id"], pipeline.call_args.kwargs["provider"]) == (
        USER,
        "cli",
    )


def test_note_enrichment_job_passes_the_cli_endpoint_and_model(cli_provider):
    task = Task(
        id="enrich-1",
        type=TaskType.NOTE_ENRICHMENT,
        status=TaskStatus.PENDING,
        clerk_user_id=USER,
        model="qwen3.8:27b",
        short_id="t1",
        original_filename="Note enrichment for t1",
        created_at=datetime(2026, 11, 1),
        updated_at=datetime(2026, 11, 1),
        result={"workflow": {"task_folder": "t1", "model": "qwen3.8:27b", "provider": "cli"}},
    )
    with (
        patch.object(enrichment_job.task_manager, "get_task", return_value=task),
        patch.object(enrichment_job.task_manager, "update_task_status"),
        patch.object(enrichment_job, "get_username_by_clerk_id", return_value="u"),
        patch.object(enrichment_job, "resolve_user_task_folder", return_value="/data/users/u/tasks/t1"),
        patch.object(
            enrichment_job.note_store,
            "read_current_note",
            return_value=enrichment_job.note_store.CurrentNote("Lecture.md", "# Lecture\n", 1),
        ),
        patch.object(enrichment_job, "recording_files", return_value=[]),
        patch.object(enrichment_job, "load_enrich_inputs"),
        patch.object(enrichment_job, "enrich_note", side_effect=RuntimeError("stop")) as enrich,
    ):
        enrichment_job.run_note_enrichment("enrich-1")

    options = enrich.call_args.args[0].options
    assert options.model == "qwen3.8:27b"
    kwargs = enrich.call_args.kwargs
    assert (options.clerk_user_id, options.endpoint) == (USER, "cli")
    assert "api_key" not in kwargs and "base_url" not in kwargs
    assert not hasattr(options, "api_key") and not hasattr(options, "base_url")


@pytest.mark.parametrize("model", ["claude-opus-5-5", "qwen3.8:27b"])
def test_paper_translation_calls_the_cli_endpoint(cli_provider, model):
    reply = {"choices": [{"message": {"content": "译文"}}]}
    with patch.object(GatewayChatService, "generate_response", autospec=True, return_value=reply) as call:
        text = _translate("Hello", user=USER, model=model)
    call.assert_called_once()

    assert text == "译文"
    service = call.call_args.args[0]
    endpoint = service.prepared.endpoint
    assert (endpoint.base_url, endpoint.api_key, call.call_args.kwargs["model"]) == (BASE_URL, API_KEY, model)


def test_chaptered_pipeline_repairs_the_note_with_the_requested_endpoint(tmp_path):
    import json

    from app.kernel import recipe_runner
    from app.note_generation.chaptered import pipeline, render_check
    from app.note_generation.chaptered import recipe as chaptered_recipe
    from app.note_generation.chaptered.models import Chapter, Outline, SourceIndex, SourceItem

    index = SourceIndex(
        task_folder=str(tmp_path), items=[SourceItem(key="aaaa0000_001", kind="slide", order=1, title="T1")]
    )
    outline = Outline(
        lecture_title="L", summary="s", chapters=[Chapter(id=1, title="A", summary="s", slide_keys=["aaaa0000_001"], max_chars=900)]
    )
    env = {"GATEWAY_API_KEY": "gw_agent_token", "GATEWAY_BASE_URL": "http://127.0.0.1:43210/v1"}
    calls: dict[str, list] = {"envs": [], "complete": []}
    checked = {"first": True}

    def fake_complete(messages, model, effort, **kwargs):
        calls["complete"].append(kwargs)
        draft = {
            "lecture_title": "L",
            "summary": "s",
            "glossary": [],
            "skipped_keys": [],
            "chapters": [
                {
                    "title": "A",
                    "summary": "s",
                    "slide_keys": ["aaaa0000_001"],
                    "time_start": None,
                    "time_end": None,
                    "max_chars": 900,
                    "refers_to": [],
                }
            ],
        }
        return json.dumps(draft), pipeline.Usage()

    def fake_stream(payload, on_event=None, **kwargs):
        calls["envs"].append(kwargs["env"])
        if "edit_block" in payload["tools"]:
            document = payload["tool_context"]["document"]
            return {
                "tool_context": {"document": {"blocks": document["blocks"], "editable": document["editable"]}},
                "usage": {},
                "final_text": "",
                "steps": [],
            }
        path = payload["tool_context"]["draft_path"]
        os.makedirs(os.path.dirname(path), exist_ok=True)
        with open(path, "w", encoding="utf-8") as handle:
            handle.write("## A\n\nedited")
        return {"final_text": "## A\n\nedited", "usage": {}, "steps": []}

    def fake_check(payload, *_args, **_kwargs):
        if "markdown" in payload:
            return {"issues": [], "blocks": [{"id": "b1", "text": payload["markdown"], "gap": ""}]}
        if checked["first"]:
            checked["first"] = False
            return {"issues": [{"block_id": "b1", "kind": "markdown", "message": "fix", "source": "b1"}]}
        return {"issues": []}

    with (
        patch.object(pipeline, "build_source_index", return_value=index),
        patch.object(pipeline, "load_source_texts_with_aliases", return_value=({}, {})),
        patch.object(recipe_runner.RecipeRun, "agent_env", return_value=env),
        patch.object(recipe_runner, "complete", side_effect=fake_complete),
        patch.object(recipe_runner, "run_agent_stream", side_effect=fake_stream),
        patch.object(chaptered_recipe, "merge_note", return_value="# L\n\n## A\n\nedited\n"),
        patch.object(chaptered_recipe, "load_citation_sources", return_value=None),
        patch.object(render_check, "_run_check", side_effect=fake_check),
        patch.object(pipeline.UniversalFileHandler, "write_file"),
    ):
        pipeline.generate_chaptered_note(
            str(tmp_path), "qwen3.8:27b", clerk_user_id=USER, provider="cli", reuse=False
        )

    assert calls["complete"][0]["clerk_user_id"] == USER
    assert calls["complete"][0]["endpoint"] == "cli"
    assert calls["envs"] == [env, env]


def test_single_chapter_regeneration_repairs_with_the_requested_endpoint(tmp_path, cli_provider):
    from pathlib import Path

    from app.gateway import core as gateway_core
    from app.gateway.agent_server import release_agent
    from app.kernel import recipe_runner
    from app.note_generation.chaptered import render_check
    from app.note_generation.chaptered.regenerate import load_outline, regenerate_chapter
    from tests.note_generation.test_chaptered_regenerate import _chaptered_task

    folder = _chaptered_task(tmp_path)
    outline = load_outline(folder)
    prepared = []
    envs = []
    first_check = {"pending": True}

    original_prepare = gateway_core.prepare_chat

    def prepare(*args, **kwargs):
        prepared.append(args)
        return original_prepare(*args, **kwargs)

    def check(payload, *_args, **_kwargs):
        if "markdown" in payload:
            return {"blocks": [{"id": "b1", "text": payload["markdown"], "gap": ""}], "issues": []}
        if first_check["pending"]:
            first_check["pending"] = False
            return {"issues": [{"block_id": "b1", "kind": "markdown", "message": "fix", "source": "b1"}]}
        return {"issues": []}

    def stream(payload, _on_event=None, **kwargs):
        envs.append(kwargs["env"])
        if "edit_block" in payload["tools"]:
            document = payload["tool_context"]["document"]
            for block in document["blocks"]:
                if block["id"] in document["editable"]:
                    block["text"] = block["text"].replace("Bad $\\frac{a}{$ formula.", "Bad $\\frac{a}{b}$ formula.")
            return {"final_text": "done", "steps": [], "usage": {}, "tool_context": payload["tool_context"]}
        draft = Path(payload["tool_context"]["draft_path"])
        draft.parent.mkdir(parents=True, exist_ok=True)
        draft.write_text("## Graphs\n\nnew graphs, \\(x\\), Bad $\\frac{a}{$ formula.", encoding="utf-8")
        return {"final_text": "DONE", "steps": [], "usage": {}, "tool_context": payload["tool_context"]}

    try:
        with (
            patch.object(gateway_core, "prepare_chat", side_effect=prepare),
            patch.object(recipe_runner, "run_agent_stream", side_effect=stream),
            patch.object(render_check, "_run_check", side_effect=check),
        ):
            result = regenerate_chapter(
                folder, outline, outline.chapters[1], "qwen3.8:27b", clerk_user_id=USER, provider="cli"
            )
    finally:
        for env in envs:
            release_agent(env["GATEWAY_API_KEY"])

    assert prepared == [(USER, "cli", "qwen3.8:27b")]
    # Each attempt holds its own token, so the runner knows which attempt reached the upstream.
    assert len({env["GATEWAY_API_KEY"] for env in envs}) == len(envs) == 2
    assert envs[0]["GATEWAY_BASE_URL"] == envs[1]["GATEWAY_BASE_URL"]
    assert set(envs[0]) == {"GATEWAY_API_KEY", "GATEWAY_BASE_URL"}
    assert all(env["GATEWAY_API_KEY"].startswith("gw_") for env in envs)
    assert "Bad $\\frac{a}{b}$ formula." in result.markdown


@pytest.mark.parametrize("base_url", ["https://127.0.0.1/v1", "http://gateway.example.test/v1"])
def test_hosted_mode_rejects_private_and_plain_http_provider_endpoints_at_call_time(
    unified_authenticated_client, monkeypatch, base_url
):
    """A provider saved in local mode keeps being checked once the app runs hosted."""
    from app.llm import url_security
    from app.llm.gpt_handler import GPTHandler

    monkeypatch.setattr("app.llm.endpoint_config_service.validate_provider_base_url", lambda *args, **kwargs: None)
    saved = unified_authenticated_client.post(
        "/api/config/endpoints",
        json={
            "endpoint_id": "cli-private",
            "display_name": "cli-private",
            "driver": "openai_chat",
            "base_url": base_url,
            "models_url": "",
            "api_key": API_KEY,
            "default_model": "m",
            "model_ids": ["m"],
            "is_active": False,
        },
    )
    assert saved.status_code == 200
    config = endpoint_config_service.get_endpoint_config(USER, "cli-private")
    monkeypatch.setattr(type(url_security.settings), "is_local_mode", property(lambda self: False))

    with pytest.raises(GatewayRequestError, match="public"):
        GPTHandler().get_service_for_config(config, USER, "m", attribution=CallAttribution("chat"))


@pytest.mark.parametrize("role", ["admin", "user"])
def test_local_provider_permissions_without_clerk(monkeypatch, role):
    settings = endpoint_config_service.settings
    monkeypatch.setattr(settings, "APP_MODE", "local")
    monkeypatch.setattr(settings, "CLERK_ISSUER", "")
    monkeypatch.setattr(settings, "LOCAL_USER_ROLE", role)
    assert endpoint_config_service._is_admin(settings.LOCAL_USER_CLERK_ID) == (role == "admin")
    assert not endpoint_config_service._is_admin("another-user")


def test_regular_user_sees_the_openrouter_endpoint_like_every_other_role(monkeypatch):
    monkeypatch.setattr(endpoint_config_service.settings, "LOCAL_USER_ROLE", "user")
    listed = endpoint_config_service.list_endpoint_configs(USER)
    assert "openrouter" in {endpoint.endpoint_id for endpoint in listed}
    assert endpoint_config_service._find_endpoint(USER, "openrouter").is_system is True


def test_admin_can_leave_provider_unspecified(monkeypatch):
    monkeypatch.setattr(endpoint_config_service, "_is_admin", lambda _: True)
    assert endpoint_config_service.resolve_endpoint_for_user(USER, "") == ""


@pytest.mark.parametrize("endpoint", [None, "cli", "dmxapi", "openrouter"])
def test_agent_env_carries_only_gateway_credentials(unified_authenticated_client, monkeypatch, tmp_path, endpoint):
    from app.gateway.agent_server import release_agent
    from app.kernel.recipe_runner import RunOptions, recipe_run
    from app.note_generation.chaptered import recipe as chaptered_recipe

    _save_endpoint(unified_authenticated_client, endpoint or "openrouter", active=endpoint is None)
    for name in ("DMXAPI_API_KEY", "OPENROUTER_API_KEY", "NEWAPI_API_KEY"):
        monkeypatch.setenv(name, "operator-test-key")

    options = RunOptions(model="qwen3.8:27b", endpoint=endpoint, clerk_user_id=USER)
    env = None
    try:
        with recipe_run(chaptered_recipe.RECIPE.name, str(tmp_path), options) as run:
            env = run.agent_env()
    finally:
        if env is not None:
            release_agent(env["GATEWAY_API_KEY"])

    assert set(env) == {"GATEWAY_API_KEY", "GATEWAY_BASE_URL"}
    assert env["GATEWAY_API_KEY"].startswith("gw_")
    assert env["GATEWAY_BASE_URL"].startswith("http://127.0.0.1:")
    assert "operator-test-key" not in env.values()


def test_provider_admin_uses_the_same_override_as_require_admin(monkeypatch):
    from app.auth.dependencies import CurrentUser, require_admin

    monkeypatch.setattr(endpoint_config_service.settings, "ADMIN_CLERK_USER_IDS", USER)
    user = CurrentUser(clerk_user_id=USER, username="testuser", role="user")
    assert require_admin(user) is user
    assert endpoint_config_service._is_admin(USER)


def test_request_reuses_authenticated_account_for_provider_checks(unified_authenticated_client, monkeypatch):
    from app.auth.runtime import get_account_store

    monkeypatch.setattr(endpoint_config_service.settings, "APP_MODE", "clerk")
    store = get_account_store()
    lookup = MagicMock(wraps=store.get)
    monkeypatch.setattr(store, "get", lookup)
    assert unified_authenticated_client.get("/api/config/endpoints").status_code == 200
    assert lookup.call_count == 1


def test_worker_reads_account_once_per_task(monkeypatch):
    from app.auth.runtime import get_account_store
    from app.document_parsing.celery_tasks import _run_guarded

    monkeypatch.setattr(endpoint_config_service.settings, "APP_MODE", "clerk")
    monkeypatch.setattr(endpoint_config_service.settings, "ADMIN_CLERK_USER_IDS", "")
    lookup = MagicMock(side_effect=[SimpleNamespace(role="admin"), SimpleNamespace(role="user")])
    monkeypatch.setattr(get_account_store(), "get", lookup)

    def run():
        first = endpoint_config_service._is_admin(USER)
        assert endpoint_config_service._is_admin(USER) == first
        return "admin" if first else "user"

    assert _run_guarded([], "test", "test", run) == "admin"
    assert _run_guarded([], "test", "test", run) == "user"
    assert lookup.call_count == 2
