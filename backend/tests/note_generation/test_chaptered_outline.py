"""Source index, outline repair, fallback and chapter slicing for chaptered notes."""

import json
import time
from unittest.mock import MagicMock, patch

import pytest

from app.kernel import recipe_runner
from app.note_generation.chaptered import outline as outline_mod
from app.note_generation.chaptered.models import (
    Chapter,
    Outline,
    OutlineFallback,
    SourceIndex,
    SourceItem,
    TranscriptSegment,
    Usage,
)
from app.note_generation.chaptered.outline import (
    deterministic_outline,
    outline_has_usable_chapters,
    slice_for_chapter,
    validate_and_repair_outline,
)
from app.note_generation.chaptered.pipeline import plan_outline
from app.note_generation.chaptered.regenerate import load_outline_fallback
from app.note_generation.chaptered.source_index import (
    build_source_index,
    canonical_slide_key,
    load_source_texts,
    normalize_citation_keys,
)
from tests.note_generation.test_chaptered_writer import _outline_reply


def _page(title: str, body: str = "body text") -> dict:
    return {"detailed_markdown": f"# {title}\n\n{body}"}


def _write_task(tmp_path, slides=None, frames=None, transcript=None):
    if slides is not None:
        (tmp_path / "slides_img").mkdir()
        (tmp_path / "slides_img" / "all_pages.json").write_text(json.dumps(slides), encoding="utf-8")
    if frames is not None:
        (tmp_path / "frames").mkdir()
        (tmp_path / "frames" / "all_pages.json").write_text(json.dumps(frames), encoding="utf-8")
    if transcript is not None:
        (tmp_path / "transcription.txt").write_text(json.dumps(transcript), encoding="utf-8")
    return str(tmp_path)


def _slides_index(n: int, chars: int = 500, titles=None) -> SourceIndex:
    items = [
        SourceItem(
            key=f"aaaa0000_{i:03d}",
            kind="slide",
            order=i - 1,
            title=(titles[i - 1] if titles else f"Topic {i}"),
            chars=chars,
        )
        for i in range(1, n + 1)
    ]
    return SourceIndex(task_folder="/tmp/x", items=items)


def _recording_index(duration: float = 3600.0) -> SourceIndex:
    frames = [
        SourceItem(key=f"frame_{t // 60:02d}_{t % 60:02d}", kind="frame", order=i, t_sec=t, title=f"F{t}", chars=300)
        for i, t in enumerate(range(0, int(duration), 300))
    ]
    transcript = [TranscriptSegment(start=s, end=s + 10, text=f"line {s}") for s in range(0, int(duration), 10)]
    return SourceIndex(task_folder="/tmp/rec", items=frames, transcript=transcript, duration_sec=duration)


def _keys(idx: SourceIndex, a: int, b: int) -> list[str]:
    return [it.key for it in idx.items[a:b]]


def _assigned(outline: Outline) -> list[str]:
    return [k for ch in outline.chapters for k in ch.slide_keys]


# --- source index -----------------------------------------------------------------


def test_build_source_index_keeps_multi_pdf_order_and_sorts_frames_by_time(tmp_path):
    slides = {
        "bbbb1111_001": _page("Second deck intro"),  # file order is the global reading order
        "bbbb1111_002": {"detailed_markdown": "plain first line\nmore"},
        "aaaa0000_001": _page("Appendix"),
    }
    frames = {"frame_100_30": _page("Late"), "frame_00_30": _page("Early"), "frame_05_00": _page("Mid")}
    transcript = {
        "segments": [{"start": 0.0, "end": 4.5, "text": " hi"}, {"start": 6050.0, "end": 6100.2, "text": "bye"}]
    }
    idx = build_source_index(_write_task(tmp_path, slides, frames, transcript))

    assert [it.key for it in idx.items] == [
        "bbbb1111_001",
        "bbbb1111_002",
        "aaaa0000_001",
        "frame_00_30",
        "frame_05_00",
        "frame_100_30",
    ]
    assert [it.order for it in idx.items] == list(range(6))
    assert idx.items[0].title == "Second deck intro"
    assert idx.items[1].title == "plain first line"
    assert [it.t_sec for it in idx.items[3:]] == [30, 300, 6030]
    assert idx.items[0].chars == len("# Second deck intro\n\nbody text")
    assert idx.transcript[0].text == "hi"
    assert idx.duration_sec == pytest.approx(6100.2)


def test_load_source_texts_resolves_a_kept_citation_old_pdf_hash_alias(tmp_path):
    _write_task(tmp_path, {"bbbb1111_001": _page("Replacement page")})
    (tmp_path / "pdf_manifest.json").write_text(
        json.dumps(
            {
                "bbbb1111": {
                    "original_name": "new.pdf",
                    "hash_name": "new.pdf",
                    "pages": 0,
                    "aliases": ["aaaa0000"],
                }
            }
        ),
        encoding="utf-8",
    )

    texts = load_source_texts(str(tmp_path))

    assert texts["bbbb1111_001"] == texts["aaaa0000_001"]
    assert "Replacement page" in texts["aaaa0000_001"]
    assert [item.key for item in build_source_index(str(tmp_path)).items] == ["bbbb1111_001"]


@pytest.mark.parametrize(
    ("key", "aliases", "expected"),
    [
        ("aaaa0000_003", {"aaaa0000": "bbbb1111"}, "bbbb1111_003"),
        ("AAAA0000_003", {"aaaa0000": "bbbb1111"}, "bbbb1111_003"),
        ("cccc2222_003", {"aaaa0000": "bbbb1111"}, "cccc2222_003"),
        ("frame_12_34", {"aaaa0000": "bbbb1111"}, "frame_12_34"),
        ("aaaa0000_003", {}, "aaaa0000_003"),
        ("AAAA0000_003", {}, "AAAA0000_003"),
    ],
)
def test_canonical_slide_key_maps_known_hashes_and_keeps_everything_else(key, aliases, expected):
    assert canonical_slide_key(key, aliases) == expected


@pytest.mark.parametrize(
    ("text", "aliases", "expected"),
    [
        ("see *slides-[AAAA0000_003]", {"aaaa0000": "bbbb1111"}, "see *slides-[bbbb1111_003]"),
        (
            '*frames-[12:34] <span data-citation="" data-hash="AAAA0000" data-page="3"></span>',
            {"aaaa0000": "bbbb1111"},
            '*frames-[12:34] <span data-citation="" data-hash="bbbb1111" data-page="3"></span>',
        ),
        ("*slides-[cccc2222_003]", {"aaaa0000": "bbbb1111"}, "*slides-[cccc2222_003]"),
        (
            '<span class="cite" data-hash="aaaa0000"></span>',
            {"aaaa0000": "bbbb1111"},
            '<span class="cite" data-hash="aaaa0000"></span>',
        ),
        (
            '*slides-[aaaa0000_003] <span data-citation="" data-hash="aaaa0000"></span>',
            {},
            '*slides-[aaaa0000_003] <span data-citation="" data-hash="aaaa0000"></span>',
        ),
    ],
)
def test_normalize_citation_keys_maps_alias_citations_and_keeps_unrelated_markup(text, aliases, expected):
    assert normalize_citation_keys(text, aliases) == expected


def test_build_source_index_slides_only_has_no_duration(tmp_path):
    idx = build_source_index(_write_task(tmp_path, {"aaaa0000_001": _page("Only")}))
    assert idx.duration_sec is None and idx.transcript == []


def test_build_source_index_reads_vtt_transcript(tmp_path):
    (tmp_path / "transcription.vtt").write_text(
        "WEBVTT\n\n00:00:01.000 --> 00:00:04.500\nhello\nthere\n\n01:40:00.000 --> 01:40:02.250\nbye\n",
        encoding="utf-8",
    )
    idx = build_source_index(str(tmp_path))
    assert [(s.start, s.end, s.text) for s in idx.transcript] == [(1.0, 4.5, "hello there"), (6000.0, 6002.25, "bye")]
    assert idx.duration_sec == pytest.approx(6002.25)


# --- repair -----------------------------------------------------------------------


def test_repair_assigns_missing_to_previous_and_duplicates_to_earlier():
    idx = _slides_index(30)
    draft = Outline(
        lecture_title="L",
        summary="s",
        skipped_keys=["aaaa0000_001", "nope_999"],
        chapters=[
            Chapter(id=1, title="A", summary="", slide_keys=_keys(idx, 1, 12), max_chars=5000),
            # aaaa0000_013 missing; 011/012 duplicated with chapter 1
            Chapter(id=2, title="B", summary="", slide_keys=_keys(idx, 10, 12) + _keys(idx, 13, 30), max_chars=5000),
        ],
    )
    out = validate_and_repair_outline(draft, idx)
    assigned = _assigned(out)
    assert sorted(assigned) == sorted(_keys(idx, 1, 30))
    assert len(assigned) == len(set(assigned))
    assert "aaaa0000_013" in out.chapters[0].slide_keys
    assert "aaaa0000_011" in out.chapters[0].slide_keys
    assert out.skipped_keys == ["aaaa0000_001"]


def test_repair_orders_chapters_and_makes_keys_monotonic():
    idx = _slides_index(30)
    draft = Outline(
        lecture_title="L",
        summary="s",
        chapters=[
            Chapter(id=1, title="Late", summary="", slide_keys=_keys(idx, 15, 30), max_chars=5000, refers_to=[2]),
            Chapter(id=2, title="Early", summary="", slide_keys=_keys(idx, 0, 7) + ["aaaa0000_020"], max_chars=5000),
            Chapter(id=3, title="Middle", summary="", slide_keys=_keys(idx, 7, 15), max_chars=5000, refers_to=[3, 9]),
        ],
    )
    out = validate_and_repair_outline(draft, idx)
    assert [c.title for c in out.chapters] == ["Early", "Middle", "Late"]
    assert [c.id for c in out.chapters] == [1, 2, 3]
    orders = {it.key: it.order for it in idx.items}
    flat = [orders[k] for k in _assigned(out)]
    assert flat == sorted(flat)
    assert out.chapters[2].refers_to == [1]  # old id 2 ("Early") renumbered
    assert out.chapters[1].refers_to == []  # self and unknown ids dropped
    assert out.chapters[1].context_keys == ["aaaa0000_007", "aaaa0000_016"]


def test_repair_clamps_max_chars_to_source_band():
    idx = _slides_index(30, chars=1000)
    draft = Outline(
        lecture_title="L",
        summary="s",
        chapters=[
            Chapter(id=1, title="A", summary="", slide_keys=_keys(idx, 0, 15), max_chars=1),
            Chapter(id=2, title="B", summary="", slide_keys=_keys(idx, 15, 30), max_chars=10_000_000),
        ],
    )
    out = validate_and_repair_outline(draft, idx)
    lo, hi = outline_mod.max_chars_band(15_000)
    assert out.chapters[0].max_chars == lo
    assert out.chapters[1].max_chars == hi
    assert lo < 15_000 < hi


def test_repair_collapses_short_input_to_one_chapter():
    idx = _slides_index(10, chars=300)
    draft = Outline(
        lecture_title="L",
        summary="whole lecture",
        chapters=[
            Chapter(id=1, title="A", summary="", slide_keys=_keys(idx, 0, 5), max_chars=3000),
            Chapter(id=2, title="B", summary="", slide_keys=_keys(idx, 5, 10), max_chars=3000),
        ],
    )
    out = validate_and_repair_outline(draft, idx)
    assert len(out.chapters) == 1
    assert out.chapters[0].slide_keys == _keys(idx, 0, 10)


def test_repair_makes_recording_time_ranges_monotonic_and_covering():
    idx = _recording_index(3600)
    draft = Outline(
        lecture_title="L",
        summary="s",
        chapters=[
            Chapter(id=1, title="A", summary="", time_range=(30, 1300), max_chars=5000),
            Chapter(id=2, title="B", summary="", time_range=(1000, 2000), max_chars=5000),  # 300 s overlap
            Chapter(id=3, title="C", summary="", time_range=None, max_chars=5000),
            Chapter(id=4, title="D", summary="", time_range=(2500, 9999), max_chars=5000),
        ],
    )
    out = validate_and_repair_outline(draft, idx)
    ranges = [c.time_range for c in out.chapters]
    assert ranges[0][0] == 0 and ranges[-1][1] == 3600
    for (s0, e0), (s1, e1) in zip(ranges, ranges[1:], strict=False):
        assert s1 >= s0 and e1 >= s1
        assert e0 - s1 <= 60  # overlap bounded
        assert s1 <= e0  # no gap
    assert ranges[2] == (2000, 2500)


# --- fallback and generation ------------------------------------------------------


def test_deterministic_outline_cuts_at_title_changes():
    titles = ["Intro"] * 3 + ["Search"] * 11 + ["Games"] * 12 + ["MDP"] * 10
    idx = _slides_index(36, titles=titles)
    out = validate_and_repair_outline(deterministic_outline(idx), idx)
    assert len(out.chapters) == 3
    assert sorted(_assigned(out)) == sorted(it.key for it in idx.items)
    starts = [idx.items[[it.key for it in idx.items].index(c.slide_keys[0])].title for c in out.chapters[1:]]
    assert starts == ["Games", "MDP"]


def _draft_reply(chapters: list[dict], skipped: list[str] | None = None) -> str:
    return json.dumps(
        {
            "lecture_title": "L",
            "summary": "s",
            "glossary": [],
            "skipped_keys": skipped or [],
            "chapters": chapters,
        }
    )


@pytest.mark.parametrize(
    ("reply", "expected_reason", "feedback", "input_tokens", "output_tokens"),
    [
        pytest.param("not json at all {", "invalid_reply", "validation error", 10, 5, id="malformed-json"),
        (_draft_reply([]), "no_usable_chapters", "the outline has no usable chapters", 5, 2),
    ],
)
def test_plan_outline_retries_an_unusable_reply_and_records_the_fallback_reason(
    tmp_path, reply, expected_reason, feedback, input_tokens, output_tokens
):
    _write_task(tmp_path, {f"aaaa0000_{i:03d}": _page(f"Topic {i}") for i in range(1, 31)})
    calls: list[list[dict]] = []

    def fake_complete(messages, model, effort, **_):
        calls.append(messages)
        return reply, Usage(input_tokens=input_tokens, output_tokens=output_tokens)

    with patch.object(recipe_runner, "complete", fake_complete):
        plan = plan_outline(str(tmp_path), model="m", language="中文", lecture_name="L", reuse=False)

    assert len(calls) == 2
    assert "上一稿有问题" in calls[1][-1]["content"] and feedback in calls[1][-1]["content"]
    assert plan.fallback == OutlineFallback(reason=expected_reason, split_by="pages")
    assert plan.usage == Usage(input_tokens=2 * input_tokens, output_tokens=2 * output_tokens)
    assert len(plan.outline.chapters) == 3


def test_outline_has_usable_chapters_accepts_explicitly_skipped_slide_lecture():
    idx = _slides_index(4)
    all_skipped = Outline(
        lecture_title="L",
        summary="",
        chapters=[Chapter(id=1, title="Intro", summary="", slide_keys=[], max_chars=5000)],
        skipped_keys=_keys(idx, 0, 4),
    )
    partial = all_skipped.model_copy(update={"skipped_keys": _keys(idx, 0, 3)})
    assert outline_has_usable_chapters(all_skipped, idx) is True
    assert outline_has_usable_chapters(partial, idx) is False
    assert outline_has_usable_chapters(all_skipped.model_copy(update={"chapters": []}), idx) is False


def test_plan_outline_recording_only_fallback_splits_by_duration(tmp_path):
    frames = {f"frame_{minute:02d}_00": _page(f"Frame {minute}") for minute in range(0, 60, 5)}
    transcript = {"segments": [{"start": 0.0, "end": 3600.0, "text": "lecture"}]}
    _write_task(tmp_path, frames=frames, transcript=transcript)
    calls = []

    def fake_complete(messages, model, effort, **_):
        calls.append(messages)
        return "not json", Usage()

    with patch.object(recipe_runner, "complete", fake_complete):
        plan = plan_outline(str(tmp_path), model="m", language="中文", lecture_name="L", reuse=False)

    assert len(calls) == 2
    assert plan.fallback == OutlineFallback(reason="invalid_reply", split_by="duration")
    assert [c.time_range for c in plan.outline.chapters] == [
        (0.0, 900.0),
        (900.0, 1800.0),
        (1800.0, 2700.0),
        (2700.0, 3600.0),
    ]


def test_plan_outline_records_fallback_and_regenerates_instead_of_reusing_it(tmp_path):
    _write_task(
        tmp_path,
        {f"aaaa0000_{i:03d}": _page(f"Topic {i}") for i in range(1, 31)},
    )
    calls = []

    def fake_call(messages, model, effort, **_):
        calls.append(messages)
        return "not json", Usage()

    with patch.object(recipe_runner, "complete", fake_call):
        first = plan_outline(str(tmp_path), model="m", language="中文", lecture_name="L", reuse=True)
        saved = load_outline_fallback(str(tmp_path))
        second = plan_outline(str(tmp_path), model="m", language="中文", lecture_name="L", reuse=True)

    assert first.fallback is not None and first.reused is False
    assert saved == first.fallback
    assert (saved.reason, saved.split_by) == ("invalid_reply", "pages")
    assert second.reused is False and len(calls) == 4
    assert (tmp_path / "note_parts" / "outline.meta.json").exists()


def test_plan_outline_stops_before_a_retry_after_the_deadline(tmp_path):
    _write_task(tmp_path, {f"aaaa0000_{i:03d}": _page(f"Topic {i}") for i in range(1, 5)})

    def late_reply(*args, **kwargs):
        clock.monotonic.return_value = 120
        return "not json", Usage(input_tokens=7, output_tokens=3)

    with (
        patch.object(recipe_runner, "time", wraps=time) as clock,
        patch.object(recipe_runner, "complete", side_effect=late_reply) as complete,
    ):
        clock.monotonic.return_value = 100
        with pytest.raises(recipe_runner.RunDeadlineExceeded):
            plan_outline(str(tmp_path), model="m", language="中文", lecture_name="L", reuse=False, deadline=110)

    assert complete.call_count == 1


def _single_chapter_outline(slide_keys: list[str], title: str = "All") -> Outline:
    return Outline(
        lecture_title="L",
        summary="s",
        chapters=[Chapter(id=1, title=title, summary="", slide_keys=slide_keys, max_chars=5000)],
    )


def test_plan_outline_reuses_a_draft_outline_and_writes_note_parts_without_calling_the_model(tmp_path):
    _write_task(tmp_path, {f"aaaa0000_{i:03d}": _page(f"Topic {i}") for i in range(1, 5)})
    draft_dir = tmp_path / "note_drafts"
    index = build_source_index(str(tmp_path))
    outline = validate_and_repair_outline(_single_chapter_outline([f"aaaa0000_{i:03d}" for i in range(1, 5)]), index)

    with patch.object(
        recipe_runner, "complete", return_value=(_outline_reply(outline), Usage(input_tokens=10, output_tokens=5))
    ) as generate:
        first = plan_outline(
            str(tmp_path),
            model="m",
            effort="medium",
            language="中文",
            lecture_name="L",
            draft_dir=str(draft_dir),
        )
    assert generate.call_count == 1 and first.reused is False
    for name in ("source_index.json", "outline.json", "outline.meta.json"):
        assert (draft_dir / name).exists()
    for name in ("source_index.json", "outline.json", "outline.meta.json"):
        (tmp_path / "note_parts" / name).unlink()

    with patch.object(recipe_runner, "complete") as generate:
        second = plan_outline(
            str(tmp_path),
            model="m",
            effort="medium",
            language="中文",
            lecture_name="L",
            draft_dir=str(draft_dir),
        )

    generate.assert_not_called()
    assert second.reused is True and second.usage == Usage()
    assert second.outline == outline and second.fallback is None
    assert Outline.model_validate_json((tmp_path / "note_parts" / "outline.json").read_text(encoding="utf-8")) == outline
    assert (tmp_path / "note_parts" / "source_index.json").exists()
    meta = json.loads((tmp_path / "note_parts" / "outline.meta.json").read_text(encoding="utf-8"))
    assert meta["fallback"] is None and meta["content_sha256"]
    from app.kernel.artifacts import get_artifact_store, workspace_for_task_folder

    store = get_artifact_store()
    workspace = workspace_for_task_folder(str(tmp_path))
    assert store.head(workspace, "note.outline", "outline") is not None


def test_complete_passes_the_request_timeout_and_deadline_to_the_gateway():
    service = MagicMock()
    service.generate_response.return_value = {"choices": [{"message": {"content": "{}"}}], "usage": {}}

    with patch.object(recipe_runner.gpt_handler, "generate_response", service.generate_response):
        recipe_runner.complete(
            [{"role": "user", "content": "hi"}],
            "m",
            None,
            clerk_user_id="clerk_test",
            timeout=12.5,
            deadline=150.0,
        )

    assert service.generate_response.call_args.kwargs["timeout"] == 12.5
    assert service.generate_response.call_args.kwargs["deadline"] == 150.0


def test_plan_outline_reuses_a_draft_fallback_outline_that_has_chapter_drafts(tmp_path):
    _write_task(tmp_path, {f"aaaa0000_{i:03d}": _page(f"Topic {i}") for i in range(1, 31)})
    draft_dir = tmp_path / "note_drafts"
    expected_pages = [[f"aaaa0000_{i:03d}" for i in range(start, start + 10)] for start in (1, 11, 21)]
    fallback = OutlineFallback(reason="invalid_reply", split_by="pages")

    with patch.object(recipe_runner, "complete", return_value=("not json", Usage(input_tokens=9))):
        first = plan_outline(
            str(tmp_path),
            model="m",
            effort="medium",
            language="中文",
            lecture_name="L",
            draft_dir=str(draft_dir),
        )
    assert first.fallback == fallback
    assert [chapter.slide_keys for chapter in first.outline.chapters] == expected_pages
    (tmp_path / "note_parts" / "outline.json").unlink()
    (tmp_path / "note_parts" / "outline.meta.json").unlink()
    (draft_dir / "ch_01.meta.json").write_text("{}", encoding="utf-8")

    with patch.object(recipe_runner, "complete") as generate:
        second = plan_outline(
            str(tmp_path),
            model="m",
            effort="medium",
            language="中文",
            lecture_name="L",
            draft_dir=str(draft_dir),
        )

    generate.assert_not_called()
    assert second.reused is True and second.fallback == fallback
    assert second.outline == first.outline
    meta = json.loads((tmp_path / "note_parts" / "outline.meta.json").read_text(encoding="utf-8"))
    assert meta["fallback"] == fallback.model_dump(mode="json")


# --- slicing ----------------------------------------------------------------------


def test_slice_for_chapter_maps_time_range_to_frames_and_transcript():
    idx = _recording_index(3600)
    ch = Chapter(id=2, title="B", summary="", time_range=(600, 1200), max_chars=5000)
    texts = {it.key: f"text of {it.key}" for it in idx.items}
    sl = slice_for_chapter(ch, idx, texts)
    assert list(sl["frames"]) == ["frame_10_00", "frame_15_00"]
    assert sl["frames"]["frame_10_00"] == "text of frame_10_00"
    assert sl["transcript"][0].start == 600 and sl["transcript"][-1].start == 1190
    assert sl["slides"] == {}


def test_slice_for_chapter_returns_primary_and_context_slides():
    idx = _slides_index(5)
    ch = Chapter(
        id=1, title="A", summary="", slide_keys=_keys(idx, 0, 2), context_keys=["aaaa0000_003"], max_chars=3000
    )
    texts = {it.key: it.key.upper() for it in idx.items}
    sl = slice_for_chapter(ch, idx, texts)
    assert sl["slides"] == {"aaaa0000_001": "AAAA0000_001", "aaaa0000_002": "AAAA0000_002"}
    assert sl["context"] == {"aaaa0000_003": "AAAA0000_003"}
    assert sl["frames"] == {} and sl["transcript"] == []


def test_plan_outline_reuse_refreshes_stale_lineage_without_regenerating(tmp_path):
    from app.document_parsing.sidenote_handler import record_slide_page_analysis
    from app.kernel.artifacts import get_artifact_store, stale_artifacts, workspace_for_task_folder

    keys = ["aaaa0000_001", "aaaa0000_002", "aaaa0000_003", "aaaa0000_004"]
    _write_task(tmp_path, {key: _page(f"Topic {i}") for i, key in enumerate(keys, start=1)})
    outline = Outline(
        lecture_title="L",
        summary="s",
        chapters=[Chapter(id=1, title="All", summary="", slide_keys=keys, max_chars=5000)],
    )
    with patch.object(recipe_runner, "complete", return_value=(_outline_reply(outline), Usage())) as generate:
        first = plan_outline(str(tmp_path), model="m", language="中文", lecture_name="L", reuse=True)
    assert first.reused is False
    assert generate.call_count == 1

    store = get_artifact_store()
    workspace = workspace_for_task_folder(str(tmp_path))
    index_before = store.head(workspace, "note.source_index", "source_index")
    outline_before = store.head(workspace, "note.outline", "outline")
    assert stale_artifacts(str(tmp_path), "note.outline", "note.source_index") == set()

    record_slide_page_analysis(
        str(tmp_path), {key: {"detailed_markdown": f"changed {i}"} for i, key in enumerate(keys, start=1)}
    )
    assert stale_artifacts(str(tmp_path), "note.outline", "note.source_index") == {
        ("note.outline", "outline"),
        ("note.source_index", "source_index"),
    }

    with patch.object(recipe_runner, "complete") as generate:
        second = plan_outline(str(tmp_path), model="m", language="中文", lecture_name="L", reuse=True)
    generate.assert_not_called()
    assert second.reused is True
    assert stale_artifacts(str(tmp_path), "note.outline", "note.source_index") == set()
    assert store.head(workspace, "note.source_index", "source_index").version == index_before.version + 1
    assert store.head(workspace, "note.outline", "outline").version == outline_before.version + 1

    with patch.object(recipe_runner, "complete") as generate:
        third = plan_outline(str(tmp_path), model="m", language="中文", lecture_name="L", reuse=True)
    generate.assert_not_called()
    assert third.reused is True
    assert store.head(workspace, "note.source_index", "source_index").version == index_before.version + 1
    assert store.head(workspace, "note.outline", "outline").version == outline_before.version + 1
