"""Judging a retelling: stored content in, a checked verdict, a saved entry and knowledge evidence out."""

from __future__ import annotations

import json

import pytest
from fastapi import HTTPException
from pydantic import ValidationError

from app.learning.model_call import ModelReplyError
from app.learning.service import KnowledgeService
from app.vibe_study.artifacts import VibeArtifacts
from app.vibe_study.retell import RetellDraft, retell_messages, store_retell
from tests.vibe_study.conftest import (
    CARD_ANSWER,
    REFERENCE,
    RETELLING,
    SVG,
    TASK,
    card,
    draft_for,
    judgement,
    put_explanation,
    put_named_note,
    put_tree,
    retell_input,
    retell_now,
    retell_subject,
)

RETELL = f"/api/vibe-study/notes/{TASK}/retell"
POINTS = "/api/knowledge/points"


@pytest.fixture
def point_id(teacher) -> str:
    return teacher.point("TLB")


def answers(learner, point: str) -> list[dict]:
    return learner.client().get(f"{POINTS}/{point}").json()["answers"]


def mastery(learner, point: str) -> int:
    return learner.client().get(f"{POINTS}/{point}").json()["mastery"]


def point_branch(learner, point: str, **overrides) -> dict:
    put_tree(learner, f"points/{point}", [card(anchor_text="TLB", **overrides)])
    return {"kind": "point_branch", "point_id": point, "reply_id": "cardaaaa"}


def assert_nothing_written(learner, point: str) -> None:
    assert VibeArtifacts(learner.username).read_retells(TASK) is None
    assert answers(learner, point) == []


@pytest.mark.parametrize(
    "kind, reply_id, mode, language, stem, reference",
    [
        ("explanation", None, "retell", "en", 'Retell in your own words the idea of the note "Memory".', REFERENCE),
        ("point_branch", "cardaaaa", "self-test", "zh", "请用自己的话解释「TLB」，并举一个例子。", CARD_ANSWER),
    ],
)
def test_the_question_and_reference_come_from_stored_content(
    learner, service, point_id, kind, reply_id, mode, language, stem, reference
):
    put_named_note(learner)
    if kind == "explanation":
        target = {"kind": kind, "created_at": put_explanation(learner)}
    else:
        put_tree(learner, f"points/{point_id}", [card(anchor_text="TLB")])
        target = {"kind": kind, "point_id": point_id, "reply_id": reply_id}
    subject = retell_subject(learner, service, target)
    assert subject is not None
    request = retell_input(target, mode=mode, language=language)
    prompt = retell_messages(subject, subject.stem(request.mode, request.language), request)[1]["content"]
    assert reference in prompt and RETELLING in prompt
    # A self-test is judged on what was asked; a retelling on the whole reference.
    assert (f"<question>\n{stem}\n</question>" in prompt) is (mode == "self-test")
    assert (SVG in prompt) is (kind == "explanation")

    draft = draft_for(learner, service, target, mode=mode, language=language)
    assert draft is not None
    result = store_retell(learner.current_user, VibeArtifacts(learner.username), service, TASK, draft)

    entry = result.entry
    assert (entry.stem, entry.reference, entry.mode) == (stem, reference, mode)
    assert entry.retelling == RETELLING and entry.verdict.correct is True
    recorded = [(a["stem"], a["expected_answer"], a["task_id"]) for a in answers(learner, point_id)]
    assert recorded == [(stem, reference, TASK)]


def test_a_note_branch_answer_is_recorded_on_the_point_its_selected_text_names(learner, service, point_id):
    put_named_note(learner)
    answer = "A small cache of recent address translations inside the CPU."
    put_tree(learner, f"notes/{TASK}", [card(anchor_text="TLB", answer=answer)])
    target = {"kind": "note_branch", "reply_id": "cardaaaa"}

    result = retell_now(learner, service, target)

    assert result.recording.model_dump() == {"kind": "recorded", "count": 1}
    assert result.entry.reference == answer
    [recorded] = answers(learner, point_id)
    assert (recorded["expected_answer"], recorded["task_id"]) == (answer, TASK)


def test_a_correct_retelling_raises_mastery(learner, service, point_id):
    put_named_note(learner)
    target = point_branch(learner, point_id)

    result = retell_now(learner, service, target)

    assert result.recording.model_dump() == {"kind": "recorded", "count": 1}
    assert mastery(learner, point_id) > 0
    [recorded] = answers(learner, point_id)
    assert recorded["correct"] is True and recorded["user_answer"] == RETELLING


def test_a_wrong_retelling_stores_its_cause(learner, service, point_id):
    put_named_note(learner)
    target = point_branch(learner, point_id)

    result = retell_now(learner, service, target, reply=judgement(correct=False))

    verdict = result.entry.verdict
    assert (verdict.correct, verdict.error_cause) == (False, "misunderstanding")
    assert verdict.comparison.items[1].status == "missing"
    [recorded] = answers(learner, point_id)
    assert (recorded["correct"], recorded["error_cause"]) == (False, "misunderstanding")


def test_retelling_the_same_question_correctly_twice_is_counted_once(learner, service, point_id):
    put_named_note(learner)
    target = point_branch(learner, point_id)
    retell_now(learner, service, target, entry_id="entry1")

    again = retell_now(learner, service, target, entry_id="entry2")

    assert again.recording.model_dump() == {"kind": "already", "count": 0}
    assert len(answers(learner, point_id)) == 1
    assert len(learner.client().get(RETELL).json()["entries"]) == 2


def test_a_note_retelling_counts_on_three_named_points_those_needing_attention_first(
    learner, service, teacher, point_id
):
    put_named_note(learner)
    created_at = put_explanation(learner, summary="Cache, CPU, TLB and page table.")
    mastered = teacher.point("Cache")
    service.mark_mastered(learner.clerk_user_id, mastered)
    open_points = [teacher.point(term) for term in ("CPU", "TLB", "page table")]

    result = retell_now(learner, service, {"kind": "explanation", "created_at": created_at})

    assert result.recording.model_dump() == {"kind": "recorded", "count": 3}
    assert [len(answers(learner, point)) for point in open_points] == [1, 1, 1]
    assert answers(learner, mastered) == []


def test_a_recording_failure_keeps_the_saved_retelling(learner, service, point_id, monkeypatch):
    put_named_note(learner)
    target = point_branch(learner, point_id)

    def fail(*args, **kwargs):
        raise RuntimeError("database down")

    monkeypatch.setattr(KnowledgeService, "record_answer", fail)

    result = retell_now(learner, service, target)

    assert result.recording.model_dump() == {"kind": "failed", "count": 0}
    assert len(learner.client().get(RETELL).json()["entries"]) == 1


def _item(**fields) -> dict:
    return {"comparison": {"title": "TLB", "items": [fields]}}


@pytest.mark.parametrize(
    "reply",
    [
        judgement(**_item(status="correct", said="it swaps pages to disk", expected="Caches translations")),
        judgement(**_item(status="correct", expected="Caches translations")),
        judgement(comparison=None),
        "<verdict>correct</verdict>",
    ],
)
def test_an_unusable_judgement_writes_nothing(learner, service, point_id, reply):
    put_named_note(learner)
    target = point_branch(learner, point_id)

    with pytest.raises(ModelReplyError):
        retell_now(learner, service, target, reply=reply)

    assert_nothing_written(learner, point_id)


def test_a_reply_wrapped_in_a_code_fence_with_an_unknown_cause_is_read(learner, service, point_id):
    put_named_note(learner)
    target = point_branch(learner, point_id)
    reply = json.loads(judgement(correct=False))
    reply["error_cause"] = ["bad luck"]

    result = retell_now(learner, service, target, reply=f"```json\n{json.dumps(reply)}\n```")

    assert result.entry.verdict.error_cause is None


def test_a_persisted_draft_resumes_and_saves_history_and_evidence_once(learner, service, point_id):
    put_named_note(learner)
    target = point_branch(learner, point_id)
    draft = draft_for(learner, service, target, entry_id="entry1")
    assert draft is not None
    restored = RetellDraft.model_validate(draft.model_dump(mode="json"))

    result = store_retell(learner.current_user, VibeArtifacts(learner.username), service, TASK, restored)

    entries = learner.client().get(RETELL).json()["entries"]
    assert [(entry["id"], entry["retelling"]) for entry in entries] == [("entry1", RETELLING)]
    assert result.recording.model_dump() == {"kind": "recorded", "count": 1}
    assert len(answers(learner, point_id)) == 1
    retried = store_retell(learner.current_user, VibeArtifacts(learner.username), service, TASK, restored)
    assert retried.recording.model_dump() == {"kind": "already", "count": 0}
    assert len(learner.client().get(RETELL).json()["entries"]) == 1
    assert len(answers(learner, point_id)) == 1


def test_the_previous_explanation_is_judged_until_it_is_replaced(learner, service):
    put_named_note(learner)
    first = put_explanation(learner, summary="First version.")
    put_explanation(learner, summary="Second version.")
    target = {"kind": "explanation", "created_at": first}

    subject = retell_subject(learner, service, target)
    assert subject is not None and subject.reference.startswith("First version.")

    put_explanation(learner, summary="Third version.")
    assert retell_subject(learner, service, target) is None


def test_a_trashed_explanation_or_branch_is_gone(learner, service, point_id):
    put_named_note(learner)
    created_at = put_explanation(learner)
    branch = point_branch(learner, point_id)
    put_tree(learner, f"notes/{TASK}", [card()])
    client = learner.client()
    assert client.delete(f"/api/vibe-study/notes/{TASK}/explanation").status_code == 200
    assert client.delete(f"/api/vibe-study/points/{point_id}/tree/cardaaaa?base_version=1").status_code == 200
    assert client.delete(f"/api/vibe-study/notes/{TASK}/tree/cardaaaa?base_version=1").status_code == 200

    for target in (
        {"kind": "explanation", "created_at": created_at},
        branch,
        {"kind": "note_branch", "reply_id": "turnaaaa"},
    ):
        assert retell_subject(learner, service, target) is None, target

    assert_nothing_written(learner, point_id)


def test_another_users_note_and_point_answer_404(learner, other_learner, service, point_id):
    put_named_note(learner)
    put_named_note(other_learner)
    target = point_branch(learner, point_id)
    put_tree(learner, f"notes/{TASK}", [card()])

    with pytest.raises(HTTPException) as denied:
        retell_subject(other_learner, service, target)
    assert denied.value.status_code == 404
    with pytest.raises(HTTPException) as unknown:
        retell_subject(other_learner, service, {"kind": "note_branch", "reply_id": "cardaaaa"}, task_id="someone-elses")
    assert unknown.value.status_code == 404


def test_a_note_deleted_while_the_model_answers_gets_no_retelling(learner, service, point_id):
    put_named_note(learner)
    target = point_branch(learner, point_id)
    draft = draft_for(learner, service, target, entry_id="entry1")
    assert draft is not None
    client = learner.client()
    assert client.delete("/api/html_notes/task/task-one").status_code == 200
    assert client.delete("/api/html_notes/trash/note/task-one").status_code == 200

    with pytest.raises(HTTPException) as gone:
        store_retell(learner.current_user, VibeArtifacts(learner.username), service, TASK, draft)

    assert gone.value.status_code == 404
    assert_nothing_written(learner, point_id)


@pytest.mark.parametrize(
    "overrides",
    [{"retelling": "   "}, {"retelling": "x" * 4001}, {"language": "fr"}, {"target": {"kind": "note"}}],
)
def test_invalid_retell_inputs_are_rejected(overrides):
    with pytest.raises(ValidationError):
        retell_input({"kind": "note_branch", "reply_id": "cardaaaa"}, **overrides)
