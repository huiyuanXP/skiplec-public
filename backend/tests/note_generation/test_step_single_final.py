"""Single-mode stepwise regeneration saves the Agent's final answer as the note body."""

import json
from unittest.mock import MagicMock, patch

import pytest
from fastapi import HTTPException

from app.document_parsing import note_routes
from app.document_parsing import streaming as streaming_mod
from app.gateway.capabilities import Capability
from app.gateway.service import GatewayChatService
from app.note_generation import poml_note_generator
from app.shared import path_helper
from tests.notes.test_stepwise_regenerate_api import CATALOG_URL, _plan, _post, _save_note_to, created  # noqa: F401

pytestmark = pytest.mark.usefixtures("configured_platform_provider")


@pytest.fixture(autouse=True)
def local_storage(monkeypatch):
    monkeypatch.setattr(path_helper, "use_object_storage", lambda: False)


@pytest.fixture
def single_api(test_data_dir, authenticated_client_with_user):
    folder = test_data_dir / "task" / "test-task"
    (folder / "slides_img").mkdir(parents=True)
    (folder / "slides_img" / "all_pages.json").write_text(
        json.dumps({"aaaa0000_001": {"detailed_markdown": "# Intro\n\ncontent"}}), encoding="utf-8"
    )
    (folder / "note.md").write_text("# Previous note\n\nold content", encoding="utf-8")
    client, username = authenticated_client_with_user

    def resolve(user: str, task_folder: str) -> str:
        if user == username and task_folder == "test-task":
            return str(folder)
        raise HTTPException(status_code=404, detail="Task folder not found")

    with patch.object(note_routes, "resolve_task_folder_or_raise", side_effect=resolve):
        yield client, username, folder


def test_single_note_reports_external_agent_usage_as_step_tokens(single_api):  # noqa: F811
    client, _username, folder = single_api
    plan = _plan(client.get(CATALOG_URL).json(), {"note"})
    prepared = MagicMock()
    prepared.capability = Capability.CHAT
    prepared.stream.return_value = iter(
        [
            {"type": "text", "text": "I will inspect the slides first."},
            {"type": "final", "text": "# Final answer\n\nbody"},
            {"type": "usage", "usage": {"input_tokens": 70, "output_tokens": 20, "cache_read_input_tokens": 10}},
            {"type": "done", "call_id": "call_agent", "amount": 0.0},
        ]
    )
    service = GatewayChatService(prepared)

    with (
        patch.object(poml_note_generator, "get_chat_service", return_value=service),
        patch.object(streaming_mod.note_store, "save_note", side_effect=_save_note_to(folder)),
    ):
        response = _post(client, plan)

    assert response.status_code == 200, response.text
    events = [json.loads(line[6:]) for line in response.text.splitlines() if line.startswith("data: ")]
    step_done = next(event for event in events if event["type"] == "step_done" and event["step_id"] == "note")
    assert step_done["tokens"] == 100
    assert (folder / "note.md").read_text(encoding="utf-8") == "# Final answer\n\nbody"
