"""Fixtures for Vibe Study tests: the cheat-sheet suite's real users, notes, knowledge points and storage.

Retellings are judged by a model; only the gateway's chat service is replaced.
"""

from __future__ import annotations

import json
import os
from collections.abc import Callable

import pytest

from app.shared.path_helper import UniversalFileHandler
from app.shared.user_paths import resolve_user_task_folder
from tests.cheatsheet.conftest import (
    Learner,
    Teacher,
    knowledge,
    learner,
    learners,
    other_learner,
    set_balance,
    teacher,
)

__all__ = ["Learner", "Teacher", "knowledge", "learner", "learners", "other_learner", "teacher"]

TASK = "task-one"
RETELLING = "The TLB keeps recent translations so the CPU skips the page table."
SUMMARY = "A TLB caches address translations."
STEPS = [{"say": "The CPU asks the TLB first.", "term": "TLB"}, {"say": "A miss walks the page table."}]
# What `referenceOf(summary, steps)` in the browser builds from SUMMARY and STEPS.
REFERENCE = "A TLB caches address translations.\n1. TLB · The CPU asks the TLB first.\n2. A miss walks the page table."
SVG = "<svg viewBox='0 0 10 10'><text>TLB hit</text></svg>"
CARD_ANSWER = "The **TLB** stores recent translations."
TURN_ANSWER = "It avoids walking the page table."


def judgement(correct: bool = True, **overrides) -> str:
    """A model reply in the judging format."""
    items = [{"status": "correct", "said": "keeps recent translations", "expected": "Caches translations"}]
    if not correct:
        items.append({"status": "missing", "expected": "A miss walks the table", "why": "Misses cost more."})
    reply = {
        "error_cause": None if correct else "misunderstanding",
        "feedback": "Check the miss path.",
        "comparison": {"title": "TLB", "items": items},
    }
    reply.update(overrides)
    return json.dumps(reply)


class FakeChat:
    """The gateway chat service: records each call and answers with `reply`."""

    def __init__(self) -> None:
        self.reply = judgement()
        self.failure: Exception | None = None
        self.during: Callable[[], None] | None = None
        self.calls: list[dict] = []
        self.opened: list[tuple] = []
        self.attributions: list = []

    def get_chat_service(self, clerk_user_id, provider_id, model, capability, *, attribution):
        self.opened.append((clerk_user_id, provider_id, model))
        self.attributions.append(attribution)
        return self

    def generate_response(self, **kwargs) -> dict:
        self.calls.append(kwargs)
        if self.during:
            self.during()
        if self.failure:
            raise self.failure
        return {"choices": [{"message": {"content": self.reply}}]}

    @property
    def prompt(self) -> str:
        return self.calls[-1]["messages"][1]["content"]


@pytest.fixture
def chat(monkeypatch, learners) -> FakeChat:
    fake = FakeChat()
    monkeypatch.setattr("app.gateway.service.get_chat_service", fake.get_chat_service)
    for user in learners:
        set_balance(user.clerk_user_id, 100)
    return fake


def put_named_note(user: Learner, task_id: str = TASK, name: str = "Memory") -> None:
    """A note whose list title is `name`."""
    path = os.path.join(resolve_user_task_folder(user.username, task_id), f"{name}.md")
    assert UniversalFileHandler.write_file(path, "# Heading\n\nThe TLB caches translations.\n", require_s3_sync=True)


def put_explanation(user: Learner, task_id: str = TASK, summary: str = SUMMARY) -> str:
    """Store a whiteboard explanation and return its `created_at`."""
    response = user.client().put(
        f"/api/vibe-study/notes/{task_id}/explanation",
        json={
            "mode": "steps",
            "summary": summary,
            "diagram": {"title": "Lookup", "alt": "CPU to TLB", "svg": SVG},
            "steps": STEPS,
            "model": "test-model",
        },
    )
    assert response.status_code == 200, response.text
    return response.json()["created_at"]


def card(card_id: str = "cardaaaa", **overrides) -> dict:
    body = {
        "id": card_id,
        "parent_id": None,
        "anchor_text": "address translation",
        "answer": CARD_ANSWER,
        "model": "test-model",
        "created_at": "2026-12-01T00:00:00Z",
        "follow_ups": [
            {
                "id": "turnaaaa",
                "question": "Why is it fast?",
                "answer": TURN_ANSWER,
                "model": "test-model",
                "created_at": "2026-12-01T00:01:00Z",
            }
        ],
    }
    body.update(overrides)
    return body


def put_tree(user: Learner, owner: str, nodes: list[dict]) -> None:
    """`owner` is `notes/<task_id>` or `points/<point_id>`."""
    response = user.client().put(f"/api/vibe-study/{owner}/tree", json={"base_version": 0, "nodes": nodes})
    assert response.status_code == 200, response.text


def retell(target: dict, **overrides) -> dict:
    body = {
        "mode": "retell",
        "target": target,
        "retelling": RETELLING,
        "language": "en",
        "provider": "builtin",
        "model": "test-model",
    }
    body.update(overrides)
    return body
