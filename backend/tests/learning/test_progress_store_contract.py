"""Contract every ProgressStore backend (SQLAlchemy, Data API) must satisfy."""

from __future__ import annotations

import threading
from concurrent.futures import ThreadPoolExecutor
from dataclasses import replace
from datetime import UTC, datetime
from uuid import UUID

import pytest
from sqlalchemy import text

from app.core.db import engine
from app.learning.chapters import MAX_CHAPTERS, MAX_TITLE_CHARS, Chapter
from app.learning.progress_merge import (
    NoteStructure,
    ReadBatch,
    merge_report,
    note_digest,
    reset_reading,
    set_complete,
)
from app.learning.progress_store import (
    MAX_POINTS_PER_CHAPTER,
    NOTES_PER_QUERY,
    ChapterRecord,
    NoteProgressState,
    ProgressStoreError,
    ReadRecord,
)
from app.learning.quiz_placement import kept_outline
from app.learning.quiz_store import ChapterMark
from app.persistence import locking
from app.persistence.data_api import DataApiResponseTooLargeError
from app.persistence.reading_progress import READ_PAGE_SIZE, DataApiProgressStore, read_from_row, read_values

LINKED = datetime(2026, 12, 10, 9, 0, tzinfo=UTC)
POINT_A = "11111111-1111-4111-8111-111111111111"
POINT_B = "22222222-2222-4222-8222-222222222222"


def structure(
    *chapters: str | tuple[str, str],
    points: dict[int, tuple[str, ...]] | None = None,
    linked_at: datetime = LINKED,
) -> NoteStructure:
    items = [(chapter, chapter) if isinstance(chapter, str) else chapter for chapter in chapters]
    built = tuple(Chapter(index, title, body) for index, (title, body) in enumerate(items))
    markdown = "\n".join(f"## {title}\n{body}\n" for title, body in items)
    marks = tuple((points or {}).get(index, ()) for index in range(len(items)))
    return NoteStructure(note_digest(markdown), built, marks, linked_at)


def save(store, user, task="task-1", *, furthest=0.0, reads=None, chapters=None):
    def change(state):
        source = chapters if chapters is not None else state
        batches = [ReadBatch(source.note_digest, len(source.chapters), reads or {})] if source else []
        return merge_report(
            state,
            furthest_fraction=furthest,
            batches=batches,
            structure=chapters,
        )

    return store.update(user, task, change)


def mark(store, user, task, index, complete, source):
    return store.update(
        user, task, lambda state: set_complete(state, index, complete, source.note_digest, len(source.chapters))
    )


def test_a_note_nobody_opened_has_no_progress(progress_store, users):
    assert progress_store.get_note_progress(users[0], "task-1") is None
    assert progress_store.list_note_progress(users[0], ["task-1", "task-2"]) == {}
    assert progress_store.list_note_progress(users[0], []) == {}


def test_the_first_report_creates_the_note_and_its_chapters(progress_store, users):
    chapters = structure(("One", "one"), ("Two", "two"), points={0: (POINT_A, POINT_B)})
    record = save(
        progress_store,
        users[0],
        furthest=0.4,
        reads={0: 1.0, 1: 0.25},
        chapters=chapters,
    )

    assert record.furthest_fraction == 0.4
    assert record.linked_at == LINKED
    assert record.note_digest == chapters.note_digest
    assert [(c.index, c.title, c.read_fraction, c.point_ids) for c in record.chapters] == [
        (0, "One", 1.0, (POINT_A, POINT_B)),
        (1, "Two", 0.25, ()),
    ]
    assert progress_store.get_note_progress(users[0], "task-1") == record


def test_reads_only_move_forward(progress_store, users):
    save(
        progress_store,
        users[0],
        furthest=0.6,
        reads={0: 0.8},
        chapters=structure(("One", "one")),
    )

    record = save(progress_store, users[0], furthest=0.2, reads={0: 0.3})

    assert record.furthest_fraction == 0.6
    assert record.chapters[0].read_fraction == 0.8

    record = save(progress_store, users[0], furthest=0.9, reads={0: 1.0})
    assert (record.furthest_fraction, record.chapters[0].read_fraction) == (0.9, 1.0)


def test_repeating_a_report_changes_nothing(progress_store, users):
    chapters = structure(("One", "one"))
    first = save(
        progress_store,
        users[0],
        furthest=0.5,
        reads={0: 0.5},
        chapters=chapters,
    )
    second = save(
        progress_store,
        users[0],
        furthest=0.5,
        reads={0: 0.5},
        chapters=chapters,
    )

    assert (
        second.furthest_fraction,
        second.chapters,
        second.linked_at,
        second.note_digest,
    ) == (
        first.furthest_fraction,
        first.chapters,
        first.linked_at,
        first.note_digest,
    )


def test_a_report_without_structure_ignores_unknown_chapters(progress_store, users):
    save(progress_store, users[0], chapters=structure(("One", "one")))

    record = save(progress_store, users[0], reads={0: 0.5, 7: 1.0})

    assert [(c.index, c.read_fraction) for c in record.chapters] == [(0, 0.5)]
    assert record.linked_at == LINKED


def test_a_new_structure_keeps_reads_of_kept_chapters_and_drops_the_rest(progress_store, users):
    save(
        progress_store,
        users[0],
        reads={0: 0.5, 1: 1.0, 2: 0.7},
        chapters=structure(("One", "one"), ("Two", "two"), ("Three", "three")),
    )

    record = save(
        progress_store,
        users[0],
        chapters=structure(("One renamed", "one"), ("Two", "two"), points={1: (POINT_A,)}),
    )

    assert [(c.index, c.title, c.read_fraction, c.point_ids) for c in record.chapters] == [
        (0, "One renamed", 0.5, ()),
        (1, "Two", 1.0, (POINT_A,)),
    ]


def test_inserting_a_chapter_moves_each_read_with_its_chapter(progress_store, users):
    base = (("Intro", "body-intro"), ("Paging", "body-paging"), ("Replacement", "body-replacement"))
    base_structure = structure(*base)
    save(
        progress_store,
        users[0],
        "task-move",
        furthest=0.9,
        reads={0: 0.2, 1: 0.6, 2: 0.9},
        chapters=base_structure,
    )
    assert mark(progress_store, users[0], "task-move", 1, True, base_structure) is not None

    inserted = structure(("New", "body-new"), *base)
    record = save(progress_store, users[0], "task-move", chapters=inserted)

    assert [
        (c.index, c.title, c.read_fraction, c.manual_complete) for c in record.chapters
    ] == [
        (0, "New", 0.0, False),
        (1, "Intro", 0.2, False),
        (2, "Paging", 0.6, True),
        (3, "Replacement", 0.9, False),
    ]
    assert record.note_digest == inserted.note_digest


def test_reads_during_a_merge_follow_their_origin_after_restore(progress_store, users):
    user = users[0]
    original = structure(("A", "a"), ("B", "b"))
    edits = [
        structure(("B", "b")),
        structure(("B", "a"), ("C", "a")),
        structure(("B", "a")),
        structure(("C", "d")),
    ]
    for index, fraction in ((1, 0.4), (0, 0.3)):
        save(progress_store, user, chapters=original, reads={index: fraction})
    for version in edits:
        save(progress_store, user, chapters=version)
    assert [r.chapter_index for r in stored_state(progress_store, user).reads] == [0, 0]
    save(progress_store, user, reads={0: 0.95})
    mark(progress_store, user, "task-1", 0, True, edits[-1])

    result = save(progress_store, user, chapters=original)
    assert [(c.read_fraction, c.manual_complete) for c in result.chapters] == [(0.3, False), (0.4, False)]
    result = save(progress_store, user, chapters=edits[-1])
    assert [(c.read_fraction, c.manual_complete) for c in result.chapters] == [(0.95, True)]


def test_an_empty_structure_removes_every_chapter(progress_store, users):
    save(progress_store, users[0], reads={0: 0.5}, chapters=structure(("One", "one")))

    record = save(progress_store, users[0], chapters=structure())

    assert record.chapters == ()
    assert progress_store.get_note_progress(users[0], "task-1") == record


def test_get_reads_digest_and_chapters_from_one_snapshot(progress_store, users, refresh_during_get):
    user = users[0]
    original = save(progress_store, user, chapters=structure("A", "B"), reads={0: 0.95, 1: 0.35})
    inserted = structure("X", "A", "B")

    with refresh_during_get(lambda: save(progress_store, user, chapters=inserted)):
        snapshot = progress_store.get_note_progress(user, "task-1")

    assert progress_store.get_note_progress(user, "task-1").note_digest == inserted.note_digest
    assert snapshot == original


def test_progress_is_scoped_to_the_user(progress_store, users):
    save(
        progress_store,
        users[0],
        furthest=0.7,
        reads={0: 0.7},
        chapters=structure(("Mine", "mine")),
    )

    assert progress_store.get_note_progress(users[1], "task-1") is None
    assert progress_store.list_note_progress(users[1], ["task-1"]) == {}
    other = save(
        progress_store,
        users[1],
        furthest=0.1,
        chapters=structure(("Theirs", "theirs")),
    )
    assert other.furthest_fraction == 0.1
    assert progress_store.get_note_progress(users[0], "task-1").chapters[0].title == "Mine"


def test_listing_covers_more_notes_than_one_query_holds(progress_store, users):
    # Fill one whole response with titles that expand to six bytes per character in JSON.
    ids = tuple(str(UUID(int=i)) for i in range(MAX_POINTS_PER_CHAPTER))
    full = structure(*(["\x01" * MAX_TITLE_CHARS] * MAX_CHAPTERS), points=dict.fromkeys(range(MAX_CHAPTERS), ids))
    expected = {}
    for number in range(NOTES_PER_QUERY * 2 + 3):
        task = f"task-{number}".ljust(128, "x")
        chapters = full if number < NOTES_PER_QUERY else structure(str(number))
        expected[task] = save(progress_store, users[0], task, furthest=0.5, chapters=chapters)
    expected["empty"] = save(progress_store, users[0], "empty", chapters=structure())
    save(progress_store, users[1], "empty", chapters=structure("Theirs"))
    save(progress_store, users[1], "private", chapters=structure("Private"))

    found = progress_store.list_note_progress(users[0], [*expected, "empty", "unopened", "private"])

    assert found == expected


def test_titles_survive_unusual_text(progress_store, users):
    title = "Gradient \"descent\" / 梯度 ' ; --"
    record = save(
        progress_store,
        users[0],
        chapters=structure(title, points={0: (POINT_A,)}),
    )

    assert record.chapters[0].title == title


def test_a_title_over_the_limit_is_rejected(progress_store, users):
    with pytest.raises(ProgressStoreError):
        save(progress_store, users[0], chapters=structure("x" * 201))


def stored_state(store, user, task="task-1"):
    captured = []
    assert store.update(user, task, lambda current: captured.append(current) or None) is None
    return captured[0]


def test_state_round_trips_outline_reads_and_digests(progress_store, users):
    outline = (ChapterMark("title-a", "digest-a"), ChapterMark("title-b", "digest-b"))
    reads = (
        ReadRecord(0, 0, "origin-a", 0.125, True),
        ReadRecord(1, 1, "origin-b", 0.5, False),
        ReadRecord(2, None, "origin-digest-1", 0.125, False, "Old A", "read-digest-1",
                   (ChapterMark("old-title", "old-digest"),)),
        ReadRecord(3, None, "origin-digest-2", 0.5, True, "Old B", "read-digest-2", outline),
    )
    state = NoteProgressState(
        furthest_fraction=0.75,
        chapters=(
            ChapterRecord(0, "A", 0.125, (POINT_A,), True),
            ChapterRecord(1, "B", 0.5, (POINT_A, POINT_B), False),
        ),
        linked_at=LINKED,
        note_digest="body-digest",
        outline=outline,
        reads=reads,
        chapters_digest="chapters-digest",
    )

    stored = progress_store.update(users[0], "task-state", lambda _state: state)

    assert stored is not None
    assert stored.note_digest == "body-digest"
    assert stored.chapters == state.chapters
    captured: list[NoteProgressState | None] = []
    assert (
        progress_store.update(
            users[0], "task-state", lambda current: captured.append(current) or None
        )
        is None
    )
    assert captured == [state]


def test_change_returning_none_writes_no_row_and_keeps_existing_rows(progress_store, users):
    assert progress_store.update(users[0], "task-none", lambda _state: None) is None
    assert progress_store.get_note_progress(users[0], "task-none") is None
    assert progress_store.list_note_progress(users[0], ["task-none"]) == {}

    saved = save(
        progress_store,
        users[0],
        "task-kept",
        furthest=0.4,
        reads={0: 0.4},
        chapters=structure(("One", "one")),
    )
    assert progress_store.update(users[0], "task-kept", lambda _state: None) is None
    assert progress_store.get_note_progress(users[0], "task-kept") == saved


def test_change_failure_rolls_back_and_saves_nothing(progress_store, users):
    class _Boom(RuntimeError):
        pass

    def fail(_state):
        raise _Boom("boom")

    with pytest.raises(ProgressStoreError):
        progress_store.update(users[0], "task-fail", fail)
    assert progress_store.get_note_progress(users[0], "task-fail") is None

    saved = save(
        progress_store,
        users[0],
        "task-fail",
        furthest=0.4,
        reads={0: 0.4},
        chapters=structure(("One", "one")),
    )
    with pytest.raises(ProgressStoreError):
        progress_store.update(users[0], "task-fail", fail)
    assert progress_store.get_note_progress(users[0], "task-fail") == saved


@pytest.fixture
def progress_lock_backend(progress_store, monkeypatch):
    if isinstance(progress_store, DataApiProgressStore):
        monkeypatch.setattr(locking, "_data_api_backend", lambda: True)
        monkeypatch.setattr(locking.task_jobs, "_database", lambda: progress_store._database)


@pytest.mark.usefixtures("progress_lock_backend")
@pytest.mark.parametrize("locked", [False, True])
def test_two_first_writes_both_succeed_and_both_reads_count(progress_store, users, locked):
    chapters = structure(("One", "one"))
    barrier = threading.Barrier(2)

    def write(fraction):
        def change(state):
            if state is None:
                barrier.wait(timeout=10)
            return merge_report(
                state,
                furthest_fraction=fraction,
                batches=[ReadBatch(chapters.note_digest, len(chapters.chapters), {0: fraction})],
                structure=chapters,
            )

        if locked:
            # Independent outer transactions let both first inserts race under the same row lock.
            with locking.named_lock(f"progress-{users[0]}-{fraction}"):
                result = progress_store.update(users[0], "task-race", change)
                assert progress_store.get_note_progress(users[0], "task-race") == result
                return result
        return progress_store.update(users[0], "task-race", change)

    with ThreadPoolExecutor(max_workers=2) as pool:
        results = list(pool.map(write, (0.4, 0.8)))

    assert all(result is not None for result in results)
    final = progress_store.get_note_progress(users[0], "task-race")
    assert final is not None
    assert final.furthest_fraction == 0.8
    assert final.chapters[0].read_fraction == 0.8


def test_reset_reading_zeroes_reads_and_manual_marks_but_keeps_chapters(progress_store, users):
    chapters = structure(("One", "one"), ("Two", "two"), points={1: (POINT_A,)})
    save(
        progress_store,
        users[0],
        "task-1",
        furthest=0.8,
        reads={0: 1.0, 1: 0.5},
        chapters=chapters,
    )
    assert mark(progress_store, users[0], "task-1", 0, True, chapters) is not None

    reset = progress_store.update(users[0], "task-1", reset_reading)

    assert reset is not None
    assert reset.furthest_fraction == 0
    assert [(c.index, c.title, c.read_fraction, c.point_ids, c.manual_complete) for c in reset.chapters] == [
        (0, "One", 0, (), False),
        (1, "Two", 0, (POINT_A,), False),
    ]
    assert progress_store.update(users[0], "missing", reset_reading) is None
    assert progress_store.update(users[1], "task-1", reset_reading) is None


def test_uuid_shaped_task_ids_work_for_reset_and_manual_completion(progress_store, users):
    task = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"
    chapters = structure(("One", "one"), ("Two", "two"))
    save(progress_store, users[0], task, reads={0: 0.5}, chapters=chapters)

    marked = mark(progress_store, users[0], task, 0, True, chapters)
    reset = progress_store.update(users[0], task, reset_reading)

    assert marked is not None and [c.manual_complete for c in marked.chapters] == [True, False]
    assert reset is not None
    assert (reset.furthest_fraction, [c.manual_complete for c in reset.chapters]) == (0, [False, False])


def test_delete_note_removes_its_rows_and_leaves_other_notes_and_users(progress_store, users):
    for user, task in ((users[0], "task-1"), (users[0], "task-2"), (users[1], "task-1")):
        save(
            progress_store,
            user,
            task,
            furthest=0.5,
            reads={0: 0.5},
            chapters=structure(("One", "one")),
        )

    progress_store.delete_note(users[0], "task-1")
    progress_store.delete_note(users[0], "task-1")

    assert progress_store.get_note_progress(users[0], "task-1") is None
    assert progress_store.get_note_progress(users[0], "task-2").chapters[0].title == "One"
    assert progress_store.get_note_progress(users[1], "task-1").chapters[0].title == "One"
    # The chapter rows went too: a note reported again starts without the old reads.
    fresh = save(
        progress_store,
        users[0],
        "task-1",
        chapters=structure(("One", "one")),
    )
    assert (fresh.furthest_fraction, fresh.chapters[0].read_fraction) == (0, 0)
    assert stored_state(progress_store, users[0]).reads == ()
    assert len(stored_state(progress_store, users[0], "task-2").reads) == 1
    assert len(stored_state(progress_store, users[1]).reads) == 1


def test_set_chapter_complete_sets_clears_and_survives_a_later_reading_report(progress_store, users):
    chapters = structure(("One", "one"), ("Two", "two"))
    save(progress_store, users[0], "task-1", reads={0: 0.4}, chapters=chapters)

    marked = mark(progress_store, users[0], "task-1", 1, True, chapters)
    updated = save(progress_store, users[0], "task-1", reads={0: 0.6})

    assert marked is not None
    assert [c.manual_complete for c in marked.chapters] == [False, True]
    assert [c.manual_complete for c in updated.chapters] == [False, True]
    cleared = mark(progress_store, users[0], "task-1", 1, False, chapters)
    assert cleared is not None and [c.manual_complete for c in cleared.chapters] == [False, False]
    assert mark(progress_store, users[0], "task-1", 5, True, chapters) is None
    assert mark(progress_store, users[0], "missing", 0, True, chapters) is None
    assert mark(progress_store, users[1], "task-1", 0, True, chapters) is None


def test_kept_outline_stores_only_meaningful_marks_and_rebuilds_the_unlisted_tail():
    full = (ChapterMark("t", "d"), ChapterMark("u", "o")) * (MAX_CHAPTERS // 2) + (ChapterMark("", "tail"),)
    for wanted in ({"d", "o"}, {"missing"}):
        outline = kept_outline(full, wanted)
        read = ReadRecord(5, None, "o", 0.7, True, "Title", "d", outline)
        row = read_values(read)
        assert len(row["outline"]) < 100
        assert read_from_row(row) == read


@pytest.mark.parametrize("count", [READ_PAGE_SIZE - 1, READ_PAGE_SIZE, READ_PAGE_SIZE + 1])
def test_sparse_read_numbers_at_page_boundaries(progress_store, users, count):
    reads = tuple(ReadRecord(3 * n, None, str(n), 0.125, True) for n in range(count))
    progress_store.update(users[0], "task-1", lambda _: NoteProgressState(reads=reads))
    assert stored_state(progress_store, users[0]).reads == reads
    progress_store.update(users[0], "task-1", reset_reading)
    assert stored_state(progress_store, users[0]).reads == ()


@pytest.mark.parametrize("progress_store", ["data_api"], indirect=True)
def test_long_notes_keep_more_than_1200_chapterless_reads_through_report_restore_and_reset(progress_store, users):
    def version(number):
        note = structure(*[(f"{number}-{i}".ljust(200, "章"), f"text {number}-{i}") for i in range(MAX_CHAPTERS)])
        last = replace(note.chapters[-1], unlisted="## More chapters")
        return replace(note, chapters=(*note.chapters[:-1], last))

    user = users[0]
    reads = {i: (i + 1) / 100 for i in range(MAX_CHAPTERS)}
    for number in range(21):
        save(progress_store, user, reads=reads, chapters=version(number))
    mark(progress_store, user, "task-1", 59, True, version(20))
    save(progress_store, user, chapters=version(21))
    state = stored_state(progress_store, user)
    assert len(state.reads) == 1260
    assert all(read.chapter_index is None and len(read.outline) == MAX_CHAPTERS + 1 for read in state.reads)
    if isinstance(progress_store, DataApiProgressStore):
        with progress_store._database.transaction() as transaction, pytest.raises(DataApiResponseTooLargeError):
            transaction.query("SELECT * FROM note_chapter_reads")
    reported = save(progress_store, user, reads={0: 0.875})
    assert reported.chapters[0].read_fraction == 0.875
    restored = save(progress_store, user, chapters=version(20))
    assert [c.read_fraction for c in restored.chapters] == list(reads.values())
    assert restored.chapters[-1].manual_complete
    assert len(stored_state(progress_store, user).reads) == 1261
    progress_store.update(user, "task-1", reset_reading)
    assert stored_state(progress_store, user).reads == ()
    assert all(c.read_fraction == 0 for c in save(progress_store, user, chapters=version(0)).chapters)


def test_only_changed_reads_and_summaries_are_written(progress_store, users):
    database = progress_store._database._engine if isinstance(progress_store, DataApiProgressStore) else engine
    user = users[0]

    def versions():
        with database.connect() as connection:
            return {
                table: dict(connection.execute(text(
                    f"SELECT {key}, CAST(xmin AS TEXT) FROM {table} WHERE clerk_user_id = :user"
                ), {"user": user}).all())
                for table, key in (("note_chapter_reads", "read_no"), ("note_chapter_progress", "chapter_index"))
            }

    first = save(progress_store, user, chapters=structure("One", "Two"), reads={0: 0.25, 1: 0.5})
    original = versions()
    assert save(progress_store, user, reads={0: 0.25}) == first
    assert versions() == original
    save(progress_store, user, reads={1: 0.75})
    for table, rows in versions().items():
        assert rows[0] == original[table][0]
        assert rows[1] != original[table][1]


@pytest.mark.usefixtures("progress_lock_backend")
def test_progress_operations_join_and_roll_back_with_the_named_lock(progress_store, users):
    user = users[0]
    original = save(progress_store, user, chapters=structure("One"), reads={0: 0.25})
    with pytest.raises(RuntimeError, match="abort"), locking.named_lock(f"progress-{user}"):
        saved = save(progress_store, user, reads={0: 0.75})
        assert saved.chapters[0].read_fraction == 0.75
        assert progress_store.get_note_progress(user, "task-1") == saved
        progress_store.delete_note(user, "task-1")
        assert progress_store.get_note_progress(user, "task-1") is None
        raise RuntimeError("abort")
    assert progress_store.get_note_progress(user, "task-1") == original
    assert stored_state(progress_store, user).reads[0].read_fraction == 0.25


def test_failure_in_a_later_read_batch_rolls_back_all_changes(progress_store, users):
    user = users[0]
    original = save(progress_store, user, chapters=structure("One"), reads={0: 0.25})
    before = stored_state(progress_store, user)
    calls = []

    def change(state):
        calls.append(state)
        reads = tuple(ReadRecord(i, None, "origin", 0.5, False) for i in range(1, READ_PAGE_SIZE + 1))
        invalid = ReadRecord(READ_PAGE_SIZE + 1, None, "origin", 0.7, True, "x" * 201)
        return replace(state, furthest_fraction=1.0, chapters=(), reads=(*reads, invalid))

    with pytest.raises(ProgressStoreError):
        progress_store.update(user, "task-1", change)
    assert calls == [before]
    assert progress_store.get_note_progress(user, "task-1") == original
    assert stored_state(progress_store, user) == before
