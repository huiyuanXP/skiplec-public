"""Fixtures for Vibe Study tests: the cheat-sheet suite's real users, notes, knowledge points and storage.

Retellings are judged directly through the storage functions, with the model reply supplied here.
"""

from __future__ import annotations

import json
import os

import pytest

from app.learning.service import KnowledgeService
from app.shared.path_helper import UniversalFileHandler
from app.shared.user_paths import resolve_user_task_folder
from app.vibe_study.artifacts import VibeArtifacts
from app.vibe_study.explanations import store_explanation
from app.vibe_study.retell import RetellDraft, Subject, draft_retell, resolve_subject, store_retell
from app.vibe_study.schemas import (
    ExplanationBody,
    RetellInput,
    RetellResult,
    StoredTree,
)
from tests.cheatsheet.conftest import (
    Learner,
    Teacher,
    knowledge,
    learner,
    learners,
    other_learner,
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


@pytest.fixture
def service(knowledge) -> KnowledgeService:
    return KnowledgeService(knowledge)


def put_named_note(user: Learner, task_id: str = TASK, name: str = "Memory") -> None:
    """A note whose list title is `name`."""
    path = os.path.join(resolve_user_task_folder(user.username, task_id), f"{name}.md")
    assert UniversalFileHandler.write_file(path, "# Heading\n\nThe TLB caches translations.\n", require_s3_sync=True)


def save_explanation(user: Learner, task_id: str = TASK, summary: str = SUMMARY, **overrides) -> dict:
    """Store a whiteboard explanation and return the stored document, with its `created_at`."""
    fields = {
        "mode": "steps",
        "summary": summary,
        "diagram": {"title": "Lookup", "alt": "CPU to TLB", "svg": SVG},
        "steps": STEPS,
        "model": "test-model",
    }
    fields.update(overrides)
    store_explanation(user.username, user.clerk_user_id, task_id, ExplanationBody(**fields))
    stored = VibeArtifacts(user.username).read_explanation(task_id)
    assert stored is not None
    return stored


def put_explanation(user: Learner, task_id: str = TASK, summary: str = SUMMARY, **overrides) -> str:
    """Store a whiteboard explanation and return its `created_at`."""
    return save_explanation(user, task_id, summary, **overrides)["created_at"]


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


def put_tree(user: Learner, owner: str, nodes: list[dict]) -> int:
    """Write `owner`'s study tree straight to storage; `owner` is `notes/<task_id>` or `points/<point_id>`."""
    folder, key = owner.split("/", 1)
    scope = "note" if folder == "notes" else "point"
    artifacts = VibeArtifacts(user.username)
    stored = artifacts.read_tree(key, scope=scope)
    version = (stored["version"] if stored else 0) + 1
    tree = StoredTree(note_scoped=scope == "note", version=version, nodes=nodes)
    artifacts.write_tree(
        key, {"version": tree.version, "nodes": [node.model_dump() for node in tree.nodes]}, scope=scope
    )
    return tree.version


def retell_input(target: dict, /, **overrides) -> RetellInput:
    """A retell input with the standard retelling and language; overrides change its fields."""
    fields = {"kind": "retell", "mode": "retell", "target": target, "retelling": RETELLING, "language": "en"}
    fields.update(overrides)
    return RetellInput(**fields)


def retell_subject(user: Learner, service: KnowledgeService, target: dict, *, task_id: str = TASK) -> Subject | None:
    """The stored content a retell target names, or None when it was replaced or removed."""
    request = retell_input(target)
    return resolve_subject(user.current_user, VibeArtifacts(user.username), service, task_id, request.target)


def draft_for(
    user: Learner,
    service: KnowledgeService,
    target: dict,
    *,
    reply: str | None = None,
    entry_id: str = "entryaaa1",
    mode: str = "retell",
    language: str = "en",
    retelling: str = RETELLING,
    task_id: str = TASK,
) -> RetellDraft | None:
    """The judged draft of a retell target, or None when the target was replaced or removed."""
    request = retell_input(target, mode=mode, language=language, retelling=retelling)
    subject = resolve_subject(
        user.current_user, VibeArtifacts(user.username), service, task_id, request.target
    )
    if subject is None:
        return None
    stem = subject.stem(request.mode, request.language)
    return draft_retell(subject, stem, request, reply if reply is not None else judgement(), entry_id=entry_id)


def retell_now(
    user: Learner,
    service: KnowledgeService,
    target: dict,
    *,
    reply: str | None = None,
    entry_id: str = "entryaaa1",
    mode: str = "retell",
    language: str = "en",
    retelling: str = RETELLING,
    task_id: str = TASK,
) -> RetellResult:
    """Judge `target` with `reply` and store the retelling and its knowledge evidence."""
    draft = draft_for(
        user,
        service,
        target,
        reply=reply,
        entry_id=entry_id,
        mode=mode,
        language=language,
        retelling=retelling,
        task_id=task_id,
    )
    assert draft is not None, "The retell target was replaced or removed"
    return store_retell(user.current_user, VibeArtifacts(user.username), service, task_id, draft)
