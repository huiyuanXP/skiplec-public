"""Which chapter of the current note a stored quiz set belongs to."""

from __future__ import annotations

import random
import uuid
from collections.abc import Iterator
from dataclasses import replace
from datetime import UTC, datetime
from hashlib import sha256
from itertools import combinations, count, permutations

import pytest

from app.learning.chapters import MAX_CHAPTERS, Chapter, note_chapters
from app.learning.legacy_digests import legacy_title
from app.learning.quiz_placement import (
    Placement,
    chapter_digest,
    chapter_place,
    current_sets,
    moved_sets,
    place,
    placed_at,
)
from app.learning.quiz_store import ChapterMark, ChapterPlace, QuizSet

NOTE = """## Paging
The **TLB** caches `translations`.

- a page table maps pages
- 1\\. walks cost time

## Replacement
LRU evicts the least recently used page.
"""


def note_of(*chapters: tuple[str, str]) -> str:
    return "\n".join(f"## {title}\n{text}\n" for title, text in chapters)


def written_from(note: str, index: int) -> QuizSet:
    origin = chapter_at(note, index)
    return QuizSet(
        id=str(uuid.uuid4()),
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
        created_at=datetime(2026, 12, 1, tzinfo=UTC),
        questions=(),
    )


def chapter_at(note: str, index: int) -> ChapterPlace:
    chapters = note_chapters(note, "x")
    return chapter_place(chapters[index], chapters)


def placed(note: str, *sets: QuizSet) -> list[Placement]:
    result = place(sets, note_chapters(note, "x"))
    return [result[quiz_set.id] for quiz_set in sets]


def legacy_mark(title: str, stripped_body: str) -> ChapterMark:
    """Inputs are the stored plain title and the body after v1 stripped formatting and whitespace."""
    return ChapterMark(sha256(title.encode()).hexdigest()[:16], sha256(stripped_body.encode()).hexdigest())


def legacy_set(note: str, *marks: ChapterMark) -> QuizSet:
    return replace(
        written_from(note, 0), chapter_title="ab", placed_title="ab", placed_outline=marks,
        chapter_digest=marks[0].digest, placed_digest=marks[0].digest,
    )


@pytest.mark.parametrize(
    ("before", "after"),
    [
        ("a * b", "a ** b"), ("a_b", "ab"), ("a ~ b", "ab"),
        ("`a_b`", "`ab`"), ("`a  b`", "`a b`"), ("`a * b`", "`a ** b`"),
        ("```py\na * b\n```", "```py\na ** b\n```"),
        ("```\n  x\n```", "```\nx\n```"), ("    x\n      y", "    x\n    y"),
        ("$x_i$", "$xi$"), ("$x  * y$", "$x * y$"),
        ("$$\na * b\n$$", "$$\na ** b\n$$"),
        (r"\(a  b\)", r"\(a b\)"), (r"\[a * b\]", r"\[a ** b\]"),
        ("[name](https://a_b)", "[name](https://ab)"),
    ],
)
def test_literal_body_changes_mark_quizzes_stale(before: str, after: str) -> None:
    original = written_from(note_of(("Code", before)), 0)
    [updated] = placed(note_of(("Code", after)), original)
    assert updated.place.index == 0 and updated.stale


def test_only_content_affects_the_digest() -> None:
    assert chapter_digest("**one** *two* a\\_b") == chapter_digest("__one__\n_two_ a_b")
    assert chapter_digest("![alt](url)\n\n<img src='x'>") == chapter_digest("")
    assert chapter_digest("```\n```") == chapter_digest("")
    assert chapter_digest("[name](https://a)") != chapter_digest("[name](https://b)")


def test_legacy_quiz_upgrades_once_then_distinguishes_operators() -> None:
    note = note_of(("`a_b`", "`a * b`"), ("Other", "other"))
    old = legacy_set(note, legacy_mark("ab", "ab"), legacy_mark("Other", "other"))
    [same] = placed(note, old)
    upgraded = placed_at(old, same.place)
    assert not same.stale and upgraded.placed_title == "a_b"
    assert upgraded.chapter_digest == upgraded.placed_digest == chapter_digest("`a * b`")
    assert upgraded.chapter_digest.startswith("2:")
    assert upgraded.placed_outline == chapter_at(note, 0).outline
    assert not moved_sets([upgraded], place([upgraded], note_chapters(note, "x")))
    assert placed(note.replace("a * b", "a ** b"), upgraded)[0].stale
    assert placed(note_of(("Other", "other"), ("Power", "`a ** b`")), upgraded)[0].place.index is None


def test_legacy_quiz_follows_old_title_after_edit_and_recovers_its_origin() -> None:
    original = note_of(("`a_b`", "`a * b`"), ("Other", "other"))
    old = legacy_set(original, legacy_mark("ab", "ab"), legacy_mark("Other", "other"))
    edited = note_of(("Other", "other"), ("`a_b`", "changed"))
    [changed] = placed(edited, old)
    assert changed.place.index == 1 and changed.stale
    current = placed_at(old, changed.place)
    assert current.placed_digest == chapter_digest("changed") and current.chapter_digest == old.chapter_digest
    assert placed(edited, current)[0].stale
    lost = placed_at(current, placed(note_of(("Other", "other")), current)[0].place)
    assert lost.chapter_index is None
    [restored] = placed(original, lost)
    assert restored.place.index == 0 and not restored.stale
    recovered = placed_at(lost, restored.place)
    assert recovered.chapter_digest == lost.chapter_digest
    assert recovered.placed_digest == chapter_digest("`a * b`")


def test_legacy_chapterless_quiz_yields_to_exact_current_text() -> None:
    original = note_of(("`a_b`", "`a * b`"))
    old = replace(legacy_set(original, legacy_mark("ab", "ab")), chapter_index=None)
    power = note_of(("Power", "`a ** b`"))
    owner = written_from(power, 0)
    [lost, current] = placed(power, old, owner)
    assert lost.place.index is None and current.place.index == 0
    [lost, edited] = placed(power.replace("**", "***"), old, owner)
    assert lost.place.index is None and edited.place.index == 0 and edited.stale
    [back] = placed(original, old)
    assert back.place.index == 0 and not back.stale
    recovered = placed_at(old, back.place)
    assert recovered.chapter_digest == old.chapter_digest
    assert recovered.placed_digest == chapter_digest("`a * b`")


def test_a_chapterless_legacy_quiz_returns_only_under_its_own_title() -> None:
    original = note_of(("Multiplication", "`a * b`"), ("Other", "other"))
    mark = legacy_mark("Multiplication", "ab")
    old = replace(
        legacy_set(original, mark, legacy_mark("Other", "other")),
        chapter_title="Multiplication",
        placed_title="Multiplication",
    )
    [lost] = placed(note_of(("Other", "other")), old)
    assert lost.place.index is None
    kept = placed_at(old, lost.place)
    assert kept.chapter_digest == kept.placed_digest == mark.digest

    [waiting] = placed(note_of(("Other", "other"), ("Exponentiation", "`a ** b`")), kept)
    assert waiting.place.index is None
    waiting_stored = placed_at(kept, waiting.place)
    assert waiting_stored.chapter_digest == waiting_stored.placed_digest == mark.digest

    [restored] = placed(original, waiting_stored)
    assert restored.place.index == 0 and not restored.stale
    recovered = placed_at(waiting_stored, restored.place)
    assert recovered.chapter_digest == mark.digest
    assert recovered.placed_digest == chapter_digest("`a * b`")
    assert moved_sets([recovered], place([recovered], note_chapters(original, "x"))) == {}

    [both] = placed(note_of(("Multiplication", "`a * b`"), ("Exponentiation", "`a ** b`")), waiting_stored)
    assert both.place.index is None
    both_stored = placed_at(waiting_stored, both.place)
    assert both_stored.chapter_digest == both_stored.placed_digest == mark.digest
    [back] = placed(original, both_stored)
    assert back.place.index == 0 and not back.stale
    assert placed_at(both_stored, back.place).chapter_digest == mark.digest


def test_a_waiting_legacy_quiz_shares_its_chapter_with_a_newer_set() -> None:
    original = note_of(("Multiplication", "`a * b`"), ("Other", "other"))
    mark = legacy_mark("Multiplication", "ab")
    old = replace(
        legacy_set(original, mark, legacy_mark("Other", "other")),
        chapter_title="Multiplication",
        placed_title="Multiplication",
    )
    [lost] = placed(note_of(("Other", "other")), old)
    waiting = placed_at(old, lost.place)
    newer = written_from(original, 0)

    placements = place([newer, waiting], note_chapters(original, "x"))

    assert placements[waiting.id].place.index == 0
    assert placements[newer.id].place.index == 0
    [current] = current_sets([newer, waiting], placements).values()
    assert current.quiz_set.id == newer.id


def test_a_guessed_legacy_origin_is_kept_until_the_original_returns() -> None:
    original = note_of(("`a * b`", "`a * b`"), ("Other", "other"))
    title = legacy_title(Chapter(0, "`a * b`", "`a * b`"))
    mark = legacy_mark(title, "ab")
    old = replace(
        legacy_set(original, mark, legacy_mark("Other", "other")),
        chapter_index=None,
        chapter_title=title,
        placed_title=title,
    )
    [lost] = placed(note_of(("Other", "other")), old)
    assert lost.place.index is None
    kept = placed_at(old, lost.place)
    assert kept.chapter_digest == kept.placed_digest == mark.digest

    both = note_of(("Other", "other"), ("Multiplication", "`a * b`"), ("`a ** b`", "`a ** b`"))
    [waiting] = placed(both, kept)
    assert waiting.place.index is None
    kept_both = placed_at(kept, waiting.place)
    assert kept_both.chapter_digest == kept_both.placed_digest == mark.digest

    power = note_of(("Other", "other"), ("`a ** b`", "`a ** b`"))
    [adopted] = placed(power, kept)
    stored_power = placed_at(kept, adopted.place)
    assert stored_power.chapter_digest == mark.digest
    for _ in range(2):
        [again] = placed(power, stored_power)
        stored_power = placed_at(stored_power, again.place)
        assert stored_power.chapter_digest == mark.digest

    for stored in (kept_both, stored_power):
        [back] = placed(original, stored)
        assert back.place.index == 0 and not back.stale
        assert placed_at(stored, back.place).chapter_digest == mark.digest


def test_a_renamed_legacy_quiz_returns_to_its_restored_original() -> None:
    original = note_of(("Multiplication", "`a * b`"), ("Other", "other"))
    old_origin = legacy_mark("Multiplication", "ab").digest
    outline = (
        legacy_mark("Intro", "Overview"),
        legacy_mark("Products", "abExample:2×3=6."),
        legacy_mark("Other", "other"),
    )
    old = replace(
        legacy_set(original, *outline),
        chapter_index=1,
        chapter_title="Products",
        placed_title="Products",
        chapter_digest=old_origin,
        placed_digest=outline[1].digest,
    )
    edited = note_of(
        ("Intro", "Overview"),
        ("Products", "`a * b`\n\nExample: 2 × 3 = 6."),
        ("Other", "other"),
    )
    [opened] = placed(edited, old)
    assert opened.place.index == 1
    stored = placed_at(old, opened.place)
    assert stored.chapter_digest == old_origin

    [back] = placed(original, stored)
    assert back.place.index == 0 and not back.stale
    assert placed_at(stored, back.place).chapter_digest == old_origin


def test_matching_legacy_titles_do_not_merge_current_code_titles() -> None:
    original = note_of(("`a_b`", "first"), ("`ab`", "second"))
    old = legacy_set(original, legacy_mark("ab", "first"), legacy_mark("ab", "second"))
    upgraded = placed_at(old, placed(original, old)[0].place)
    other = written_from(original, 1)
    moved = note_of(("`ab`", "new second"), ("`a_b`", "new first"))
    assert [p.place.index for p in placed(moved, upgraded, other)] == [1, 0]


def test_legacy_quiz_that_was_already_stale_keeps_its_origin_until_restored() -> None:
    note = note_of(("`a_b`", "edited"))
    original = legacy_mark("ab", "ab").digest
    old = replace(legacy_set(note, legacy_mark("ab", "edited")), chapter_digest=original)
    [same] = placed(note, old)
    upgraded = placed_at(old, same.place)
    assert same.stale and upgraded.chapter_digest == original
    assert upgraded.placed_digest == chapter_digest("edited")
    [back] = placed(note_of(("`a_b`", "`a * b`")), upgraded)
    assert not back.stale
    recovered = placed_at(upgraded, back.place)
    assert recovered.chapter_digest == original
    assert recovered.placed_digest == chapter_digest("`a * b`")


def test_legacy_origin_already_in_another_chapter_stays_unplaced() -> None:
    note = note_of(("ab", "changed"), ("Other", "alpha"))
    old = legacy_set(note, legacy_mark("ab", "changed"), legacy_mark("Other", "alpha"))
    old = replace(old, chapter_digest=legacy_mark("ab", "alpha").digest)
    item = placed_at(old, placed(note, old)[0].place)
    for current in (note_of(("Other", "alpha")), note_of(("Renamed", "alpha"))):
        [result] = placed(current, item)
        assert result.place.index is None and result.stale
        item = placed_at(item, result.place)


def test_an_editor_reflow_keeps_the_digest():
    reflowed = """## Paging

The __TLB__ caches
`translations`.
![figure](a.png)
* a page table maps pages
* 1. walks cost time

## Replacement
LRU evicts the least recently used page.
"""
    paging = written_from(NOTE, 0)

    assert placed(reflowed, paging) == [Placement(chapter_at(reflowed, 0), stale=False)]
    assert chapter_digest("The TLB caches pages.") != chapter_digest("The TLB caches translations.")


def test_editing_one_chapter_marks_only_its_set_stale():
    edited = NOTE.replace("least recently used", "least frequently used")

    assert placed(edited, written_from(NOTE, 0), written_from(NOTE, 1)) == [
        Placement(chapter_at(edited, 0), stale=False),
        Placement(chapter_at(edited, 1), stale=True),
    ]


def test_sets_move_with_their_chapters_when_one_is_inserted():
    inserted = "## Intro\nNew text.\n\n" + NOTE
    sets = [written_from(NOTE, 0), written_from(NOTE, 1)]

    assert placed(inserted, *sets) == [
        Placement(chapter_at(inserted, 1), stale=False),
        Placement(chapter_at(inserted, 2), stale=False),
    ]
    moved = moved_sets(sets, place(sets, note_chapters(inserted, "x")))
    assert moved == {sets[0].id: chapter_at(inserted, 1), sets[1].id: chapter_at(inserted, 2)}


def test_a_renamed_and_edited_chapter_keeps_its_set_and_a_deleted_one_loses_its_own():
    renamed = NOTE.replace("## Replacement\nLRU evicts", "## Eviction\nFIFO drops")
    replacement = written_from(NOTE, 1)
    assert placed(renamed, replacement) == [Placement(chapter_at(renamed, 1), stale=True)]

    old = "## Gone\nDeleted words.\n\n" + NOTE
    gone, paging = written_from(old, 0), written_from(old, 1)
    assert placed(NOTE, gone, paging) == [
        Placement(ChapterPlace(None, "Gone", gone.placed_digest, gone.placed_outline), stale=True),
        Placement(chapter_at(NOTE, 0), stale=False),
    ]


def test_the_sets_of_one_chapter_share_its_index():
    edited = NOTE.replace("least recently used", "least frequently used")
    older, newer = written_from(NOTE, 1), written_from(edited, 1)

    assert placed(edited, newer, older) == [
        Placement(chapter_at(edited, 1), stale=False),
        Placement(chapter_at(edited, 1), stale=True),
    ]


def test_a_set_beyond_the_last_chapter_has_no_place_until_its_text_returns():
    paging_only = NOTE.split("## Replacement")[0]
    replacement = written_from(NOTE, 1)

    assert placed(paging_only, replacement) == [
        Placement(ChapterPlace(None, "Replacement", replacement.placed_digest, replacement.placed_outline), stale=True)
    ]
    homeless = written_from(NOTE, 1)
    assert placed(NOTE, homeless) == [Placement(chapter_at(NOTE, 1), stale=False)]


def test_deleting_a_chapter_unplaces_its_set_until_the_text_returns():
    quiz_set = written_from(NOTE, 0)
    replacement_only = "## Replacement\nLRU evicts the least recently used page.\n"

    assert placed(replacement_only, quiz_set) == [
        Placement(ChapterPlace(None, "Paging", quiz_set.placed_digest, quiz_set.placed_outline), stale=True)
    ]
    assert placed(NOTE, quiz_set) == [Placement(chapter_at(NOTE, 0), stale=False)]


def test_a_retitled_chapter_keeps_its_set_after_a_later_text_edit():
    renamed = NOTE.replace("## Replacement", "## Eviction")
    quiz_set = written_from(NOTE, 1)
    quiz_set = placed_at(quiz_set, place([quiz_set], note_chapters(renamed, "x"))[quiz_set.id].place)
    edited = renamed.replace("least recently used", "least frequently used")

    assert placed(edited, quiz_set) == [Placement(chapter_at(edited, 1), stale=True)]


def test_a_placed_chapter_keeps_its_set_after_a_later_retitle():
    edited = NOTE.replace("least recently used", "least frequently used")
    quiz_set = written_from(NOTE, 1)
    quiz_set = placed_at(quiz_set, place([quiz_set], note_chapters(edited, "x"))[quiz_set.id].place)
    retitled = edited.replace("## Replacement", "## Eviction")

    assert placed(retitled, quiz_set) == [Placement(chapter_at(retitled, 1), stale=True)]


def test_a_chapter_emptied_for_a_while_is_not_taken_for_another_empty_one():
    emptied = "## Paging\n\n## Replacement\nLRU evicts the least recently used page.\n"
    quiz_set = written_from(NOTE, 0)
    quiz_set = placed_at(quiz_set, place([quiz_set], note_chapters(emptied, "x"))[quiz_set.id].place)
    assert quiz_set.chapter_index == 0

    inserted = "## New\n\n" + emptied
    [moved] = placed(inserted, quiz_set)
    assert moved == Placement(chapter_at(inserted, 1), stale=True)
    quiz_set = placed_at(quiz_set, moved.place)
    [gone] = placed(inserted.replace("## Paging\n\n", ""), quiz_set)
    assert gone.place.index is None


def test_a_set_stays_in_its_chapter_when_another_chapter_has_the_same_title():
    duplicated = "## Review\nAlpha text.\n\n## Review\nBeta text.\n"
    quiz_set = written_from(duplicated, 0)
    edited = duplicated.replace("Alpha text.", "Alpha changed.")

    assert placed(edited, quiz_set) == [Placement(chapter_at(edited, 0), stale=True)]


def test_deleting_one_of_two_chapters_with_the_same_title_unplaces_only_its_set():
    first, second = "## Review\nAlpha text.\n\n", "## Review\nBeta text.\n"
    alpha, beta = written_from(first + second, 0), written_from(first + second, 1)

    def placed_in(note: str, *sets: QuizSet) -> list[QuizSet]:
        return [placed_at(s, p.place) for s, p in zip(sets, placed(note, *sets), strict=True)]

    left = placed_in(second, alpha, beta)
    assert [quiz_set.chapter_index for quiz_set in left] == [None, 0]
    edited = placed_in(second.replace("Beta", "Gamma"), *left)
    assert [quiz_set.chapter_index for quiz_set in edited] == [None, 0]
    assert [quiz_set.chapter_index for quiz_set in placed_in(first + second, *left)] == [0, 1]


def test_moved_sets_reports_a_new_title_or_digest_at_the_same_index():
    quiz_set = written_from(NOTE, 1)
    renamed = NOTE.replace("## Replacement", "## Eviction")
    retitled = place([quiz_set], note_chapters(renamed, "x"))
    assert retitled[quiz_set.id].place.index == quiz_set.chapter_index
    assert moved_sets([quiz_set], retitled) == {quiz_set.id: chapter_at(renamed, 1)}

    edited = NOTE.replace("least recently used", "least frequently used")
    rewritten = place([quiz_set], note_chapters(edited, "x"))
    assert rewritten[quiz_set.id].place.index == quiz_set.chapter_index
    assert moved_sets([quiz_set], rewritten) == {quiz_set.id: chapter_at(edited, 1)}


INTRO = ("Intro", "a")
PAGING = ("Paging", "b")
REPLACEMENT = ("Replacement", "c")
BASE_CHAPTERS = (INTRO, PAGING, REPLACEMENT)
BASE_NOTE = note_of(*BASE_CHAPTERS)
DUPLICATE_CHAPTERS = (INTRO, ("Review", "b"), ("Review", "c"))
DUPLICATE_NOTE = note_of(*DUPLICATE_CHAPTERS)


def changed(chapters: tuple[tuple[str, str], ...], index: int, *, title: str | None = None, text: str | None = None):
    items = list(chapters)
    old_title, old_text = items[index]
    items[index] = (old_title if title is None else title, old_text if text is None else text)
    return tuple(items)


def inserted(chapters: tuple[tuple[str, str], ...], index: int, title: str, text: str):
    return (*chapters[:index], (title, text), *chapters[index:])


def deleted(chapters: tuple[tuple[str, str], ...], index: int):
    return (*chapters[:index], *chapters[index + 1 :])


def swapped(chapters: tuple[tuple[str, str], ...]):
    items = list(chapters)
    items[1], items[2] = items[2], items[1]
    return tuple(items)


BASE_CASES = [
    pytest.param(changed(BASE_CHAPTERS, 1, title="Memory"), 1, False, 2, id="title"),
    pytest.param(changed(BASE_CHAPTERS, 1, text="b2"), 1, True, 2, id="text"),
    pytest.param(changed(BASE_CHAPTERS, 1, title="Memory", text="b2"), 1, True, 2, id="title-and-text"),
    pytest.param(inserted(BASE_CHAPTERS, 1, "New", "x"), 2, False, 3, id="insert-before"),
    pytest.param(changed(inserted(BASE_CHAPTERS, 1, "New", "x"), 2, text="b2"), 2, True, 3, id="insert-before-text"),
    pytest.param(
        changed(inserted(BASE_CHAPTERS, 1, "New", "x"), 2, title="Memory", text="b2"),
        None,
        True,
        3,
        id="insert-before-title-and-text",
    ),
    pytest.param(deleted(BASE_CHAPTERS, 0), 0, False, 1, id="delete-before"),
    pytest.param(changed(deleted(BASE_CHAPTERS, 0), 0, text="b2"), 0, True, 1, id="delete-before-text"),
    pytest.param(
        changed(deleted(BASE_CHAPTERS, 0), 0, title="Memory", text="b2"),
        None,
        True,
        1,
        id="delete-before-title-and-text",
    ),
    pytest.param(deleted(BASE_CHAPTERS, 1), None, True, 1, id="delete-current"),
    pytest.param((*deleted(BASE_CHAPTERS, 1), ("New", "x")), None, True, 1, id="delete-current-add-end"),
    pytest.param((INTRO, ("Paging", "c")), None, True, 1, id="delete-current-rename-adjacent"),
    pytest.param((INTRO, ("New", "x"), REPLACEMENT), 1, True, 2, id="delete-current-write-new"),
    pytest.param(swapped(BASE_CHAPTERS), 2, False, 1, id="swap"),
    pytest.param(changed(swapped(BASE_CHAPTERS), 2, text="b2"), 2, True, 1, id="swap-text"),
    pytest.param(
        changed(swapped(BASE_CHAPTERS), 2, title="Memory", text="b2"),
        None,
        True,
        1,
        id="swap-title-and-text",
    ),
    pytest.param((INTRO, ("Merged", "z"), ("New", "x")), None, True, None, id="delete-current-rewrite-adjacent-add-end"),
    pytest.param((INTRO, ("Merged", "z"), ("Memory", "b2")), None, True, None, id="swap-rewrite-both"),
    pytest.param((("History", "h"), ("Disks", "d"), ("Networks", "n")), None, True, None, id="replace-the-note"),
]

DUPLICATE_CASES = [
    pytest.param(changed(DUPLICATE_CHAPTERS, 1, text="b2"), 1, True, 2, id="text"),
    pytest.param(changed(DUPLICATE_CHAPTERS, 1, title="Memory", text="b2"), 1, True, 2, id="title-and-text"),
    pytest.param(deleted(DUPLICATE_CHAPTERS, 1), None, True, 1, id="delete-current"),
    pytest.param(swapped(DUPLICATE_CHAPTERS), 2, False, 1, id="swap"),
    pytest.param(changed(swapped(DUPLICATE_CHAPTERS), 2, text="b2"), None, True, 1, id="swap-text"),
    pytest.param(
        changed(inserted(DUPLICATE_CHAPTERS, 1, "New", "x"), 2, text="b2"),
        2,
        True,
        3,
        id="insert-before-text",
    ),
    pytest.param(
        changed(inserted(DUPLICATE_CHAPTERS, 1, "Review", "x"), 2, text="b2"),
        None,
        True,
        3,
        id="insert-review-before-text",
    ),
    pytest.param(
        changed(changed(DUPLICATE_CHAPTERS, 1, text="b2"), 2, text="c2"),
        None,
        True,
        None,
        id="text-of-both",
    ),
    pytest.param(
        (*deleted(DUPLICATE_CHAPTERS, 1), ("Review", "x")),
        None,
        True,
        1,
        id="delete-current-add-same-title",
    ),
]


def _check_one_save(base_note, chapters, expected_index, expected_stale, adjacent_index, *, with_adjacent):
    note = note_of(*chapters)
    current = written_from(base_note, 1)
    sets = [current, written_from(base_note, 2)] if with_adjacent else [current]
    results = place(sets, note_chapters(note, "x"))
    expected = (
        ChapterPlace(None, current.placed_title, current.placed_digest, current.placed_outline)
        if expected_index is None
        else chapter_at(note, expected_index)
    )
    assert results[current.id] == Placement(expected, stale=expected_stale)
    if with_adjacent:
        assert results[sets[1].id].place.index == adjacent_index


@pytest.mark.parametrize("with_adjacent", [False, True], ids=["only-current", "with-adjacent"])
@pytest.mark.parametrize(("chapters", "expected_index", "expected_stale", "adjacent_index"), BASE_CASES)
def test_one_save_keeps_the_set_of_its_current_chapter(
    chapters, expected_index, expected_stale, adjacent_index, with_adjacent
):
    _check_one_save(
        BASE_NOTE, chapters, expected_index, expected_stale, adjacent_index, with_adjacent=with_adjacent
    )


@pytest.mark.parametrize("with_adjacent", [False, True], ids=["only-current", "with-adjacent"])
@pytest.mark.parametrize(("chapters", "expected_index", "expected_stale", "adjacent_index"), DUPLICATE_CASES)
def test_one_save_with_two_chapters_of_the_same_title(
    chapters, expected_index, expected_stale, adjacent_index, with_adjacent
):
    _check_one_save(
        DUPLICATE_NOTE, chapters, expected_index, expected_stale, adjacent_index, with_adjacent=with_adjacent
    )


EXHAUSTIVE_BASE = (
    ("intro", "Intro", "a"),
    ("current", "Paging", "b"),
    ("adjacent", "Replacement", "c"),
)


def _edit_chapter(chapters, identity, *, title=None, text=None):
    for position, (chapter_id, chapter_title, chapter_text) in enumerate(chapters):
        if chapter_id == identity:
            updated = (
                chapter_id,
                chapter_title if title is None else title,
                chapter_text if text is None else text,
            )
            return (*chapters[:position], updated, *chapters[position + 1 :])
    return None


def _delete_chapter(chapters, identity):
    if not any(chapter_id == identity for chapter_id, _, _ in chapters):
        return None
    return tuple(entry for entry in chapters if entry[0] != identity)


def _swap_current_and_adjacent(chapters):
    identities = [entry[0] for entry in chapters]
    if "current" not in identities or "adjacent" not in identities:
        return None
    current, adjacent = identities.index("current"), identities.index("adjacent")
    items = list(chapters)
    items[current], items[adjacent] = items[adjacent], items[current]
    return tuple(items)


EXHAUSTIVE_OPERATIONS = (
    ("current-title", lambda chapters: _edit_chapter(chapters, "current", title="Current renamed")),
    ("current-text", lambda chapters: _edit_chapter(chapters, "current", text="b edited")),
    ("adjacent-title", lambda chapters: _edit_chapter(chapters, "adjacent", title="Adjacent renamed")),
    ("adjacent-text", lambda chapters: _edit_chapter(chapters, "adjacent", text="c edited")),
    ("insert-front", lambda chapters: (("inserted", "Inserted", "x"), *chapters)),
    ("append", lambda chapters: (*chapters, ("appended", "Appended", "y"))),
    ("delete-intro", lambda chapters: _delete_chapter(chapters, "intro")),
    ("delete-current", lambda chapters: _delete_chapter(chapters, "current")),
    ("swap", _swap_current_and_adjacent),
)


def test_a_set_never_lands_on_another_chapter():
    current_set = written_from(BASE_NOTE, 1)
    adjacent_set = written_from(BASE_NOTE, 2)
    for length in range(1, len(EXHAUSTIVE_OPERATIONS) + 1):
        # Every order of up to three changes; larger saves in one order.
        ordered = permutations if length <= 3 else combinations
        for sequence in ordered(EXHAUSTIVE_OPERATIONS, length):
            chapters = EXHAUSTIVE_BASE
            for _, operation in sequence:
                updated = operation(chapters)
                if updated is not None:
                    chapters = updated
            names = [name for name, _ in sequence]
            placed_chapters = [Chapter(index, title, text) for index, (_, title, text) in enumerate(chapters)]
            positions = {identity: index for index, (identity, _, _) in enumerate(chapters)}
            for with_adjacent in (False, True):
                sets = (current_set, adjacent_set) if with_adjacent else (current_set,)
                results = place(sets, placed_chapters)
                for quiz_set, identity in ((current_set, "current"), (adjacent_set, "adjacent")):
                    if quiz_set not in sets:
                        continue
                    index = results[quiz_set.id].place.index
                    own = positions.get(identity)
                    allowed = {None} if own is None else {None, own}
                    assert index in allowed, (
                        f"ops={names} with_adjacent={with_adjacent}: {identity} set at {index}, "
                        f"its chapter at {own}, chapters={chapters}"
                    )


@pytest.mark.parametrize("copy_first", [False, True], ids=["copy-below", "copy-above"])
def test_a_copy_rewritten_into_a_new_chapter_leaves_the_set_with_the_original(copy_first):
    quiz_set = written_from(BASE_NOTE, 1)
    copied = note_of(INTRO, PAGING, PAGING, REPLACEMENT)
    quiz_set = placed_at(quiz_set, placed(copied, quiz_set)[0].place)
    copy = ("Segmentation", "s")
    rewritten = note_of(INTRO, *((copy, PAGING) if copy_first else (PAGING, copy)), REPLACEMENT)

    assert placed(rewritten, quiz_set) == [Placement(chapter_at(rewritten, 2 if copy_first else 1), stale=False)]


def test_a_homeless_set_yields_the_chapter_to_a_stronger_placed_set():
    paging_set, replacement_set = written_from(NOTE, 0), written_from(NOTE, 1)
    replacement_only = "## Replacement\nLRU evicts the least recently used page.\n"
    first = place([paging_set, replacement_set], note_chapters(replacement_only, "x"))
    assert first[paging_set.id].place.index is None
    paging_set = placed_at(paging_set, first[paging_set.id].place)
    replacement_set = placed_at(replacement_set, first[replacement_set.id].place)

    renamed = replacement_only.replace("## Replacement", "## Paging")
    second = place([paging_set, replacement_set], note_chapters(renamed, "x"))
    paging_set = placed_at(paging_set, second[paging_set.id].place)
    replacement_set = placed_at(replacement_set, second[replacement_set.id].place)
    assert paging_set.chapter_index is None

    edited = renamed.replace("least recently used", "least frequently used")
    third = place([paging_set, replacement_set], note_chapters(edited, "x"))

    assert third[paging_set.id] == Placement(
        ChapterPlace(None, "Paging", paging_set.placed_digest, paging_set.placed_outline), stale=True
    )
    assert third[replacement_set.id] == Placement(chapter_at(edited, 0), stale=True)


def test_saves_that_delete_and_re_add_the_title_keep_the_set_unplaced():
    chapters = (("Summary", "a"), ("Replacement", "b"), ("Summary", "c"))
    quiz_set = written_from(note_of(*chapters), 0)

    for step in (
        (("Replacement", "b"), ("Summary", "c")),
        (("Replacement", "b"), ("Summary", "c"), ("Disks", "d")),
        (("Replacement", "b"), ("Summary", "c"), ("Disks", "d"), ("Summary", "new")),
    ):
        note = note_of(*step)
        [moved] = placed(note, quiz_set)
        assert moved.place.index is None
        quiz_set = placed_at(quiz_set, moved.place)


def test_a_set_returns_to_its_original_text_after_its_chapter_is_renamed_and_edited():
    quiz_set = written_from(note_of(("Paging", "a"), ("Replacement", "b")), 0)
    for chapters in (
        (("Replacement", "b"),),
        (("Paging", "b"),),
        (("Paging", "b2"),),
    ):
        note = note_of(*chapters)
        [moved] = placed(note, quiz_set)
        assert moved.place.index is None
        quiz_set = placed_at(quiz_set, moved.place)

    final = note_of(("Paging", "b2"), ("Memory", "a"))
    assert placed(final, quiz_set) == [Placement(chapter_at(final, 1), stale=False)]


def test_saving_an_unplaced_set_sharing_its_text_leaves_it_unplaced_on_a_second_read():
    quiz_set = written_from(note_of(("Paging", "same"), ("Replacement", "same")), 0)
    after_delete = note_of(("Replacement", "same"))
    [moved] = placed(after_delete, quiz_set)
    assert moved.place.index is None

    saved = placed_at(quiz_set, moved.place)
    [again] = placed(after_delete, saved)

    assert again.place.index is None


def test_a_chapter_taking_a_homeless_sets_text_unplaces_its_own_set():
    paging = written_from(NOTE, 0)
    replacement = written_from(NOTE, 1)
    replacement_only = "## Replacement\nLRU evicts the least recently used page.\n"
    first = place([paging, replacement], note_chapters(replacement_only, "x"))
    paging = placed_at(paging, first[paging.id].place)
    replacement = placed_at(replacement, first[replacement.id].place)
    assert paging.chapter_index is None

    paging_text = note_chapters(NOTE, "x")[0].text
    adopted = note_of(("Replacement", paging_text))
    second = place([paging, replacement], note_chapters(adopted, "x"))

    assert second[paging.id] == Placement(chapter_at(adopted, 0), stale=False)
    assert second[replacement.id] == Placement(
        ChapterPlace(None, replacement.placed_title, replacement.placed_digest, replacement.placed_outline),
        stale=True,
    )


def generated_note(count: int) -> tuple[tuple[str, str], ...]:
    return tuple((f"T{index}", f"x{index}") for index in range(count))


def test_the_last_listed_chapter_of_a_long_note_keeps_its_set_only_when_certain():
    long_note = generated_note(MAX_CHAPTERS + 2)
    quiz_set = written_from(note_of(*long_note), MAX_CHAPTERS - 1)

    deleted_own = note_of(*deleted(long_note, MAX_CHAPTERS - 1))
    assert placed(deleted_own, quiz_set)[0].place.index is None

    same_title = changed(long_note, MAX_CHAPTERS, title=f"T{MAX_CHAPTERS - 1}")
    deleted_with_same_title = note_of(*deleted(same_title, MAX_CHAPTERS - 1))
    assert placed(deleted_with_same_title, quiz_set)[0].place.index is None

    deleted_next = note_of(*deleted(long_note, MAX_CHAPTERS))
    assert placed(deleted_next, quiz_set) == [
        Placement(chapter_at(deleted_next, MAX_CHAPTERS - 1), stale=False)
    ]


def test_the_last_listed_chapter_of_a_long_note_stays_placed_when_only_it_changes():
    long_note = generated_note(MAX_CHAPTERS + 2)
    quiz_set = written_from(note_of(*long_note), MAX_CHAPTERS - 1)

    edited_note = note_of(*changed(long_note, MAX_CHAPTERS - 1, text="changed"))
    assert placed(edited_note, quiz_set) == [Placement(chapter_at(edited_note, MAX_CHAPTERS - 1), stale=True)]

    retitled_note = note_of(*changed(long_note, MAX_CHAPTERS - 1, title="Renamed", text="changed"))
    assert placed(retitled_note, quiz_set) == [
        Placement(chapter_at(retitled_note, MAX_CHAPTERS - 1), stale=True)
    ]

    edited_and_shortened = note_of(
        *changed(deleted(long_note, MAX_CHAPTERS), MAX_CHAPTERS - 1, text="changed")
    )
    assert placed(edited_and_shortened, quiz_set)[0].place.index is None


def test_the_last_chapter_of_a_note_at_the_limit_loses_its_set_when_deleted_or_extended():
    limit_note = generated_note(MAX_CHAPTERS)
    quiz_set = written_from(note_of(*limit_note), MAX_CHAPTERS - 1)

    rewritten_note = note_of(*changed(limit_note, MAX_CHAPTERS - 1, title="Renamed", text="changed"))
    assert placed(rewritten_note, quiz_set) == [
        Placement(chapter_at(rewritten_note, MAX_CHAPTERS - 1), stale=True)
    ]

    deleted_own = note_of(*deleted(limit_note, MAX_CHAPTERS - 1))
    assert placed(deleted_own, quiz_set)[0].place.index is None

    extended = (*changed(limit_note, MAX_CHAPTERS - 1, text="changed"), (f"T{MAX_CHAPTERS}", f"x{MAX_CHAPTERS}"))
    assert placed(note_of(*extended), quiz_set)[0].place.index is None


RANDOM_TITLES = ("Summary", "Paging", "Disks", "LRU")
RANDOM_SEED = 55
RANDOM_HISTORIES = 80
LONG_HISTORY_RATE = 0.25


def _random_note(chapters: list[tuple[int, str, str]]) -> str:
    return "\n".join(f"## {title}\n{text}\n" for _, title, text in chapters)


def _new_random_chapter(
    rng: random.Random,
    chapters: list[tuple[int, str, str]],
    next_id: Iterator[int],
    next_text: Iterator[int],
) -> tuple[int, str, str]:
    chapter_id = next(next_id)
    title = rng.choice(RANDOM_TITLES)
    text = rng.choice(chapters)[2] if chapters and rng.random() < 0.15 else f"text {next(next_text)}"
    return (chapter_id, title, text)


def _random_history(
    rng: random.Random,
    long: bool,
    next_id: Iterator[int],
    next_text: Iterator[int],
) -> list[tuple[int, str, str]]:
    count = rng.randint(59, 63) if long else rng.randint(1, 5)
    chapters: list[tuple[int, str, str]] = []
    for _ in range(count):
        chapters.append(_new_random_chapter(rng, chapters, next_id, next_text))
    return chapters


def _random_save(
    rng: random.Random,
    chapters: list[tuple[int, str, str]],
    long: bool,
    next_id: Iterator[int],
    next_text: Iterator[int],
) -> list[str]:
    ops = []
    for _ in range(rng.choice((1, 1, 2, 2, 3, 4))):
        if long and rng.random() < 0.8:
            index = min(len(chapters) - 1, rng.randint(56, 63))
        else:
            index = rng.randrange(len(chapters))
        chapter = chapters[index]
        op = rng.choice("txbiadsmr")
        ops.append(op)
        if op == "t":
            chapters[index] = (chapter[0], rng.choice(RANDOM_TITLES), chapter[2])
        elif op == "x":
            chapters[index] = (chapter[0], chapter[1], f"text {next(next_text)}")
        elif op == "b":
            chapters[index] = (chapter[0], rng.choice(RANDOM_TITLES), f"text {next(next_text)}")
        elif op == "i":
            chapters.insert(index, _new_random_chapter(rng, chapters, next_id, next_text))
        elif op == "a":
            chapters.append(_new_random_chapter(rng, chapters, next_id, next_text))
        elif op == "d" and len(chapters) > 1:
            chapters.pop(index)
        elif op == "s":
            other = rng.randrange(len(chapters))
            chapters[index], chapters[other] = chapters[other], chapters[index]
        elif op == "m":
            other = min(len(chapters) - 1, index + 1)
            chapters[index], chapters[other] = chapters[other], chapters[index]
        elif op == "r" and len(chapters) > 1:
            chapters.pop(index)
            chapters.insert(index, _new_random_chapter(rng, chapters, next_id, next_text))
    return ops


def _rewrite_kind(before, after, old: int, now: int) -> str | None:
    old_title = before[old][1]
    if after[now][1] == old_title:
        was = [index for index, chapter in enumerate(before) if chapter[1] == old_title]
        are = [index for index, chapter in enumerate(after) if chapter[1] == old_title]
        if (
            len(was) == len(are)
            and was.index(old) == are.index(now)
            and all(before[w][2] == after[r][2] for w, r in zip(was, are, strict=True) if w != old)
        ):
            return "title"
    if (
        old == now
        and len(after) == len(before)
        and all(before[i][1] == after[i][1] or before[i][2] == after[i][2] for i in range(len(after)) if i != old)
    ):
        return "place"
    return None


def _save_context(ops: list[str], before, after) -> str:
    return f"ops={ops} before={before} after={after}"


def test_random_saves_never_give_a_set_to_another_chapter():
    rng = random.Random(RANDOM_SEED)
    next_id = count(1)
    next_text = count(1)
    for history in range(RANDOM_HISTORIES):
        long = rng.random() < LONG_HISTORY_RATE
        chapters = _random_history(rng, long, next_id, next_text)
        listed = min(MAX_CHAPTERS, len(chapters))
        picks = rng.sample(range(max(0, listed - 6), listed), min(listed, rng.randint(1, 3)))
        note = _random_note(chapters)
        sets = [written_from(note, index) for index in picks]
        own = {quiz_set.id: chapters[index][0] for quiz_set, index in zip(sets, picks, strict=True)}
        texts = {quiz_set.id: {chapters[index][2]} for quiz_set, index in zip(sets, picks, strict=True)}
        for _ in range(rng.randint(1, 4)):
            before = list(chapters)
            ops = _random_save(rng, chapters, long, next_id, next_text)
            marks = note_chapters(_random_note(chapters), "n")
            placements = place(sets, marks)
            after = [placed_at(quiz_set, placements[quiz_set.id].place) for quiz_set in sets]
            again = place(after, marks)
            for previous, quiz_set in zip(sets, after, strict=True):
                if again[quiz_set.id].place.index != quiz_set.chapter_index:
                    pytest.fail(
                        f"history {history}: a second read moved the set; "
                        f"{_save_context(ops, before, chapters)}"
                    )
                if quiz_set.chapter_index is None:
                    continue
                current = chapters[quiz_set.chapter_index]
                if current[0] != own[quiz_set.id]:
                    why = (
                        None
                        if previous.chapter_index is None
                        else _rewrite_kind(before, chapters, previous.chapter_index, quiz_set.chapter_index)
                    )
                    if why is None and previous.chapter_index is not None:
                        if current[1:] == before[previous.chapter_index][1:]:
                            why = "copy"
                    if (
                        why is None
                        and current[2] in texts[quiz_set.id]
                        and sum(chapter[2] == current[2] for chapter in chapters) == 1
                        and (
                            previous.chapter_index is None
                            or sum(chapter[2] == current[2] for chapter in before) <= 1
                        )
                    ):
                        why = "its text"
                    if why is None:
                        pytest.fail(
                            f"history {history}: set landed on another chapter ({quiz_set.chapter_index}); "
                            f"{_save_context(ops, before, chapters)}"
                        )
                    own[quiz_set.id] = current[0]
                texts[quiz_set.id].add(current[2])
            sets = after
