"""HTTP contract of saved retellings under /api/vibe-study/notes/{task_id}/retell."""

from __future__ import annotations

import threading
import time

from fastapi.testclient import TestClient

from app.kernel.artifacts import FileArtifactError
from app.main import app
from app.vibe_study.artifacts import VibeArtifacts
from tests.vibe_study.conftest import (
    CARD_ANSWER,
    REFERENCE,
    TASK,
    TURN_ANSWER,
    card,
    put_explanation,
    put_named_note,
    put_tree,
    retell,
)

PATH = f"/api/vibe-study/notes/{TASK}/retell"
NOTE_CARD = {"kind": "note_branch", "reply_id": "cardaaaa"}


def note_with_card(learner) -> None:
    put_named_note(learner)
    put_tree(learner, f"notes/{TASK}", [card()])


def entry_saved_earlier(**overrides) -> dict:
    """The stored shape of entries already on disk, comparison included or not."""
    entry = {
        "id": "0123456789abcdef",
        "created_at": "2026-12-01T10:00:00+00:00",
        "mode": "retell",
        "retelling": "It caches translations.",
        "stem": "用你自己的话复述笔记《Memory》的核心思路。",
        "reference": REFERENCE,
        "verdict": {"correct": True, "error_cause": None, "feedback": "Yes.", "comparison": None},
    }
    entry.update(overrides)
    return entry


def retellings(client: TestClient, **params) -> list[str]:
    response = client.get(PATH, params=params)
    assert response.status_code == 200, response.text
    return [item["retelling"] for item in response.json()["entries"]]


def test_retell_endpoints_require_authentication():
    anonymous = TestClient(app)

    assert anonymous.get(PATH).status_code == 401
    assert anonymous.post(PATH, json=retell(NOTE_CARD)).status_code == 401


def test_a_retelling_is_read_back_with_its_comparison_and_filtered_by_mode(learner, chat):
    note_with_card(learner)
    client = learner.client()
    first = client.post(PATH, json=retell(NOTE_CARD, retelling="It keeps recent translations.")).json()["entry"]
    client.post(PATH, json=retell(NOTE_CARD, mode="self-test", retelling="Self: keeps recent translations."))

    body = client.get(PATH).json()

    assert body["task_id"] == TASK and body["entries"][1] == first
    assert first["verdict"]["comparison"]["items"][0]["said"] == "keeps recent translations"
    assert retellings(client, mode="self-test") == ["Self: keeps recent translations."]


def test_the_newest_retellings_are_kept_up_to_the_limit(learner, chat, monkeypatch):
    monkeypatch.setattr("app.vibe_study.retell.MAX_RETELL_ENTRIES", 2)
    note_with_card(learner)
    client = learner.client()

    for index in range(3):
        response = client.post(PATH, json=retell(NOTE_CARD, retelling=f"{index}: keeps recent translations"))
        assert response.status_code == 201

    assert retellings(client) == [f"{index}: keeps recent translations" for index in (2, 1)]


def test_entries_saved_earlier_are_listed_for_their_target(learner):
    put_named_note(learner)
    put_tree(learner, f"notes/{TASK}", [card()])
    created_at = put_explanation(learner)
    VibeArtifacts(learner.username).write_retells(
        TASK,
        {
            "version": 1,
            "entries": [
                entry_saved_earlier(retelling="About the explanation"),
                entry_saved_earlier(retelling="About the card", reference=CARD_ANSWER),
                entry_saved_earlier(retelling="About the follow-up", reference=TURN_ANSWER),
            ],
        },
    )
    client = learner.client()

    assert retellings(client, kind="explanation", created_at=created_at) == ["About the explanation"]
    assert retellings(client, **NOTE_CARD) == ["About the card"]
    assert retellings(client, kind="note_branch", reply_id="turnaaaa") == ["About the follow-up"]


def test_another_user_cannot_read_retellings(learner, other_learner, teacher):
    put_named_note(learner)
    put_named_note(other_learner, "theirs")
    VibeArtifacts(learner.username).write_retells(TASK, {"version": 1, "entries": [entry_saved_earlier()]})
    point = teacher.point("TLB")
    intruder = other_learner.client()

    assert intruder.get(PATH).status_code == 404
    assert intruder.post(PATH, json=retell(NOTE_CARD)).status_code == 404
    foreign_point = {"kind": "point_branch", "point_id": point, "reply_id": "cardaaaa"}
    assert intruder.get("/api/vibe-study/notes/theirs/retell", params=foreign_point).status_code == 404


def test_unreadable_retellings_preserve_the_history(learner, chat, failing_storage):
    note_with_card(learner)
    client = learner.client()
    for take in ("First", "Second"):
        body = retell(NOTE_CARD, retelling=f"{take}: keeps recent translations")
        assert client.post(PATH, json=body).status_code == 201
    saved = client.get(PATH).json()["entries"]
    assert len(saved) == 2
    calls = len(chat.calls)
    answer = retell(NOTE_CARD)

    with failing_storage("GetObject", f"/vibe_study/retells/{TASK}.json"):
        read = client.get(PATH)
        write = client.post(PATH, json=answer)
        assert (read.status_code, write.status_code) == (503, 503)
        assert len(chat.calls) == calls

    assert client.get(PATH).json()["entries"] == saved
    retry = client.post(PATH, json=answer)
    assert retry.status_code == 201
    assert len(chat.calls) == calls + 1
    assert client.get(PATH).json()["entries"] == [retry.json()["entry"], *saved]


def test_a_failed_write_returns_503_and_records_nothing(learner, chat, teacher, monkeypatch):
    note_with_card(learner)
    point = teacher.point("TLB")
    client = learner.client()
    client.post(PATH, json=retell({"kind": "note_branch", "reply_id": "turnaaaa"}, retelling="keeps recent translations"))

    def fail(self, task_id, document):
        raise FileArtifactError("storage down")

    monkeypatch.setattr(VibeArtifacts, "write_retells", fail)
    failed = client.post(PATH, json=retell(NOTE_CARD))

    assert failed.status_code == 503
    assert retellings(client) == ["keeps recent translations"]
    assert client.get(f"/api/knowledge/points/{point}").json()["answers"] == []


def test_retellings_saved_from_two_sessions_are_both_kept(learner, chat, monkeypatch):
    from app.vibe_study import artifacts as artifacts_module

    note_with_card(learner)
    monkeypatch.setattr(artifacts_module, "_get_task_lock", lambda *_: threading.Lock())
    original_read = VibeArtifacts.read_retells

    def linger(self, task_id):
        stored = original_read(self, task_id)
        time.sleep(0.3)
        return stored

    monkeypatch.setattr(VibeArtifacts, "read_retells", linger)
    start = threading.Barrier(2)
    responses: dict[str, int] = {}
    sessions = ("One keeps recent translations", "Two keeps recent translations")

    def save(retelling: str) -> None:
        client = learner.client()
        start.wait(timeout=10)
        responses[retelling] = client.post(PATH, json=retell(NOTE_CARD, retelling=retelling)).status_code

    threads = [threading.Thread(target=save, args=(retelling,)) for retelling in sessions]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join(timeout=30)

    assert responses == dict.fromkeys(sessions, 201)
    assert sorted(retellings(learner.client())) == sorted(sessions)
