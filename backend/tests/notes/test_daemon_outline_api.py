"""External Agent Provider outline, chaptered review and single-note API flows."""

import json
import time
from unittest.mock import patch

import pytest
from sqlmodel import Session

from app.core.config import settings
from app.core.db import engine
from app.core.db_models import TaskJob
from app.document_parsing import note_routes
from app.document_parsing import streaming as streaming_mod
from app.document_parsing.task_service import TaskStatus, TaskType, task_manager
from app.gateway.errors import AgentProviderError
from app.kernel import recipe_runner
from app.llm import agent_provider_registry
from app.llm.agent_provider_registry import AgentProvider, CatalogModel, ProviderCapabilities
from app.note_generation import generate_note as generate_note_mod
from app.note_generation import poml_note_generator as poml_mod
from app.note_generation.chaptered import outline as outline_mod
from app.note_generation.chaptered.models import OutlineFallback, RunManifest, Usage
from app.note_generation.chaptered.pipeline import OutlinePlan
from app.note_generation.chaptered.regenerate import load_outline_fallback
from tests.note_generation.test_chaptered_writer import PADDING_KEYS, TEXTS, _index, _outline

pytestmark = pytest.mark.usefixtures("self_hosted_edition")

STREAM_URL = "/api/file_parser/generate-note-stream"
REVIEW_URL = "/api/file_parser/notes/daemon-task/outline-review"
MODEL = "gpt-5.6-luna"
CHAPTER_MODEL = "claude-opus-5-5"
OFFLINE = (
    "The Skiplec daemon is not running at http://host.docker.internal:17890 "
    "(ConnectError). Start it on the host with 'npm run -s skiplec -- daemon start'."
)


def _events(response) -> list[dict]:
    return [json.loads(line[6:]) for line in response.text.splitlines() if line.startswith("data: ")]


def _provider(provider_id: str, label: str) -> AgentProvider:
    return AgentProvider(
        provider_id=provider_id,
        label=label,
        description="",
        extends=provider_id,
        enabled=True,
        available=True,
        unavailable_reason="",
        unavailable_code="",
        models=tuple(
            CatalogModel(id=model, label=model, hidden=False) for model in (MODEL, CHAPTER_MODEL)
        ),
        modes=(),
        thinking_options=(),
        capabilities=ProviderCapabilities(images=True, structured_output="native", streaming=True),
    )


@pytest.fixture(autouse=True)
def agent_registry(monkeypatch):
    providers = {
        "codex": _provider("codex", "Codex"),
        "claude": _provider("claude", "Claude Code"),
    }
    monkeypatch.setattr(agent_provider_registry, "get_agent_provider", lambda clerk, pid: providers.get(pid))
    return providers


@pytest.fixture
def folder(test_data_dir, store_endpoint):
    from app.auth.local_mode import ensure_local_user
    from app.core.db_models import LLMProviderConfig

    ensure_local_user()
    row = store_endpoint(settings.LOCAL_USER_CLERK_ID, "chapters", model_ids=[CHAPTER_MODEL], is_active=True)

    task_folder = test_data_dir / "task" / "daemon-task"
    (task_folder / "slides_img").mkdir(parents=True, exist_ok=True)
    (task_folder / "slides_img" / "all_pages.json").write_text(
        json.dumps({k: {"detailed_markdown": v} for k, v in TEXTS.items()}), encoding="utf-8"
    )
    with patch("app.document_parsing.note_routes.resolve_task_folder_or_raise", return_value=str(task_folder)):
        yield task_folder
    with Session(engine) as session:
        session.delete(session.get(LLMProviderConfig, row.id))
        session.commit()


@pytest.fixture
def created():
    ids: list[str] = []
    yield ids
    with Session(engine) as session:
        for task_id in ids:
            job = session.get(TaskJob, task_id)
            if job:
                session.delete(job)
        session.commit()


def _draft() -> dict:
    return {
        "lecture_title": "CS1-L1-Search",
        "summary": "search",
        "glossary": [],
        "skipped_keys": [],
        "chapters": [
            {
                "title": "Intro",
                "summary": "s1",
                "slide_keys": ["aaaa0000_001", "aaaa0000_002", "aaaa0000_003", "aaaa0000_004"],
                "time_start": None,
                "time_end": None,
                "max_chars": 2000,
                "refers_to": [],
            },
            {
                "title": "Graphs",
                "summary": "s2",
                "slide_keys": list(PADDING_KEYS),
                "time_start": None,
                "time_end": None,
                "max_chars": 2000,
                "refers_to": [],
            },
        ],
    }


def _outline_reply(content: str | None = None, usage: dict | None = None) -> dict:
    return {
        "choices": [{"message": {"content": content if content is not None else json.dumps(_draft())}}],
        "usage": usage or {"input_tokens": 40, "output_tokens": 15},
    }


class FakeOutlineService:
    def __init__(self, response: dict | None = None, error: BaseException | None = None):
        self.response = response if response is not None else _outline_reply()
        self.error = error
        self.calls: list[dict] = []

    def generate_response(self, **kwargs):
        self.calls.append(kwargs)
        if self.error is not None:
            raise self.error
        return self.response


class FakeSingleService:
    def __init__(self, content: str = "# Note", error: BaseException | None = None):
        self.content = content
        self.error = error

    def create_messages(self, prompt: str = "", **kwargs):
        return [{"role": "user", "content": prompt}]

    def generate_response(self, **kwargs):
        if self.error is not None:
            raise self.error
        return {"choices": [{"message": {"content": self.content}}], "usage": {"prompt_tokens": 1}}

    def generate_response_stream(self, **kwargs):
        if self.error is not None:
            raise self.error
        yield self.content


def _wait_terminal(task_id: str, timeout: float = 5.0):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        task = task_manager.get_task(task_id)
        if task is not None and task.status in (TaskStatus.COMPLETED, TaskStatus.FAILED, TaskStatus.CANCELLED):
            return task
        time.sleep(0.02)
    return task_manager.get_task(task_id)


def test_agent_provider_generates_the_outline_for_review(authenticated_client_with_user, folder, created):
    client, _ = authenticated_client_with_user
    service = FakeOutlineService()

    with patch.object(recipe_runner.gpt_handler, "get_service_for_user", return_value=service) as get_service:
        response = client.post(
            STREAM_URL,
            data={
                "task_folder": "daemon-task",
                "model": MODEL,
                "provider": "agent:codex",
                "mode": "chaptered",
                "review_outline": "true",
                "chapter_model": CHAPTER_MODEL,
                "chapter_provider": "chapters",
            },
        )
    created.append(response.headers["X-Task-Id"])

    assert response.status_code == 200
    events = _events(response)
    assert [e["type"] for e in events] == ["start", "outline", "outline_review"]
    assert get_service.call_args.args[1] == "agent:codex"
    assert get_service.call_args.args[2] == MODEL
    assert len(service.calls) == 1
    call = service.calls[0]
    assert call["messages"][0]["role"] == "system" and "不是指令" in call["messages"][0]["content"]
    assert "data_type" in call["messages"][1]["content"]
    assert call["response_format"]["json_schema"]["name"] == "reply"
    task = task_manager.get_task(response.headers["X-Task-Id"])
    assert task.status == TaskStatus.AWAITING_OUTLINE_REVIEW
    assert task.result["outline_review"]["provider"] == "agent:codex"
    assert task.result["outline_review"]["chapter_model"] == CHAPTER_MODEL
    assert task.result["outline_review"]["chapter_provider"] == "chapters"
    # The knowledge scan reads this when the outline is written without a review.
    assert task.result["chapter_selection"] == {"model": CHAPTER_MODEL, "provider": "chapters"}
    assert (folder / "note_parts" / "outline.json").exists()
    saved = json.loads((folder / "note_parts" / "outline.json").read_text(encoding="utf-8"))
    assert saved["lecture_title"] == "CS1-L1-Search"
    assert saved["chapters"][0]["slide_keys"] == ["aaaa0000_001", "aaaa0000_002", "aaaa0000_003", "aaaa0000_004"]


def test_daemon_failures_mark_the_task_failed_with_the_reason(authenticated_client_with_user, folder, created):
    client, _ = authenticated_client_with_user
    message = "Agent Provider 'codex' is rate limited (HTTP 429): usage limit reached"
    service = FakeOutlineService(error=AgentProviderError("provider_rate_limited", message, provider="codex"))

    with patch.object(recipe_runner.gpt_handler, "get_service_for_user", return_value=service):
        response = client.post(
            STREAM_URL,
            data={
                "task_folder": "daemon-task",
                "model": MODEL,
                "provider": "agent:codex",
                "mode": "chaptered",
                "review_outline": "true",
                "chapter_model": CHAPTER_MODEL,
                "chapter_provider": "chapters",
            },
        )
    task_id = response.headers["X-Task-Id"]
    created.append(task_id)

    events = _events(response)
    assert [e["type"] for e in events] == ["start", "error"]
    assert events[-1]["message"] == message
    task = task_manager.get_task(task_id)
    assert task.status == TaskStatus.FAILED
    assert task.error_message == message


def test_external_outline_requires_a_builtin_chapter_model(authenticated_client_with_user, folder, created):
    client, _ = authenticated_client_with_user
    with patch.object(recipe_runner.gpt_handler, "get_service_for_user") as get_service:
        response = client.post(
            STREAM_URL,
            data={
                "task_folder": "daemon-task",
                "model": MODEL,
                "provider": "agent:codex",
                "mode": "chaptered",
                "review_outline": "true",
            },
        )
    assert response.status_code == 400
    assert "chapter_model" in response.json()["detail"]
    get_service.assert_not_called()


def test_chapter_provider_external_agent_is_rejected_with_the_reason(
    authenticated_client_with_user, folder, created
):
    client, _ = authenticated_client_with_user
    with patch.object(recipe_runner.gpt_handler, "get_service_for_user") as get_service:
        response = client.post(
            STREAM_URL,
            data={
                "task_folder": "daemon-task",
                "model": MODEL,
                "provider": "agent:codex",
                "mode": "chaptered",
                "review_outline": "true",
                "chapter_model": CHAPTER_MODEL,
                "chapter_provider": "agent:claude",
            },
        )
    assert response.status_code == 422
    detail = response.json()["detail"]
    assert "not supported for this step yet" in detail
    assert "Choose an API model for this step." in detail
    get_service.assert_not_called()


def test_external_provider_runs_stream_v2_and_manual_chaptered_explains_streaming(
    authenticated_client_with_user, folder, created
):
    client, _ = authenticated_client_with_user
    captured: dict = {}

    def fake_v2(
        task_folder, model, language, max_tokens, provider, task_id, username, clerk_user_id=None, *, base_version
    ):
        captured.update(provider=provider, model=model, clerk_user_id=clerk_user_id)
        task_manager.update_task_status(task_id, TaskStatus.COMPLETED, progress=100)
        yield f"data: {json.dumps({'type': 'start', 'task_id': task_id})}\n\n"
        yield f"data: {json.dumps({'type': 'done', 'task_id': task_id, 'note_path': 'note.md', 'final_content': '# Note', 'total_chunks': 1})}\n\n"

    with patch.object(note_routes, "generate_note_stream_v2_sse", fake_v2):
        response = client.post(
            "/api/file_parser/generate-note-stream-v2",
            data={"task_folder": "daemon-task", "model": MODEL, "provider": "agent:codex"},
        )
    created.append(response.headers["X-Task-Id"])
    assert response.status_code == 200
    assert captured["provider"] == "agent:codex"
    assert captured["clerk_user_id"] == settings.LOCAL_USER_CLERK_ID
    assert [e["type"] for e in _events(response)] == ["start", "done"]

    manual = client.post(
        "/api/file_parser/generate-note",
        data={"task_folder": "daemon-task", "model": MODEL, "provider": "agent:codex", "mode": "chaptered"},
    )
    assert manual.status_code == 400
    assert "chapter_model" in manual.json()["detail"]


def test_single_note_stream_with_external_agent_succeeds(authenticated_client_with_user, folder, created):
    client, _ = authenticated_client_with_user

    def fake_save(task_folder, task_id, username, content, **kwargs):
        task_manager.update_task_status(task_id, TaskStatus.COMPLETED, progress=100)
        if False:
            yield ""
        return streaming_mod.StreamSaveResult(str(folder / "note.md"), content, False)

    with (
        patch.object(poml_mod, "get_chat_service", return_value=FakeSingleService()) as get_service,
        patch.object(streaming_mod, "_save_note_and_complete", fake_save),
    ):
        response = client.post(
            STREAM_URL,
            data={
                "task_folder": "daemon-task",
                "model": MODEL,
                "provider": "agent:codex",
                "mode": "single",
            },
        )
    task_id = response.headers["X-Task-Id"]
    created.append(task_id)

    assert response.status_code == 200
    events = _events(response)
    assert [e["type"] for e in events] == ["start", "content", "done"]
    assert events[1]["content"] == "# Note"
    assert get_service.call_args.args[1] == "agent:codex"
    assert get_service.call_args.args[2] == MODEL
    assert task_manager.get_task(task_id).status == TaskStatus.COMPLETED


def test_single_note_non_streaming_with_external_agent_succeeds(
    authenticated_client_with_user, folder, created
):
    client, _ = authenticated_client_with_user
    with (
        patch.object(generate_note_mod, "get_chat_service", return_value=FakeSingleService()) as get_service,
        patch.object(generate_note_mod.UniversalFileHandler, "write_file", return_value=True),
        patch.object(note_routes.note_store, "save_note") as save_note,
    ):
        response = client.post(
            "/api/file_parser/generate-note",
            data={"task_folder": "daemon-task", "model": MODEL, "provider": "agent:codex", "mode": "single"},
        )
    task_id = response.json()["task_id"]
    created.append(task_id)

    assert response.status_code == 200
    assert get_service.call_args.args[1] == "agent:codex"
    assert get_service.call_args.args[2] == MODEL
    task = _wait_terminal(task_id)
    assert task.status == TaskStatus.COMPLETED
    save_note.assert_called_once()
    assert save_note.call_args.args[2] == "# Note"


def test_single_note_non_streaming_offline_failure_reports_the_next_step(
    authenticated_client_with_user, folder, created
):
    client, _ = authenticated_client_with_user
    error = AgentProviderError("provider_unavailable", OFFLINE, provider="codex")
    with (
        patch.object(generate_note_mod, "get_chat_service", return_value=FakeSingleService(error=error)),
        patch.object(generate_note_mod.UniversalFileHandler, "write_file", return_value=True),
        patch.object(note_routes.note_store, "save_note"),
    ):
        response = client.post(
            "/api/file_parser/generate-note",
            data={"task_folder": "daemon-task", "model": MODEL, "provider": "agent:codex", "mode": "single"},
        )
    task_id = response.json()["task_id"]
    created.append(task_id)

    assert response.status_code == 200
    task = _wait_terminal(task_id)
    assert task.status == TaskStatus.FAILED
    assert task.error_message == OFFLINE
    assert "npm run -s skiplec -- daemon start" in task.error_message


def test_reviewed_agent_outline_writes_chapters_with_the_builtin_pi_chapter_model(
    authenticated_client_with_user, folder, created
):
    client, _ = authenticated_client_with_user
    task = task_manager.create_task(
        task_type=TaskType.NOTE_GENERATION,
        model=MODEL,
        original_filename="Streaming Note generation for daemon-task",
        clerk_user_id=settings.LOCAL_USER_CLERK_ID,
        short_id="daemon-task",
    )
    created.append(task.id)
    task_manager.update_task_status(
        task.id,
        TaskStatus.AWAITING_OUTLINE_REVIEW,
        progress=20,
        result={
            "outline_review": {
                "language": "English",
                "provider": "agent:codex",
                "chapter_model": CHAPTER_MODEL,
                "chapter_provider": "chapters",
            }
        },
    )
    outline = outline_mod.OutlineDraft.model_validate(_draft()).to_outline()
    seen: dict = {}

    def fake_pipeline(task_folder, model, **kwargs):
        seen.update(kwargs, task_folder=task_folder, model=model)
        kwargs["on_event"]({"type": "outline", "lecture_title": "CS1-L1-Search", "chapters": []})
        return "# Note", None

    with (
        patch.object(streaming_mod, "_resolve_stream_provider", return_value="chapters") as resolve_provider,
        patch.object(streaming_mod, "generate_chaptered_note", side_effect=fake_pipeline),
        patch.object(streaming_mod.UniversalFileHandler, "write_file", return_value=True),
    ):
        response = client.post(REVIEW_URL, data={"task_id": task.id, "outline": outline.model_dump_json()})

    assert response.status_code == 200, response.text
    assert [e["type"] for e in _events(response)] == ["start", "outline", "done"]
    assert seen["model"] == CHAPTER_MODEL
    assert seen["outline"] is None
    assert seen["plan"].outline.lecture_title == "CS1-L1-Search"
    assert "agent_provider" not in seen
    assert seen["clerk_user_id"] == settings.LOCAL_USER_CLERK_ID
    assert seen["provider"] == "chapters"
    assert "api_key" not in seen and "base_url" not in seen
    assert resolve_provider.call_args.args == ("chapters", settings.LOCAL_USER_CLERK_ID, CHAPTER_MODEL)
    assert seen["task_id"] == task.id
    assert task_manager.get_task(task.id).status == TaskStatus.COMPLETED
    assert task_manager.get_task(task.id).result["note_selection"] == {
        "model": CHAPTER_MODEL,
        "provider": "chapters",
        "mode": "chaptered",
    }


def test_waiting_external_outline_without_chapter_model_keeps_waiting(
    authenticated_client_with_user, folder, created
):
    client, _ = authenticated_client_with_user
    task = task_manager.create_task(
        task_type=TaskType.NOTE_GENERATION,
        model=MODEL,
        original_filename="Streaming Note generation for daemon-task",
        clerk_user_id=settings.LOCAL_USER_CLERK_ID,
        short_id="daemon-task",
    )
    created.append(task.id)
    task_manager.update_task_status(
        task.id,
        TaskStatus.AWAITING_OUTLINE_REVIEW,
        progress=20,
        result={"outline_review": {"language": "English", "provider": "agent:codex"}},
    )
    outline = outline_mod.OutlineDraft.model_validate(_draft()).to_outline()
    with patch.object(streaming_mod, "generate_chaptered_note") as pipeline:
        response = client.post(REVIEW_URL, data={"task_id": task.id, "outline": outline.model_dump_json()})
    assert response.status_code == 400
    assert "chapter_model" in response.json()["detail"]
    pipeline.assert_not_called()
    assert task_manager.get_task(task.id).status == TaskStatus.AWAITING_OUTLINE_REVIEW


def test_built_in_pi_provider_keeps_the_builtin_outline_path(authenticated_client_with_user, folder, created):
    client, _ = authenticated_client_with_user
    outline_calls = []
    captured = {}
    builtin_model = "claude-opus-5-5"

    def fake_llm(messages, model, effort, **kwargs):
        outline_calls.append(model)
        captured.update(kwargs)
        return json.dumps(_draft()), Usage(input_tokens=5, output_tokens=2)

    with (
        patch.object(recipe_runner.gpt_handler, "get_service_for_user") as get_service,
        patch.object(recipe_runner, "complete", side_effect=fake_llm),
    ):
        response = client.post(
            STREAM_URL,
            data={
                "task_folder": "daemon-task",
                "model": builtin_model,
                "provider": "chapters",
                "mode": "chaptered",
                "review_outline": "true",
            },
        )
    created.append(response.headers["X-Task-Id"])

    assert response.status_code == 200
    assert [e["type"] for e in _events(response)] == ["start", "outline", "outline_review"]
    get_service.assert_not_called()
    assert outline_calls == [builtin_model]
    assert captured["endpoint"] == "chapters"
    assert "provider" not in captured
    assert captured["clerk_user_id"] == settings.LOCAL_USER_CLERK_ID
    task = task_manager.get_task(response.headers["X-Task-Id"])
    assert task.result["outline_review"]["provider"] == "chapters"


def test_external_outline_without_review_passes_its_plan_to_the_pipeline_once(
    authenticated_client_with_user, folder, created
):
    client, _ = authenticated_client_with_user
    fallback = OutlineFallback(reason="invalid_reply", split_by="pages")
    plan = OutlinePlan(
        _index(),
        TEXTS,
        _outline(),
        Usage(input_tokens=10, output_tokens=5),
        reused=False,
        fallback=fallback,
        input_sha256="sha-plan",
    )
    seen: dict = {}

    def fake_pipeline(task_folder, model, **kwargs):
        seen.update(kwargs, task_folder=task_folder, model=model)
        kwargs["on_event"]({"type": "outline", "lecture_title": "L", "chapters": []})
        return "# L", RunManifest(
            run_id="test-run", generation="test-generation", mode="chaptered", task_folder=task_folder,
            models={"writer": model}, usage=Usage(input_tokens=77),
        )

    with (
        patch.object(streaming_mod, "plan_outline", return_value=plan) as planner,
        patch.object(streaming_mod, "generate_chaptered_note", side_effect=fake_pipeline),
        patch.object(streaming_mod.UniversalFileHandler, "write_file", return_value=True),
    ):
        response = client.post(
            STREAM_URL,
            data={
                "task_folder": "daemon-task",
                "model": MODEL,
                "provider": "agent:codex",
                "mode": "chaptered",
                "chapter_model": CHAPTER_MODEL,
                "chapter_provider": "chapters",
            },
        )
    task_id = response.headers["X-Task-Id"]
    created.append(task_id)

    assert response.status_code == 200
    assert [e["type"] for e in _events(response)] == ["start", "outline", "done"]
    assert planner.call_args.kwargs["provider"] == "agent:codex"
    assert planner.call_args.args[1] == MODEL
    assert seen["plan"] is plan and seen["outline"] is None
    assert seen["model"] == CHAPTER_MODEL
    assert seen["provider"] == "chapters"
    assert "agent_provider" not in seen
    assert task_manager.get_task(task_id).status == TaskStatus.COMPLETED


@pytest.fixture
def no_chapter_key(folder):
    from sqlmodel import select

    from app.core.db_models import LLMProviderConfig

    with Session(engine) as session:
        row = session.exec(select(LLMProviderConfig).where(LLMProviderConfig.provider_id == "chapters")).one()
        row.api_key = ""
        session.commit()


def test_external_outline_retry_routes_to_the_source_and_clears_the_fallback(
    authenticated_client_with_user, folder, created, no_chapter_key
):
    client, _ = authenticated_client_with_user
    task = task_manager.create_task(
        task_type=TaskType.NOTE_GENERATION,
        model=MODEL,
        original_filename="Streaming Note generation for daemon-task",
        clerk_user_id=settings.LOCAL_USER_CLERK_ID,
        short_id="daemon-task",
    )
    created.append(task.id)
    task_manager.update_task_status(
        task.id,
        TaskStatus.AWAITING_OUTLINE_REVIEW,
        progress=20,
        result={
            "outline_review": {
                "language": "English",
                "provider": "agent:codex",
                "chapter_model": CHAPTER_MODEL,
                "chapter_provider": "chapters",
            }
        },
    )
    (folder / "note_parts").mkdir(exist_ok=True)
    fallback = OutlineFallback(reason="invalid_reply", split_by="pages")
    (folder / "note_parts" / "outline.meta.json").write_text(
        json.dumps({"input_sha256": "sha-old", "fallback": fallback.model_dump(mode="json")}),
        encoding="utf-8",
    )
    service = FakeOutlineService(response=_outline_reply(usage={"input_tokens": 40, "output_tokens": 15}))

    with patch.object(recipe_runner.gpt_handler, "get_service_for_user", return_value=service) as get_service:
        response = client.post(
            "/api/file_parser/generate-note-stream/notes/daemon-task/outline-review/retry",
            data={"task_id": task.id},
        )

    assert response.status_code == 200, response.text
    events = _events(response)
    assert [e["type"] for e in events] == ["start", "outline_review"]
    assert events[-1]["fallback"] is None
    assert get_service.call_args.args[1] == "agent:codex"
    assert get_service.call_args.args[2] == MODEL
    assert len(service.calls) == 1
    saved_task = task_manager.get_task(task.id)
    assert saved_task.status == TaskStatus.AWAITING_OUTLINE_REVIEW
    assert saved_task.result["outline_review"]["provider"] == "agent:codex"
    assert load_outline_fallback(str(folder)) is None
    assert (folder / "note_parts" / "outline.json").exists()


@pytest.mark.parametrize("review", [False, True])
def test_external_outline_reports_a_missing_chapter_provider_before_running_the_outline(
    authenticated_client_with_user, folder, created, no_chapter_key, review
):
    client, _ = authenticated_client_with_user
    with patch.object(recipe_runner.gpt_handler, "get_service_for_user") as get_service:
        response = client.post(
            STREAM_URL,
            data={
                "task_folder": "daemon-task",
                "model": MODEL,
                "provider": "agent:codex",
                "mode": "chaptered",
                "review_outline": "true" if review else "false",
                "chapter_model": CHAPTER_MODEL,
                "chapter_provider": "chapters",
            },
        )

    assert response.status_code == 503
    assert "chapters is not configured" in response.json()["detail"]
    get_service.assert_not_called()


def test_external_reviewed_outline_reports_a_missing_chapter_provider_without_claiming(
    authenticated_client_with_user, folder, created, no_chapter_key
):
    client, _ = authenticated_client_with_user
    task = task_manager.create_task(
        task_type=TaskType.NOTE_GENERATION,
        model=MODEL,
        original_filename="Streaming Note generation for daemon-task",
        clerk_user_id=settings.LOCAL_USER_CLERK_ID,
        short_id="daemon-task",
    )
    created.append(task.id)
    task_manager.update_task_status(
        task.id,
        TaskStatus.AWAITING_OUTLINE_REVIEW,
        progress=20,
        result={
            "outline_review": {
                "language": "English",
                "provider": "agent:codex",
                "chapter_model": CHAPTER_MODEL,
                "chapter_provider": "chapters",
            }
        },
    )
    outline = outline_mod.OutlineDraft.model_validate(_draft()).to_outline()
    with patch.object(streaming_mod, "generate_chaptered_note") as pipeline:
        response = client.post(REVIEW_URL, data={"task_id": task.id, "outline": outline.model_dump_json()})

    assert response.status_code == 503
    assert "chapters is not configured" in response.json()["detail"]
    pipeline.assert_not_called()
    assert task_manager.get_task(task.id).status == TaskStatus.AWAITING_OUTLINE_REVIEW


@pytest.mark.parametrize("retry", [False, True])
def test_cancel_during_agent_outline(authenticated_client_with_user, folder, created, retry):
    client, _ = authenticated_client_with_user
    data = {
        "task_folder": "daemon-task",
        "model": MODEL,
        "provider": "agent:codex",
        "mode": "chaptered",
        "review_outline": "true",
        "chapter_model": CHAPTER_MODEL,
        "chapter_provider": "chapters",
    }
    url = STREAM_URL
    if retry:
        with patch.object(
            recipe_runner.gpt_handler, "get_service_for_user", return_value=FakeOutlineService()
        ):
            first = client.post(url, data=data)
        task_id = first.headers["X-Task-Id"]
        created.append(task_id)
        assert _events(first)[-1]["type"] == "outline_review"
        data = {"task_id": task_id}
        url += "/notes/daemon-task/outline-review/retry"

    elapsed = []

    class CancelOutlineService:
        calls: list[dict] = []

        def generate_response(self, **kwargs):
            self.calls.append(kwargs)
            tasks = task_manager.get_active_tasks(settings.LOCAL_USER_CLERK_ID)
            task = next(t for t in tasks.values() if t.short_id == "daemon-task")
            start = time.monotonic()
            client.post(f"/api/file_parser/task/{task.id}/cancel").raise_for_status()
            if kwargs["cancel_event"].wait(35):
                elapsed.append(time.monotonic() - start)
            raise AgentProviderError("cancelled", "Cancelled", provider="codex")

    service = CancelOutlineService()
    with (
        patch.object(recipe_runner.gpt_handler, "get_service_for_user", return_value=service) as gateway,
        patch.object(streaming_mod, "capture_error") as capture,
    ):
        response = client.post(url, data=data)
    task_id = response.headers["X-Task-Id"]
    created.append(task_id)
    gateway.assert_called_once()
    assert len(service.calls) == 1
    capture.assert_not_called()
    assert elapsed and elapsed[0] < 2
    assert _events(response)[-1] == {"type": "error", "message": "Task was deleted or cancelled"}
    assert task_manager.get_task(task_id).status == TaskStatus.CANCELLED
