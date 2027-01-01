"""Server-side turns for explanations, branches, follow-ups and retellings."""

from __future__ import annotations

import hashlib
import threading
import time
from concurrent.futures import ThreadPoolExecutor

import pytest

from app.agent_sessions import kinds, runtime, store
from app.gateway.errors import EndpointNotConfiguredError, UpstreamError
from app.kernel.artifacts import FileArtifactError
from app.llm import profile_service
from app.llm.endpoint_config_service import DispatchSelectionError
from app.notes import trash
from app.vibe_study.artifacts import VibeArtifacts
from app.vibe_study.schemas import StudyTurnRequest
from app.vibe_study.turns import KIND, VibeStudyTurnKind, request_payload
from tests.cheatsheet.conftest import Teacher, set_balance
from tests.vibe_study import conftest, turn_runner
from tests.vibe_study.turn_runner import (
    BASE,
    NOTE_CONTENT,
    TASK,
    TURNS,
    Reply,
    branch_reply,
    create_note,
    explanation_reply,
    open_turns,
    settled_event,
    steps_reply,
    submit,
    turn_body,
    usage_rows,
    wait_for_turn,
    wait_until,
)

SUMMARY = conftest.SUMMARY
RETELLING = conftest.RETELLING
RETELL = f"{BASE}/notes/{TASK}/retell"
POINTS = "/api/knowledge/points"
FORMAT_ERROR = "The explanation did not match the requested format. Try again or pick another model."
NOTE_DIGEST = hashlib.sha256(NOTE_CONTENT.encode()).hexdigest()
EXPLAIN_REPLY = explanation_reply(
    SUMMARY,
    [("TLB", "The CPU asks the TLB first."), ("Page table", "A miss walks the page table.")],
)


@pytest.fixture
def turns(configured_platform_provider, monkeypatch, tmp_path):
    monkeypatch.setattr(profile_service, "session_profile", lambda *args: None, raising=False)
    with turn_runner.serve_turns(configured_platform_provider, monkeypatch, tmp_path) as runner:
        yield runner


def explanation_of(client, task_id: str = TASK):
    response = client.get(f"{BASE}/notes/{task_id}/explanation")
    return response.json() if response.status_code == 200 else None


def tree_of(client, task_id: str = TASK):
    response = client.get(f"{BASE}/notes/{task_id}/tree")
    assert response.status_code == 200, response.text
    return response.json()


def point_tree_of(client, point_id: str):
    response = client.get(f"{BASE}/points/{point_id}/tree")
    assert response.status_code == 200, response.text
    return response.json()


def retell_entries(client, task_id: str = TASK):
    response = client.get(f"{BASE}/notes/{task_id}/retell")
    assert response.status_code == 200, response.text
    return response.json()["entries"]


def point_answers(client, point_id: str):
    response = client.get(f"{POINTS}/{point_id}")
    assert response.status_code == 200, response.text
    return response.json()["answers"]


def start_explain(client, task_id: str = TASK, **fields):
    return submit(client, task_id, {"kind": "explain"}, **fields)


def branch_action(
    reply_id: str,
    *,
    anchor: str = "address translation",
    source: str | None = "note",
    question: str | None = None,
    parent_id: str | None = None,
    point_id: str | None = None,
) -> dict:
    return {
        "kind": "branch",
        "point_id": point_id,
        "reply_id": reply_id,
        "parent_id": parent_id,
        "anchor": {"text": anchor, "source": source, "start": 0},
        "question": question,
    }


def retell_action(created_at: str, retelling: str = RETELLING) -> dict:
    return {
        "kind": "retell",
        "mode": "retell",
        "target": {"kind": "explanation", "created_at": created_at},
        "retelling": retelling,
        "language": "en",
    }


def assert_no_model_call(learner, turns) -> None:
    assert turns.records() == []
    assert turns.model.calls == []
    assert usage_rows(learner) == []


def test_an_explanation_runs_without_a_subscriber_and_records_its_usage(learner, turns):
    create_note(learner)
    turns.model.queue(EXPLAIN_REPLY)
    client = learner.client()

    response = start_explain(client, model="claude-opus-5-5", thinking="high", turn_id="turn0001")

    assert response.status_code == 201, response.text
    explanation = wait_until(lambda: explanation_of(client), message="stored explanation")
    assert explanation["summary"] == SUMMARY
    assert explanation["stale"] is False
    assert settled_event(client, "turn0001")["status"] == "completed"
    assert open_turns(client) == []
    assert store.get("turn0001", learner.clerk_user_id).provider == "pi"
    stored = VibeArtifacts(learner.username).read_explanation(TASK)
    assert stored["note_sha256"] == NOTE_DIGEST
    assert stored["generation_id"] == "turn0001"
    [record] = turns.wait_records(1)
    assert record["model"]["id"] == "claude-opus-5-5"
    assert record["model"]["effort"] == "high"
    assert record["model"]["max_tokens"] == 32768
    assert record["max_turns"] == 12
    assert record["budget"] == {"max_tool_result_chars": 20000, "max_context_chars": 360000}
    assert record["tools"] and record["mcp"] and record["gateway"]
    assert usage_rows(learner) == [("vibe_study", "vibe-study", None, "success")]


def test_an_explanation_over_seven_steps_rewrites_once_and_keeps_the_note_digest(learner, turns):
    create_note(learner)
    first = steps_reply("First draft.", 8)
    second = steps_reply("Second draft.", 7, prefix="Final")
    turns.model.queue(first, second)
    client = learner.client()

    response = start_explain(client, turn_id="turn0001")

    assert response.status_code == 201, response.text
    explanation = wait_until(lambda: explanation_of(client), message="rewritten explanation")
    assert explanation["summary"] == "Second draft."
    assert [step["term"] for step in explanation["steps"]] == [f"Final{index}" for index in range(1, 8)]
    stored = VibeArtifacts(learner.username).read_explanation(TASK)
    assert stored["note_sha256"] == NOTE_DIGEST
    records = turns.wait_records(2)
    rewrite = next(record for record in records if "<previous_reply>" in record["messages"][0]["content"])
    prompt = rewrite["messages"][0]["content"]
    assert "had 8 <step>" in prompt
    assert first in prompt
    assert len(turns.model.calls) == 2


def test_a_second_step_overflow_fails_and_keeps_the_stored_explanation(learner, turns):
    create_note(learner)
    original_created = conftest.put_explanation(learner, summary="Original explanation.")
    turns.model.queue(steps_reply("First draft.", 8), steps_reply("Second draft.", 8))
    client = learner.client()

    response = start_explain(client, turn_id="turn0001")

    assert response.status_code == 201, response.text
    turn = wait_for_turn(client, "turn0001", status="failed")
    assert turn["error"] == FORMAT_ERROR
    explanation = explanation_of(client)
    assert explanation["summary"] == "Original explanation."
    assert explanation["created_at"] == original_created
    assert len(turns.wait_records(2)) == 2
    assert len(turns.model.calls) == 2


def test_a_truncated_explanation_keeps_its_closed_steps(learner, turns):
    create_note(learner)
    truncated = (
        "<summary>Truncated summary.</summary>"
        '<step term="TLB">First closed step.</step>'
        '<step term="Page">Second closed step.</step>'
        '<step term="Open">Still writing'
    )
    turns.model.queue(Reply(truncated, stop_reason="length"))
    client = learner.client()

    response = start_explain(client, turn_id="turn0001")

    assert response.status_code == 201, response.text
    explanation = wait_until(lambda: explanation_of(client), message="truncated explanation")
    assert explanation["output_truncated"] is True
    assert explanation["mode"] == "steps"
    assert [step["term"] for step in explanation["steps"]] == ["TLB", "Page"]


def test_an_unreadable_explanation_fails_with_its_message_and_keeps_the_stored_one(learner, turns):
    create_note(learner)
    original_created = conftest.put_explanation(learner, summary="Original explanation.")
    turns.model.queue("Just prose without the requested tags.")
    client = learner.client()

    response = start_explain(client, turn_id="turn0001")

    assert response.status_code == 201, response.text
    turn = wait_for_turn(client, "turn0001", status="failed")
    assert turn["error"] == FORMAT_ERROR
    explanation = explanation_of(client)
    assert explanation["summary"] == "Original explanation."
    assert explanation["created_at"] == original_created
    assert len(turns.model.calls) == 1


def test_a_branch_then_a_follow_store_their_ids_and_carry_the_topic_and_history(learner, turns):
    create_note(learner)
    turns.model.queue(branch_reply("The **TLB** stores recent translations."), branch_reply("It avoids walking the page table."))
    client = learner.client()

    first = submit(client, TASK, branch_action("card0001", question="What is a TLB?"))
    assert first.status_code == 201, first.text
    wait_until(lambda: tree_of(client)["nodes"], message="stored branch card")
    follow = {
        "kind": "follow",
        "point_id": None,
        "reply_id": "turn0001",
        "card_id": "card0001",
        "question": "Why is it fast?",
    }
    second = submit(client, TASK, follow)
    assert second.status_code == 201, second.text
    tree = wait_until(
        lambda: tree_of(client) if tree_of(client)["nodes"][0]["follow_ups"] else None,
        message="stored follow-up",
    )

    node = tree["nodes"][0]
    assert (node["id"], node["question"]) == ("card0001", "What is a TLB?")
    assert node["answer"] == "The **TLB** stores recent translations."
    [answer] = node["follow_ups"]
    assert (answer["id"], answer["question"]) == ("turn0001", "Why is it fast?")
    assert answer["answer"] == "It avoids walking the page table."
    records = turns.wait_records(2)
    prompt = next(
        record["messages"][0]["content"]
        for record in records
        if "Why is it fast?" in record["messages"][0]["content"]
    )
    assert '"topic":"Memory"' in prompt
    assert "What is a TLB?" in prompt
    assert "The **TLB** stores recent translations." in prompt


def test_a_point_branch_without_a_parent_attaches_to_the_existing_root(learner, teacher, turns):
    create_note(learner)
    point_id = teacher.point("TLB")
    conftest.put_tree(
        learner,
        f"points/{point_id}",
        [conftest.card(card_id="root0001", anchor_text="TLB", answer="Root answer.", follow_ups=[])],
    )
    turns.model.queue(branch_reply("Child answer."))
    client = learner.client()

    response = submit(
        client,
        TASK,
        branch_action("child001", anchor="cache", source=None, question="Why child?", point_id=point_id),
        turn_id="turn0001",
    )

    assert response.status_code == 201, response.text
    tree = wait_until(
        lambda: point_tree_of(client, point_id) if len(point_tree_of(client, point_id)["nodes"]) == 2 else None,
        message="stored point branch",
    )
    child = next(node for node in tree["nodes"] if node["id"] == "child001")
    assert child["parent_id"] == "root0001"
    assert tree["nodes"][0]["id"] == "root0001"
    prompt = turns.wait_records(1)[0]["messages"][0]["content"]
    assert '"topic":"TLB"' in prompt


@pytest.mark.parametrize("same_turn_id", [True, False], ids=["same-turn-id", "other-turn-id"])
def test_resubmitting_a_running_operation_returns_the_first_turn(learner, turns, same_turn_id):
    create_note(learner)
    turns.model.queue(Reply(EXPLAIN_REPLY, hold=True))
    client = learner.client()
    first = start_explain(client, turn_id="turn0001")
    assert first.status_code == 201, first.text
    turns.wait_calls(1)

    second = start_explain(client, turn_id="turn0001" if same_turn_id else "turn0002")

    assert second.status_code == 200, second.text
    assert second.json()["id"] == "turn0001"
    assert second.json()["status"] == "running"
    turns.release.set()
    wait_until(lambda: explanation_of(client), message="explanation")
    assert len(turns.model.calls) == 1
    assert len(turns.records()) == 1
    assert settled_event(client, "turn0001")["status"] == "completed"
    assert open_turns(client) == []


def test_two_concurrent_submissions_of_one_operation_use_one_model_call(learner, turns):
    create_note(learner)
    turns.model.queue(Reply(EXPLAIN_REPLY, hold=True))
    barrier = threading.Barrier(2)

    def submit_one(turn_id: str):
        client = learner.client()
        barrier.wait(timeout=5)
        return start_explain(client, turn_id=turn_id)

    with ThreadPoolExecutor(max_workers=2) as pool:
        futures = [pool.submit(submit_one, "turn0001"), pool.submit(submit_one, "turn0002")]
        responses = [future.result(timeout=15) for future in futures]

    assert sorted(response.status_code for response in responses) == [200, 201]
    assert len({response.json()["id"] for response in responses}) == 1
    turns.wait_calls(1)
    turns.release.set()
    client = learner.client()
    wait_until(lambda: explanation_of(client), message="explanation")
    assert len(turns.model.calls) == 1
    assert len(turns.records()) == 1
    assert settled_event(client, responses[0].json()["id"])["status"] == "completed"
    assert open_turns(client) == []


@pytest.mark.parametrize("how", ["resubmit", "save"])
def test_a_retelling_save_failure_keeps_its_output_and_retries_without_a_model_call(
    learner, teacher, turns, monkeypatch, how
):
    create_note(learner)
    point_id = teacher.point("TLB")
    created_at = conftest.put_explanation(learner)
    original = VibeArtifacts.write_retells

    def fail(self, *args, **kwargs):
        raise FileArtifactError("disk full")

    monkeypatch.setattr(VibeArtifacts, "write_retells", fail)
    turns.model.queue(conftest.judgement())
    client = learner.client()
    response = submit(client, TASK, retell_action(created_at), turn_id="turn0001")
    assert response.status_code == 201, response.text

    turn = wait_for_turn(client, "turn0001", status="completed")

    assert turn["save_error"] == "disk full"
    assert turn["output"]["recording"] is None
    assert turn["output"]["entry"]["id"] == "turn0001"
    assert retell_entries(client) == []
    assert point_answers(client, point_id) == []
    monkeypatch.setattr(VibeArtifacts, "write_retells", original)
    if how == "resubmit":
        # The model that wrote the answer has since been removed from the endpoint.
        retried = submit(client, TASK, retell_action(created_at), turn_id="turn0002", model="removed-model")
    else:
        retried = client.post(f"{TURNS}/turn0001/save")

    assert retried.status_code == 200, retried.text
    body = retried.json()
    assert (body["id"], body["save_error"]) == ("turn0001", None)
    assert body["output"]["recording"] == {"kind": "recorded", "count": 1}
    assert [entry["id"] for entry in retell_entries(client)] == ["turn0001"]
    assert len(point_answers(client, point_id)) == 1
    assert open_turns(client) == []
    assert len(turns.model.calls) == 1
    assert len(turns.records()) == 1


def test_changing_the_retelling_submits_a_new_turn_and_calls_the_model_again(
    learner, teacher, turns, monkeypatch
):
    create_note(learner)
    point_id = teacher.point("TLB")
    created_at = conftest.put_explanation(learner)
    original = VibeArtifacts.write_retells

    def fail(self, *args, **kwargs):
        raise FileArtifactError("disk full")

    monkeypatch.setattr(VibeArtifacts, "write_retells", fail)
    turns.model.queue(conftest.judgement(), conftest.judgement())
    client = learner.client()
    first = submit(client, TASK, retell_action(created_at), turn_id="turn0001")
    assert first.status_code == 201, first.text
    wait_for_turn(client, "turn0001", status="completed")
    assert point_answers(client, point_id) == []
    monkeypatch.setattr(VibeArtifacts, "write_retells", original)

    changed = "The TLB keeps recent translations close to the CPU."
    second = submit(client, TASK, retell_action(created_at, changed), turn_id="turn0002")

    assert second.status_code == 201, second.text
    assert second.json()["id"] == "turn0002"
    entries = wait_until(lambda: retell_entries(client) or None, message="saved retelling")
    assert [(entry["id"], entry["retelling"]) for entry in entries] == [("turn0002", changed)]
    assert len(turns.wait_calls(2)) == 2
    assert len(turns.wait_records(2)) == 2
    assert settled_event(client, "turn0002")["status"] == "completed"
    assert open_turns(client) == []


def test_an_unsaved_explanation_is_saved_again_and_leaves_the_list(learner, turns, monkeypatch):
    create_note(learner)
    original = VibeArtifacts.write_explanation

    def fail(self, *args, **kwargs):
        raise FileArtifactError("disk full")

    monkeypatch.setattr(VibeArtifacts, "write_explanation", fail)
    turns.model.queue(EXPLAIN_REPLY)
    client = learner.client()
    response = start_explain(client, turn_id="turn0001")
    assert response.status_code == 201, response.text

    turn = wait_for_turn(client, "turn0001", status="completed")

    assert turn["save_error"] == "disk full"
    assert turn["output"]["summary"] == SUMMARY
    assert turn["output"]["generation_id"] == "turn0001"
    assert explanation_of(client) is None
    failed = client.post(f"{TURNS}/turn0001/save")
    assert failed.status_code == 503 and failed.json()["detail"] == "disk full"
    monkeypatch.setattr(VibeArtifacts, "write_explanation", original)

    saved = client.post(f"{TURNS}/turn0001/save")

    assert saved.status_code == 200, saved.text
    body = saved.json()
    assert (body["id"], body["save_error"]) == ("turn0001", None)
    assert body["output"]["summary"] == SUMMARY
    assert explanation_of(client)["summary"] == SUMMARY
    assert open_turns(client) == []
    assert client.post(f"{TURNS}/turn0001/save").status_code == 404


def test_an_unsaved_branch_is_saved_again_and_leaves_the_list(learner, turns, monkeypatch):
    create_note(learner)
    original = VibeArtifacts.write_tree

    def fail(self, *args, **kwargs):
        raise FileArtifactError("disk full")

    monkeypatch.setattr(VibeArtifacts, "write_tree", fail)
    turns.model.queue(branch_reply("The **TLB** caches translations."))
    client = learner.client()
    response = submit(client, TASK, branch_action("card0001", question="How?"), turn_id="turn0001")
    assert response.status_code == 201, response.text

    turn = wait_for_turn(client, "turn0001", status="completed")

    assert turn["save_error"] == "disk full"
    assert turn["output"]["answer"] == "The **TLB** caches translations."
    assert tree_of(client)["nodes"] == []
    failed = client.post(f"{TURNS}/turn0001/save")
    assert failed.status_code == 503 and failed.json()["detail"] == "disk full"
    monkeypatch.setattr(VibeArtifacts, "write_tree", original)

    saved = client.post(f"{TURNS}/turn0001/save")

    assert saved.status_code == 200, saved.text
    body = saved.json()
    assert (body["id"], body["save_error"]) == ("turn0001", None)
    tree = tree_of(client)
    assert [(node["id"], node["answer"]) for node in tree["nodes"]] == [("card0001", "The **TLB** caches translations.")]
    assert open_turns(client) == []
    assert client.post(f"{TURNS}/turn0001/save").status_code == 404


def test_regenerating_an_unsaved_explanation_saves_it_before_the_new_turn(learner, turns, monkeypatch):
    create_note(learner)
    original = VibeArtifacts.write_explanation

    def fail(self, *args, **kwargs):
        raise FileArtifactError("disk full")

    monkeypatch.setattr(VibeArtifacts, "write_explanation", fail)
    turns.model.queue(EXPLAIN_REPLY)
    client = learner.client()
    first = start_explain(client, turn_id="turn0001")
    assert first.status_code == 201, first.text
    first_turn = wait_for_turn(client, "turn0001", status="completed")
    assert first_turn["save_error"] == "disk full"
    assert explanation_of(client) is None
    monkeypatch.setattr(VibeArtifacts, "write_explanation", original)
    turns.model.queue(explanation_reply("Second explanation.", [("TLB", "Cached.")]))

    second = start_explain(client, turn_id="turn0002")

    assert second.status_code == 201, second.text

    def regenerated():
        stored = explanation_of(client)
        return stored if stored and stored["summary"] == "Second explanation." else None

    explanation = wait_until(regenerated, message="regenerated explanation")
    assert (explanation["previous"] or {}).get("summary") == SUMMARY
    assert settled_event(client, "turn0002")["status"] == "completed"
    assert open_turns(client) == []
    assert len(turns.wait_calls(2)) == 2
    assert len(turns.wait_records(2)) == 2


def test_stopping_a_regenerated_explanation_keeps_the_unsaved_one_stored(learner, turns, monkeypatch):
    create_note(learner)
    original = VibeArtifacts.write_explanation

    def fail(self, *args, **kwargs):
        raise FileArtifactError("disk full")

    monkeypatch.setattr(VibeArtifacts, "write_explanation", fail)
    turns.model.queue(EXPLAIN_REPLY)
    client = learner.client()
    first = start_explain(client, turn_id="turn0001")
    assert first.status_code == 201, first.text
    assert wait_for_turn(client, "turn0001", status="completed")["save_error"] == "disk full"
    monkeypatch.setattr(VibeArtifacts, "write_explanation", original)
    turns.model.queue(Reply(explanation_reply("Second explanation.", [("TLB", "Cached.")]), hold=True))

    second = start_explain(client, turn_id="turn0002")

    assert second.status_code == 201, second.text
    turns.wait_calls(2)
    dropped = client.delete(f"{TURNS}/turn0002")

    assert dropped.status_code == 204
    assert settled_event(client, "turn0002")["status"] == "stopped"
    explanation = explanation_of(client)
    assert explanation is not None, "The unsaved explanation was lost"
    assert explanation["summary"] == SUMMARY
    assert open_turns(client) == []
    turns.release.set()


def test_regenerating_while_the_unsaved_explanation_cannot_be_stored_is_refused(
    learner, turns, monkeypatch
):
    create_note(learner)
    original = VibeArtifacts.write_explanation

    def fail(self, *args, **kwargs):
        raise FileArtifactError("disk full")

    monkeypatch.setattr(VibeArtifacts, "write_explanation", fail)
    turns.model.queue(EXPLAIN_REPLY)
    client = learner.client()
    first = start_explain(client, turn_id="turn0001")
    assert first.status_code == 201, first.text
    assert wait_for_turn(client, "turn0001", status="completed")["save_error"] == "disk full"

    second = start_explain(client, turn_id="turn0002")

    assert second.status_code == 503
    assert second.json()["detail"] == "disk full"
    assert len(turns.model.calls) == 1
    assert len(turns.records()) == 1
    assert [
        (item["id"], item["status"], item["save_error"]) for item in open_turns(client)
    ] == [("turn0001", "completed", "disk full")]
    monkeypatch.setattr(VibeArtifacts, "write_explanation", original)
    assert explanation_of(client) is None


def test_a_follow_up_saves_an_unsaved_answer_of_the_same_card_first(learner, turns, monkeypatch):
    create_note(learner)
    conftest.put_tree(
        learner,
        f"notes/{TASK}",
        [conftest.card(card_id="card0001", follow_ups=[])],
    )
    original = VibeArtifacts.write_tree

    def fail(self, *args, **kwargs):
        raise FileArtifactError("disk full")

    monkeypatch.setattr(VibeArtifacts, "write_tree", fail)
    turns.model.queue(branch_reply("First follow-up."))
    client = learner.client()
    first = submit(
        client,
        TASK,
        {"kind": "follow", "point_id": None, "reply_id": "reply0001", "card_id": "card0001", "question": "Why?"},
        turn_id="turn0001",
    )
    assert first.status_code == 201, first.text
    assert wait_for_turn(client, "turn0001", status="completed")["save_error"] == "disk full"
    assert tree_of(client)["nodes"][0]["follow_ups"] == []
    monkeypatch.setattr(VibeArtifacts, "write_tree", original)
    turns.model.queue(branch_reply("Second follow-up."))

    second = submit(
        client,
        TASK,
        {"kind": "follow", "point_id": None, "reply_id": "reply0002", "card_id": "card0001", "question": "And then?"},
        turn_id="turn0002",
    )

    assert second.status_code == 201, second.text
    assert settled_event(client, "turn0002")["status"] == "completed"
    assert [item["answer"] for item in tree_of(client)["nodes"][0]["follow_ups"]] == [
        "First follow-up.",
        "Second follow-up.",
    ]
    assert open_turns(client) == []
    assert len(turns.wait_calls(2)) == 2
    assert len(turns.wait_records(2)) == 2


def test_deleting_a_running_turn_stops_it_and_keeps_the_stored_results(learner, turns):
    create_note(learner)
    original_created = conftest.put_explanation(learner, summary="Kept explanation.")
    conftest.put_tree(
        learner,
        f"notes/{TASK}",
        [conftest.card(card_id="keep0001", answer="Kept answer.", follow_ups=[])],
    )
    turns.model.queue(Reply(EXPLAIN_REPLY, hold=True))
    client = learner.client()
    response = start_explain(client, turn_id="turn0001")
    assert response.status_code == 201, response.text
    turns.wait_calls(1)

    dropped = client.delete(f"{TURNS}/turn0001")

    assert dropped.status_code == 204
    assert settled_event(client, "turn0001")["status"] == "stopped"
    assert open_turns(client) == []
    wait_until(lambda: turns.exits(), message="stopped session exit")
    assert client.delete(f"{TURNS}/turn0001").status_code == 204
    explanation = explanation_of(client)
    assert explanation["summary"] == "Kept explanation."
    assert explanation["created_at"] == original_created
    tree = tree_of(client)
    assert tree["version"] == 1 and [node["id"] for node in tree["nodes"]] == ["keep0001"]
    turns.release.set()


def test_ignoring_the_latest_failed_turn_clears_older_failed_turns_of_the_same_operation(learner, turns):
    create_note(learner)
    turns.model.queue("No tags.", "Still no tags.")
    client = learner.client()
    first = start_explain(client, turn_id="turn0001")
    assert first.status_code == 201, first.text
    wait_for_turn(client, "turn0001", status="failed")
    second = start_explain(client, turn_id="turn0002")
    assert second.status_code == 201, second.text

    turn = wait_for_turn(client, "turn0002", status="failed")

    assert [item["id"] for item in open_turns(client)] == ["turn0002"]
    assert turn["error"] == FORMAT_ERROR
    assert client.delete(f"{TURNS}/turn0002").status_code == 204
    assert open_turns(client) == []
    assert len(turns.model.calls) == 2


def test_deleting_all_turns_stops_the_learners_runs_and_leaves_another_learners_running(
    learner, other_learner, turns
):
    create_note(learner)
    create_note(other_learner, task_id="other-note")
    reply = Reply(EXPLAIN_REPLY, hold=True)
    turns.model.queue(reply, reply)
    client = learner.client()
    other_client = other_learner.client()
    first = start_explain(client, turn_id="turn0001")
    second = start_explain(other_client, task_id="other-note", turn_id="turn0002")
    assert first.status_code == 201 and second.status_code == 201
    turns.wait_calls(2)
    assert {item["id"] for item in open_turns(client)} == {"turn0001"}
    assert {item["id"] for item in open_turns(other_client)} == {"turn0002"}

    stopped = client.delete(TURNS)

    assert stopped.status_code == 204
    assert settled_event(client, "turn0001")["status"] == "stopped"
    assert open_turns(client) == []
    other_turns = open_turns(other_client)
    assert [item["id"] for item in other_turns] == ["turn0002"]
    assert other_turns[0]["status"] == "running"
    turns.release.set()
    wait_until(lambda: explanation_of(other_client, "other-note"), message="other learner explanation")
    assert explanation_of(client) is None
    assert settled_event(other_client, "turn0002")["status"] == "completed"
    assert open_turns(other_client) == []


def test_deleting_a_note_stops_its_explanation_and_its_point_branch(learner, teacher, turns):
    create_note(learner)
    point_id = teacher.point("TLB")
    reply = Reply(EXPLAIN_REPLY, hold=True)
    turns.model.queue(reply, Reply(branch_reply("Branch answer."), hold=True))
    client = learner.client()
    explain = start_explain(client, turn_id="turn0001")
    branch = submit(
        client,
        TASK,
        branch_action("card0001", anchor="TLB", source=None, question="How?", point_id=point_id),
        turn_id="turn0002",
    )
    assert explain.status_code == 201 and branch.status_code == 201
    turns.wait_calls(2)
    assert {item["id"] for item in open_turns(client)} == {"turn0001", "turn0002"}

    deleted = client.delete(f"/api/html_notes/task/{TASK}")

    assert deleted.status_code == 200, deleted.text
    for turn_id in ("turn0001", "turn0002"):
        assert settled_event(client, turn_id)["status"] == "stopped"
    assert open_turns(client) == []
    turns.release.set()


def test_batch_deleting_a_note_stops_its_explanation_and_its_point_branch(learner, teacher, turns):
    task_id = "task-two"
    create_note(learner, task_id=task_id)
    point_id = teacher.point("TLB")
    turns.model.queue(Reply(EXPLAIN_REPLY, hold=True), Reply(branch_reply("Branch answer."), hold=True))
    client = learner.client()
    explain = submit(client, task_id, {"kind": "explain"}, turn_id="turn0001")
    branch = submit(
        client,
        task_id,
        branch_action("card0001", anchor="TLB", source=None, question="How?", point_id=point_id),
        turn_id="turn0002",
    )
    assert explain.status_code == 201 and branch.status_code == 201
    turns.wait_calls(2)
    assert {item["id"] for item in open_turns(client)} == {"turn0001", "turn0002"}

    deleted = client.post("/api/html_notes/batch", json={"action": "delete", "task_ids": [task_id]})

    assert deleted.status_code == 200, deleted.text
    assert deleted.json()["results"] == [{"task_id": task_id, "ok": True, "changed": True}]
    for turn_id in ("turn0001", "turn0002"):
        assert settled_event(client, turn_id)["status"] == "stopped"
    assert open_turns(client) == []
    turns.release.set()


def test_another_learners_note_is_404_before_any_model_call(learner, other_learner, turns):
    create_note(other_learner, task_id="other-note")
    client = learner.client()

    response = submit(client, "other-note", {"kind": "explain"})

    assert response.status_code == 404
    assert response.json()["detail"] == "Note not found"
    assert_no_model_call(learner, turns)


def test_another_learners_point_is_404_before_any_model_call(learner, other_learner, knowledge, turns):
    create_note(learner)
    point_id = Teacher(knowledge, other_learner.clerk_user_id).point("Other point")
    client = learner.client()

    response = submit(
        client, TASK, branch_action("card0001", anchor="Other point", question="Why?", point_id=point_id)
    )

    assert response.status_code == 404
    assert response.json()["detail"] == "Knowledge point not found"
    assert_no_model_call(learner, turns)


def test_a_missing_parent_card_is_409_before_any_model_call(learner, turns):
    create_note(learner)
    client = learner.client()

    response = submit(
        client,
        TASK,
        branch_action("card0001", anchor="TLB", question="Why?", parent_id="missing1"),
    )

    assert response.status_code == 409
    assert response.json()["detail"] == "The card this request belongs to was deleted."
    assert_no_model_call(learner, turns)


def test_a_replaced_retell_target_is_409_before_any_model_call(learner, turns):
    create_note(learner)
    first = conftest.put_explanation(learner, summary="First explanation.")
    time.sleep(0.001)
    conftest.put_explanation(learner, summary="Second explanation.")
    time.sleep(0.001)
    conftest.put_explanation(learner, summary="Third explanation.")
    client = learner.client()

    response = submit(client, TASK, retell_action(first))

    assert response.status_code == 409
    assert response.json()["detail"] == "The content being retold changed or was removed"
    assert_no_model_call(learner, turns)


def test_a_negative_balance_fails_the_turn_before_any_model_call(learner, turns):
    create_note(learner)
    set_balance(learner.clerk_user_id, -1)
    client = learner.client()

    response = start_explain(client, turn_id="turn0001")

    assert response.status_code == 201, response.text
    turn = wait_for_turn(client, "turn0001", status="failed")
    assert turn["error_kind"] == "insufficient_tokens"
    assert "余额不足" in turn["error"]
    assert_no_model_call(learner, turns)


def test_a_note_deleted_while_the_model_answers_leaves_no_saved_answer(learner, turns):
    create_note(learner)
    turns.model.queue(Reply(EXPLAIN_REPLY, hold=True))
    client = learner.client()
    response = start_explain(client, turn_id="turn0001")
    assert response.status_code == 201, response.text
    turns.wait_calls(1)

    deleted = client.delete(f"/api/html_notes/task/{TASK}")

    assert deleted.status_code == 200, deleted.text
    turns.release.set()
    assert settled_event(client, "turn0001")["status"] == "stopped"
    artifacts = VibeArtifacts(learner.username)
    assert artifacts.read_explanation(TASK) is None
    assert artifacts.read_tree(TASK, scope="note") is None
    restored = client.post(f"/api/html_notes/trash/note/{TASK}/restore")
    assert restored.status_code == 200, restored.text
    assert explanation_of(client) is None
    assert tree_of(client) == {"task_id": TASK, "version": 0, "nodes": []}
    assert len(turns.model.calls) == 1


def test_purge_expired_settles_an_expired_vibe_study_turn(learner, turns, monkeypatch):
    create_note(learner)
    client = learner.client()
    body = turn_body(TASK, {"kind": "explain"}, turn_id="turn0001")
    request = request_payload(TASK, StudyTurnRequest.model_validate(body))
    store.start(
        turn_id="turn0001",
        session_id="vibe:expired",
        conversation_id=None,
        clerk_user_id=learner.clerk_user_id,
        kind=KIND,
        provider="pi",
        request=request,
        owner="api:gone",
    )
    with store.transaction() as tx:
        tx.execute(
            """UPDATE agent_turns
            SET created_at = CURRENT_TIMESTAMP - INTERVAL '60 seconds',
                heartbeat_at = CURRENT_TIMESTAMP - INTERVAL '60 seconds'
            WHERE id = 'turn0001'"""
        )

    # The scheduled purge can run in a worker that has loaded no routes.
    monkeypatch.setattr(kinds, "_kinds", {})
    outcome = trash.purge_expired()

    assert (outcome.purged, outcome.failed) == (0, 0)
    turn = store.get("turn0001")
    assert turn is not None and turn.status == "failed" and turn.lost is True
    assert turn.result["error"] == runtime.INTERRUPTED
    assert [
        (item["id"], item["status"], item["lost"], item["error"]) for item in open_turns(client)
    ] == [("turn0001", "failed", True, runtime.INTERRUPTED)]


def test_a_model_missing_from_the_endpoint_is_rejected_before_any_turn(learner, turns):
    create_note(learner)
    client = learner.client()

    response = submit(
        client,
        TASK,
        {"kind": "explain"},
        turn_id="turn0001",
        provider="builtin",
        model="missing-model",
    )

    assert response.status_code == 422, response.text
    detail = response.json()["detail"]
    assert (detail["code"], detail["endpoint_id"], detail["model"]) == (
        "model_unavailable",
        "builtin",
        "missing-model",
    )
    assert store.get("turn0001", learner.clerk_user_id) is None
    assert_no_model_call(learner, turns)


def test_turn_failure_explains_self_hosted_gateway_errors(self_hosted_edition):
    kind = VibeStudyTurnKind()
    upstream = UpstreamError("Upstream returned HTTP 503", upstream_status=503, detail="secret upstream body")
    rejected = kind.failure(upstream)
    assert rejected is not None
    assert rejected.message == "Upstream returned HTTP 503"
    assert "secret upstream body" not in rejected.message
    assert rejected.client_error is False

    missing = EndpointNotConfiguredError("Lab is not configured. Add its API key in Settings → Models.")
    rejected = kind.failure(missing)
    assert rejected is not None and rejected.message == str(missing) and rejected.client_error is True

    missing_model = DispatchSelectionError("model_unavailable", "lab", "removed")
    rejected = kind.failure(missing_model)
    assert rejected is not None and rejected.message == str(missing_model) and rejected.client_error is True


def test_turn_failure_hides_upstream_reasons_on_the_hosted_edition():
    upstream = UpstreamError("Upstream returned HTTP 503", upstream_status=503, detail="secret upstream body")
    assert VibeStudyTurnKind().failure(upstream) is None
