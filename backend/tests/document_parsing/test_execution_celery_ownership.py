"""Celery dispatch records a fresh run_id on its tasks and uses it as the message ID."""

from unittest.mock import MagicMock

import pytest
from sqlmodel import Session

from app.core.db import engine
from app.core.db_models import TaskJob
from app.document_parsing import execution
from app.document_parsing.task_service import TaskType, task_manager
from app.document_parsing.task_specs import RecordingSpec, SlidesSpec
from tests.conftest import UNIFIED_TEST_USER_CLERK_ID

CASES = [
    "slides",
    "recording",
    "note",
    "enrichment",
    "note_step",
    "source_step",
    "cheatsheet",
    "relation",
    "export",
    "paper_parse",
    "combined",
]


@pytest.fixture
def create_task():
    created: list[str] = []

    def make(task_type: TaskType):
        task = task_manager.create_task(
            task_type=task_type,
            model="m",
            original_filename="f",
            clerk_user_id=UNIFIED_TEST_USER_CLERK_ID,
            short_id="folder",
        )
        created.append(task.id)
        return task

    yield make
    with Session(engine) as session:
        for task_id in created:
            job = session.get(TaskJob, task_id)
            if job:
                session.delete(job)
        session.commit()


def _task_types(case: str) -> list[TaskType]:
    if case == "note" or case == "combined":
        return [TaskType.SLIDES, TaskType.RECORDING, TaskType.NOTE_GENERATION]
    return [
        {
            "slides": TaskType.SLIDES,
            "recording": TaskType.RECORDING,
            "enrichment": TaskType.NOTE_ENRICHMENT,
            "note_step": TaskType.NOTE_STEP,
            "source_step": TaskType.NOTE_STEP,
            "cheatsheet": TaskType.CHEATSHEET_GENERATION,
            "relation": TaskType.RELATION_EXTRACTION,
            "export": TaskType.ACCOUNT_EXPORT,
            "paper_parse": TaskType.PAPER_PARSE,
        }[case]
    ]


def _owned_ids(case: str, ids: list[str]) -> list[str]:
    if case == "note":
        return [ids[2]]
    if case == "combined":
        return ids
    return [ids[0]]


def _triggered_task_id(case: str, ids: list[str]) -> str:
    if case in ("note", "combined"):
        return ids[2]
    return ids[0]


def _dispatch(case: str, ids: list[str]) -> None:
    if case == "slides":
        execution.dispatch_slides_task(
            task_id=ids[0],
            file_keys=["k"],
            model="m",
            original_filenames=["f.pdf"],
            username="u",
            task_folder="folder",
            provider="builtin",
            spec=SlidesSpec(),
        )
    elif case == "recording":
        execution.dispatch_recording_task(
            task_id=ids[0],
            file_key="k.mp4",
            model="m",
            original_filename="f.mp4",
            subtitle_key=None,
            username="u",
            task_folder="folder",
            provider="builtin",
            spec=RecordingSpec(),
        )
    elif case == "note":
        execution.dispatch_note_generation(
            slides_task_id=ids[0],
            recording_task_id=ids[1],
            task_folder="folder",
            model="m",
            username="u",
            language="中文",
            note_task_id=ids[2],
            provider="builtin",
        )
    elif case == "enrichment":
        execution.dispatch_note_enrichment(task_id=ids[0])
    elif case == "note_step":
        execution.dispatch_note_step(task_id=ids[0])
    elif case == "source_step":
        execution.dispatch_source_step(task_id=ids[0])
    elif case == "cheatsheet":
        execution.dispatch_cheatsheet_generation(task_id=ids[0])
    elif case == "relation":
        execution.dispatch_relation_extraction(task_id=ids[0])
    elif case == "export":
        execution.dispatch_account_export(task_id=ids[0])
    elif case == "paper_parse":
        execution.dispatch_paper_parse_task(task_id=ids[0])
    elif case == "combined":
        execution.dispatch_combined_workflow(
            slides_task_id=ids[0],
            recording_task_id=ids[1],
            note_task_id=ids[2],
            slides_file_keys=["a.pdf"],
            recording_file_key="b.mp4",
            subtitle_key=None,
            model="m",
            username="u",
            language="中文",
            task_folder="folder",
            provider="builtin",
            slides_model=None,
            recording_model=None,
            note_model=None,
            slides_spec=SlidesSpec(),
            recording_spec=RecordingSpec(),
        )


def _use_celery(monkeypatch):
    monkeypatch.setattr(execution.settings, "PARSE_EXECUTION_BACKEND", "celery", raising=False)
    monkeypatch.setattr(execution.settings, "NOTE_EXECUTION_BACKEND", "", raising=False)
    monkeypatch.setenv("REDIS_URL", "redis://redis.internal:6379")
    celery_app = MagicMock()
    monkeypatch.setattr(execution, "_get_celery_app", lambda: celery_app)
    return celery_app


@pytest.mark.parametrize("case", CASES)
def test_celery_dispatch_records_a_fresh_run_id_before_sending(case, create_task, monkeypatch):
    celery_app = _use_celery(monkeypatch)
    ids = [task.id for task in (create_task(task_type) for task_type in _task_types(case))]
    owned = _owned_ids(case, ids)
    sent: list[tuple[str, dict, dict[str, dict]]] = []

    def fake_send(name, **kwargs):
        stored = {task_id: task_manager.get_task(task_id).result["execution"] for task_id in owned}
        sent.append((name, kwargs, stored))

    celery_app.send_task.side_effect = fake_send

    _dispatch(case, ids)
    _dispatch(case, ids)

    assert len(sent) == 2
    assert sent[0][0] == sent[1][0]
    first_id = sent[0][1]["task_id"]
    second_id = sent[1][1]["task_id"]
    assert first_id != second_id
    assert first_id not in ids and second_id not in ids
    for _name, kwargs, stored in sent:
        for task_id in owned:
            assert stored[task_id] == {"backend": "celery", "run_id": kwargs["task_id"]}
    for task_id in owned:
        assert task_manager.get_task(task_id).result["execution"]["run_id"] == second_id


@pytest.mark.parametrize("case", CASES)
def test_stop_revokes_the_current_run_id_and_redispatch_uses_a_new_one(case, create_task, monkeypatch):
    celery_app = _use_celery(monkeypatch)
    ids = [task.id for task in (create_task(task_type) for task_type in _task_types(case))]
    owned = _owned_ids(case, ids)
    sent_ids: list[str] = []
    celery_app.send_task.side_effect = lambda name, **kwargs: sent_ids.append(kwargs["task_id"])

    _dispatch(case, ids)
    revoked = sent_ids[-1]
    task = task_manager.get_task(_triggered_task_id(case, ids))
    assert execution.stop_dispatched_task(task) == "celery_task"
    celery_app.control.revoke.assert_called_once_with(revoked, terminate=False)

    _dispatch(case, ids)

    assert sent_ids[-1] != revoked
    assert {
        task_manager.get_task(task_id).result["execution"]["run_id"] for task_id in owned
    } == {sent_ids[-1]}


def test_stop_returns_none_and_does_not_revoke_without_a_run_id(create_task, monkeypatch):
    celery_app = MagicMock()
    monkeypatch.setattr(execution, "_get_celery_app", lambda: celery_app)
    task = create_task(TaskType.SLIDES)

    assert execution.stop_dispatched_task(task) is None
    task_manager.update_task_status(
        task.id, task.status, result={"execution": {"backend": "celery"}}
    )
    task = task_manager.get_task(task.id)

    assert execution.stop_dispatched_task(task) is None
    celery_app.control.revoke.assert_not_called()
