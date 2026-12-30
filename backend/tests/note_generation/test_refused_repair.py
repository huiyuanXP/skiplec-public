"""Paid chapters survive a render repair that fails: refused for a negative balance, or during a database outage."""

from unittest.mock import patch

import pytest
from botocore.exceptions import EndpointConnectionError
from sqlalchemy.exc import OperationalError

from app.billing.token_service import TokenService
from app.core.config import settings
from app.gateway.billing import balance_refusal
from app.kernel import recipe_runner
from app.note_generation.chaptered import pipeline as pipeline_mod
from app.note_generation.chaptered.models import Usage
from app.note_generation.chaptered.regenerate import load_outline, regenerate_chapter
from app.persistence.data_api import DataApiUnavailableError
from app.shared.agents_bridge import AgentBridgeError
from app.shared.path_helper import UniversalFileHandler
from tests.note_generation.test_chaptered_writer import StreamingFakeAgent, _outline, _outline_reply
from tests.note_generation.test_storage_faults import _chaptered_note, folder  # noqa: F401

# The unknown slide citation fails the render check, so the repair agent is called.
REWRITE = "## Graphs\n\nPAID-REWRITE *slides-[missing]."


def _single_chapter(task_folder: str) -> str:
    outline = load_outline(task_folder)
    with patch.object(recipe_runner.RecipeRun, "agent_env", return_value={}):
        return regenerate_chapter(
            task_folder, outline, outline.chapters[1], "m", clerk_user_id="clerk_test", retry_wait=0
        ).markdown


def _full_note(task_folder: str) -> str:
    with (
        patch.object(recipe_runner.RecipeRun, "agent_env", return_value={}),
        patch.object(recipe_runner, "complete", lambda *_a, **_k: (_outline_reply(_outline()), Usage())),
    ):
        markdown, _manifest = pipeline_mod.generate_chaptered_note(
            task_folder, "m", clerk_user_id="clerk_test", reuse=False, retry_wait=0, concurrency=1
        )
    return markdown


def _install_agents(monkeypatch, writer: StreamingFakeAgent, repair):
    def recipe_stream(payload, on_event=None, **kwargs):
        if "edit_block" in payload.get("tools", []):
            return repair(payload, **kwargs)
        return writer.stream(payload, on_event, **kwargs)

    monkeypatch.setattr(recipe_runner, "run_agent_stream", recipe_stream)


def test_a_paid_rewrite_is_saved_when_its_repair_is_refused(folder, monkeypatch):  # noqa: F811
    task_folder = _chaptered_note(folder)
    writer = StreamingFakeAgent({"Intro": ["## Intro\n\nintro"], "Graphs": [REWRITE]})
    repairs: list[dict] = []

    def refused(payload, **_kwargs):
        repairs.append(payload)
        raise AgentBridgeError("402 Insufficient token balance for this request")

    monkeypatch.setattr(settings, "APP_MODE", "clerk")
    # The rewrite itself takes the balance below zero.
    monkeypatch.setattr(TokenService, "get_account_balance", lambda *_a: -1.0 if writer.calls else 1.0)
    _install_agents(monkeypatch, writer, refused)

    markdown = _full_note(task_folder)

    assert "PAID-REWRITE" in markdown and "missing" not in markdown  # the deterministic fallback
    saved = UniversalFileHandler.read_current_file(f"{task_folder}/note_parts/ch_02.md")
    assert "PAID-REWRITE" in saved
    assert len(repairs) == 1


def test_a_paid_rewrite_is_saved_when_the_balance_is_unreadable_after_a_failed_repair(
    folder,  # noqa: F811
    monkeypatch,
):
    task_folder = _chaptered_note(folder)
    writer = StreamingFakeAgent({"Intro": ["## Intro\n\nintro"], "Graphs": [REWRITE]})
    database_away = []

    def failing_repair(_payload, **_kwargs):
        database_away.append(True)
        raise AgentBridgeError("500 server closed the connection unexpectedly")

    def balance(*_args):
        if database_away:
            raise OperationalError("SELECT 1", {}, Exception("server closed the connection unexpectedly"))
        return 1.0

    monkeypatch.setattr(settings, "APP_MODE", "clerk")
    monkeypatch.setattr(TokenService, "get_account_balance", balance)
    _install_agents(monkeypatch, writer, failing_repair)

    assert "PAID-REWRITE" in _single_chapter(task_folder)
    assert "PAID-REWRITE" in UniversalFileHandler.read_current_file(f"{task_folder}/note_parts/ch_02.md")


@pytest.mark.parametrize(
    "failure",
    [
        OperationalError("SELECT 1", {}, Exception("server closed the connection unexpectedly")),
        DataApiUnavailableError("database unavailable"),
        EndpointConnectionError(endpoint_url="https://rds-data.example"),
    ],
)
def test_balance_refusal_treats_an_unreadable_balance_as_no_refusal(monkeypatch, failure):
    def unreadable(*_args):
        raise failure

    monkeypatch.setattr(settings, "APP_MODE", "clerk")
    monkeypatch.setattr(TokenService, "get_account_balance", unreadable)

    assert balance_refusal("clerk_test") is None


def test_balance_refusal_lets_programming_errors_through(monkeypatch):
    def broken(*_args):
        raise TypeError("unexpected balance type")

    monkeypatch.setattr(settings, "APP_MODE", "clerk")
    monkeypatch.setattr(TokenService, "get_account_balance", broken)

    with pytest.raises(TypeError):
        balance_refusal("clerk_test")
