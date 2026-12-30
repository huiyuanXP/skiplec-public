"""``normalize_edited_outline``: a reviewed outline keeps the user's order and ranges, and rejects inconsistent edits."""

import pytest

from app.note_generation.chaptered.models import (
    Chapter,
    GlossaryTerm,
    Outline,
    SourceIndex,
    SourceItem,
    TranscriptSegment,
)
from app.note_generation.chaptered.outline import (
    MAX_EDITED_CHAPTERS,
    OutlineEditError,
    normalize_edited_outline,
)


def _slides_index(n: int = 6, chars: int = 2000) -> SourceIndex:
    return SourceIndex(
        task_folder="/tmp/x",
        items=[
            SourceItem(key=f"aaaa0000_{i:03d}", kind="slide", order=i - 1, title=f"Topic {i}", chars=chars)
            for i in range(1, n + 1)
        ],
    )


def _recorded_index(n: int = 4, duration: float = 1200.0) -> SourceIndex:
    index = _slides_index(n)
    index.duration_sec = duration
    index.transcript = [
        TranscriptSegment(start=s, end=s + 10, text="spoken words " * 20) for s in range(0, int(duration), 10)
    ]
    return index


def _key(i: int) -> str:
    return f"aaaa0000_{i:03d}"


def _chapter(cid: int, title: str, slides: list[int], **kwargs) -> Chapter:
    return Chapter(
        id=cid,
        title=title,
        summary=kwargs.pop("summary", "s"),
        slide_keys=[_key(i) for i in slides],
        max_chars=kwargs.pop("max_chars", 3000),
        **kwargs,
    )


def _outline(chapters: list[Chapter], **kwargs) -> Outline:
    return Outline(lecture_title=kwargs.pop("lecture_title", "Lecture"), summary="", chapters=chapters, **kwargs)


def test_keeps_the_user_chapter_order_and_renumbers_ids():
    edited = _outline([_chapter(7, "Later", [4, 5, 6]), _chapter(2, "Earlier", [1, 2, 3])])

    result = normalize_edited_outline(edited, _slides_index())

    assert [c.title for c in result.chapters] == ["Later", "Earlier"]
    assert [c.id for c in result.chapters] == [1, 2]
    assert result.chapters[0].slide_keys == [_key(4), _key(5), _key(6)]


def test_merged_chapter_owns_the_union_of_slides_in_reading_order():
    edited = _outline([_chapter(1, "A+B", [4, 1, 2, 3]), _chapter(3, "C", [5, 6])])

    result = normalize_edited_outline(edited, _slides_index())

    assert result.chapters[0].slide_keys == [_key(1), _key(2), _key(3), _key(4)]


def test_titles_are_trimmed_and_single_line():
    edited = _outline([_chapter(1, "  Intro \n\n# injected  ", [1, 2, 3, 4, 5, 6])])

    result = normalize_edited_outline(edited, _slides_index())

    assert result.chapters[0].title == "Intro # injected"


@pytest.mark.parametrize("title", ["", "   ", "\n"])
def test_blank_chapter_title_is_rejected(title):
    edited = _outline([_chapter(1, title, [1, 2, 3, 4, 5, 6])])
    with pytest.raises(OutlineEditError, match="title"):
        normalize_edited_outline(edited, _slides_index())


def test_blank_lecture_title_is_rejected():
    edited = _outline([_chapter(1, "A", [1, 2, 3, 4, 5, 6])], lecture_title=" ")
    with pytest.raises(OutlineEditError, match="title"):
        normalize_edited_outline(edited, _slides_index())


def test_outline_needs_at_least_one_chapter():
    with pytest.raises(OutlineEditError, match="at least one chapter"):
        normalize_edited_outline(_outline([]), _slides_index())


def test_chapter_count_is_capped():
    index = _slides_index(MAX_EDITED_CHAPTERS + 1)
    edited = _outline([_chapter(i, f"C{i}", [i]) for i in range(1, MAX_EDITED_CHAPTERS + 2)])
    with pytest.raises(OutlineEditError, match="at most"):
        normalize_edited_outline(edited, index)


def test_a_slide_in_two_chapters_is_rejected():
    edited = _outline([_chapter(1, "A", [1, 2, 3]), _chapter(2, "B", [3, 4, 5, 6])])
    with pytest.raises(OutlineEditError, match=_key(3)):
        normalize_edited_outline(edited, _slides_index())


def test_an_unknown_slide_key_is_rejected():
    edited = _outline([_chapter(1, "A", [1, 2, 3, 4, 5, 6, 9])])
    with pytest.raises(OutlineEditError, match=_key(9)):
        normalize_edited_outline(edited, _slides_index())


def test_a_slide_that_belongs_nowhere_is_rejected():
    edited = _outline([_chapter(1, "A", [1, 2, 3]), _chapter(2, "B", [4, 5])])
    with pytest.raises(OutlineEditError, match=_key(6)):
        normalize_edited_outline(edited, _slides_index())


def test_skipped_slides_leave_the_note_and_count_as_assigned():
    edited = _outline([_chapter(1, "A", [1, 2, 3, 4, 5])], skipped_keys=[_key(6)])

    result = normalize_edited_outline(edited, _slides_index())

    assert result.skipped_keys == [_key(6)]
    assert result.chapters[0].slide_keys == [_key(i) for i in range(1, 6)]


def test_a_slide_cannot_be_both_skipped_and_in_a_chapter():
    edited = _outline([_chapter(1, "A", [1, 2, 3, 4, 5, 6])], skipped_keys=[_key(6)])
    with pytest.raises(OutlineEditError, match=_key(6)):
        normalize_edited_outline(edited, _slides_index())


def test_a_chapter_without_any_source_is_rejected_for_slide_lectures():
    edited = _outline([_chapter(1, "A", [1, 2, 3, 4, 5, 6]), _chapter(2, "Empty", [])])
    with pytest.raises(OutlineEditError, match="Empty"):
        normalize_edited_outline(edited, _slides_index())


def test_duplicate_chapter_ids_are_rejected():
    edited = _outline([_chapter(1, "A", [1, 2, 3]), _chapter(1, "B", [4, 5, 6])])
    with pytest.raises(OutlineEditError, match="id"):
        normalize_edited_outline(edited, _slides_index())


def test_cross_references_follow_the_chapters_to_their_new_positions_and_only_point_back():
    edited = _outline(
        [
            _chapter(5, "First", [1, 2, 3], refers_to=[9]),
            _chapter(9, "Next", [4, 5, 6], refers_to=[5, 9, 77]),
        ]
    )

    result = normalize_edited_outline(edited, _slides_index())

    assert result.chapters[0].refers_to == []
    assert result.chapters[1].refers_to == [1]


def test_glossary_terms_follow_their_chapter():
    edited = _outline(
        [_chapter(4, "A", [1, 2, 3]), _chapter(8, "B", [4, 5, 6])],
        glossary=[
            GlossaryTerm(term="t", definition="d", first_chapter=8),
            GlossaryTerm(term="u", definition="d", first_chapter=99),
        ],
    )

    result = normalize_edited_outline(edited, _slides_index())

    assert [g.first_chapter for g in result.glossary] == [2, 1]


def test_context_pages_are_the_neighbouring_chapters_boundary_slides():
    edited = _outline([_chapter(1, "A", [1, 2]), _chapter(2, "B", [3, 4]), _chapter(3, "C", [5, 6])])

    result = normalize_edited_outline(edited, _slides_index())

    assert result.chapters[0].context_keys == [_key(3)]
    assert result.chapters[1].context_keys == [_key(2), _key(5)]
    assert result.chapters[2].context_keys == [_key(4)]


def test_max_chars_is_clamped_into_the_band_of_the_chapter_sources():
    edited = _outline([_chapter(1, "A", [1, 2, 3, 4, 5, 6], max_chars=999_999), ])

    assert normalize_edited_outline(edited, _slides_index(chars=2000)).chapters[0].max_chars == 24_000  # 2 x 12000
    edited = _outline([_chapter(1, "A", [1, 2, 3, 4, 5, 6], max_chars=10)])
    assert normalize_edited_outline(edited, _slides_index(chars=2000)).chapters[0].max_chars == 6_000  # 0.5 x 12000


def test_recording_chapters_keep_clamped_time_ranges_without_forcing_chronological_order():
    edited = _outline(
        [
            _chapter(1, "Late", [3, 4], time_range=(600, 5000)),
            _chapter(2, "Early", [1, 2], time_range=(0, 600)),
        ]
    )

    result = normalize_edited_outline(edited, _recorded_index())

    assert result.chapters[0].time_range == (600, 1200)
    assert result.chapters[1].time_range == (0, 600)


def test_merged_recording_chapters_cover_the_union_of_their_ranges():
    edited = _outline([_chapter(1, "All", [1, 2, 3, 4], time_range=(0, 1200))])

    assert normalize_edited_outline(edited, _recorded_index()).chapters[0].time_range == (0, 1200)


def test_recording_chapter_needs_a_valid_time_range():
    index = _recorded_index()
    with pytest.raises(OutlineEditError, match="time"):
        normalize_edited_outline(_outline([_chapter(1, "A", [1, 2, 3, 4])]), index)
    with pytest.raises(OutlineEditError, match="time"):
        normalize_edited_outline(_outline([_chapter(1, "A", [1, 2, 3, 4], time_range=(500, 500))]), index)


def test_slides_only_lecture_drops_time_ranges():
    edited = _outline([_chapter(1, "A", [1, 2, 3, 4, 5, 6], time_range=(0, 10))])

    assert normalize_edited_outline(edited, _slides_index()).chapters[0].time_range is None


def test_recording_only_chapter_may_have_no_slides():
    index = SourceIndex(
        task_folder="/tmp/r",
        items=[],
        duration_sec=600.0,
        transcript=[TranscriptSegment(start=0, end=600, text="talk " * 500)],
    )
    edited = _outline(
        [_chapter(1, "Part one", [], time_range=(0, 300)), _chapter(2, "Part two", [], time_range=(300, 600))]
    )

    result = normalize_edited_outline(edited, index)

    assert [c.time_range for c in result.chapters] == [(0, 300), (300, 600)]
