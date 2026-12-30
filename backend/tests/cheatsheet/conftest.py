"""Fixtures for cheat-sheet tests: real Postgres and object storage, a faked model call.

Users, notes, courses and knowledge points are real rows and objects in the isolated test
services; only the model call is replaced.
"""

from __future__ import annotations

import os
import shutil
import uuid
from collections.abc import Iterator
from dataclasses import dataclass, field
from typing import Any

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import text
from sqlmodel import Session

from app.auth.dependencies import CurrentUser
from app.auth.service import create_access_token
from app.cheatsheet.service import ModelReply
from app.core.config import settings
from app.core.db import engine
from app.core.db_models import AuthUser
from app.gateway.billing import CallAttribution
from app.learning.grading import grade_closed
from app.learning.models import QuestionType
from app.learning.service import AnswerInput, KnowledgeService
from app.learning.sqlalchemy_store import SqlAlchemyKnowledgeStore
from app.llm.gpt_handler import gpt_handler
from app.main import app
from app.notes.course_store import SqlCourseStore
from app.notes.placement import place_note
from app.notes.search_index import delete_user as delete_search_projection
from app.shared.path_helper import UniversalFileHandler
from app.shared.s3_service import S3Service
from app.shared.user_paths import get_user_base_dir, resolve_user_task_folder
from tests.conftest import create_user, delete_user


@dataclass
class Learner:
    username: str
    clerk_user_id: str

    @property
    def current_user(self) -> CurrentUser:
        return CurrentUser(clerk_user_id=self.clerk_user_id, username=self.username, role="user")

    def client(self) -> TestClient:
        client = TestClient(app)
        token = create_access_token(clerk_user_id=self.clerk_user_id, username=self.username)
        client.cookies.set(settings.AUTH_COOKIE_NAME, token)
        return client

    def put_note(self, task_id: str, markdown: str) -> None:
        path = os.path.join(resolve_user_task_folder(self.username, task_id), "note.md")
        assert UniversalFileHandler.write_file(path, markdown, require_s3_sync=True)

    def course_with_notes(self, name: str, *task_ids: str) -> str:
        course = SqlCourseStore().create_course(self.clerk_user_id, name)
        for task_id in task_ids:
            place_note(self.current_user, task_id, action="course", course_id=course.id)
        return course.id


def _remove_namespace(username: str) -> None:
    service = S3Service()
    for obj in service.list_files(prefix=f"users/{username}/"):
        service.delete_file(obj["name"])
    shutil.rmtree(get_user_base_dir(username), ignore_errors=True)


@pytest.fixture
def learners() -> Iterator[tuple[Learner, Learner]]:
    made = []
    for _ in range(2):
        username = f"sheet_{uuid.uuid4().hex[:10]}"
        made.append(Learner(username, create_user(username)))
    yield made[0], made[1]
    owners = {"a": made[0].clerk_user_id, "b": made[1].clerk_user_id}
    with engine.begin() as connection:
        for table in (
            "llm_provider_configs",
            "quiz_questions",
            "quiz_sets",
            "knowledge_reviews",
            "knowledge_answers",
            "knowledge_points",
            "note_trash",
        ):
            connection.execute(text(f"DELETE FROM {table} WHERE clerk_user_id IN (:a, :b)"), owners)
        connection.execute(text("DELETE FROM task_jobs WHERE clerk_user_id IN (:a, :b)"), owners)
        connection.execute(text("DELETE FROM courses WHERE clerk_user_id IN (:a, :b)"), owners)
        connection.execute(text("DELETE FROM token_transactions WHERE clerk_user_id IN (:a, :b)"), owners)
    for learner in made:
        delete_search_projection(learner.username)
        _remove_namespace(learner.username)
        delete_user(learner.username)


@pytest.fixture
def learner(learners) -> Learner:
    return learners[0]


@pytest.fixture
def other_learner(learners) -> Learner:
    return learners[1]


@pytest.fixture
def knowledge() -> SqlAlchemyKnowledgeStore:
    return SqlAlchemyKnowledgeStore(lambda: Session(engine))


class Teacher:
    """Adds knowledge points and answers for a learner through the real knowledge service."""

    def __init__(self, store: SqlAlchemyKnowledgeStore, clerk_user_id: str) -> None:
        self._service = KnowledgeService(store)
        self._clerk_user_id = clerk_user_id

    def point(self, term: str, **kwargs: Any) -> str:
        view, _ = self._service.create_point(self._clerk_user_id, term=term, **kwargs)
        return view.point.id

    def answer(self, point_id: str, **overrides: Any) -> None:
        fields: dict[str, Any] = {
            "question_type": QuestionType.CHOICE,
            "stem": "Which structure caches translations?",
            "expected_answer": "B",
            "user_answer": "B",
        }
        fields.update(overrides)
        fields["verdict"] = grade_closed(fields["question_type"], fields["user_answer"], fields["expected_answer"])
        self._service.record_answer(self._clerk_user_id, point_id, AnswerInput(**fields))


@pytest.fixture
def teacher(knowledge, learner) -> Teacher:
    return Teacher(knowledge, learner.clerk_user_id)


@dataclass
class FakeModel:
    """Stands in for the model call; records what it was asked."""

    text: str = "# Memory sheet\n\n## TLB\nCaches translations."
    total_tokens: int = 1200
    failure: Exception | None = None
    calls: list[dict[str, Any]] = field(default_factory=list)

    def __call__(
        self,
        clerk_user_id: str,
        provider: str,
        model: str,
        messages: list[dict[str, str]],
        attribution: CallAttribution,
    ) -> ModelReply:
        self.calls.append(
            {
                "clerk_user_id": clerk_user_id,
                "provider": provider,
                "model": model,
                "messages": messages,
                "attribution": attribution,
            }
        )
        if self.failure:
            raise self.failure
        return ModelReply(self.text, self.total_tokens)

    @property
    def prompt(self) -> str:
        return self.calls[-1]["messages"][1]["content"]


@pytest.fixture
def fake_model() -> FakeModel:
    return FakeModel()


class Provider:
    """Records provider calls and answers like an OpenAI-compatible chat completion."""

    def __init__(self) -> None:
        self.calls: list[dict] = []
        self.response: dict = {
            "choices": [{"message": {"content": "# Memory sheet\n\n## TLB\nCaches translations."}}],
            "usage": {"total_tokens": 20_000},
        }

    def __call__(self, **kwargs) -> dict:
        self.calls.append(kwargs)
        return self.response


@pytest.fixture
def provider(monkeypatch) -> Provider:
    """The project's single LLM entry replaced by a recorder; storage stays real."""
    fake = Provider()
    monkeypatch.setattr(gpt_handler, "generate_response", fake)
    return fake


def balance(clerk_user_id: str) -> float:
    with Session(engine) as session:
        user = session.get(AuthUser, clerk_user_id)
        assert user is not None
        return float(user.token_balance)


def set_balance(clerk_user_id: str, value: float) -> None:
    with Session(engine) as session:
        user = session.get(AuthUser, clerk_user_id)
        assert user is not None
        user.token_balance = value
        session.add(user)
        session.commit()
