"""Data API failures surface as KnowledgeStoreError with a message that names the cause."""

from __future__ import annotations

from contextlib import contextmanager

import pytest

from app.learning.progress_store import ProgressStoreError
from app.learning.quiz_store import ChapterMark, ChapterPlace, QuizStoreError, Settlement
from app.learning.store import KnowledgeStoreError
from app.persistence.data_api import DataApiResponseTooLargeError, DataApiUnavailableError
from app.persistence.knowledge_points import DataApiKnowledgeStore
from app.persistence.quiz import DataApiQuizStore
from app.persistence.reading_progress import DataApiProgressStore

POINT_ID = "00000000-0000-4000-8000-000000000001"


class _FailingTransaction:
    def __init__(self, error: Exception) -> None:
        self._error = error

    def query(self, *_):
        raise self._error

    def execute(self, *_):
        raise self._error


class _FailingDatabase:
    def __init__(self, error: Exception) -> None:
        self._error = error

    @contextmanager
    def transaction(self):
        yield _FailingTransaction(self._error)


def _store(error: Exception) -> DataApiKnowledgeStore:
    return DataApiKnowledgeStore(_FailingDatabase(error))  # type: ignore[arg-type]


def test_an_oversized_response_is_reported_as_too_large():
    store = _store(DataApiResponseTooLargeError("1 MiB"))

    with pytest.raises(KnowledgeStoreError, match="too large") as raised:
        store.list_answers("user", POINT_ID, limit=20)

    assert isinstance(raised.value.__cause__, DataApiResponseTooLargeError)


def test_an_oversized_history_read_inside_record_answer_is_reported_as_too_large():
    store = _store(DataApiResponseTooLargeError("1 MiB"))

    with pytest.raises(KnowledgeStoreError, match="too large"):
        store.record_answer("user", POINT_ID, "f" * 64, lambda point, history: pytest.fail("unreachable"))


def test_other_failures_keep_the_operation_message():
    store = _store(DataApiUnavailableError("down"))

    with pytest.raises(KnowledgeStoreError, match="listing failed"):
        store.list_match_points("user")


@pytest.mark.parametrize(
    "call",
    [
        lambda store: store.list_sets("user", POINT_ID),
        lambda store: store.get_question("user", POINT_ID),
        lambda store: store.settle("user", POINT_ID, Settlement()),
        lambda store: store.chapter_results("user", [POINT_ID]),
        lambda store: store.place_sets("user", {POINT_ID: ChapterPlace(0, "Title", "digest", (ChapterMark("Title", "digest"),))}),
        lambda store: store.delete_note("user", POINT_ID),
    ],
)
def test_quiz_failures_surface_as_quiz_store_errors(call):
    with pytest.raises(QuizStoreError, match="too large"):
        call(DataApiQuizStore(_FailingDatabase(DataApiResponseTooLargeError("1 MiB"))))  # type: ignore[arg-type]
    with pytest.raises(QuizStoreError):
        call(DataApiQuizStore(_FailingDatabase(DataApiUnavailableError("down"))))  # type: ignore[arg-type]


def test_a_failed_progress_deletion_is_reported_so_the_purge_retries():
    store = DataApiProgressStore(_FailingDatabase(DataApiUnavailableError("down")))  # type: ignore[arg-type]

    with pytest.raises(ProgressStoreError, match="could not be deleted"):
        store.delete_note("user", POINT_ID)


@pytest.mark.parametrize("question_id", ["missing", "00000000-0000-4000-8000-00000000000Z", ""])
def test_an_id_that_is_no_uuid_names_no_quiz_question_and_reaches_no_database(question_id):
    store = DataApiQuizStore(_FailingDatabase(AssertionError("unreachable")))  # type: ignore[arg-type]

    assert store.get_question("user", question_id) is None
    assert store.settle("user", question_id, Settlement()) is False
