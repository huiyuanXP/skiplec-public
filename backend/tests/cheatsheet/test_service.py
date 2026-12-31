"""Cheat-sheet generation on real storage with the model call replaced."""

from __future__ import annotations

from datetime import datetime, timedelta, timezone

import pytest

from app.cheatsheet.artifacts import SheetArtifacts
from app.cheatsheet.planner import build_plan, load_evidence
from app.cheatsheet.service import (
    MAX_NOTE_CHARS,
    MAX_SOURCE_CHARS,
    CheatSheetService,
    EmptyScopeError,
    GenerationError,
    Scope,
    ScopeNotFoundError,
    ScopeType,
)
from app.kernel.artifacts import FileArtifactError
from app.kernel.note_source import UserNoteSource
from app.learning.knowledge_backend import get_suggestion_store
from app.learning.models import ErrorCause
from app.learning.service import KnowledgeService
from app.shared.path_helper import UniversalFileHandler

NOTE = "# Memory\n\nThe TLB caches address translations. A page walk costs more.\n"
MODEL = "gpt-6-luna"


class Clock:
    def __init__(self) -> None:
        self.now = datetime(2026, 12, 10, 9, 0, tzinfo=timezone.utc)

    def __call__(self) -> datetime:
        return self.now


@pytest.fixture
def clock() -> Clock:
    return Clock()


@pytest.fixture
def make_service(knowledge, learner, fake_model, clock):
    def make(user=learner, **overrides) -> CheatSheetService:
        arguments = {
            "knowledge": knowledge,
            "notes": UserNoteSource(user.current_user),
            "artifacts": SheetArtifacts(user.username),
            "model_call": fake_model,
            "clock": clock,
        }
        arguments.update(overrides)
        return CheatSheetService(**arguments)

    return make


def generate(service: CheatSheetService, user, task_id: str = "task-one", model: str = MODEL):
    return service.generate(user.clerk_user_id, Scope(ScopeType.NOTE, task_id), model=model, provider="builtin")


# --- success ---------------------------------------------------------------------


def test_note_scope_writes_and_stores_one_sheet_with_one_model_call(make_service, learner, teacher, fake_model):
    learner.put_note("task-one", NOTE)
    teacher.point("TLB")
    fake_model.text = f"```markdown\n{fake_model.text}\n```"
    service = make_service()

    sheet = generate(service, learner)

    assert sheet.markdown.startswith("# Memory sheet")
    assert sheet.meta.title == "Memory sheet"
    assert (sheet.meta.scope_type, sheet.meta.scope_id) == ("note", "task-one")
    assert (sheet.meta.note_count, sheet.meta.point_count, sheet.meta.personalized) == (1, 1, True)
    assert service.get_sheet(sheet.meta.id) == (sheet.meta, sheet.markdown)
    assert [m.id for m in service.list_sheets()] == [sheet.meta.id]
    assert len(fake_model.calls) == 1
    assert "TLB caches address translations" in fake_model.prompt


def test_course_sheet_matches_each_notes_abbreviations_before_combining_points(make_service, learner, teacher):
    learner.put_note("task-one", "# First\nGD")
    learner.put_note("task-two", "# Second\nGD")
    course_id = learner.course_with_notes("Methods", "task-one", "task-two")
    for task, term in [("task-one", "Gradient descent"), ("task-two", "Game design")]:
        point_id = teacher.point(term)
        get_suggestion_store().settle(
            learner.clerk_user_id, task, seen={"first": {"text": {"gd": point_id}}}, order=["first"],
            suggestions=[], point_aliases={point_id: ["GD"]}, suggestion_aliases={},
        )
    sheet = make_service().generate(
        learner.clerk_user_id, Scope(ScopeType.COURSE, course_id), model=MODEL, provider="dmxapi"
    )
    assert sheet.meta.point_count == 2


def test_course_scope_reads_every_markdown_note_of_the_course(make_service, learner, teacher, fake_model):
    learner.put_note("task-one", NOTE)
    learner.put_note("task-two", "# Paging\n\nA page table maps virtual pages.\n")
    learner.put_note("task-other", "# Elsewhere\n\nUnrelated chapter.\n")
    course_id = learner.course_with_notes("Operating systems", "task-one", "task-two")
    teacher.point("page table")

    sheet = make_service().generate(
        learner.clerk_user_id, Scope(ScopeType.COURSE, course_id), model=MODEL, provider="builtin"
    )

    assert sheet.meta.note_count == 2
    assert sheet.meta.point_count == 1
    assert "A page table maps virtual pages" in fake_model.prompt
    assert "Unrelated chapter" not in fake_model.prompt


# --- personalization ------------------------------------------------------------------


def test_wrong_answers_reach_the_prompt_as_evidence_and_set_the_style(make_service, learner, teacher, fake_model):
    learner.put_note("task-one", NOTE)
    point_id = teacher.point("TLB")
    teacher.answer(
        point_id,
        user_answer="A",
        expected_answer="B",
        stem="Which structure caches translations?",
        error_cause=ErrorCause.MISUNDERSTANDING,
    )

    sheet = generate(make_service(), learner)

    assert "detail: detailed | style: contrast_table | cause: misunderstanding" in fake_model.prompt
    assert "question: Which structure caches translations? | learner answered: A | correct answer: B" in fake_model.prompt
    assert sheet.meta.personalized is True


def test_a_voided_wrong_answer_stays_out_of_the_prompt_and_the_plan(
    make_service, learner, teacher, knowledge, fake_model, clock
):
    learner.put_note("task-one", NOTE)
    point_id = teacher.point("TLB")
    teacher.answer(
        point_id,
        user_answer="A",
        expected_answer="B",
        stem="Which structure caches translations?",
        error_cause=ErrorCause.MISUNDERSTANDING,
    )
    answer_id = knowledge.list_answers(learner.clerk_user_id, point_id, 10).answers[0].id
    KnowledgeService(knowledge).void_answer(learner.clerk_user_id, point_id, answer_id)

    generate(make_service(), learner)

    assert "Which structure caches translations?" not in fake_model.prompt
    assert "<evidence>" not in fake_model.prompt
    points = knowledge.list_points(learner.clerk_user_id)
    plan = build_plan(load_evidence(knowledge, learner.clerk_user_id, points), clock())
    assert sum(len(planned.evidence) for planned in plan.points) == 0


def test_only_points_that_appear_in_the_notes_enter_the_plan(make_service, learner, teacher, fake_model):
    learner.put_note("task-one", NOTE)
    teacher.point("TLB")
    teacher.point("Raft consensus")

    generate(make_service(), learner)

    assert "term: TLB" in fake_model.prompt
    assert "Raft consensus" not in fake_model.prompt


def test_other_users_points_never_enter_the_plan(make_service, learner, other_learner, knowledge, fake_model):
    from tests.cheatsheet.conftest import Teacher

    learner.put_note("task-one", NOTE)
    Teacher(knowledge, other_learner.clerk_user_id).point("TLB", definition="Secret definition")

    sheet = generate(make_service(), learner)

    assert "Secret definition" not in fake_model.prompt
    assert "No tracked knowledge points" in fake_model.prompt
    assert sheet.meta.personalized is False
    assert sheet.meta.point_count == 0


# --- source budget ---------------------------------------------------------------------


def test_notes_are_trimmed_of_images_and_cut_to_the_budget(make_service, learner, fake_model):
    long_note = "# Big\n\n![figure](slides_img/page_001.png)\n" + "word " * MAX_NOTE_CHARS
    learner.put_note("task-one", long_note)

    sheet = generate(make_service(), learner)

    assert "slides_img" not in fake_model.prompt
    assert sheet.meta.sources_truncated is True
    assert len(fake_model.prompt) < MAX_NOTE_CHARS + 5_000


def test_course_notes_stop_at_the_total_source_budget(make_service, learner, fake_model):
    chunk = "# Chapter\n\n" + "x " * (MAX_NOTE_CHARS // 2 - 10)
    ids = [f"task-{i}" for i in range(6)]
    for task_id in ids:
        learner.put_note(task_id, chunk)
    course_id = learner.course_with_notes("Big course", *ids)

    sheet = make_service().generate(
        learner.clerk_user_id, Scope(ScopeType.COURSE, course_id), model=MODEL, provider="builtin"
    )

    assert len(fake_model.prompt) <= MAX_SOURCE_CHARS + 20_000
    assert sheet.meta.sources_truncated is True
    assert sheet.meta.note_count < len(ids)


def test_unknown_note_is_not_found(make_service, learner, fake_model):
    with pytest.raises(ScopeNotFoundError):
        generate(make_service(), learner, "missing-task")

    assert fake_model.calls == []


@pytest.mark.parametrize("task_id", ["../etc", "a/b", "a\\b", ""])
def test_unsafe_note_ids_are_not_found(make_service, learner, task_id):
    with pytest.raises(ScopeNotFoundError):
        generate(make_service(), learner, task_id)


def test_unknown_or_foreign_course_is_not_found(make_service, learner, other_learner):
    foreign = other_learner.course_with_notes("Theirs")

    for course_id in ("00000000-0000-0000-0000-000000000000", foreign):
        with pytest.raises(ScopeNotFoundError):
            make_service().generate(
                learner.clerk_user_id, Scope(ScopeType.COURSE, course_id), model=MODEL, provider="builtin"
            )


def test_course_without_notes_is_an_empty_scope(make_service, learner, fake_model):
    course_id = learner.course_with_notes("Empty course")

    with pytest.raises(EmptyScopeError):
        make_service().generate(
            learner.clerk_user_id, Scope(ScopeType.COURSE, course_id), model=MODEL, provider="builtin"
        )

    assert fake_model.calls == []


# --- failures store nothing -----------------------------------------------------------


def test_a_traversal_note_id_is_not_found(make_service, learner):
    with pytest.raises(ScopeNotFoundError):
        generate(make_service(), learner, "../etc")


def test_blank_model_output_stores_nothing(make_service, learner, fake_model):
    learner.put_note("task-one", NOTE)
    fake_model.text = "```markdown\n\n```"
    service = make_service()

    with pytest.raises(GenerationError):
        generate(service, learner)

    assert service.list_sheets() == []


def test_a_failed_metadata_write_leaves_no_half_written_sheet(make_service, learner, monkeypatch):
    learner.put_note("task-one", NOTE)
    service = make_service()
    real_write = UniversalFileHandler.write_file

    def fail_sidecar(path, *args, **kwargs):
        return False if path.endswith(".json") and "cheatsheets" in path else real_write(path, *args, **kwargs)

    monkeypatch.setattr(UniversalFileHandler, "write_file", staticmethod(fail_sidecar))

    with pytest.raises(FileArtifactError):
        generate(service, learner)

    assert service.list_sheets() == []


# --- model output and attribution ---------------------------------------------------------


# --- progress and the up-front scope check ------------------------------------------------


# --- listing ----------------------------------------------------------------------------------


def test_listing_filters_by_scope_and_never_shows_another_users_sheets(
    make_service, learner, other_learner, fake_model, clock
):
    learner.put_note("task-one", NOTE)
    learner.put_note("task-two", "# Paging\n\nPage tables.\n")
    other_learner.put_note("task-one", NOTE)
    mine = make_service()
    generate(mine, learner, "task-one")
    clock.now += timedelta(seconds=5)
    second = generate(mine, learner, "task-two")
    theirs = make_service(other_learner)
    generate(theirs, other_learner, "task-one")

    scoped = mine.list_sheets(Scope(ScopeType.NOTE, "task-two"))

    assert [m.id for m in scoped] == [second.meta.id]
    assert len(mine.list_sheets()) == 2
    assert [m.scope_id for m in mine.list_sheets()] == ["task-two", "task-one"]
    assert theirs.get_sheet(second.meta.id) is None
    assert len(theirs.list_sheets()) == 1


def test_wrong_answers_from_before_a_reset_stay_out_of_the_plan(
    make_service, learner, teacher, knowledge, fake_model, clock
):
    learner.put_note("task-one", NOTE)
    point_id = teacher.point("TLB")
    teacher.answer(
        point_id,
        user_answer="A",
        expected_answer="B",
        stem="Which structure caches translations?",
        error_cause=ErrorCause.MISUNDERSTANDING,
    )
    KnowledgeService(knowledge).reset(learner.clerk_user_id, point_id)

    generate(make_service(), learner)

    assert "Which structure caches translations?" not in fake_model.prompt
    points = knowledge.list_points(learner.clerk_user_id)
    plan = build_plan(load_evidence(knowledge, learner.clerk_user_id, points), clock())
    assert sum(len(planned.evidence) for planned in plan.points) == 0


def test_a_wrong_answer_of_a_merged_source_point_becomes_evidence_of_the_never_scheduled_target(
    make_service, learner, teacher, knowledge, fake_model
):
    learner.put_note("task-one", NOTE)
    source_id = teacher.point("Translation buffer")
    target_id = teacher.point("TLB")
    teacher.answer(
        source_id,
        user_answer="A",
        expected_answer="B",
        stem="Which structure caches translations?",
        error_cause=ErrorCause.MISUNDERSTANDING,
    )
    KnowledgeService(knowledge).merge_points(learner.clerk_user_id, target_id, source_id)

    generate(make_service(), learner)

    assert (
        "question: Which structure caches translations? | learner answered: A | correct answer: B"
        in fake_model.prompt
    )
