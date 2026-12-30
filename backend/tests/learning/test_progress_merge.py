"""Reading progress follows its chapter through note edits; reports merge idempotently."""

from __future__ import annotations

import random
from dataclasses import dataclass, replace
from datetime import UTC, datetime

import pytest

from app.learning.chapters import MAX_CHAPTERS, Chapter, note_chapters
from app.learning.legacy_digests import legacy_title
from app.learning.progress_merge import (
    NoteStructure,
    ReadBatch,
    chapters_digest,
    merge_report,
    note_digest,
    reset_reading,
    set_complete,
)
from app.learning.progress_store import ChapterRecord, NoteProgressState, ReadRecord
from app.learning.quiz_placement import (
    chapter_digest,
    chapter_place,
    kept_outline,
    outline_of,
    place,
    placed_at,
)
from app.learning.quiz_store import ChapterMark, Outline, QuizSet
from tests.learning.test_quiz_placement import legacy_mark

LINKED_AT = datetime(2026, 12, 20, tzinfo=UTC)
TITLE = "note"


def note_of(*chapters: tuple[str, str]) -> str:
    return "\n".join(f"## {title}\n{text}\n" for title, text in chapters)


def structure(
    markdown: str,
    point_ids: tuple[tuple[str, ...], ...] | None = None,
    baseline: tuple[Chapter, ...] | None = None,
) -> NoteStructure:
    chapters = tuple(note_chapters(markdown, TITLE))
    points = point_ids if point_ids is not None else tuple((f"p{index}",) for index in range(len(chapters)))
    return NoteStructure(note_digest(markdown), chapters, points, LINKED_AT, baseline)


def state_of(
    markdown: str,
    reads: dict[int, float],
    complete: tuple[int, ...] = (),
) -> NoteProgressState:
    source = structure(markdown)
    digest = source.note_digest
    state = merge_report(
        None,
        furthest_fraction=max(reads.values(), default=0.0),
        batches=[ReadBatch(digest, len(source.chapters), reads)],
        structure=source,
    )
    for index in complete:
        marked = set_complete(state, index, True, digest, len(state.chapters))
        assert marked is not None
        state = marked
    return state


def reanchor(state: NoteProgressState, markdown: str) -> NoteProgressState:
    source = structure(markdown)
    return merge_report(
        state,
        furthest_fraction=0.0,
        batches=[ReadBatch(source.note_digest, len(source.chapters), {})],
        structure=source,
    )


def unplaced(state: NoteProgressState) -> tuple[ReadRecord, ...]:
    return tuple(read for read in state.reads if read.chapter_index is None)


def fractions(state: NoteProgressState) -> dict[int, float]:
    return {chapter.index: chapter.read_fraction for chapter in state.chapters}


def complete_flags(state: NoteProgressState) -> dict[int, bool]:
    return {chapter.index: chapter.manual_complete for chapter in state.chapters}


def test_legacy_reads_upgrade_even_when_chapters_digest_matches() -> None:
    note = note_of(("Code", "`a * b`"), ("Other", "other"))
    state = state_of(note, {0: 0.85}, complete=(0,))
    old = (legacy_mark("Code", "ab"), legacy_mark("Other", "other"))
    saved = replace(state, outline=old, reads=(replace(state.reads[0], origin_digest=old[0].digest),))
    upgraded = reanchor(saved, note)
    assert upgraded == state
    assert upgraded.reads[0].origin_digest.startswith("2:")
    assert reanchor(upgraded, note) == upgraded
    moved = reanchor(upgraded, note_of(("Other", "other"), ("Power", "`a ** b`")))
    assert fractions(moved) == {0: 0, 1: 0}
    assert complete_flags(moved) == {0: False, 1: False}


def test_legacy_read_upgrade_keeps_duplicate_images_and_a_distinct_origin() -> None:
    note = note_of(("Image", "![one](1.png)"), ("Image", "![two](2.png)"))
    state = state_of(note, {0: 0.85, 1: 0.4}, complete=(0,))
    empty = legacy_mark("Image", "")
    separate = legacy_mark("Image", "old").digest
    saved = replace(
        state, outline=(empty, empty),
        reads=(replace(state.reads[0], origin_digest=empty.digest), replace(state.reads[1], origin_digest=separate)),
    )
    upgraded = reanchor(saved, note)
    assert upgraded.chapters == state.chapters
    assert upgraded.reads == (state.reads[0], saved.reads[1])
    assert upgraded.outline == state.outline


def test_legacy_read_follows_code_title_and_restores_from_its_old_origin() -> None:
    note = note_of(("`a_b`", "`a * b`"), ("Other", "other"))
    state = state_of(note, {0: 0.85}, complete=(0,))
    old = (legacy_mark("ab", "ab"), legacy_mark("Other", "other"))
    saved = replace(
        state, outline=old, chapters=(replace(state.chapters[0], title="ab"), state.chapters[1]),
        chapters_digest=chapters_digest(structure(note.replace("`a_b`", "ab")).chapters),
        reads=(replace(state.reads[0], origin_digest=old[0].digest),),
    )
    edited = note_of(("Other", "other"), ("`a_b`", "changed"))
    moved = reanchor(saved, edited)
    assert moved.reads == (ReadRecord(0, 1, old[0].digest, 0.85, True),)
    assert moved.outline == outline_of(structure(edited).chapters)
    lost = reanchor(moved, note_of(("Other", "other")))
    assert len(unplaced(lost)) == 1
    restored = reanchor(lost, note)
    assert fractions(restored) == {0: 0.85, 1: 0.0}
    assert complete_flags(restored) == {0: True, 1: False}
    assert restored.reads == (replace(state.reads[0], origin_digest=old[0].digest),)


def test_legacy_chapterless_read_yields_to_exact_current_text() -> None:
    power = note_of(("Power", "`a ** b`"))
    state = state_of(power, {0: 0.25})
    mark = legacy_mark("Code", "ab")
    lost = ReadRecord(1, None, mark.digest, 0.95, True, "Code", mark.digest, (mark,))
    mixed = replace(state, reads=(*state.reads, lost))
    updated = reanchor(mixed, note_of(("Power", "`a ** b`"), ("Other", "other")))
    assert fractions(updated) == {0: 0.25, 1: 0}
    assert complete_flags(updated) == {0: False, 1: False}
    assert unplaced(updated) == (lost,)
    edited = reanchor(updated, power.replace("**", "***"))
    assert fractions(edited) == {0: 0.25}
    assert unplaced(edited) == (lost,)
    restored = reanchor(reanchor(updated, ""), note_of(("Code", "`a * b`")))
    assert restored.reads[1] == ReadRecord(1, 0, mark.digest, 0.95, True)


def test_a_chapterless_legacy_read_returns_only_under_its_own_title() -> None:
    mark = legacy_mark("Multiplication", "ab")
    outline = (mark, legacy_mark("Other", "other"))
    lost = ReadRecord(1, None, mark.digest, 0.95, True, "Multiplication", mark.digest, outline)
    state = replace(state_of(note_of(("Other", "other")), {}), reads=(lost,))

    waiting = reanchor(state, note_of(("Other", "other"), ("Exponentiation", "`a ** b`")))
    assert fractions(waiting) == {0: 0.0, 1: 0.0}
    assert complete_flags(waiting) == {0: False, 1: False}
    assert [(r.chapter_index, r.title, r.digest, r.read_fraction, r.manual_complete) for r in unplaced(waiting)] == [
        (None, "Multiplication", mark.digest, 0.95, True)
    ]

    both = reanchor(waiting, note_of(("Multiplication", "`a * b`"), ("Exponentiation", "`a ** b`")))
    assert fractions(both) == {0: 0.0, 1: 0.0}
    assert complete_flags(both) == {0: False, 1: False}
    assert unplaced(both) == unplaced(waiting)

    restored = reanchor(waiting, note_of(("Multiplication", "`a * b`"), ("Other", "other")))
    assert fractions(restored) == {0: 0.95, 1: 0.0}
    assert complete_flags(restored) == {0: True, 1: False}
    assert restored.reads[0] == ReadRecord(1, 0, mark.digest, 0.95, True)
    assert reanchor(restored, note_of(("Multiplication", "`a * b`"), ("Other", "other"))) == restored


@pytest.mark.parametrize(
    ("exponentiation", "returned"), [("`a ** b`", 0.0), ("`a ** b`\n\nRaise to a power.", 0.95)]
)
def test_a_waiting_legacy_read_leaves_another_chapters_own_read_alone(exponentiation: str, returned: float) -> None:
    mark = legacy_mark("Multiplication", "ab")
    outline = (mark, legacy_mark("Other", "other"))
    lost = ReadRecord(1, None, mark.digest, 0.95, True, "Multiplication", mark.digest, outline)
    powers = note_of(("Other", "other"), ("Exponentiation", exponentiation))
    state = reanchor(replace(state_of(note_of(("Other", "other")), {}), reads=(lost,)), powers)
    powers_digest = note_digest(powers)
    state = merge_report(
        state,
        furthest_fraction=0.35,
        batches=[ReadBatch(powers_digest, 2, {1: 0.35})],
        structure=structure(powers),
    )

    def check(chapters: tuple[tuple[str, str], ...]) -> None:
        nonlocal state
        state = reanchor(state, note_of(*chapters))
        exponentiation_index = next(
            index for index, (chapter_title, _) in enumerate(chapters) if chapter_title == "Exponentiation"
        )
        assert fractions(state)[exponentiation_index] == 0.35
        assert complete_flags(state)[exponentiation_index] is False

    check((("Intro", "intro"), ("Other", "other"), ("Exponentiation", exponentiation)))
    check((("Intro", "intro"), ("Exponentiation", exponentiation)))
    check((("Exponentiation", exponentiation), ("Intro", "intro")))
    check((("Multiplication", "`a * b`"), ("Exponentiation", exponentiation)))
    # The old read joins Multiplication once no other chapter shares its v1 digest.
    assert (fractions(state)[0], complete_flags(state)[0]) == (returned, returned > 0)
    check((("Multiplication", "`a * b`"), ("Exponentiation", "changed")))
    assert (fractions(state)[0], complete_flags(state)[0]) == (0.95, True)


def test_a_guessed_legacy_read_keeps_its_origin_until_the_original_returns() -> None:
    original = note_of(("`a * b`", "`a * b`"), ("Other", "other"))
    state = state_of(original, {0: 0.95}, complete=(0,))
    title = legacy_title(Chapter(0, "`a * b`", "`a * b`"))
    mark = legacy_mark(title, "ab")
    saved = replace(
        state,
        outline=(mark, legacy_mark("Other", "other")),
        chapters=(replace(state.chapters[0], title=title), state.chapters[1]),
        chapters_digest=chapters_digest(structure(note_of((title, "`a * b`"), ("Other", "other"))).chapters),
        reads=(replace(state.reads[0], origin_digest=mark.digest),),
    )
    lost = reanchor(saved, note_of(("Other", "other")))
    assert len(unplaced(lost)) == 1
    assert lost.reads[0].origin_digest == mark.digest
    assert lost.reads[0].title == title

    both = reanchor(
        lost,
        note_of(("Other", "other"), ("Multiplication", "`a * b`"), ("`a ** b`", "`a ** b`")),
    )
    assert fractions(both) == {0: 0.0, 1: 0.0, 2: 0.0}
    assert complete_flags(both) == {0: False, 1: False, 2: False}
    assert [(r.chapter_index, r.title, r.digest, r.read_fraction, r.manual_complete) for r in unplaced(both)] == [
        (None, title, mark.digest, 0.95, True)
    ]

    power = note_of(("Other", "other"), ("`a ** b`", "`a ** b`"))
    adopted = reanchor(lost, power)
    for _ in range(2):
        assert adopted.reads[0].origin_digest == mark.digest
        adopted = reanchor(adopted, power)
    assert adopted.reads[0].origin_digest == mark.digest

    for stored in (both, adopted):
        restored = reanchor(stored, original)
        assert fractions(restored) == {0: 0.95, 1: 0.0}
        assert complete_flags(restored) == {0: True, 1: False}
        assert restored.reads == (ReadRecord(0, 0, mark.digest, 0.95, True),)


def test_a_renamed_legacy_read_returns_to_its_restored_original() -> None:
    original = note_of(("Multiplication", "`a * b`"), ("Other", "other"))
    products = note_of(
        ("Intro", "Overview"),
        ("Products", "`a * b`\n\nExample: 2 × 3 = 6."),
        ("Other", "other"),
    )
    origin = legacy_mark("Multiplication", "ab").digest
    state = state_of(products, {1: 0.95}, complete=(1,))
    saved = replace(
        state,
        outline=outline_of(tuple(note_chapters(products, TITLE)), legacy=True),
        reads=(replace(state.reads[0], origin_digest=origin),),
    )
    opened = reanchor(saved, products)
    assert opened.reads == (replace(state.reads[0], origin_digest=origin),)
    assert fractions(opened) == {0: 0.0, 1: 0.95, 2: 0.0}
    assert complete_flags(opened) == {0: False, 1: True, 2: False}
    assert reanchor(opened, products) == opened

    restored = reanchor(opened, original)
    assert fractions(restored) == {0: 0.95, 1: 0.0}
    assert complete_flags(restored) == {0: True, 1: False}
    assert restored.reads == (ReadRecord(0, 0, origin, 0.95, True),)


def test_legacy_read_origin_in_another_chapter_stays_unplaced() -> None:
    note = note_of(("A", "changed"), ("Other", "alpha"))
    state = state_of(note, {0: 0.85}, complete=(0,))
    old = (legacy_mark("A", "changed"), legacy_mark("Other", "alpha"))
    saved = replace(state, outline=old, reads=(replace(state.reads[0], origin_digest=old[1].digest),))
    moved = reanchor(saved, note)
    moved = reanchor(moved, "")
    for current in (note_of(("Other", "alpha")), note_of(("Renamed", "alpha"))):
        moved = reanchor(moved, current)
        assert fractions(moved) == {0: 0}
        assert complete_flags(moved) == {0: False}
        assert len(unplaced(moved)) == 1


def test_pre_digest_baseline_matches_the_stored_code_title() -> None:
    note = note_of(("`a_b`", "alpha"))
    saved = migrated_state(note_of(("ab", "alpha")), {0: 0.7}, complete=(0,))
    edited = note_of(("New", "new"), ("`a_b`", "alpha"))
    linked = merge_report(
        saved, furthest_fraction=0.0, batches=[], structure=structure(edited, baseline=structure(note).chapters)
    )
    assert linked.reads == (ReadRecord(0, 1, chapter_digest("alpha"), 0.7, True),)


BASE = (
    ("Intro", "a"),
    ("Paging", "b"),
    ("Replacement", "c"),
)


@pytest.mark.parametrize(
    ("chapters", "expected", "marks"),
    [
        pytest.param(
            (("New", "x"), *BASE),
            {0: 0.0, 1: 0.2, 2: 0.6, 3: 0.9},
            {0: False, 1: False, 2: True, 3: False},
            id="insert-front",
        ),
        pytest.param(
            BASE[1:],
            {0: 0.6, 1: 0.9},
            {0: True, 1: False},
            id="delete-before",
        ),
        pytest.param(
            (BASE[0], BASE[2], BASE[1]),
            {0: 0.2, 1: 0.9, 2: 0.6},
            {0: False, 1: False, 2: True},
            id="swap",
        ),
        pytest.param(
            (BASE[0], ("Memory", "b"), BASE[2]),
            {0: 0.2, 1: 0.6, 2: 0.9},
            {0: False, 1: True, 2: False},
            id="rename",
        ),
        pytest.param(
            (BASE[0], ("Paging", "b2"), BASE[2]),
            {0: 0.2, 1: 0.6, 2: 0.9},
            {0: False, 1: True, 2: False},
            id="edit-text",
        ),
        pytest.param(
            (BASE[0], ("Memory", "b2"), BASE[2]),
            {0: 0.2, 1: 0.6, 2: 0.9},
            {0: False, 1: True, 2: False},
            id="rename-and-edit",
        ),
    ],
)
def test_reads_and_marks_follow_their_chapter_through_one_edit(chapters, expected, marks):
    base = note_of(*BASE)
    state = state_of(base, {0: 0.2, 1: 0.6, 2: 0.9}, complete=(1,))
    edited = note_of(*chapters)

    moved = merge_report(
        state,
        furthest_fraction=0.0,
        batches=[ReadBatch(note_digest(edited), len(chapters), {})],
        structure=structure(edited),
    )

    assert fractions(moved) == expected
    assert complete_flags(moved) == marks
    assert moved.outline == outline_of(tuple(note_chapters(edited, TITLE)))
    assert moved.note_digest == note_digest(edited)
    assert moved.linked_at == LINKED_AT
    for chapter in moved.chapters:
        assert chapter.point_ids == (f"p{chapter.index}",)


def test_duplicate_titles_keep_their_own_reads_when_a_chapter_is_inserted():
    base = (("Intro", "a"), ("Review", "alpha"), ("Review", "beta"))
    markdown = note_of(*base)
    state = state_of(markdown, {0: 0.1, 1: 0.4, 2: 0.7}, complete=(2,))
    inserted = note_of(("New", "x"), *base)

    moved = reanchor(state, inserted)

    assert [chapter.title for chapter in moved.chapters] == ["New", "Intro", "Review", "Review"]
    assert fractions(moved) == {0: 0.0, 1: 0.1, 2: 0.4, 3: 0.7}
    assert complete_flags(moved) == {0: False, 1: False, 2: False, 3: True}


def test_a_duplicate_title_rewritten_while_count_changes_never_takes_another_chapters_reads():
    base = (("Review", "alpha"), ("Review", "beta"))
    state = state_of(note_of(*base), {0: 0.6, 1: 0.2})
    extended = note_of(("Review", "new"), ("Review", "gamma"), ("Review", "beta"))

    moved = reanchor(state, extended)

    assert fractions(moved) == {0: 0.0, 1: 0.0, 2: 0.2}
    assert complete_flags(moved) == {0: False, 1: False, 2: False}

    longer = (("Review", "alpha"), ("Review", "beta"), ("Review", "gamma"))
    state = state_of(note_of(*longer), {0: 0.1, 1: 0.2, 2: 0.3})
    shortened = note_of(("Review", "x"), ("Review", "gamma"))
    moved = reanchor(state, shortened)
    assert fractions(moved) == {0: 0.0, 1: 0.3}


def test_a_copied_chapter_returns_after_the_copy_is_deleted():
    base = note_of(*BASE)
    state = state_of(base, {0: 0.2, 1: 0.6, 2: 0.9})
    copied = note_of(BASE[0], BASE[1], BASE[1], BASE[2])

    lost = reanchor(state, copied)
    assert fractions(lost) == {0: 0.2, 1: 0.0, 2: 0.0, 3: 0.9}
    assert len(unplaced(lost)) == 1
    assert unplaced(lost)[0].read_fraction == 0.6

    returned = reanchor(lost, base)
    assert fractions(returned) == {0: 0.2, 1: 0.6, 2: 0.9}
    assert unplaced(returned) == ()


def test_deleting_a_chapter_and_adding_its_text_back_restores_its_read():
    base = note_of(*BASE)
    state = state_of(base, {0: 0.2, 1: 0.6, 2: 0.9})
    deleted = note_of(BASE[0], BASE[2])

    lost = reanchor(state, deleted)
    assert fractions(lost) == {0: 0.2, 1: 0.9}
    assert len(unplaced(lost)) == 1

    readded = note_of(BASE[0], BASE[2], ("Paging", "b"))
    returned = reanchor(lost, readded)
    assert fractions(returned) == {0: 0.2, 1: 0.9, 2: 0.6}
    assert unplaced(returned) == ()


def test_restoring_an_old_full_version_restores_reads_lost_meanwhile():
    base = note_of(*BASE)
    state = state_of(base, {0: 0.2, 1: 0.6, 2: 0.9})
    first = reanchor(state, note_of(BASE[0], BASE[2]))
    second = reanchor(first, note_of(BASE[0], ("Replacement", "c2")))
    assert len(unplaced(second)) == 1

    restored = reanchor(second, base)
    assert fractions(restored) == {0: 0.2, 1: 0.6, 2: 0.9}
    assert unplaced(restored) == ()


def test_reads_of_the_previous_text_update_old_chapters_before_they_move():
    base = note_of(*BASE)
    state = state_of(base, {0: 0.2, 1: 0.4, 2: 0.6})
    inserted = note_of(("New", "x"), *BASE)

    moved = merge_report(
        state,
        furthest_fraction=0.0,
        batches=[ReadBatch(note_digest(base), 3, {0: 0.5, 1: 0.3, 2: 0.9, 9: 1.0})],
        structure=structure(inserted),
    )

    assert fractions(moved) == {0: 0.0, 1: 0.5, 2: 0.4, 3: 0.9}


def test_reads_of_an_older_text_are_dropped_once_the_stored_chapters_are_newer():
    base = note_of(*BASE)
    old_digest = note_digest(base)
    inserted = note_of(("New", "x"), *BASE)
    new_digest = note_digest(inserted)
    current = state_of(inserted, {0: 0.0, 1: 0.2, 2: 0.4, 3: 0.6})

    dropped = merge_report(
        current,
        furthest_fraction=0.0,
        batches=[ReadBatch(old_digest, 3, {0: 1.0, 1: 1.0, 2: 1.0, 3: 1.0})],
        structure=structure(inserted),
    )

    assert dropped == current
    assert dropped.note_digest == new_digest

    no_digest = merge_report(
        current,
        furthest_fraction=0.0,
        batches=[],
        structure=structure(inserted),
    )
    assert no_digest == current


def test_furthest_fraction_is_kept_at_its_maximum_in_permille():
    base = note_of(*BASE)
    first = merge_report(
        None,
        furthest_fraction=0.3334,
        batches=[ReadBatch(note_digest(base), 3, {0: 0.4567})],
        structure=structure(base),
    )
    assert first.furthest_fraction == 0.333
    assert fractions(first) == {0: 0.457, 1: 0.0, 2: 0.0}
    again = merge_report(
        first,
        furthest_fraction=0.1,
        batches=[ReadBatch(note_digest(base), 3, {})],
        structure=None,
    )
    assert again.furthest_fraction == 0.333
    higher = merge_report(
        again,
        furthest_fraction=0.7777,
        batches=[ReadBatch(note_digest(base), 3, {})],
        structure=None,
    )
    assert higher.furthest_fraction == 0.778


def test_the_same_report_twice_leaves_the_state_unchanged():
    base = note_of(*BASE)
    markdown = note_of(("New", "x"), *BASE)
    digest = note_digest(markdown)
    first = merge_report(
        state_of(base, {0: 0.2, 1: 0.6, 2: 0.9}, complete=(1,)),
        furthest_fraction=0.5,
        batches=[ReadBatch(digest, 4, {0: 0.8, 1: 0.2})],
        structure=structure(markdown),
    )
    second = merge_report(
        first,
        furthest_fraction=0.5,
        batches=[ReadBatch(digest, 4, {0: 0.8, 1: 0.2})],
        structure=structure(markdown),
    )
    assert second == first


def migrated_state(markdown: str, reads: dict[int, float], complete: tuple[int, ...] = ()) -> NoteProgressState:
    chapters = note_chapters(markdown, TITLE)
    records = tuple(
        ChapterRecord(
            index=index,
            title=chapter.title,
            read_fraction=reads.get(index, 0.0),
            point_ids=(),
            manual_complete=index in complete,
        )
        for index, chapter in enumerate(chapters)
    )
    return NoteProgressState(
        furthest_fraction=max(reads.values(), default=0.0),
        chapters=records,
        reads=tuple(
            ReadRecord(c.index, c.index, "", c.read_fraction, c.manual_complete)
            for c in records
            if c.read_fraction or c.manual_complete
        ),
        linked_at=None,
        note_digest="",
        outline=(),
    )


def test_migrated_rows_keep_values_when_titles_are_unchanged_including_duplicates():
    markdown = note_of(("Intro", "a"), ("Review", "alpha"), ("Review", "beta"), ("End", "z"))
    state = migrated_state(markdown, {0: 0.2, 1: 0.4, 2: 0.6, 3: 0.8}, complete=(2,))

    merged = merge_report(
        state,
        furthest_fraction=0.0,
        batches=[ReadBatch(note_digest(markdown), 4, {})],
        structure=structure(markdown, baseline=structure(markdown).chapters),
    )

    assert fractions(merged) == {0: 0.2, 1: 0.4, 2: 0.6, 3: 0.8}
    assert complete_flags(merged) == {0: False, 1: False, 2: True, 3: False}
    assert merged.note_digest == note_digest(markdown)
    assert merged.linked_at == LINKED_AT
    assert unplaced(merged) == ()
    assert [chapter.point_ids for chapter in merged.chapters] == [
        ("p0",),
        ("p1",),
        ("p2",),
        ("p3",),
    ]


def test_migrated_row_without_a_baseline_does_not_claim_chapters_by_title():
    base = (("Intro", "a"), ("Paging", "b"), ("Replacement", "c"))
    state = migrated_state(note_of(*base), {0: 0.2, 1: 0.6, 2: 0.9}, complete=(1,))
    inserted = note_of(("New", "x"), *base)

    merged = merge_report(
        state,
        furthest_fraction=0.0,
        batches=[ReadBatch(note_digest(inserted), 4, {})],
        structure=structure(inserted),
    )

    assert fractions(merged) == {0: 0.0, 1: 0.0, 2: 0.0, 3: 0.0}
    assert complete_flags(merged) == {0: False, 1: False, 2: False, 3: False}
    assert [(read.title, read.digest, read.origin_digest, read.read_fraction, read.manual_complete) for read in unplaced(merged)] == [
        ("Intro", "", "", 0.2, False),
        ("Paging", "", "", 0.6, True),
        ("Replacement", "", "", 0.9, False),
    ]
    assert merged.note_digest == note_digest(inserted)


def test_migrated_row_follows_unique_titles_with_a_known_baseline_after_insert():
    base = (("Intro", "a"), ("Paging", "b"), ("Replacement", "c"))
    old_markdown = note_of(*base)
    old_chapters = tuple(note_chapters(old_markdown, TITLE))
    state = migrated_state(old_markdown, {0: 0.2, 1: 0.6, 2: 0.9}, complete=(1,))
    inserted = note_of(("New", "x"), *base)

    merged = merge_report(
        state,
        furthest_fraction=0.0,
        batches=[ReadBatch(note_digest(inserted), 4, {})],
        structure=structure(inserted, baseline=old_chapters),
    )

    assert fractions(merged) == {0: 0.0, 1: 0.2, 2: 0.6, 3: 0.9}
    assert complete_flags(merged) == {0: False, 1: False, 2: True, 3: False}
    assert merged.note_digest == note_digest(inserted)
    assert [read.origin_digest for read in merged.reads] == [
        chapter_digest("a"),
        chapter_digest("b"),
        chapter_digest("c"),
    ]


def long_note(count: int) -> tuple[tuple[str, str], ...]:
    return tuple((f"T{index}", f"text {index}") for index in range(count))


def test_reset_reading_zeroes_reads_and_clears_lost_but_keeps_structure():
    base = note_of(*BASE)
    state = state_of(base, {0: 0.2, 1: 0.6, 2: 0.9}, complete=(1, 2))
    lost = reanchor(state, note_of(BASE[0], BASE[1]))
    reset = reset_reading(lost)
    assert reset is not None

    assert reset.furthest_fraction == 0.0
    assert fractions(reset) == {0: 0.0, 1: 0.0}
    assert complete_flags(reset) == {0: False, 1: False}
    assert reset.reads == ()
    assert reset.note_digest == lost.note_digest
    assert reset.outline == lost.outline
    assert reset.linked_at == lost.linked_at
    assert [chapter.title for chapter in reset.chapters] == ["Intro", "Paging"]
    assert [chapter.point_ids for chapter in reset.chapters] == [("p0",), ("p1",)]
    assert reset.chapters_digest == lost.chapters_digest
    assert reset_reading(None) is None


def test_set_complete_refuses_when_state_digest_or_index_is_missing():
    base = note_of(*BASE)
    digest = note_digest(base)
    state = state_of(base, {0: 0.2, 1: 0.6, 2: 0.9})

    assert set_complete(None, 0, True, digest, 3) is None
    assert set_complete(state, 0, True, "another digest", len(state.chapters)) is None
    assert set_complete(state, -1, True, digest, len(state.chapters)) is None
    assert set_complete(state, 3, True, digest, len(state.chapters)) is None

    marked = set_complete(state, 1, True, digest, len(state.chapters))
    assert marked is not None
    assert complete_flags(marked) == {0: False, 1: True, 2: False}
    cleared = set_complete(marked, 1, False, digest, len(state.chapters))
    assert cleared is not None
    assert complete_flags(cleared) == {0: False, 1: False, 2: False}


RANDOM_SEED = 310
RANDOM_SEQUENCES = 60
RANDOM_TITLES = ("Intro", "Body", "Notes", "Review")


def _random_note(chapters: list[tuple[int, str, str]]) -> str:
    return note_of(*(chapter[1:] for chapter in chapters))


def _new_identity(
    rng: random.Random, next_identity: list[int], sequence: int, next_text: list[int]
) -> tuple[int, str, str]:
    identity = next_identity[0]
    next_identity[0] += 1
    next_text[0] += 1
    return identity, rng.choice(RANDOM_TITLES), f"text {sequence}-{next_text[0]}"


def _apply_random_edit(
    rng: random.Random,
    chapters: list[tuple[int, str, str]],
    sequence: int,
    next_identity: list[int],
    next_text: list[int],
    digests: dict[str, int],
) -> str:
    choices = ["insert", "rename", "edit"]
    if len(chapters) > 1:
        choices += ["delete", "move"]
    operation = rng.choice(choices)
    if operation == "insert":
        position = rng.randint(0, len(chapters))
        chapter = _new_identity(rng, next_identity, sequence, next_text)
        chapters.insert(position, chapter)
    elif operation == "delete":
        chapters.pop(rng.randrange(len(chapters)))
    elif operation == "move":
        source = rng.randrange(len(chapters))
        target = rng.randrange(len(chapters))
        chapter = chapters.pop(source)
        chapters.insert(target, chapter)
    elif operation == "rename":
        index = rng.randrange(len(chapters))
        identity, _, text = chapters[index]
        chapters[index] = (identity, rng.choice(RANDOM_TITLES), text)
    else:
        index = rng.randrange(len(chapters))
        identity, title, _ = chapters[index]
        next_text[0] += 1
        text = f"text {sequence}-{next_text[0]}"
        chapters[index] = (identity, title, text)
    for chapter in chapters:
        digests[chapter_digest(chapter[2])] = chapter[0]
    return operation


def test_random_edit_sequences_never_move_progress_to_another_chapter():
    rng = random.Random(RANDOM_SEED)
    followed = 0
    present = 0

    for sequence in range(RANDOM_SEQUENCES):
        count = rng.randint(2, 5)
        next_identity = [count]
        next_text = [0]
        chapters: list[tuple[int, str, str]] = []
        expected: dict[int, tuple[float, bool]] = {}
        for identity in range(count):
            next_text[0] += 1
            title = rng.choice(RANDOM_TITLES)
            text = f"text {sequence}-{next_text[0]}"
            chapters.append((identity, title, text))
            expected[identity] = ((identity + 1) / 10, identity % 2 == 1)
        digests = {chapter_digest(chapter[2]): chapter[0] for chapter in chapters}

        markdown = _random_note(chapters)
        state = merge_report(
            None,
            furthest_fraction=max(value[0] for value in expected.values()),
            batches=[
                ReadBatch(
                    note_digest(markdown),
                    count,
                    {identity: value[0] for identity, value in expected.items()},
                )
            ],
            structure=structure(markdown),
        )
        for identity, (_, complete) in expected.items():
            if complete:
                marked = set_complete(state, identity, True, note_digest(markdown), len(state.chapters))
                assert marked is not None
                state = marked

        history: list[str] = []
        for _ in range(rng.randint(4, 8)):
            operation = _apply_random_edit(
                rng, chapters, sequence, next_identity, next_text, digests
            )
            history.append(operation)
            markdown = _random_note(chapters)
            state = merge_report(
                state,
                furthest_fraction=0.0,
                batches=[ReadBatch(note_digest(markdown), len(chapters), {})],
                structure=structure(markdown),
            )

            assert len(state.chapters) == len(chapters)
            for index, record in enumerate(state.chapters):
                identity = chapters[index][0]
                if record.read_fraction > 0 or record.manual_complete:
                    assert expected.get(identity) == (record.read_fraction, record.manual_complete), (
                        f"seq={sequence} ops={history} chapter={chapters[index]} "
                        f"record={record} landed on another chapter"
                    )

            for index, record in enumerate(state.chapters):
                identity = chapters[index][0]
                if identity in expected:
                    present += 1
                    if expected[identity] == (record.read_fraction, record.manual_complete):
                        followed += 1

            for read in unplaced(state):
                identity = digests.get(read.digest)
                assert identity is not None, f"seq={sequence} ops={history} unknown lost digest"
                assert expected[identity] == (read.read_fraction, read.manual_complete)

    assert present > RANDOM_SEQUENCES
    assert followed / present >= 0.9, f"follow rate {followed}/{present}"


def _quiz_set_for(chapters: tuple[Chapter, ...], index: int) -> QuizSet:
    origin = chapter_place(chapters[index], chapters)
    return QuizSet(
        id=str(index),
        task_id="t",
        chapter_index=index,
        chapter_title=origin.title,
        chapter_digest=origin.digest,
        placed_title=origin.title,
        placed_digest=origin.digest,
        placed_outline=origin.outline,
        example=None,
        dropped=0,
        model="m",
        created_at=LINKED_AT,
        questions=(),
    )


def _compare_with_quizzes(
    original: str, values: list[float], complete: tuple[int, ...], edits: list[str], *, keep_reading: bool = False
) -> NoteProgressState:
    chapters = structure(original).chapters
    quizzes = [_quiz_set_for(chapters, i) for i in range(len(chapters))]
    state = state_of(original, dict(enumerate(values)), complete)
    expected = [(value, i in complete) for i, value in enumerate(values)]
    for markdown in edits:
        new = structure(markdown)
        previous = state
        state = reanchor(previous, markdown)
        assert reanchor(state, markdown) == state
        if chapters_digest(new.chapters) == previous.chapters_digest:
            assert state.reads == previous.reads
        else:
            placements = place(quizzes, new.chapters)
            quizzes = [placed_at(q, placements[q.id].place) for q in quizzes]
        if keep_reading:
            for chapter in new.chapters:
                index = chapter.index
                origins = [q.chapter_digest for q in quizzes if q.chapter_index == index]
                if len(origins) == 1 or chapter_digest(chapter.text) in origins:
                    continue
                no = len(quizzes)
                quiz = replace(_quiz_set_for(new.chapters, index), id=str(no))
                quizzes.append(quiz)
                expected.append((0.75, True))
                batch = ReadBatch(new.note_digest, len(new.chapters), {index: 0.75})
                state = merge_report(state, furthest_fraction=0, batches=[batch], structure=None)
                state = set_complete(state, index, True, new.note_digest, len(state.chapters))
                assert state is not None
        for no, (read, quiz) in enumerate(zip(state.reads, quizzes, strict=True)):
            assert read.chapter_index == quiz.chapter_index, (original, edits, markdown, read, quiz)
            assert (read.no, read.origin_digest) == (no, quiz.chapter_digest)
            assert (read.read_fraction, read.manual_complete) == expected[no]
            if quiz.chapter_index is None:
                assert (read.title, read.digest) == (quiz.placed_title, quiz.placed_digest)
                assert read.outline == kept_outline(quiz.placed_outline, {quiz.placed_digest, quiz.chapter_digest})
            else:
                assert (read.title, read.digest, read.outline) == ("", "", ())
        assert len(state.chapters) == len(new.chapters)
        for chapter in state.chapters:
            assigned = [expected[i] for i, q in enumerate(quizzes) if q.chapter_index == chapter.index]
            assert chapter.read_fraction == max((value for value, _ in assigned), default=0.0)
            assert chapter.manual_complete == any(mark for _, mark in assigned)
    return state


def test_progress_and_quiz_follow_the_same_chapter_through_rewrite_delete_and_restore():
    original = note_of(("Intro", "intro"), ("Paging", "paging"))
    state = _compare_with_quizzes(
        original, [0.35, 0.6], (1,),
        [note_of(("Intro", "intro"), ("Paging", "paging v2")), note_of(("Intro", "intro")), original],
    )
    assert fractions(state) == {0: 0.35, 1: 0.6}
    assert complete_flags(state) == {0: False, 1: True}


def test_progress_and_quiz_both_restore_the_text_moved_into_another_chapter():
    original = note_of(("Intro", "intro"), ("Paging", "beta"))
    edited = note_of(("Intro", "intro"), ("Paging", "beta v2"))
    state = _compare_with_quizzes(
        original, [0.35, 0.9], (1,), [edited, note_of(("Intro", "intro")), note_of(("Intro", "beta"))]
    )
    assert [read.chapter_index for read in state.reads] == [None, 0]
    assert fractions(state) == {0: 0.9}
    assert complete_flags(state) == {0: True}
    assert [(r.title, r.read_fraction, r.manual_complete) for r in unplaced(state)] == [("Intro", 0.35, False)]


SHARED_CHAPTER_EDITS = [
    note_of(("B", "b")),
    note_of(("B", "a"), ("C", "a")),
    note_of(("B", "a")),
    note_of(("C", "d")),
]


def test_reads_separate_when_their_original_chapters_return():
    original = note_of(("A", "a"), ("B", "b"))
    state = _compare_with_quizzes(original, [0.9, 0.35], (0,), [*SHARED_CHAPTER_EDITS, original])
    assert fractions(state) == {0: 0.9, 1: 0.35}
    assert complete_flags(state) == {0: True, 1: False}


PAIR_TITLES = ("Intro", "Review", "Body")
PAIR_TEXTS = ("text a", "text b", "", "![fig](a.png)", "![fig](b.png)")


def _random_pair_edit(
    rng: random.Random, chapters: list[tuple[str, str]], history: list[list[tuple[str, str]]]
) -> bool:
    before = note_of(*chapters)
    for _ in range(20):
        candidate = list(chapters)
        operation = rng.choice(
            ("insert", "delete", "move", "rename", "edit", "empty", "borrow", "duplicate", "restore")
        )
        if operation == "insert" or (operation == "duplicate" and candidate):
            item = (
                (rng.choice(PAIR_TITLES), rng.choice(PAIR_TEXTS))
                if operation == "insert"
                else rng.choice(candidate)
            )
            candidate.insert(rng.randint(0, len(candidate)), item)
        elif operation == "delete" and candidate:
            candidate.pop(rng.randrange(len(candidate)))
        elif operation == "move" and len(candidate) > 1:
            source = rng.randrange(len(candidate))
            item = candidate.pop(source)
            candidate.insert(rng.randrange(len(candidate) + 1), item)
        elif operation == "rename" and candidate:
            index = rng.randrange(len(candidate))
            candidate[index] = (rng.choice(PAIR_TITLES), candidate[index][1])
        elif operation == "edit" and candidate:
            index = rng.randrange(len(candidate))
            candidate[index] = (candidate[index][0], rng.choice(PAIR_TEXTS))
        elif operation == "empty" and candidate:
            index = rng.randrange(len(candidate))
            candidate[index] = (candidate[index][0], "")
        elif operation == "borrow" and candidate:
            index = rng.randrange(len(candidate))
            sources = [item for version in history for item in version if item != candidate[index]]
            if sources:
                candidate[index] = (candidate[index][0], rng.choice(sources)[1])
        elif operation == "restore" and history:
            candidate = list(rng.choice(history))
        markdown = note_of(*candidate)
        if markdown != before:
            chapters[:] = candidate
            return True
    return False


def test_random_edits_keep_progress_and_quiz_on_the_same_chapter():
    rng = random.Random(RANDOM_SEED + 1)
    for _ in range(30):
        count = rng.randint(1, 4)
        chapters = [(rng.choice(PAIR_TITLES), rng.choice(PAIR_TEXTS)) for _ in range(count)]
        history = [list(chapters)]
        for _ in range(rng.randint(5, 10)):
            if _random_pair_edit(rng, chapters, history):
                history.append(list(chapters))
        _compare_with_quizzes(
            note_of(*history[0]),
            [(i + 1) / 10 for i in range(count)],
            tuple(range(0, count, 2)),
            [note_of(*version) for version in history],
            keep_reading=True,
        )


@pytest.mark.parametrize(
    "chapters",
    [
        pytest.param((("Review", ""), ("Review", "")), id="empty"),
        pytest.param(
            (("Review", "![one](a.png)"), ("Review", "![two](b.png)")),
            id="images",
        ),
    ],
)
def test_repeated_reports_and_relinking_keep_same_title_empty_and_image_chapters(chapters):
    markdown = note_of(*chapters)
    digest = note_digest(markdown)
    state = state_of(markdown, {0: 0.5, 1: 0.9}, complete=(1,))
    original_outline = outline_of(tuple(note_chapters(markdown, TITLE)))

    for _ in range(3):
        state = merge_report(
            state,
            furthest_fraction=0.0,
            batches=[ReadBatch(digest, 2, {0: 0.5, 1: 0.9})],
            structure=structure(markdown),
        )
        assert fractions(state) == {0: 0.5, 1: 0.9}
        assert complete_flags(state) == {0: False, 1: True}
        assert [read.origin_digest for read in state.reads] == [
            mark.digest for mark in original_outline[:2]
        ]

    relinked = merge_report(
        state,
        furthest_fraction=0.0,
        batches=[ReadBatch(digest, 2, {})],
        structure=structure(markdown, point_ids=(("new-0",), ("new-1",))),
    )
    assert fractions(relinked) == {0: 0.5, 1: 0.9}
    assert complete_flags(relinked) == {0: False, 1: True}
    assert [chapter.point_ids for chapter in relinked.chapters] == [("new-0",), ("new-1",)]
    assert unplaced(relinked) == ()


def test_an_intro_edit_with_the_same_outline_keeps_duplicate_image_chapters():
    original = "# Note\n\noriginal intro\n\n" + note_of(
        ("Review", "![one](a.png)"), ("Review", "![two](b.png)")
    )
    edited = "# Note\n\nedited intro\n\n" + note_of(
        ("Review", "![one](a.png)"), ("Review", "![two](b.png)")
    )
    state = state_of(original, {0: 0.5, 1: 0.9}, complete=(1,))

    merged = merge_report(
        state,
        furthest_fraction=0.0,
        batches=[ReadBatch(note_digest(edited), 2, {})],
        structure=structure(edited),
    )

    assert fractions(merged) == {0: 0.5, 1: 0.9}
    assert complete_flags(merged) == {0: False, 1: True}
    assert unplaced(merged) == ()
    assert merged.note_digest == note_digest(edited)


def test_migrated_empty_and_image_chapters_keep_reads_and_marks_when_titles_stay_the_same():
    for chapters in (
        (("Review", ""), ("Review", "")),
        (("Review", "![one](a.png)"), ("Review", "![two](b.png)")),
        (("Intro", ""), ("Intro", "![](same.png)"), ("End", "z")),
    ):
        markdown = note_of(*chapters)
        state = migrated_state(markdown, {0: 0.85, 1: 0.35}, complete=(0,))
        state = replace(state, furthest_fraction=0.7)

        merged = merge_report(
            state,
            furthest_fraction=0.0,
            batches=[ReadBatch(note_digest(markdown), len(chapters), {})],
            structure=structure(markdown, baseline=structure(markdown).chapters),
        )

        assert fractions(merged) == {index: {0: 0.85, 1: 0.35}.get(index, 0.0) for index in range(len(chapters))}
        assert complete_flags(merged) == {index: index == 0 for index in range(len(chapters))}
        assert merged.furthest_fraction == 0.7
        assert unplaced(merged) == ()
        assert merged.note_digest == note_digest(markdown)


def test_migrated_titles_that_change_without_a_baseline_never_claim_new_chapters():
    original = note_of(("Alpha", "alpha body"), ("Beta", "beta body"))
    state = migrated_state(original, {0: 0.95}, complete=(0,))
    renamed_and_inserted = note_of(("New", "new body"), ("Alpha renamed", "alpha body"), ("Beta", "beta body"))

    merged = merge_report(
        state,
        furthest_fraction=0.0,
        batches=[ReadBatch(note_digest(renamed_and_inserted), 3, {})],
        structure=structure(renamed_and_inserted),
    )

    assert fractions(merged) == {0: 0.0, 1: 0.0, 2: 0.0}
    assert complete_flags(merged) == {0: False, 1: False, 2: False}
    assert [(lost.title, lost.digest, lost.origin_digest, lost.read_fraction, lost.manual_complete) for lost in unplaced(merged)] == [
        ("Alpha", "", "", 0.95, True)
    ]

    swapped_titles = note_of(("Beta", "alpha body"), ("Alpha", "beta body"))
    swapped = merge_report(
        state,
        furthest_fraction=0.0,
        batches=[ReadBatch(note_digest(swapped_titles), 2, {})],
        structure=structure(swapped_titles),
    )
    assert fractions(swapped) == {0: 0.0, 1: 0.0}
    assert complete_flags(swapped) == {0: False, 1: False}
    assert [(lost.title, lost.read_fraction, lost.manual_complete) for lost in unplaced(swapped)] == [
        ("Alpha", 0.95, True)
    ]


def test_migrated_titles_that_change_with_a_baseline_follow_the_original_chapters():
    original = note_of(("Alpha", "alpha body"), ("Beta", "beta body"))
    baseline = structure(original).chapters
    state = migrated_state(original, {0: 0.95}, complete=(0,))
    renamed_and_inserted = note_of(("New", "new body"), ("Alpha renamed", "alpha body"), ("Beta", "beta body"))

    merged = merge_report(
        state,
        furthest_fraction=0.0,
        batches=[ReadBatch(note_digest(renamed_and_inserted), 3, {})],
        structure=structure(renamed_and_inserted, baseline=baseline),
    )

    assert fractions(merged) == {0: 0.0, 1: 0.95, 2: 0.0}
    assert complete_flags(merged) == {0: False, 1: True, 2: False}
    assert merged.reads[0].origin_digest == chapter_digest("alpha body")
    assert [chapter.title for chapter in merged.chapters] == ["New", "Alpha renamed", "Beta"]
    assert unplaced(merged) == ()

    swapped_titles = note_of(("Beta", "alpha body"), ("Alpha", "beta body"))
    swapped = merge_report(
        state,
        furthest_fraction=0.0,
        batches=[ReadBatch(note_digest(swapped_titles), 2, {})],
        structure=structure(swapped_titles, baseline=baseline),
    )
    assert fractions(swapped) == {0: 0.95, 1: 0.0}
    assert complete_flags(swapped) == {0: True, 1: False}
    assert unplaced(swapped) == ()


@pytest.mark.parametrize(
    ("known_digest", "outline"),
    [
        pytest.param(False, (), id="migrated-empty-outline"),
        pytest.param(False, (ChapterMark("only", "one"),), id="migrated-short-outline"),
        pytest.param(True, (), id="linked-empty-outline"),
        pytest.param(True, (ChapterMark("only", "one"),), id="linked-short-outline"),
    ],
)
def test_a_stored_outline_shorter_than_the_chapters_never_raises(known_digest, outline):
    original = note_of(("Alpha", "alpha body"), ("Beta", "beta body"), ("Gamma", "gamma body"))
    changed = note_of(("One", "one body"), ("Two", "two body"), ("Three", "three body"))
    state = migrated_state(original, {0: 0.4, 1: 0.5, 2: 0.6}, complete=(1,))
    state = replace(state, outline=outline)
    if known_digest:
        state = replace(state, note_digest=note_digest(original))

    merged = merge_report(
        state,
        furthest_fraction=0.0,
        batches=[ReadBatch(note_digest(changed), 3, {})],
        structure=structure(changed),
    )

    assert len(merged.chapters) == 3
    assert all(not chapter.manual_complete for chapter in merged.chapters)


def test_repeated_reports_and_relinking_keep_same_title_image_chapters():
    chapters = (("Review", "![one](a.png)"), ("Review", "![two](b.png)"))
    markdown = note_of(*chapters)
    digest = note_digest(markdown)
    state = state_of(markdown, {0: 0.5, 1: 0.9}, complete=(1,))
    original_outline = outline_of(tuple(note_chapters(markdown, TITLE)))

    for _ in range(3):
        state = merge_report(
            state,
            furthest_fraction=0.0,
            batches=[ReadBatch(digest, 2, {0: 0.5, 1: 0.9})],
            structure=structure(markdown),
        )
        assert fractions(state) == {0: 0.5, 1: 0.9}
        assert complete_flags(state) == {0: False, 1: True}
        assert [read.origin_digest for read in state.reads] == [
            mark.digest for mark in original_outline[:2]
        ]

    relinked = merge_report(
        state,
        furthest_fraction=0.0,
        batches=[ReadBatch(digest, 2, {})],
        structure=structure(markdown, point_ids=(("new-0",), ("new-1",))),
    )
    assert fractions(relinked) == {0: 0.5, 1: 0.9}
    assert complete_flags(relinked) == {0: False, 1: True}
    assert [chapter.point_ids for chapter in relinked.chapters] == [("new-0",), ("new-1",)]
    assert unplaced(relinked) == ()


def test_identical_lost_records_keep_their_individual_progress():
    base = note_of(("Review", "same"), ("Review", "same"))
    state = state_of(base, {0: 0.2, 1: 0.7}, complete=(1,))
    moved = reanchor(state, note_of(("Other", "other")))

    assert fractions(moved) == {0: 0.0}
    assert [(r.no, r.read_fraction, r.manual_complete) for r in unplaced(moved)] == [
        (0, 0.2, False), (1, 0.7, True)
    ]


def test_deleting_every_chapter_one_by_one_keeps_and_restores_all_reads():
    chapters = long_note(8)
    markdown = note_of(*chapters)
    reads = {index: (index + 1) / 100 for index in range(len(chapters))}
    marks = tuple(range(0, 8, 3))
    state = state_of(markdown, reads, complete=marks)

    remaining = list(chapters)
    for _ in range(8):
        remaining.pop()
        state = reanchor(state, note_of(*remaining))

    assert len(unplaced(state)) == 8
    assert all(chapter.read_fraction == 0.0 for chapter in state.chapters)

    restored = reanchor(state, markdown)
    assert fractions(restored) == reads
    assert complete_flags(restored) == {index: index in marks for index in range(8)}
    assert unplaced(restored) == ()


@dataclass(frozen=True)
class _LostLike:
    id: str
    chapter_index: int | None
    chapter_digest: str
    placed_title: str
    placed_digest: str
    placed_outline: Outline


def _random_outline_chapters(rng: random.Random) -> tuple[Chapter, ...]:
    total = rng.choice((0, 1, 2, 3, 5, 59, 60, 61, 64))
    listed = min(total, MAX_CHAPTERS)
    titles = ("A", "B", "Review", "")
    texts = ("", "x", "y", "![a](i.png)", "same text")
    chapters: list[Chapter] = []
    for index in range(listed):
        unlisted = ""
        if index == MAX_CHAPTERS - 1 and total > MAX_CHAPTERS:
            unlisted = "\n".join(rng.choice(texts) for _ in range(total - MAX_CHAPTERS))
        chapters.append(Chapter(index, rng.choice(titles), rng.choice(texts), unlisted))
    return tuple(chapters)


def test_kept_outline_gives_a_chapterless_record_the_same_placement():
    rng = random.Random(RANDOM_SEED + 2)
    for trial in range(100):
        new_chapters = _random_outline_chapters(rng)
        full_records: list[_LostLike] = []
        kept_records: list[_LostLike] = []
        for position in range(rng.randint(1, 3)):
            old_chapters = _random_outline_chapters(rng)
            old_outline = outline_of(old_chapters)
            digests = [mark.digest for mark in old_outline[:MAX_CHAPTERS]]
            placed_digest = rng.choice(digests) if digests and rng.random() < 0.8 else rng.choice(("", "d" * 64))
            origin_digest = rng.choice(
                (placed_digest, *digests, chapter_digest(""), "", "e" * 64)
            )
            name = f"r{position}"
            full_records.append(
                _LostLike(name, None, origin_digest, "Old", placed_digest, old_outline)
            )
            kept_records.append(
                _LostLike(
                    name,
                    None,
                    origin_digest,
                    "Old",
                    placed_digest,
                    kept_outline(old_outline, {placed_digest, origin_digest}),
                )
            )
        full = place(full_records, new_chapters)
        kept = place(kept_records, new_chapters)
        for record in full_records:
            assert full[record.id].place.index == kept[record.id].place.index, f"trial={trial}"
            assert full[record.id].stale == kept[record.id].stale, f"trial={trial}"
            assert full[record.id].place.title == kept[record.id].place.title, f"trial={trial}"
            assert full[record.id].place.digest == kept[record.id].place.digest, f"trial={trial}"


def test_swapping_same_title_image_chapters_leaves_both_reads_unplaced():
    images = (("Review", "![one](a.png)"), ("Review", "![two](b.png)"))
    moved = _compare_with_quizzes(note_of(*images), [0.85, 0.35], (0,), [note_of(*reversed(images))])
    assert len(unplaced(moved)) == 2
    assert fractions(moved) == {0: 0.0, 1: 0.0}
    assert complete_flags(moved) == {0: False, 1: False}


@pytest.mark.parametrize(
    ("original", "edited"),
    [
        (note_of(("Review", "alpha"), ("Review", "beta")), note_of(("Review", "beta"), ("Review", "alpha"))),
        (note_of(("A", "alpha"), ("B", "beta")), note_of(("A", "beta"), ("B", "alpha"))),
        (note_of(("A", "alpha"), ("B", "beta")), note_of(("A", "new"), ("Renamed", "alpha"), ("B", "beta"))),
    ],
)
def test_migrated_reads_follow_the_baseline_text_even_when_titles_are_reused(original, edited):
    state = migrated_state(original, {0: 0.95}, complete=(0,))
    merged = merge_report(
        state, furthest_fraction=0, batches=[], structure=structure(edited, baseline=structure(original).chapters)
    )
    assert merged.reads == (ReadRecord(0, 1, chapter_digest("alpha"), 0.95, True),)
    assert fractions(merged) == {i: 0.95 if i == 1 else 0.0 for i in range(len(merged.chapters))}
    assert complete_flags(merged) == {i: i == 1 for i in range(len(merged.chapters))}


@pytest.mark.parametrize("baseline", [None, (Chapter(0, "A", "alpha"), Chapter(1, "B", "beta"))])
def test_migrated_reads_need_a_reliable_baseline_even_when_the_new_titles_match(baseline):
    original = note_of(("Review", "alpha"), ("Review", "beta"))
    state = migrated_state(original, {0: 0.95, 1: 0.4}, complete=(0,))
    edited = note_of(("Review", "beta"), ("Review", "alpha"))
    merged = merge_report(
        state, furthest_fraction=0, batches=[], structure=structure(edited, baseline=baseline)
    )
    assert merged.reads == (
        ReadRecord(0, None, "", 0.95, True, "Review"),
        ReadRecord(1, None, "", 0.4, False, "Review"),
    )
    assert fractions(merged) == {0: 0, 1: 0}
    assert complete_flags(merged) == {0: False, 1: False}
    assert reanchor(merged, original).reads == merged.reads


def test_a_read_beyond_the_stored_outline_has_no_position_to_follow():
    original = note_of(("A", "alpha"), ("B", "beta"))
    state = migrated_state(original, {1: 0.85}, complete=(1,))
    short = structure(note_of(("A", "alpha")))
    state = replace(state, note_digest=short.note_digest, outline=outline_of(short.chapters))
    edited = note_of(("A", "changed"))
    merged = reanchor(state, edited)
    assert merged.reads == (ReadRecord(1, None, "", 0.85, True, "B"),)
    assert reanchor(merged, edited) == merged


def test_chapters_digest_distinguishes_field_boundaries_and_unlisted_images():
    chapter = Chapter(0, "ab", "c", "![a](a.png)")
    digest = chapters_digest([chapter])
    assert len(digest) == 64
    assert digest != chapters_digest([replace(chapter, title="a", text="bc")])
    assert digest != chapters_digest([replace(chapter, unlisted="![b](b.png)")])
    assert digest != chapters_digest([replace(chapter, text=chapter.text + chapter.unlisted, unlisted="")])


def test_a_refreshed_split_supplies_the_count_even_when_the_text_digest_is_unchanged():
    text = note_of(("Real", "real"), ("A", "a"), ("B", "b"))
    current = structure(text)
    old = replace(structure(note_of(("A", "a"), ("B", "b"))), note_digest=current.note_digest)
    state = merge_report(None, furthest_fraction=0.2, batches=[], structure=old)
    merged = merge_report(
        state,
        furthest_fraction=0.9,
        batches=[ReadBatch(current.note_digest, 3, {0: 0.5}), ReadBatch(current.note_digest, 2, {0: 0.9})],
        structure=current,
    )

    assert fractions(merged) == {0: 0.5, 1: 0, 2: 0}
    assert merged.furthest_fraction == 0.2


def test_mixed_batches_update_each_version_once_and_ignore_other_versions():
    original = note_of(("A", "a"), ("B", "b"))
    edited = note_of(("X", "x"), ("B", "b"), ("A", "a"))
    state = state_of(original, {0: 0.3})
    batches = [
        ReadBatch(note_digest(edited), 3, {0: 0.45, 2: 0.4}),
        ReadBatch(note_digest(original), 2, {0: 0.65, 1: 0.75}),
        ReadBatch("stale", 2, {1: 0.95}),
        ReadBatch(note_digest(edited), 3, {0: 0.55, 1: 0.5}),
    ]
    merged = merge_report(state, furthest_fraction=0.95, batches=batches, structure=structure(edited))
    assert fractions(merged) == {0: 0.55, 1: 0.75, 2: 0.65}
    assert merged.reads == (
        ReadRecord(0, 2, chapter_digest("a"), 0.65, False),
        ReadRecord(1, 1, chapter_digest("b"), 0.75, False),
        ReadRecord(2, 0, chapter_digest("x"), 0.55, False),
    )
    assert merge_report(merged, furthest_fraction=0.95, batches=batches, structure=structure(edited)) == merged


@pytest.mark.parametrize("mark_first", [False, True])
def test_a_new_origin_in_a_shared_chapter_keeps_its_own_read_and_mark(mark_first):
    original = note_of(("A", "a"), ("B", "b"))
    state = state_of(original, {1: 0.4, 0: 0.3})
    for markdown in SHARED_CHAPTER_EDITS:
        state = reanchor(state, markdown)
    assert [r.chapter_index for r in state.reads] == [0, 0]
    current = SHARED_CHAPTER_EDITS[-1]
    quiz = _quiz_set_for(structure(current).chapters, 0)
    if mark_first:
        state = set_complete(state, 0, True, state.note_digest, len(state.chapters))
        assert state is not None
    batch = ReadBatch(state.note_digest, len(state.chapters), {0: 0.95})
    state = merge_report(state, furthest_fraction=0, batches=[batch], structure=None)
    state = set_complete(state, 0, True, state.note_digest, len(state.chapters))
    assert state is not None
    assert merge_report(state, furthest_fraction=0, batches=[batch], structure=None) == state
    assert set_complete(state, 0, True, state.note_digest, len(state.chapters)) == state
    for markdown, expected in [(original, None), (current, 0)]:
        state = reanchor(state, markdown)
        quiz = placed_at(quiz, place([quiz], structure(markdown).chapters)[quiz.id].place)
        assert quiz.chapter_index == expected
        assert [
            (r.chapter_index, r.read_fraction, r.manual_complete)
            for r in state.reads
            if r.origin_digest == quiz.chapter_digest
        ] == [(expected, 0.95, True)]
        if markdown == original:
            assert fractions(state) == {0: 0.3, 1: 0.4}
            assert complete_flags(state) == {0: False, 1: False}


def test_a_shared_chapter_compares_a_read_with_its_own_origin():
    original = note_of(("A", "a"), ("B", "b"))
    state = state_of(original, {1: 0.9, 0: 0.35})
    for markdown in SHARED_CHAPTER_EDITS[:3]:
        state = reanchor(state, markdown)
    assert [r.chapter_index for r in state.reads] == [0, 0]
    batch = ReadBatch(state.note_digest, len(state.chapters), {0: 0.7})
    updated = merge_report(state, furthest_fraction=0, batches=[batch], structure=None)
    marked = set_complete(updated, 0, True, state.note_digest, len(state.chapters))
    assert marked is not None
    assert fractions(marked) == {0: 0.9}
    assert complete_flags(marked) == {0: True}
    restored = reanchor(reanchor(marked, SHARED_CHAPTER_EDITS[-1]), original)
    assert fractions(restored) == {0: 0.7, 1: 0.9}
    assert complete_flags(restored) == {0: True, 1: False}


def test_the_only_read_keeps_its_origin_when_reading_a_rewritten_chapter():
    state = state_of(note_of(("A", "a")), {0: 0.35})
    rewritten = reanchor(state, note_of(("A", "new text")))
    batch = ReadBatch(rewritten.note_digest, len(rewritten.chapters), {0: 0.7})
    updated = merge_report(rewritten, furthest_fraction=0, batches=[batch], structure=None)
    marked = set_complete(updated, 0, True, rewritten.note_digest, len(rewritten.chapters))
    assert marked is not None
    assert marked.reads == (ReadRecord(0, 0, chapter_digest("a"), 0.7, True),)


def test_a_shared_chapter_uses_the_lowest_number_among_matching_origins():
    state = state_of(note_of(("A", "a")), {0: 0.4})
    reads = (
        ReadRecord(1, 0, chapter_digest("b"), 0.2, False),
        ReadRecord(4, 0, chapter_digest("a"), 0.4, False),
        ReadRecord(8, 0, chapter_digest("a"), 0.3, False),
    )
    state = replace(state, reads=reads)
    batch = ReadBatch(state.note_digest, len(state.chapters), {0: 0.7})
    updated = merge_report(state, furthest_fraction=0, batches=[batch], structure=None)
    marked = set_complete(updated, 0, True, state.note_digest, len(state.chapters))
    assert marked is not None
    assert marked.reads == (reads[0], replace(reads[1], read_fraction=0.7, manual_complete=True), reads[2])


def test_clearing_a_shared_chapter_removes_all_marks_and_drops_only_empty_reads():
    original = note_of(("A", "a"), ("B", "b"))
    state = state_of(original, {1: 0.35}, complete=(0, 1))
    for markdown in SHARED_CHAPTER_EDITS:
        state = reanchor(state, markdown)
    assert [r.manual_complete for r in state.reads] == [True, True]
    cleared = set_complete(state, 0, False, state.note_digest, len(state.chapters))
    assert cleared is not None
    assert cleared.reads == (ReadRecord(0, 0, chapter_digest("b"), 0.35, False),)
    assert fractions(cleared) == {0: 0.35}
    assert complete_flags(cleared) == {0: False}


def test_a_row_without_a_note_digest_only_trusts_the_baseline():
    original = note_of(("Review", "alpha"), ("Review", "beta"))
    state = replace(state_of(original, {0: 0.95}, complete=(0,)), note_digest="")
    merged = reanchor(state, original)
    assert merged.reads == (ReadRecord(0, None, "", 0.95, True, "Review"),)
    assert fractions(merged) == {0: 0.0, 1: 0.0}
    assert complete_flags(merged) == {0: False, 1: False}
