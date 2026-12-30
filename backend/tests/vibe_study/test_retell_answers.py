"""Judging a retelling: stored content in, a checked verdict, a saved entry and knowledge evidence out."""

from __future__ import annotations

import json

import pytest
from sqlalchemy import text

from app.core.config import settings
from app.core.db import engine
from app.gateway import endpoints as gateway_endpoints
from app.gateway import protocols
from app.gateway.billing import CallAttribution
from app.gateway.errors import UpstreamTimeoutError
from app.learning.service import KnowledgeService
from app.vibe_study.artifacts import VibeArtifacts
from tests.cheatsheet.conftest import balance, set_balance
from tests.vibe_study.conftest import (
    CARD_ANSWER,
    REFERENCE,
    RETELLING,
    SVG,
    TASK,
    card,
    judgement,
    put_explanation,
    put_named_note,
    put_tree,
    retell,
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


def usage_rows(learner) -> list[tuple[str, str, str | None, str]]:
    with engine.connect() as connection:
        rows = connection.execute(
            text(
                "SELECT purpose, plugin, task_id, status FROM usage_events "
                "WHERE clerk_user_id = :user ORDER BY created_at, call_id"
            ),
            {"user": learner.clerk_user_id},
        )
        return [(str(row[0]), str(row[1]), row[2], str(row[3])) for row in rows]


def ledger_rows(learner) -> list[str]:
    with engine.connect() as connection:
        rows = connection.execute(
            text("SELECT transaction_type FROM token_transactions WHERE clerk_user_id = :user ORDER BY id"),
            {"user": learner.clerk_user_id},
        )
        return [str(row[0]) for row in rows]


@pytest.mark.parametrize(
    "kind, reply_id, mode, language, stem, reference",
    [
        ("explanation", None, "retell", "en", 'Retell in your own words the idea of the note "Memory".', REFERENCE),
        ("point_branch", "cardaaaa", "self-test", "zh", "请用自己的话解释「TLB」，并举一个例子。", CARD_ANSWER),
    ],
)
def test_the_question_and_reference_come_from_stored_content(
    learner, chat, point_id, kind, reply_id, mode, language, stem, reference
):
    put_named_note(learner)
    if kind == "explanation":
        target = {"kind": kind, "created_at": put_explanation(learner)}
    else:
        put_tree(learner, f"points/{point_id}", [card(anchor_text="TLB")])
        target = {"kind": kind, "point_id": point_id, "reply_id": reply_id}

    response = learner.client().post(RETELL, json=retell(target, mode=mode, language=language))

    assert response.status_code == 201, response.text
    entry = response.json()["entry"]
    assert (entry["stem"], entry["reference"], entry["mode"]) == (stem, reference, mode)
    assert entry["retelling"] == RETELLING and entry["verdict"]["correct"] is True
    assert chat.opened == [(learner.clerk_user_id, "builtin", "test-model")]
    assert chat.attributions == [CallAttribution("vibe_study", plugin="vibe-study", task_id=TASK)]
    assert reference in chat.prompt and RETELLING in chat.prompt
    # A self-test is judged on what was asked; a retelling on the whole reference.
    assert (f"<question>\n{stem}\n</question>" in chat.prompt) is (mode == "self-test")
    assert (SVG in chat.prompt) is (kind == "explanation")
    recorded = [(a["stem"], a["expected_answer"], a["task_id"]) for a in answers(learner, point_id)]
    assert recorded == [(stem, reference, TASK)]


def test_a_note_branch_answer_is_recorded_on_the_point_its_selected_text_names(learner, chat, point_id):
    put_named_note(learner)
    answer = "A small cache of recent address translations inside the CPU."
    put_tree(learner, f"notes/{TASK}", [card(anchor_text="TLB", answer=answer)])
    target = {"kind": "note_branch", "reply_id": "cardaaaa"}

    response = learner.client().post(RETELL, json=retell(target))

    assert response.status_code == 201, response.text
    assert response.json()["recording"] == {"kind": "recorded", "count": 1}
    assert response.json()["entry"]["reference"] == answer
    [recorded] = answers(learner, point_id)
    assert (recorded["expected_answer"], recorded["task_id"]) == (answer, TASK)


def test_a_correct_retelling_raises_mastery(learner, chat, point_id):
    put_named_note(learner)
    target = point_branch(learner, point_id)

    response = learner.client().post(RETELL, json=retell(target))

    assert response.json()["recording"] == {"kind": "recorded", "count": 1}
    assert mastery(learner, point_id) > 0
    [recorded] = answers(learner, point_id)
    assert recorded["correct"] is True and recorded["user_answer"] == RETELLING


def test_a_wrong_retelling_stores_its_cause(learner, chat, point_id):
    put_named_note(learner)
    target = point_branch(learner, point_id)
    chat.reply = judgement(correct=False)

    response = learner.client().post(RETELL, json=retell(target))

    verdict = response.json()["entry"]["verdict"]
    assert (verdict["correct"], verdict["error_cause"]) == (False, "misunderstanding")
    assert verdict["comparison"]["items"][1]["status"] == "missing"
    [recorded] = answers(learner, point_id)
    assert (recorded["correct"], recorded["error_cause"]) == (False, "misunderstanding")


def test_retelling_the_same_question_correctly_twice_is_counted_once(learner, chat, point_id):
    put_named_note(learner)
    target = point_branch(learner, point_id)
    client = learner.client()
    client.post(RETELL, json=retell(target))

    again = client.post(RETELL, json=retell(target))

    assert again.status_code == 201
    assert again.json()["recording"] == {"kind": "already", "count": 0}
    assert len(answers(learner, point_id)) == 1
    assert len(client.get(RETELL).json()["entries"]) == 2


def test_a_note_retelling_counts_on_three_named_points_those_needing_attention_first(
    learner, chat, teacher, knowledge
):
    put_named_note(learner)
    created_at = put_explanation(learner, summary="Cache, CPU, TLB and page table.")
    mastered = teacher.point("Cache")
    KnowledgeService(knowledge).mark_mastered(learner.clerk_user_id, mastered)
    open_points = [teacher.point(term) for term in ("CPU", "TLB", "page table")]

    response = learner.client().post(RETELL, json=retell({"kind": "explanation", "created_at": created_at}))

    assert response.json()["recording"] == {"kind": "recorded", "count": 3}
    assert [len(answers(learner, point)) for point in open_points] == [1, 1, 1]
    assert answers(learner, mastered) == []


def test_a_recording_failure_keeps_the_saved_retelling(learner, chat, point_id, monkeypatch):
    put_named_note(learner)
    target = point_branch(learner, point_id)

    def fail(*args, **kwargs):
        raise RuntimeError("database down")

    monkeypatch.setattr(KnowledgeService, "record_answer", fail)

    response = learner.client().post(RETELL, json=retell(target))

    assert response.status_code == 201
    assert response.json()["recording"] == {"kind": "failed", "count": 0}
    assert len(learner.client().get(RETELL).json()["entries"]) == 1


def _item(**fields) -> dict:
    return {"comparison": {"title": "TLB", "items": [fields]}}


@pytest.mark.parametrize(
    "reply",
    [
        judgement(**_item(status="correct", said="it swaps pages to disk", expected="Caches translations")),
        judgement(**_item(status="correct", expected="Caches translations")),
        judgement(**_item(status="wrong", said="recent translations", expected="recent translations")),
        judgement(**_item(status="mostly", said="recent translations", expected="Caches translations")),
        judgement(comparison=None),
        judgement(comparison={"title": "TLB", "items": []}),
        judgement(feedback=""),
        "<verdict>correct</verdict>",
        '{"comparison": ',
        "",
    ],
)
def test_an_unusable_judgement_writes_nothing(learner, chat, point_id, reply):
    put_named_note(learner)
    target = point_branch(learner, point_id)
    chat.reply = reply

    response = learner.client().post(RETELL, json=retell(target))

    assert response.status_code == 502, response.text
    assert response.json()["detail"]["code"] == "judgement_unusable"
    assert_nothing_written(learner, point_id)


def test_a_reply_wrapped_in_a_code_fence_with_an_unknown_cause_is_read(learner, chat, point_id):
    put_named_note(learner)
    target = point_branch(learner, point_id)
    reply = json.loads(judgement(correct=False))
    reply["error_cause"] = ["bad luck"]
    chat.reply = f"```json\n{json.dumps(reply)}\n```"

    response = learner.client().post(RETELL, json=retell(target))

    assert response.status_code == 201, response.text
    assert response.json()["entry"]["verdict"]["error_cause"] is None


def test_a_model_timeout_writes_nothing(learner, chat, point_id):
    put_named_note(learner)
    target = point_branch(learner, point_id)
    chat.failure = UpstreamTimeoutError("Upstream request timed out")

    response = learner.client().post(RETELL, json=retell(target))

    assert response.status_code == 504
    assert_nothing_written(learner, point_id)


def test_a_negative_balance_answers_402_without_a_model_call(
    learner, point_id, monkeypatch, configured_platform_provider
):
    monkeypatch.setattr(settings, "APP_MODE", "clerk")
    monkeypatch.setattr(gateway_endpoints, "validate_provider_base_url", lambda base_url, **_: base_url)
    calls: list[dict] = []
    monkeypatch.setattr(protocols, "openai_chat_complete", lambda *args, **kwargs: calls.append(kwargs))
    put_named_note(learner)
    target = point_branch(learner, point_id)
    set_balance(learner.clerk_user_id, -1)

    response = learner.client().post(RETELL, json=retell(target, provider="builtin", model="gpt-4o-mini"))

    assert response.status_code == 402
    assert calls == []
    assert usage_rows(learner) == []
    assert ledger_rows(learner) == []
    assert_nothing_written(learner, point_id)


def test_a_retelling_is_billed_once_through_the_gateway(
    learner, point_id, monkeypatch, configured_platform_provider
):
    monkeypatch.setattr(gateway_endpoints, "validate_provider_base_url", lambda base_url, **_: base_url)
    calls: list[dict] = []

    def complete(endpoint, messages, **kwargs) -> dict:
        calls.append({"model": endpoint.model, **kwargs})
        return {
            "choices": [{"message": {"content": judgement()}}],
            "usage": {"prompt_tokens": 1_000, "completion_tokens": 100},
        }

    monkeypatch.setattr(protocols, "openai_chat_complete", complete)
    put_named_note(learner)
    target = point_branch(learner, point_id)
    before = balance(learner.clerk_user_id)

    response = learner.client().post(RETELL, json=retell(target, provider="builtin", model="gpt-4o-mini"))

    assert response.status_code == 201, response.text
    assert len(calls) == 1 and calls[0]["model"] == "gpt-4o-mini"
    assert usage_rows(learner) == [("vibe_study", "vibe-study", TASK, "success")]
    assert ledger_rows(learner) == ["vibe_study"]
    assert balance(learner.clerk_user_id) < before


def test_the_previous_explanation_is_judged_until_it_is_replaced(learner, chat):
    put_named_note(learner)
    first = put_explanation(learner, summary="First version.")
    put_explanation(learner, summary="Second version.")
    client = learner.client()
    target = {"kind": "explanation", "created_at": first}

    assert client.post(RETELL, json=retell(target)).json()["entry"]["reference"].startswith("First version.")

    put_explanation(learner, summary="Third version.")
    assert client.post(RETELL, json=retell(target)).status_code == 409
    assert len(chat.calls) == 1


def test_a_trashed_explanation_or_branch_is_gone(learner, chat, point_id):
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
        assert client.post(RETELL, json=retell(target)).status_code == 409, target

    assert chat.calls == []
    assert_nothing_written(learner, point_id)


def test_another_users_note_and_point_answer_404(learner, other_learner, chat, point_id):
    put_named_note(learner)
    put_named_note(other_learner)
    target = point_branch(learner, point_id)
    put_tree(learner, f"notes/{TASK}", [card()])
    intruder = other_learner.client()

    assert intruder.post(RETELL, json=retell(target)).status_code == 404
    unknown_note = "/api/vibe-study/notes/someone-elses/retell"
    assert intruder.post(unknown_note, json=retell({"kind": "note_branch", "reply_id": "cardaaaa"})).status_code == 404
    assert chat.calls == []


def test_a_note_deleted_while_the_model_answers_gets_no_retelling(learner, chat, point_id):
    put_named_note(learner)
    target = point_branch(learner, point_id)
    client = learner.client()

    def delete_note() -> None:
        assert client.delete("/api/html_notes/task/task-one").status_code == 200
        assert client.delete("/api/html_notes/trash/note/task-one").status_code == 200

    chat.during = delete_note

    response = learner.client().post(RETELL, json=retell(target))

    assert response.status_code == 404, response.text
    assert_nothing_written(learner, point_id)


@pytest.mark.parametrize(
    "overrides",
    [{"retelling": "   "}, {"retelling": "x" * 4001}, {"language": "fr"}, {"model": ""}, {"target": {"kind": "note"}}],
)
def test_invalid_requests_are_refused_before_the_model_call(learner, chat, overrides):
    put_named_note(learner)

    body = retell({"kind": "note_branch", "reply_id": "cardaaaa"}) | overrides

    assert learner.client().post(RETELL, json=body).status_code == 422
    assert chat.calls == []
