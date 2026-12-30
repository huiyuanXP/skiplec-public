"""HTTP contract of /api/progress on real storage: notes in object storage, rows in Postgres, real knowledge points."""

from __future__ import annotations

import io
from unittest.mock import MagicMock

import pytest
from botocore.exceptions import ClientError
from fastapi.testclient import TestClient
from sqlalchemy import text

from app.core.db import engine
from app.kernel.operations import OperationCaller, OperationError, execute_operation
from app.learning.chapters import MAX_CHAPTERS
from app.learning.progress_merge import note_digest
from app.learning.progress_routes import get_progress_store
from app.learning.progress_store import ProgressStoreError
from app.main import app
from app.notes import note_helpers, trash

PREFIX = "/api/progress"
NOTE = """# Virtual memory

## Paging
The TLB caches translations. A page table maps pages.

## Replacement
LRU evicts the least recently used page.
"""

NOTE_DIGEST = note_digest(NOTE)


@pytest.fixture(autouse=True)
def clean_progress(learners):
    yield
    owners = {"a": learners[0].clerk_user_id, "b": learners[1].clerk_user_id}
    with engine.begin() as connection:
        for table in ("note_chapter_progress", "note_reading_progress"):
            connection.execute(text(f"DELETE FROM {table} WHERE clerk_user_id IN (:a, :b)"), owners)


def report(
    client: TestClient,
    task_id: str,
    furthest: float,
    chapters: dict[int, float],
    *,
    digest: str | None = NOTE_DIGEST,
    **extra,
):
    body = {
        "furthest_fraction": furthest,
        "chapter_count": 2,
        "chapters": [{"index": index, "read_fraction": fraction} for index, fraction in chapters.items()],
        **extra,
    }
    if digest is not None:
        body["note_digest"] = digest
    return client.put(f"{PREFIX}/notes/{task_id}/reading", json=body)


def test_endpoints_require_authentication(learner):
    anonymous = TestClient(app)

    assert anonymous.put(f"{PREFIX}/notes/x/reading", json={"furthest_fraction": 0.1}).status_code == 401
    assert anonymous.get(f"{PREFIX}/notes/x").status_code == 401
    assert anonymous.get(f"{PREFIX}/courses").status_code == 401
    assert anonymous.get(f"{PREFIX}/courses/c0000000-0000-4000-8000-000000000001").status_code == 401


def test_a_report_is_stored_and_read_back_per_chapter(learner, teacher):
    learner.put_note("lecture-1", NOTE)
    tlb = teacher.point("TLB")
    teacher.answer(tlb)
    client = learner.client()

    assert report(client, "lecture-1", 0.6, {0: 1.0, 1: 0.3}).status_code == 200
    body = client.get(f"{PREFIX}/notes/lecture-1").json()

    assert body["opened"] is True and body["furthest_fraction"] == 0.6
    assert body["note_digest"] == NOTE_DIGEST
    paging, replacement = body["chapters"]
    assert (paging["title"], paging["read_fraction"], paging["read_status"]) == ("Paging", 1.0, "done")
    assert (replacement["title"], replacement["read_status"]) == ("Replacement", "in_progress")
    assert [p["term"] for p in paging["points"]] == ["TLB"]
    assert paging["points"][0]["verified"] is True and paging["to_verify"] is False
    assert paging["quiz"] is None and replacement["quiz"] is None
    assert replacement["to_verify"] is True
    assert body["summary"]["total"] == 2 and 0 < body["summary"]["completion"] < 1


def test_the_report_answers_with_everything_read_so_far(learner):
    learner.put_note("lecture-1", NOTE)
    client = learner.client()
    report(client, "lecture-1", 0.5, {0: 0.8})

    response = report(client, "lecture-1", 0.3, {0: 0.2, 1: 0.4})

    assert response.json() == {
        "success": True,
        "furthest_fraction": 0.5,
        "note_digest": NOTE_DIGEST,
        "chapters": [{"index": 0, "read_fraction": 0.8}, {"index": 1, "read_fraction": 0.4}],
    }


def test_only_structure_refreshes_wait_for_the_note_lock(learner, monkeypatch):
    from app.notes import note_store
    from app.persistence.locking import NamedLockTimeout

    learner.put_note("lecture-1", NOTE)
    client = learner.client()
    assert report(client, "lecture-1", 0.3, {0: 0.3}).status_code == 200

    def busy(name, *, timeout):
        assert name == f"note:{learner.username}:lecture-1"
        assert timeout == note_store.NOTE_LOCK_TIMEOUT_SECONDS
        raise NamedLockTimeout(name)

    monkeypatch.setattr(note_store, "named_lock", busy)
    assert report(client, "lecture-1", 0.5, {0: 0.5}).status_code == 200
    response = report(client, "lecture-1", 0.8, {0: 0.8}, relink=True)
    assert response.status_code == 503
    assert response.headers["Retry-After"] == "1"
    assert client.get(f"{PREFIX}/notes/lecture-1").json()["furthest_fraction"] == 0.5


def test_a_note_nobody_opened_reports_empty_progress(learner):
    learner.put_note("lecture-1", NOTE)

    body = learner.client().get(f"{PREFIX}/notes/lecture-1").json()

    assert body["opened"] is False and body["chapters"] == []
    assert body["note_digest"] == ""
    assert body["summary"]["status"] == "unread" and body["summary"]["completion"] == 0


def test_another_users_note_is_not_found_and_leaves_no_trace(learner, other_learner):
    learner.put_note("lecture-1", NOTE)
    stranger = other_learner.client()

    assert report(stranger, "lecture-1", 0.5, {0: 0.5}).status_code == 404
    assert stranger.get(f"{PREFIX}/notes/lecture-1").status_code == 404
    with engine.begin() as connection:
        rows = connection.execute(
            text("SELECT count(*) FROM note_reading_progress WHERE clerk_user_id = :user"),
            {"user": other_learner.clerk_user_id},
        ).scalar_one()
    assert rows == 0


def test_a_missing_note_and_hostile_ids_are_not_found(learner):
    client = learner.client()

    assert report(client, "nothing-here", 0.5, {}).status_code == 404
    assert client.get(f"{PREFIX}/notes/nothing-here").status_code == 404
    assert client.get(f"{PREFIX}/notes/{'x' * 257}").status_code == 404
    assert client.get(f"{PREFIX}/notes/..%2Fsecret").status_code == 404


@pytest.mark.parametrize(
    "body",
    [
        {"furthest_fraction": 1.5},
        {"furthest_fraction": -0.1},
        {"furthest_fraction": 0.5, "chapters": [{"index": 60, "read_fraction": 0.5}], "note_digest": NOTE_DIGEST},
        {"furthest_fraction": 0.5, "chapters": [{"index": 0, "read_fraction": 2}], "note_digest": NOTE_DIGEST},
        {"furthest_fraction": 0.5, "chapters": [{"index": -1, "read_fraction": 0.5}], "note_digest": NOTE_DIGEST},
        {"furthest_fraction": 0.5, "chapters": [{"index": 0, "read_fraction": 0.5}]},
        {"furthest_fraction": 0.5, "chapters": [{"index": 0, "read_fraction": 0.5}], "note_digest": "not-a-digest"},
        {},
    ],
)
def test_malformed_reports_are_rejected(learner, body):
    learner.put_note("lecture-1", NOTE)

    if "chapters" in body:
        body = {**body, "chapter_count": 2}
    assert learner.client().put(f"{PREFIX}/notes/lecture-1/reading", json=body).status_code == 422


@pytest.mark.parametrize("count", [None, MAX_CHAPTERS + 1], ids=["missing", "large"])
def test_chapter_count_is_required_and_bounded_for_each_text_and_completion(learner, count):
    learner.put_note("lecture-1", NOTE)
    client = learner.client()
    url = f"{PREFIX}/notes/lecture-1"
    text = {"note_digest": NOTE_DIGEST}
    if count is not None:
        text["chapter_count"] = count
    batch = {**text, "chapters": [{"index": 0, "read_fraction": 0.5}]}
    assert client.put(f"{url}/reading", json={"furthest_fraction": 0.5, **batch}).status_code == 422
    assert client.put(f"{url}/reading", json={"furthest_fraction": 0.5, "earlier": [batch]}).status_code == 422
    assert client.put(f"{url}/chapters/0/completion", json={"complete": True, **text}).status_code == 422


def test_a_course_lists_its_lessons_with_completion_and_a_review_queue(learner, teacher):
    learner.put_note("lecture-1", NOTE)
    learner.put_note("lecture-2", "# Two\n\n## Only\ntext\n")
    course_id = learner.course_with_notes("OS", "lecture-1", "lecture-2")
    tlb = teacher.point("TLB")
    teacher.answer(tlb)
    client = learner.client()
    report(client, "lecture-1", 1.0, {0: 1.0, 1: 1.0})

    body = client.get(f"{PREFIX}/courses/{course_id}").json()

    assert body["name"] == "OS" and body["truncated"] is False
    lessons = {lesson["task_id"]: lesson for lesson in body["lessons"]}
    first, second = lessons["lecture-1"], lessons["lecture-2"]
    assert len(lessons) == 2
    assert (first["title"], first["opened"]) == ("note", True)  # the title is the note file's name
    record = get_progress_store().get_note_progress(learner.clerk_user_id, "lecture-1")
    assert first["last_read_at"] == record.updated_at.isoformat()
    assert second["opened"] is False
    assert second["last_read_at"] is None
    assert second["summary"]["completion"] == 0 and second["summary"]["status"] == "unread"
    assert body["summary"]["completion"] == pytest.approx(first["summary"]["completion"] / 2, abs=1e-5)
    # TLB was answered once: its first review falls within three days, so the lesson flags it at risk.
    assert [(item["task_id"], item["point"]["term"], item["point"]["review"]) for item in body["review_queue"]] == [
        ("lecture-1", "TLB", "at_risk")
    ]
    assert (body["due_count"], body["at_risk_count"]) == (0, 1)


def test_the_course_cards_preview_their_lessons(learner):
    learner.put_note("lecture-1", NOTE)
    course_id = learner.course_with_notes("OS", "lecture-1")
    empty_id = learner.course_with_notes("Empty")
    client = learner.client()
    report(client, "lecture-1", 1.0, {0: 1.0, 1: 1.0})

    cards = client.get(f"{PREFIX}/courses").json()

    by_id = {card["id"]: card for card in cards}
    assert set(by_id) == {course_id, empty_id}
    assert by_id[course_id]["lesson_count"] == 1
    assert by_id[course_id]["lessons"][0]["task_id"] == "lecture-1"
    assert by_id[course_id]["summary"]["completion"] > 0
    assert by_id[empty_id]["lesson_count"] == 0 and by_id[empty_id]["lessons"] == []
    assert by_id[empty_id]["last_read"] is None


def test_card_finds_the_latest_read_beyond_the_preview_and_skips_reset_lessons(learner):
    tasks = [f"lecture-{i}" for i in range(8)]
    for task in tasks:
        learner.put_note(task, NOTE)
    course_id = learner.course_with_notes("OS", *tasks)
    client = learner.client()

    def card():
        return client.get(f"{PREFIX}/courses").json()[0]

    assert card()["last_read"] is None
    lessons = client.get(f"{PREFIX}/courses/{course_id}").json()["lessons"]
    first, seventh, eighth = (lessons[i]["task_id"] for i in (0, 6, 7))
    assert report(client, first, 1, {0: 1, 1: 1}).status_code == 200
    assert report(client, eighth, 0.5, {0: 1}).status_code == 200
    assert report(client, seventh, 0.2, {0: 0.2}).status_code == 200

    preview = card()
    assert [item["task_id"] for item in preview["lessons"]] == [item["task_id"] for item in lessons[:6]]
    lesson = client.get(f"{PREFIX}/courses/{course_id}").json()["lessons"][6]
    record = get_progress_store().get_note_progress(learner.clerk_user_id, seventh)
    assert preview["last_read"] == {
        "task_id": seventh,
        "title": lesson["title"],
        "completion": lesson["summary"]["completion"],
        "at": record.updated_at.isoformat(),
    }

    assert client.post(f"{PREFIX}/notes/{seventh}/reading/reset").status_code == 200
    assert card()["last_read"]["task_id"] == eighth
    reset = client.get(f"{PREFIX}/courses/{course_id}").json()["lessons"][6]
    assert reset["opened"] is True
    assert reset["last_read_at"] is None


def test_another_users_course_and_malformed_course_ids_are_not_found(learner, other_learner):
    course_id = learner.course_with_notes("Mine")

    assert other_learner.client().get(f"{PREFIX}/courses/{course_id}").status_code == 404
    assert learner.client().get(f"{PREFIX}/courses/not-a-uuid").status_code == 404
    assert learner.client().get(f"{PREFIX}/courses/c0000000-0000-4000-8000-0000000000ff").status_code == 404
    assert other_learner.client().get(f"{PREFIX}/courses").json() == []


def test_storage_failures_answer_503_with_a_plain_message(learner, monkeypatch):
    class Service:
        def note(self, _task_id):
            raise ProgressStoreError("Reading progress lookup failed")

    monkeypatch.setattr("app.learning.progress_routes.get_progress_service", lambda _user: Service())
    response = learner.client().get(f"{PREFIX}/notes/lecture-1")

    assert response.status_code == 503
    assert response.json() == {"detail": "Progress storage is temporarily unavailable"}


@pytest.fixture
def caller(learner):
    return OperationCaller(learner.current_user, frozenset({"progress:read"}))


def test_progress_get_matches_rest(learner, teacher, caller):
    learner.put_note("lecture-1", NOTE)
    teacher.answer(teacher.point("TLB"))
    client = learner.client()
    assert report(client, "lecture-1", 0.6, {0: 1.0, 1: 0.3}).status_code == 200
    response = client.get(f"{PREFIX}/notes/lecture-1")
    assert response.status_code == 200

    result = execute_operation("progress.get", {"task_id": "lecture-1"}, caller)

    assert result.model_dump(mode="json") == response.json()


def test_progress_get_hides_another_users_note(other_learner, caller):
    other_learner.put_note("lecture-1", NOTE)

    with pytest.raises(OperationError) as error:
        execute_operation("progress.get", {"task_id": "lecture-1"}, caller)
    assert (error.value.status_code, error.value.code, error.value.detail) == (404, "not_found", "Note not found")


def test_progress_get_hides_trashed_notes(learner, caller):
    learner.put_note("lecture-1", NOTE)
    assert report(learner.client(), "lecture-1", 0.5, {0: 0.5}).status_code == 200
    assert trash.trash_note(learner.username, learner.clerk_user_id, "lecture-1")

    with pytest.raises(OperationError) as error:
        execute_operation("progress.get", {"task_id": "lecture-1"}, caller)
    assert (error.value.status_code, error.value.code) == (404, "not_found")


def test_progress_get_requires_read_scope(learner):
    caller = OperationCaller(learner.current_user, frozenset())
    with pytest.raises(OperationError) as error:
        execute_operation("progress.get", {"task_id": "lecture-1"}, caller)
    assert (error.value.status_code, error.value.code) == (403, "forbidden")


@pytest.mark.parametrize("payload", [{}, {"task_id": ""}])
def test_progress_get_requires_a_valid_task_id(caller, payload):
    with pytest.raises(OperationError) as error:
        execute_operation("progress.get", payload, caller)
    assert (error.value.status_code, error.value.code) == (422, "invalid_input")


# --- reading reset and manual chapter completion ---


def test_chapter_completion_is_reported_and_can_be_marked_and_cleared_by_hand(learner):
    learner.put_note("lecture-1", NOTE)
    client = learner.client()
    report(client, "lecture-1", 0.2, {0: 0.2, 1: 0.1})
    before = client.get(f"{PREFIX}/notes/lecture-1").json()
    assert before["chapters"][0]["manual_complete"] is False

    marked = client.put(
        f"{PREFIX}/notes/lecture-1/chapters/0/completion",
        json={"complete": True, "chapter_count": 2, "note_digest": NOTE_DIGEST},
    )
    cleared = client.put(
        f"{PREFIX}/notes/lecture-1/chapters/0/completion",
        json={"complete": False, "chapter_count": 2, "note_digest": NOTE_DIGEST},
    )

    assert marked.status_code == 200, marked.text
    chapter = marked.json()["chapters"][0]
    assert chapter["manual_complete"] is True
    assert (chapter["completion"], chapter["status"]) == (1.0, "done")
    assert chapter["to_verify"] is True
    assert marked.json()["summary"]["completion"] > before["summary"]["completion"]
    assert cleared.status_code == 200
    assert cleared.json()["chapters"][0]["manual_complete"] is False
    assert cleared.json()["chapters"][0]["completion"] < 1.0
    assert cleared.json()["chapters"][0]["status"] != "done"


def test_reset_clears_reading_progress_and_manual_marks_and_keeps_the_structure(learner):
    learner.put_note("lecture-1", NOTE)
    client = learner.client()
    report(client, "lecture-1", 0.9, {0: 1.0, 1: 0.6})
    assert (
        client.put(
            f"{PREFIX}/notes/lecture-1/chapters/0/completion",
            json={"complete": True, "chapter_count": 2, "note_digest": NOTE_DIGEST},
        ).status_code
        == 200
    )

    response = client.post(f"{PREFIX}/notes/lecture-1/reading/reset")

    assert response.status_code == 200, response.text
    body = response.json()
    assert body["opened"] is True and body["furthest_fraction"] == 0
    assert body["note_digest"] == NOTE_DIGEST
    assert [(c["title"], c["read_fraction"], c["manual_complete"]) for c in body["chapters"]] == [
        ("Paging", 0, False),
        ("Replacement", 0, False),
    ]
    assert body["summary"]["completion"] == 0 and body["summary"]["status"] == "unread"
    assert report(client, "lecture-1", 0.3, {0: 0.3}).status_code == 200
    assert client.get(f"{PREFIX}/notes/lecture-1").json()["furthest_fraction"] == 0.3


def test_reset_and_chapter_completion_are_scoped_to_the_owner(learner, other_learner):
    learner.put_note("lecture-1", NOTE)
    client = learner.client()
    report(client, "lecture-1", 0.5, {0: 0.5})
    stranger = other_learner.client()

    payload = {"complete": True, "chapter_count": 2, "note_digest": NOTE_DIGEST}
    assert stranger.post(f"{PREFIX}/notes/lecture-1/reading/reset").status_code == 404
    assert stranger.put(f"{PREFIX}/notes/lecture-1/chapters/0/completion", json=payload).status_code == 404
    assert client.put(f"{PREFIX}/notes/lecture-1/chapters/9/completion", json=payload).status_code == 404
    assert client.put(f"{PREFIX}/notes/lecture-1/chapters/-1/completion", json=payload).status_code == 404
    assert client.put(f"{PREFIX}/notes/lecture-1/chapters/0/completion", json={"complete": True, "chapter_count": 2}).status_code == 422
    assert client.put(f"{PREFIX}/notes/lecture-1/chapters/0/completion", json={}).status_code == 422
    assert client.post(f"{PREFIX}/notes/nothing-here/reading/reset").status_code == 404
    assert client.get(f"{PREFIX}/notes/lecture-1").json()["furthest_fraction"] == 0.5


def test_marking_complete_with_a_changed_digest_conflicts_and_writes_nothing(learner):
    learner.put_note("lecture-1", NOTE)
    client = learner.client()
    report(client, "lecture-1", 0.2, {0: 0.2, 1: 0.1})

    response = client.put(
        f"{PREFIX}/notes/lecture-1/chapters/0/completion",
        json={"complete": True, "chapter_count": 2, "note_digest": "0" * 64},
    )

    assert response.status_code == 409
    assert response.json() == {"detail": "The note's chapters changed; reload and try again"}
    body = client.get(f"{PREFIX}/notes/lecture-1").json()
    assert body["chapters"][0]["manual_complete"] is False
    assert body["note_digest"] == NOTE_DIGEST


def test_chapters_without_a_note_digest_are_rejected(learner):
    learner.put_note("lecture-1", NOTE)

    response = report(learner.client(), "lecture-1", 0.5, {0: 0.5}, digest=None)

    assert response.status_code == 422


@pytest.mark.parametrize(
    "earlier",
    [
        pytest.param([{"note_digest": NOTE_DIGEST, "chapters": []}] * 21, id="too-many-batches"),
        pytest.param(
            [{"note_digest": NOTE_DIGEST, "chapters": [{"index": 0, "read_fraction": 2}]}],
            id="bad-fraction",
        ),
    ],
)
def test_malformed_earlier_reports_are_rejected(learner, earlier):
    learner.put_note("lecture-1", NOTE)

    response = learner.client().put(
        f"{PREFIX}/notes/lecture-1/reading",
        json={
            "furthest_fraction": 0.5,
            "note_digest": NOTE_DIGEST,
            "chapter_count": 2,
            "earlier": [{"chapter_count": 2, **batch} for batch in earlier],
        },
    )

    assert response.status_code == 422


def test_earlier_reports_place_old_reads_on_the_new_chapters(learner):
    old = "# Note\n\n## Intro\nintro\n\n## Paging\npaging\n"
    new = "# Note\n\n## New\nnew\n\n## Intro\nintro\n\n## Paging\npaging\n"
    learner.put_note("lecture-1", old)
    client = learner.client()
    old_digest, new_digest = note_digest(old), note_digest(new)
    assert report(client, "lecture-1", 0.2, {0: 0.2, 1: 0.4}, digest=old_digest).status_code == 200
    learner.put_note("lecture-1", new)

    response = client.put(
        f"{PREFIX}/notes/lecture-1/reading",
        json={
            "furthest_fraction": 0.5,
            "note_digest": new_digest,
            "chapter_count": 3,
            "chapters": [{"index": 0, "read_fraction": 0.5}],
            "earlier": [
                {"note_digest": old_digest, "chapter_count": 2, "chapters": [{"index": 1, "read_fraction": 0.7}]},
                {"note_digest": "f" * 64, "chapter_count": 3, "chapters": [{"index": 0, "read_fraction": 1.0}]},
            ],
        },
    )

    assert response.status_code == 200, response.text
    body = client.get(f"{PREFIX}/notes/lecture-1").json()
    assert body["note_digest"] == new_digest
    assert [(chapter["title"], chapter["read_fraction"]) for chapter in body["chapters"]] == [
        ("New", 0.5),
        ("Intro", 0.2),
        ("Paging", 0.7),
    ]


def test_an_unreadable_note_answers_503_then_recovers_and_a_missing_note_answers_404(
    learner, monkeypatch
):
    failure = {"mode": "timeout"}
    s3 = MagicMock()
    s3.bucket_name = "test-bucket"
    s3.list_files_strict.side_effect = lambda prefix: (
        [] if failure["mode"] == "missing" else [{"name": f"{prefix}note.md", "last_modified": None}]
    )

    def get_object(Bucket, Key):
        mode = failure["mode"]
        if mode == "missing":
            raise ClientError({"Error": {"Code": "NoSuchKey"}}, "GetObject")
        if mode == "timeout":
            raise TimeoutError("read timed out")
        return {"Body": io.BytesIO(NOTE.encode("utf-8"))}

    s3.s3_client.get_object.side_effect = get_object
    monkeypatch.setattr(note_helpers, "_use_object_storage", lambda: True)
    monkeypatch.setattr(note_helpers, "S3Service", lambda: s3)
    client = learner.client()

    unavailable = report(client, "lecture-1", 0.5, {0: 0.5})
    assert unavailable.status_code == 503
    assert client.get(f"{PREFIX}/notes/lecture-1").status_code == 503

    failure["mode"] = "read"
    recovered = report(client, "lecture-1", 0.5, {0: 0.5})
    assert recovered.status_code == 200, recovered.text
    assert recovered.json()["note_digest"] == NOTE_DIGEST

    failure["mode"] = "missing"
    missing = report(client, "nothing-here", 0.5, {0: 0.5})
    assert missing.status_code == 404
    assert client.get(f"{PREFIX}/notes/nothing-here").status_code == 404
