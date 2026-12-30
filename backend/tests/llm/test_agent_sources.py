"""AI features dispatch an external Agent through the gateway to the daemon.

One feature per call shape (one-shot run, stream, background job with images) runs
against a scripted DaemonClient, plus the unreachable daemon. HTTP model protocols
record every call and fail the test when one runs for an agent source.
"""

from __future__ import annotations

import json
import os
import shutil
import uuid
from pathlib import Path
from types import SimpleNamespace

import pytest
from fastapi.testclient import TestClient
from sqlmodel import Session, SQLModel

from app.auth.local_mode import ensure_local_user
from app.core.config import settings
from app.core.db import engine
from app.gateway import agent_provider, protocols
from app.learning.progress_merge import note_digest
from app.llm import agent_provider_registry, profile_store, url_security
from app.llm.profile_store import Profile
from app.main import app
from app.shared.path_helper import UniversalFileHandler
from app.shared.s3_service import S3Service
from app.shared.user_paths import get_user_base_dir, resolve_user_task_folder
from tests.conftest import store_endpoint
from tests.pdf_factory import make_pdf

SOURCE = "agent:claude"
MODEL = "claude-opus-5-6"


CHAPTER_MODEL = "claude-opus-5-5"


OFFLINE = (
    "The Skiplec daemon is not running at http://host.docker.internal:17890 "
    "(ConnectError). Start it on the host with 'npm run -s skiplec -- daemon start'."
)
CLERK = "clerk_agent_sources_test"
USERNAME = "agent_sources_test"


def _status(available: bool = True, code: str = "", reason: str = "") -> dict:
    return {"available": available, "code": code, "reason": reason}


def _caps(images: bool = True) -> dict:
    return {"images": images, "structured_output": "native", "streaming": True}


CATALOG = [
    {
        "id": "claude",
        "label": "Claude Code",
        "extends": "claude",
        "description": "",
        "models": [
            {"id": MODEL, "label": "Opus 5.6", "thinking_options": []},
        ],
        "modes": [{"id": "default", "label": "Default"}],
        "thinking_options": [],
        "status": _status(),
        "capabilities": _caps(),
    }
]


class FakeDaemon:
    """The daemon protocol: provider catalog, one-shot runs and streams."""

    def __init__(self) -> None:
        self.online = True
        self.catalog = CATALOG
        self.run_calls: list[dict] = []
        self.stream_calls: list[dict] = []
        self.reply = lambda kwargs: {"text": "ok", "usage": {"input_tokens": 1, "output_tokens": 1}}
        self.stream_reply = lambda kwargs: [
            {"type": "text", "text": "# Note"},
            {"type": "result", "text": "# Note", "usage": {"input_tokens": 1, "output_tokens": 1}},
        ]

    def __enter__(self) -> FakeDaemon:
        return self

    def __exit__(self, *_: object) -> None:
        return None

    def close(self) -> None:
        return None

    def _offline(self) -> None:
        from app.llm.daemon_client import AgentProviderError

        raise AgentProviderError("provider_unavailable", OFFLINE)

    def provider_catalog(self) -> list[dict]:
        if not self.online:
            self._offline()
        return self.catalog

    def run(self, **kwargs):
        self.run_calls.append(kwargs)
        if not self.online:
            self._offline()
        return self.reply(kwargs)

    def stream(self, **kwargs):
        self.stream_calls.append(kwargs)
        if not self.online:
            self._offline()
        yield from self.stream_reply(kwargs)


class HttpRecorder:
    def __init__(self) -> None:
        self.calls: list[str] = []

    def fail(self, name: str):
        def _record(*args, **kwargs):
            self.calls.append(name)
            raise AssertionError(f"HTTP model protocol {name} must not run for an agent source")

        return _record


def _clear_user_rows(clerk: str) -> None:
    with Session(engine) as session:
        for table in reversed(SQLModel.metadata.sorted_tables):
            if "clerk_user_id" not in table.c or table.name == "auth_users":
                continue
            session.execute(table.delete().where(table.c.clerk_user_id == clerk))
        session.commit()


def _clear_namespace(username: str) -> None:
    service = S3Service()
    for obj in service.list_files(prefix=f"users/{username}/"):
        service.delete_file(obj["name"])
    shutil.rmtree(get_user_base_dir(username), ignore_errors=True)


class Env:
    def __init__(self, client: TestClient, daemon: FakeDaemon, http: HttpRecorder, monkeypatch, workspaces: list[str]):
        self.client = client
        self.daemon = daemon
        self.http = http
        self.monkeypatch = monkeypatch
        self.workspaces = workspaces

    @property
    def clerk(self) -> str:
        return settings.LOCAL_USER_CLERK_ID

    @property
    def username(self) -> str:
        return settings.LOCAL_USER_USERNAME

    def folder(self, task_id: str) -> Path:
        path = Path(resolve_user_task_folder(self.username, task_id))
        path.mkdir(parents=True, exist_ok=True)
        self.workspaces.append(str(path))
        return path


@pytest.fixture(autouse=True)
def env(monkeypatch):
    monkeypatch.setattr(settings, "APP_MODE", "local")
    monkeypatch.setattr(settings, "LOCAL_USER_CLERK_ID", CLERK)
    monkeypatch.setattr(settings, "LOCAL_USER_USERNAME", USERNAME)
    monkeypatch.setattr(settings, "LOCAL_USER_ROLE", "admin")
    monkeypatch.setattr(settings, "LOCAL_USER_DISPLAY_NAME", "Agent Sources Test")
    monkeypatch.setattr(settings, "LOCAL_USER_TOKEN_BALANCE", 1_000_000_000.0)
    monkeypatch.setattr(url_security, "settings", SimpleNamespace(is_local_mode=True))

    _clear_user_rows(CLERK)
    _clear_namespace(USERNAME)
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

    workspaces: list[str] = []
    yield Env(TestClient(app), daemon, http, monkeypatch, workspaces)

    _clear_user_rows(CLERK)
    _clear_namespace(USERNAME)
    from app.kernel.artifacts import get_artifact_store

    if workspaces:
        get_artifact_store().delete_workspaces(workspaces)


def _offline(env: Env, response) -> None:
    assert response.status_code == 503, response.text
    assert response.json()["detail"] == OFFLINE
    assert env.daemon.run_calls == [] and env.daemon.stream_calls == []
    assert env.http.calls == []


def _assert_dispatch(env: Env) -> None:
    assert env.http.calls == []
    assert env.daemon.run_calls or env.daemon.stream_calls


def test_chat_rejects_an_external_agent_with_the_reason(env: Env):
    response = env.client.post(
        f"/api/conversations/{uuid.uuid4()}/turns",
        json={
            "turn_id": uuid.uuid4().hex,
            "model": MODEL,
            "provider": SOURCE,
            "user_message": {"id": uuid.uuid4().hex, "content": "hi"},
        },
    )
    assert response.status_code == 422, response.text
    assert "tool loop" in response.json()["detail"]
    assert "Pi" in response.json()["detail"]
    assert env.http.calls == []


def test_chaptered_note_rejects_an_external_agent_with_the_reason(env: Env):
    folder = env.folder("chaptered-task")
    (folder / "slides_img").mkdir(parents=True, exist_ok=True)
    (folder / "slides_img" / "all_pages.json").write_text(
        json.dumps({"a_001": {"detailed_markdown": "# Lesson"}}), encoding="utf-8"
    )
    response = env.client.post(
        "/api/file_parser/generate-note",
        data={"task_folder": folder.name, "model": MODEL, "provider": SOURCE, "mode": "chaptered"},
    )
    assert response.status_code == 422, response.text
    assert "tool loop" in response.json()["detail"]
    assert "Pi" in response.json()["detail"]
    assert env.http.calls == []


def _external_profile(env: Env, profile_id: str = "claude-profile") -> Profile:
    profile = Profile(
        profile_id=profile_id,
        name="Claude",
        provider_id="claude",
        endpoint_id="",
        model=MODEL,
    )
    profile_store.insert_profile(env.clerk, profile)
    return profile


def test_external_profile_saves_as_a_purpose_default_and_runs_the_quiz(env: Env):
    _external_profile(env)
    saved = env.client.put("/api/settings/model-defaults/note_generation", json={"profile_id": "claude-profile"})
    assert saved.status_code == 200, saved.text
    assert saved.json()["defaults"]["note_generation"]["endpoint_id"] == SOURCE
    assert saved.json()["defaults"]["note_generation"]["model"] == MODEL

    task_id = "quiz-external"
    folder = env.folder(task_id)
    note = """# Virtual memory

## Paging
The TLB caches recent address translations.
A miss walks the page table, which costs 100 ns.
Each process has its own page table.

## Replacement
LRU evicts the least recently used page.
"""
    note_path = os.path.join(str(folder), "note.md")
    assert UniversalFileHandler.write_file(note_path, note, require_s3_sync=True)
    request = {"replaces": None, "note_digest": note_digest(note), "chapter_count": 2}

    quiz = {
        "example": {
            "stem": "Translate an address.",
            "steps": [{"step": "Look up the TLB.", "reason": "It caches translations."}],
            "answer": "Virtual to physical",
        },
        "questions": [
            {
                "stage": "completion",
                "type": "choice",
                "stem": "The TLB caches ____.",
                "options": [{"label": "A", "text": "Translations"}, {"label": "B", "text": "Files"}],
                "answer": "A",
                "point": 0,
                "explanation": "The TLB caches translations.",
                "source_sentence": "The TLB caches recent address translations.",
            },
        ],
    }
    env.daemon.reply = lambda kwargs: {"text": json.dumps(quiz), "usage": {"input_tokens": 1, "output_tokens": 1}}
    response = env.client.post(f"/api/quiz/notes/{task_id}/chapters/0/sets", json=request)
    assert response.status_code == 201, response.text
    _assert_dispatch(env)
    assert env.daemon.run_calls[0]["provider"] == "claude"

    env.daemon.online = False
    error = env.client.post(f"/api/quiz/notes/{task_id}/chapters/1/sets", json=request)
    assert error.status_code == 503, error.text
    assert OFFLINE in error.text
    assert env.http.calls == []
    assert profile_store.list_purpose_defaults(env.clerk)["note_generation"] == "claude-profile"


def _slides_folder(env: Env, task_id: str) -> Path:
    folder = env.folder(task_id)
    UniversalFileHandler.write_checkpoint(str(folder / "pdf_manifest.json"), "{}")
    (folder / "slides.pdf").write_bytes(make_pdf(["Lesson"]))
    return folder


def _render_slides(env: Env, task_id: str) -> None:
    from app.document_parsing import source_jobs

    rendered = env.client.post(
        "/api/operations/job.start",
        json={"operation": "slides.render_pages", "input": {"task_id": task_id}},
    )
    assert rendered.status_code == 200, rendered.text
    source_jobs.run_source_step(rendered.json()["job_id"])


def test_slide_parsing_dispatches_to_the_external_agent(env: Env):
    from app.document_parsing import source_jobs

    env.monkeypatch.setattr(source_jobs, "dispatch_source_step", lambda task_id: None)
    env.monkeypatch.setattr(settings, "PICTURE_AGENT_MAX_CONCURRENCY", 1)
    env.monkeypatch.setattr(settings, "PICTURE_AGENT_MAX_RETRIES", 0)
    task_id = "slides-note"
    _slides_folder(env, task_id)
    _render_slides(env, task_id)
    env.daemon.reply = lambda kwargs: {"text": "Slide description", "usage": {"input_tokens": 1, "output_tokens": 1}}
    started = env.client.post(
        "/api/operations/job.start",
        json={"operation": "slides.describe_pages", "input": {"task_id": task_id, "model": MODEL, "provider": SOURCE}},
    )
    assert started.status_code == 200, started.text
    source_jobs.run_source_step(started.json()["job_id"])
    task = env.client.post(
        "/api/operations/job.get", json={"job_id": started.json()["job_id"]}
    )
    assert task.status_code == 200, task.text
    assert task.json()["status"] == "completed", task.json()
    _assert_dispatch(env)
    assert env.daemon.run_calls[0]["provider"] == "claude"
    assert env.daemon.run_calls[0]["images"]


def test_note_quality_offline_reports_the_next_step(env: Env):
    env.daemon.online = False
    response = env.client.post(
        "/api/operations/artifact.score",
        json={
            "workspace": f"users/{env.username}/tasks/quality-offline",
            "kind": "note.final",
            "key": "note",
            "content": "# Topic",
            "model": MODEL,
            "provider": SOURCE,
        },
    )
    _offline(env, response)


def test_cheatsheet_offline_reports_the_next_step(env: Env):
    task_id = "sheet-offline"
    folder = env.folder(task_id)
    assert UniversalFileHandler.write_file(
        os.path.join(str(folder), "note.md"),
        "# Memory\n\nThe TLB caches address translations.\n",
        require_s3_sync=True,
    )
    env.daemon.online = False
    response = env.client.post(
        "/api/cheatsheets",
        json={"scope": {"type": "note", "id": task_id}, "model": MODEL, "provider": SOURCE},
    )
    _offline(env, response)


def _note_folder(env: Env, task_id: str) -> Path:
    folder = env.folder(task_id)
    slides = folder / "slides_img"
    slides.mkdir(parents=True, exist_ok=True)
    texts = {f"aaaa0000_{i:03d}": f"# T{i}\n\npage {i}" for i in range(1, 5)}
    (slides / "all_pages.json").write_text(
        json.dumps({key: {"detailed_markdown": value} for key, value in texts.items()}),
        encoding="utf-8",
    )
    return folder


def _events(response) -> list[dict]:
    return [json.loads(line[6:]) for line in response.text.splitlines() if line.startswith("data: ")]


def test_single_note_stream_dispatches_to_the_external_agent(env: Env):
    folder = _note_folder(env, "single-note")
    response = env.client.post(
        "/api/file_parser/generate-note-stream",
        data={"task_folder": folder.name, "model": MODEL, "provider": SOURCE, "mode": "single"},
    )
    assert response.status_code == 200, response.text
    kinds = [event["type"] for event in _events(response)]
    assert "done" in kinds and "error" not in kinds
    _assert_dispatch(env)
    assert env.daemon.stream_calls[0]["provider"] == "claude"
    assert env.daemon.stream_calls[0]["model"] == MODEL


def test_single_note_stream_offline_reports_the_next_step(env: Env):
    folder = _note_folder(env, "single-offline")
    env.daemon.online = False
    response = env.client.post(
        "/api/file_parser/generate-note-stream",
        data={"task_folder": folder.name, "model": MODEL, "provider": SOURCE, "mode": "single"},
    )
    _offline(env, response)


def test_chaptered_outline_offline_reports_the_next_step(env: Env):
    folder = _note_folder(env, "outline-offline")
    store_endpoint(env.clerk, "chapter-endpoint", model_ids=[CHAPTER_MODEL], is_active=True)
    env.daemon.online = False
    response = env.client.post(
        "/api/file_parser/generate-note-stream",
        data={
            "task_folder": folder.name,
            "model": MODEL,
            "provider": SOURCE,
            "mode": "chaptered",
            "review_outline": "true",
            "chapter_model": CHAPTER_MODEL,
            "chapter_provider": "chapter-endpoint",
        },
    )
    _offline(env, response)
