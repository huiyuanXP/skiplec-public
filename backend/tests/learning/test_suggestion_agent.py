"""Knowledge suggestion scans dispatch through the gateway to an external Agent Provider.

The fallback from `knowledge_suggestion` to `note_generation` keeps the chosen external
Profile: online runs reach the fake DaemonClient with zero HTTP model calls, offline runs
report the daemon reason while notes still save and open, and cancelling a scan reaches
the daemon run's cancel event.
"""

from __future__ import annotations

import json
import threading
from collections.abc import Iterator
from types import SimpleNamespace

import pytest
from fastapi.testclient import TestClient
from sqlmodel import Session, SQLModel

from app.auth.local_mode import ensure_local_user
from app.core.config import settings
from app.core.db import engine
from app.document_parsing.helpers import USER_NOTE_GENERATION_MODELS
from app.document_parsing.task_service import TaskStatus, TaskType, task_manager
from app.gateway import agent_provider, protocols
from app.gateway.errors import AgentProviderError
from app.learning import encyclopedia, knowledge_backend, suggestion_tasks
from app.learning.suggestion_job import run_term_extraction
from app.llm import agent_provider_registry, profile_store, url_security
from app.llm.profile_store import Profile
from app.main import app
from app.notes import note_store
from tests.conftest import store_endpoint

SOURCE = "agent:claude"
MODEL = "claude-opus-5-6"
OFFLINE = (
    "The Skiplec daemon is not running at http://host.docker.internal:17890 "
    "(ConnectError). Start it on the host with 'npm run -s skiplec -- daemon start'."
)
NOTE = "# Memory\n\n" + "Gradient descent reaches a minimum. " * 8


def _status(available: bool = True, code: str = "", reason: str = "") -> dict:
    return {"available": available, "code": code, "reason": reason}


CATALOG = [
    {
        "id": "claude",
        "label": "Claude Code",
        "extends": "claude",
        "description": "",
        "models": [{"id": MODEL, "label": "Opus 5.6", "thinking_options": []}],
        "modes": [{"id": "default", "label": "Default"}],
        "thinking_options": [],
        "status": _status(),
        "capabilities": {"images": True, "structured_output": "native", "streaming": True},
    }
]


def extraction_reply(*points: dict, abbreviations: dict[str, bool] | None = None) -> str:
    return json.dumps({"points": list(points), "abbreviations": abbreviations or {}})


def point(term: str, *, en: str | None = None, definition: str = "A standard concept.") -> dict:
    return {
        "term": term,
        "en": term if en is None else en,
        "zh": "",
        "short": "",
        "kind": "concept",
        "definition": definition,
    }


class FakeDaemon:
    def __init__(self) -> None:
        self.online = True
        self.catalog = CATALOG
        self.run_calls: list[dict] = []
        self.stream_calls: list[dict] = []
        self.cancel_aware = False
        self.run_started = threading.Event()
        self.reply = lambda kwargs: {
            "text": "ok",
            "usage": {"input_tokens": 1, "output_tokens": 1},
        }

    def __enter__(self) -> FakeDaemon:
        return self

    def __exit__(self, *_: object) -> None:
        return None

    def close(self) -> None:
        return None

    def _offline(self) -> None:
        raise AgentProviderError("provider_unavailable", OFFLINE)

    def provider_catalog(self) -> list[dict]:
        if not self.online:
            self._offline()
        return self.catalog

    def run(self, **kwargs):
        self.run_calls.append(kwargs)
        if not self.online:
            self._offline()
        if self.cancel_aware:
            self.run_started.set()
            cancel_event = kwargs.get("cancel_event")
            if cancel_event is not None and cancel_event.wait(2.0):
                raise AgentProviderError(
                    "cancelled",
                    "Agent Provider run was cancelled.",
                    provider=kwargs.get("provider"),
                )
        return self.reply(kwargs)

    def stream(self, **kwargs):
        self.stream_calls.append(kwargs)
        if not self.online:
            self._offline()
        yield {"type": "result", "text": "ok", "usage": {"input_tokens": 1, "output_tokens": 1}}


class HttpRecorder:
    def __init__(self) -> None:
        self.calls: list[str] = []

    def fail(self, name: str):
        def _record(*args, **kwargs):
            self.calls.append(name)
            raise AssertionError(f"HTTP model protocol {name} must not run for an agent source")

        return _record


class AgentEnv:
    def __init__(self, learner, daemon: FakeDaemon, http: HttpRecorder, dispatched: list[str]):
        self.learner = learner
        self.daemon = daemon
        self.http = http
        self.dispatched = dispatched
        self.client = TestClient(app)


def _clear_user_rows(clerk: str) -> None:
    with Session(engine) as session:
        for table in reversed(SQLModel.metadata.sorted_tables):
            if "clerk_user_id" not in table.c or table.name == "auth_users":
                continue
            session.execute(table.delete().where(table.c.clerk_user_id == clerk))
        session.commit()


@pytest.fixture
def agent_env(learner, monkeypatch) -> Iterator[AgentEnv]:
    monkeypatch.setattr(settings, "APP_MODE", "local")
    monkeypatch.setattr(settings, "LOCAL_USER_CLERK_ID", learner.clerk_user_id)
    monkeypatch.setattr(settings, "LOCAL_USER_USERNAME", learner.username)
    monkeypatch.setattr(settings, "LOCAL_USER_ROLE", "user")
    monkeypatch.setattr(settings, "LOCAL_USER_DISPLAY_NAME", learner.username)
    monkeypatch.setattr(settings, "LOCAL_USER_TOKEN_BALANCE", 1_000_000.0)
    monkeypatch.setattr(url_security, "settings", SimpleNamespace(is_local_mode=True))
    ensure_local_user()

    daemon = FakeDaemon()
    monkeypatch.setattr(agent_provider, "DaemonClient", lambda *a, **k: daemon)
    monkeypatch.setattr(agent_provider_registry, "DaemonClient", lambda *a, **k: daemon)
    http = HttpRecorder()
    for name in (
        "openai_chat_complete",
        "openai_responses_complete",
        "stream_openai_chat",
        "stream_openai_responses",
    ):
        monkeypatch.setattr(protocols, name, http.fail(name))

    store_endpoint(
        learner.clerk_user_id,
        "backup",
        is_active=True,
        enabled=True,
        model_ids=[USER_NOTE_GENERATION_MODELS[0]["id"]],
    )
    profile_store.insert_profile(
        learner.clerk_user_id,
        Profile(
            profile_id="claude-profile",
            name="Claude",
            provider_id="claude",
            endpoint_id="",
            model=MODEL,
        ),
    )
    profile_store.save_purpose_default(
        learner.clerk_user_id, "note_generation", "claude-profile"
    )
    dispatched: list[str] = []
    monkeypatch.setattr(
        suggestion_tasks,
        "dispatch_term_extraction",
        lambda *, task_id: dispatched.append(task_id),
    )
    monkeypatch.setattr(encyclopedia, "lookup", lambda *args, **kwargs: {})
    yield AgentEnv(learner, daemon, http, dispatched)
    _clear_user_rows(learner.clerk_user_id)


def _note_task(
    learner,
    note_id: str,
    result: dict,
    *,
    task_type: TaskType = TaskType.NOTE_GENERATION,
    status: TaskStatus | None = None,
) -> str:
    task = task_manager.create_task(
        task_type=task_type,
        model=MODEL,
        original_filename=f"Note {task_type.value} for {note_id}",
        clerk_user_id=learner.clerk_user_id,
        short_id=note_id,
        result=result,
    )
    if status is not None:
        task_manager.update_task_status(
            task.id, status, error_message=None if status is TaskStatus.COMPLETED else "Stopped"
        )
    return task.id


def _make_backup_the_note_default(learner) -> str:
    model = USER_NOTE_GENERATION_MODELS[0]["id"]
    profile_store.insert_profile(
        learner.clerk_user_id,
        Profile(
            profile_id="backup-profile",
            name="Backup",
            provider_id="pi",
            endpoint_id="backup",
            model=model,
        ),
    )
    profile_store.save_purpose_default(learner.clerk_user_id, "note_generation", "backup-profile")
    return model


def test_a_note_written_through_an_external_agent_scans_through_that_agent(agent_env: AgentEnv):
    env = agent_env
    _make_backup_the_note_default(env.learner)
    _note_task(env.learner, "memory", {"note_selection": {"model": MODEL, "provider": SOURCE}})

    saved = note_store.save_note(
        env.learner.username, "memory", NOTE, source="generate", file_name="note.md"
    )

    assert saved.version == 1
    assert len(env.dispatched) == 1
    task = task_manager.get_task(env.dispatched[0])
    assert task is not None and task.result["workflow"]["provider"] == SOURCE
    assert task.result["workflow"]["model"] == MODEL


@pytest.mark.parametrize(
    ("task_type", "result"),
    [
        (
            TaskType.NOTE_GENERATION,
            {
                "note_base_version": 1,
                "regenerate": {"model": MODEL, "provider": SOURCE, "language": "中文"},
                "note_selection": {"model": MODEL, "provider": SOURCE, "mode": "chaptered"},
            },
        ),
        (
            TaskType.NOTE_ENRICHMENT,
            {"workflow": {"task_folder": "memory", "model": MODEL, "provider": SOURCE}},
        ),
    ],
    ids=["stepwise_regenerate", "note_enrichment"],
)
def test_the_newest_writer_task_sets_the_scan_source(
    agent_env: AgentEnv, task_type: TaskType, result: dict
):
    env = agent_env
    backup_model = _make_backup_the_note_default(env.learner)
    _note_task(
        env.learner,
        "memory",
        {"note_selection": {"model": backup_model, "provider": "backup"}},
    )
    _note_task(env.learner, "memory", result, task_type=task_type)

    saved = note_store.save_note(
        env.learner.username, "memory", NOTE, source="generate", file_name="note.md"
    )

    assert saved.version == 1
    assert len(env.dispatched) == 1
    task = task_manager.get_task(env.dispatched[0])
    assert task is not None and task.result["workflow"]["provider"] == SOURCE
    assert task.result["workflow"]["model"] == MODEL


@pytest.mark.parametrize("status", [TaskStatus.FAILED, TaskStatus.CANCELLED])
def test_a_stopped_newer_writer_task_keeps_the_earlier_source(agent_env: AgentEnv, status: TaskStatus):
    env = agent_env
    backup_model = _make_backup_the_note_default(env.learner)
    _note_task(
        env.learner,
        "memory",
        {"note_selection": {"model": MODEL, "provider": SOURCE}},
        status=TaskStatus.COMPLETED,
    )
    _note_task(
        env.learner,
        "memory",
        {"note_selection": {"model": backup_model, "provider": "backup"}},
        status=status,
    )

    saved = note_store.save_note(
        env.learner.username, "memory", NOTE, source="generate", file_name="note.md"
    )

    assert saved.version == 1
    assert len(env.dispatched) == 1
    task = task_manager.get_task(env.dispatched[0])
    assert task is not None and task.result["workflow"]["provider"] == SOURCE
    assert task.result["workflow"]["model"] == MODEL


def test_a_source_only_regeneration_keeps_the_earlier_writer_source(agent_env: AgentEnv):
    env = agent_env
    _make_backup_the_note_default(env.learner)
    _note_task(
        env.learner,
        "memory",
        {"note_selection": {"model": MODEL, "provider": SOURCE}},
        status=TaskStatus.COMPLETED,
    )
    _note_task(
        env.learner,
        "memory",
        {"note_base_version": 1, "regenerate": {"model": MODEL, "provider": "backup", "language": "中文"}},
    )

    saved = note_store.save_note(
        env.learner.username, "memory", NOTE, source="generate", file_name="note.md"
    )

    assert saved.version == 1
    assert len(env.dispatched) == 1
    task = task_manager.get_task(env.dispatched[0])
    assert task is not None and task.result["workflow"]["provider"] == SOURCE
    assert task.result["workflow"]["model"] == MODEL


def test_a_saved_knowledge_suggestion_default_wins_over_the_note_source(agent_env: AgentEnv):
    env = agent_env
    backup_model = _make_backup_the_note_default(env.learner)
    profile_store.save_purpose_default(
        env.learner.clerk_user_id, "knowledge_suggestion", "backup-profile"
    )
    _note_task(env.learner, "memory", {"note_selection": {"model": MODEL, "provider": SOURCE}})

    saved = note_store.save_note(
        env.learner.username, "memory", NOTE, source="generate", file_name="note.md"
    )

    assert saved.version == 1
    assert len(env.dispatched) == 1
    task = task_manager.get_task(env.dispatched[0])
    assert task is not None and task.result["workflow"]["provider"] == "backup"
    assert task.result["workflow"]["model"] == backup_model


def test_a_note_without_generation_history_scans_with_the_note_generation_default(agent_env: AgentEnv):
    env = agent_env
    backup_model = _make_backup_the_note_default(env.learner)

    saved = note_store.save_note(
        env.learner.username, "memory", NOTE, source="generate", file_name="note.md"
    )

    assert saved.version == 1
    assert len(env.dispatched) == 1
    task = task_manager.get_task(env.dispatched[0])
    assert task is not None and task.result["workflow"]["provider"] == "backup"
    assert task.result["workflow"]["model"] == backup_model


@pytest.mark.parametrize("reviewed", [True, False])
def test_an_agent_outline_note_scans_with_the_endpoint_that_wrote_its_chapters(agent_env: AgentEnv, reviewed: bool):
    env = agent_env
    backup_model = _make_backup_the_note_default(env.learner)
    chapters = (
        {"outline_review": {"provider": SOURCE, "chapter_model": backup_model, "chapter_provider": "backup"}}
        if reviewed
        else {"chapter_selection": {"model": backup_model, "provider": "backup"}}
    )
    _note_task(env.learner, "memory", {"note_selection": {"model": MODEL, "provider": SOURCE}, **chapters})

    saved = note_store.save_note(
        env.learner.username, "memory", NOTE, source="generate", file_name="note.md"
    )

    assert saved.version == 1
    assert len(env.dispatched) == 1
    task = task_manager.get_task(env.dispatched[0])
    assert task is not None and task.result["workflow"]["provider"] == "backup"
    assert task.result["workflow"]["model"] == backup_model


def test_a_generated_note_scan_dispatches_to_the_external_agent(agent_env: AgentEnv):
    env = agent_env
    env.daemon.reply = lambda kwargs: {
        "text": extraction_reply(point("Gradient descent", definition="Minimizes a loss.")),
        "usage": {"input_tokens": 10, "output_tokens": 5, "total_tokens": 15},
    }

    saved = note_store.save_note(
        env.learner.username, "memory", NOTE, source="generate", file_name="note.md"
    )

    assert saved.version == 1
    assert len(env.dispatched) == 1
    task_id = env.dispatched[0]
    task = task_manager.get_task(task_id)
    assert task is not None and task.result["workflow"]["provider"] == SOURCE
    assert task.result["workflow"]["model"] == MODEL
    assert env.daemon.run_calls == [] and env.http.calls == []

    run_term_extraction(task_id)

    assert env.http.calls == []
    assert env.daemon.run_calls
    assert env.daemon.run_calls[0]["provider"] == "claude"
    assert env.daemon.run_calls[0]["model"] == MODEL
    finished = task_manager.get_task(task_id)
    assert finished is not None and finished.status is TaskStatus.COMPLETED
    assert len(knowledge_backend.get_suggestion_store().list_suggestions(env.learner.clerk_user_id)) == 1


def test_offline_external_agent_reports_the_reason_and_keeps_notes_working(agent_env: AgentEnv):
    env = agent_env
    env.daemon.online = False

    saved = note_store.save_note(
        env.learner.username, "generated", NOTE, source="generate", file_name="note.md"
    )

    assert saved.version == 1
    assert note_store._read_note_content(env.learner.username, "generated", "note.md") == NOTE
    assert knowledge_backend.get_suggestion_store().scan(env.learner.clerk_user_id, "generated") is not None
    assert env.dispatched == []
    assert env.daemon.run_calls == [] and env.http.calls == []

    opened = env.client.get("/api/html_notes/task/generated/content")
    assert opened.status_code == 200, opened.text
    assert opened.json()["content"] == NOTE

    response = env.client.post(
        "/api/knowledge/notes/generated/suggestions", json={"changed": False}
    )
    assert response.status_code == 503, response.text
    body = response.json()
    assert body["error"]["code"] == "provider_unavailable"
    assert body["error"]["message"] == OFFLINE
    assert body["detail"] == OFFLINE
    assert env.daemon.run_calls == [] and env.http.calls == []


def test_cancelling_a_scan_stops_the_external_agent_run(agent_env: AgentEnv, monkeypatch):
    env = agent_env
    monkeypatch.setattr(agent_provider, "_TASK_POLL_INTERVAL_SECONDS", 0.01)
    env.daemon.cancel_aware = True
    env.learner.put_note("memory", NOTE)
    status = suggestion_tasks.request_scan(env.learner.current_user, "memory", changed=True)
    assert status.state == "running" and status.job_id
    task_id = status.job_id

    worker = threading.Thread(target=run_term_extraction, args=(task_id,), daemon=True)
    worker.start()
    assert env.daemon.run_started.wait(5.0)
    task_manager.update_task_status(task_id, TaskStatus.CANCELLED)
    worker.join(timeout=5.0)

    assert not worker.is_alive()
    assert env.daemon.run_calls
    assert env.daemon.run_calls[0]["cancel_event"].is_set()
    task = task_manager.get_task(task_id)
    assert task is not None and task.status is TaskStatus.CANCELLED
    assert env.http.calls == []
