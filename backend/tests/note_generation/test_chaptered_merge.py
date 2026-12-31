"""Deterministic merge of chapter markdown for chaptered notes."""

from app.note_generation.chaptered.merge import merge_chapters
from app.note_generation.chaptered.models import Chapter, Outline


def _outline(*titles: str) -> Outline:
    return Outline(
        lecture_title="CS1-L1-Search",
        summary="",
        chapters=[Chapter(id=i, title=t, summary="", max_chars=2000) for i, t in enumerate(titles, start=1)],
    )


def test_single_h1_chapters_in_outline_order_with_normalized_headings():
    outline = _outline("Intro", "Graph Search", "Heuristics")
    note = merge_chapters(
        outline,
        {
            3: "## Heuristics\n\n# Admissibility\n\ntext 3",
            1: "# Intro\n\ntext 1",
            2: "text 2 without heading\n\n```python\n# a comment, not a heading\n```",
        },
    )
    lines = note.splitlines()
    assert lines[0] == "# CS1-L1-Search"
    assert [ln for ln in lines if ln.startswith("# ")] == ["# CS1-L1-Search", "# a comment, not a heading"]
    assert [ln for ln in lines if ln.startswith("## ")] == [
        "## Intro",
        "## Graph Search",
        "## Heuristics",
        "## Admissibility",
    ]
    assert note.index("text 1") < note.index("text 2") < note.index("text 3")


def test_citation_repeated_across_a_chapter_boundary_is_dropped_once():
    outline = _outline("A", "B")
    report: dict = {}
    note = merge_chapters(
        outline,
        {
            1: "## A\n\nend of A *slides-[aaaa0000_005]",
            2: "## B\n\nstart of B *slides-[AAAA0000_005]*slides-[aaaa0000_006] later *slides-[aaaa0000_005]",
        },
        report,
    )
    chapter_b = note.split("## B", 1)[1]
    assert chapter_b.count("aaaa0000_005") == 1  # the later, non-boundary citation stays
    assert "start of B *slides-[aaaa0000_006]" in chapter_b
    assert report["dropped_citations"] == 1


def test_chapter_refs_resolve_to_earlier_h2_anchors_and_drop_otherwise():
    outline = _outline("马尔可夫链 Markov Chains", "Hidden Markov Models")
    report: dict = {}
    note = merge_chapters(
        outline,
        {
            1: "## 马尔可夫链 Markov Chains\n\n定义（见 [[ch:2]]）。",
            2: "## Hidden Markov Models\n\n转移矩阵见 [[ch:1]]。未知章节（见 [[ch:9]]）结束。",
        },
        report,
    )
    assert "转移矩阵见 [马尔可夫链 Markov Chains](#马尔可夫链-markov-chains)。" in note
    assert "未知章节结束。" in note
    assert "定义。" in note  # forward reference dropped with its brackets
    assert "[[ch:" not in note
    assert report == {"dropped_citations": 0, "resolved_refs": 1, "dropped_refs": 2}


def test_repeated_heading_titles_get_github_suffixed_anchors():
    outline = _outline("Summary", "Summary", "Next")
    note = merge_chapters(outline, {1: "## Summary\n\na", 2: "## Summary\n\nb", 3: "## Next\n\nsee [[ch:2]]"})
    assert "see [Summary](#summary-1)" in note


def test_boundary_duplicate_with_closing_star_leaves_no_stray_star():
    outline = _outline("A", "B")
    outline.chapters[1].slide_keys = ["aaaa0000_006"]
    note = merge_chapters(
        outline,
        {1: "## A\n\n- end of A *slides-[aaaa0000_006]*", 2: "## B\n\nB starts *slides-[aaaa0000_006]* here"},
    )
    assert note.count("aaaa0000_006") == 1
    assert "B starts *slides-[aaaa0000_006] here" in note
    assert note.count("*") == 1


def test_boundary_duplicate_keeps_the_owner_chapters_copy():
    outline = _outline("A", "B")
    outline.chapters[1].slide_keys = ["aaaa0000_006"]
    note = merge_chapters(
        outline,
        {1: "## A\n\n- end of A\n- *slides-[aaaa0000_006]", 2: "## B\n\nB starts *slides-[aaaa0000_006] here"},
    )
    assert note.count("aaaa0000_006") == 1
    assert "B starts *slides-[aaaa0000_006] here" in note
    assert "- end of A\n\n## B" in note  # the emptied list item goes too


def test_boundary_duplicate_dedupes_retained_old_hash_against_regenerated_new_hash():
    outline = _outline("A", "B")
    outline.chapters[1].slide_keys = ["aaaa0000_009"]
    report: dict = {}
    note = merge_chapters(
        outline,
        {
            1: "## A\n\nkept old *slides-[aaaa0000_009]",
            2: "## B\n\nregenerated new *slides-[bbbb1111_009]",
        },
        report,
        aliases={"aaaa0000": "bbbb1111"},
    )
    assert note.count("bbbb1111_009") == 1
    assert "kept old" in note and "kept old *slide" not in note
    assert "regenerated new *slides-[bbbb1111_009]" in note
    assert "aaaa0000_009" not in note
    assert report["dropped_citations"] == 1


def test_boundary_duplicate_keeps_regenerated_owner_when_outline_keys_use_old_hash():
    outline = _outline("A", "B")
    outline.chapters[1].slide_keys = ["aaaa0000_009"]
    note = merge_chapters(
        outline,
        {
            1: "## A\n\ngenerated A *slides-[bbbb1111_009]",
            2: "## B\n\ngenerated B *slides-[bbbb1111_009]",
        },
        aliases={"aaaa0000": "bbbb1111"},
    )
    assert note.count("bbbb1111_009") == 1
    assert "bbbb1111_009" not in note.split("## B", 1)[0]
    assert "generated B *slides-[bbbb1111_009]" in note.split("## B", 1)[1]


def test_chapter_refs_inside_code_fences_stay_verbatim():
    outline = _outline("A", "B")
    note = merge_chapters(outline, {1: "## A\n\na", 2: "## B\n\n```\nliteral [[ch:1]]\n```\nsee [[ch:1]]"})
    assert "literal [[ch:1]]" in note
    assert "see [A](#a)" in note
