"""Exercise final-note acceptance through the registry and the production render CLI."""

import json
import random
import shutil
from pathlib import Path
from unittest.mock import patch

import pytest

import app.validator_catalog  # noqa: F401
from app.kernel.artifacts import record_json_artifact, record_reference_artifact, workspace_for_task_folder
from app.kernel.validation import Candidate, ValidationContext, ValidationOptions, ValidationUnavailable, validate
from app.note_generation import note_validator
from app.note_generation.chaptered.render_check import iter_citations
from app.notes.source_materials_state import pdf_hash_for_name
from app.shared.agents_bridge import AGENTS_CLI_PATH, AgentBridgeError
from app.shared.path_helper import UniversalFileHandler
from tests.pdf_factory import make_pdf

pytestmark = pytest.mark.skipif(
    shutil.which("node") is None or not AGENTS_CLI_PATH.exists(),
    reason="Node render check CLI is not available in this runtime",
)


@pytest.fixture
def folder(data_tmp_path):
    path = data_tmp_path / "note"
    path.mkdir()
    ctx = ValidationContext(workspace_for_task_folder(str(path)))
    yield str(path)
    ctx.store.delete_workspaces([ctx.workspace])


def _check(folder, markdown, **options):
    ctx = ValidationContext(workspace_for_task_folder(folder), ValidationOptions(**options))
    report = validate(Candidate("note.final", "note", markdown, {}, ctx))
    assert all(issue.location and issue.example for issue in report.issues if issue.severity == "error")
    return report


def _reject(report, *codes):
    assert not report.passed
    assert {issue.code for issue in report.issues if issue.severity == "error"} == set(codes)


def _deck(folder, count):
    pages = {f"d6bc70c6_{i:03}": f"Plate tectonics and volcanic eruptions {i}" for i in range(1, count + 1)}
    record_json_artifact(folder, "slides.page_analysis", "all", pages)


def _recording(folder):
    segments = [
        {"start": 0, "end": 300, "text": "Introduction"},
        {"start": 280, "end": 305, "text": "Concepts"},
        {"start": 900, "end": 920, "text": "Discussion"},
    ]
    record_json_artifact(folder, "recording.transcript", "all", json.dumps({"segments": segments}))
    record_json_artifact(folder, "recording.page_analysis", "all", {"frame_05_02": "Concepts"})


def test_render_and_source_errors_keep_exact_location(folder):
    _deck(folder, 1)
    _recording(folder)
    cases = [
        ("*slides-[d6bc70c6_002]", "invalid_slide"),
        ('<span data-page="3" data-citation data-hash="d6bc70c6"></span>', "invalid_slide"),
        ("*frames-[00:12]", "invalid_frame"),
        ("[16:00]", "invalid_timestamp"),
        ("*slides-[d6bc70c6_001]" * 4, "too_many_citations"),
        (r"$\frac{a}{$", "katex"),
        ("```python\nprint(1)", "unclosed_fence"),
    ]
    body = "\n\n".join(source for source, _code in cases)
    report = _check(folder, "# 课程\n\n介绍\n\n" + body, skipped_pages={"d6bc70c6_001": "Other chapter"})
    _reject(report, *{code for _source, code in cases})
    errors = sorted((i for i in report.issues if i.severity == "error"), key=lambda i: int(i.location.split("b")[-1]))
    assert [(i.location, i.code) for i in errors] == [(f"block b{n}", code) for n, (_s, code) in enumerate(cases, 3)]
    copyable = {"invalid_slide": "*slides-[d6bc70c6_001]", "invalid_frame": "*frames-[05:02]"}
    for issue, (source, code) in zip(errors, cases, strict=True):
        assert issue.source in source
        assert code not in copyable or issue.example == copyable[code]


def test_missing_source_kind_suggests_removing_the_citation(folder):
    _deck(folder, 1)
    report = _check(folder, "# Topic\n\nPlate tectonics *slides-[d6bc70c6_001] *frames-[00:08]")
    _reject(report, "invalid_frame")
    assert report.issues[0].example == "Remove the citation and keep the explanation."


def test_extracted_text_supplies_page_keys_and_evidence(folder):
    record_json_artifact(folder, "slides.page_text", "all_pages", {"d6bc70c6_001": "Plate tectonics"})
    report = _check(folder, "# Topic\n\nPlate tectonics *slides-[d6bc70c6_999]")
    _reject(report, "invalid_slide", "low_page_coverage")
    assert report.issues[0].example == "*slides-[d6bc70c6_001]"
    assert report.metrics["page_coverage"] == 0
    report = _check(folder, "# Topic\n\nPlate tectonics *slides-[d6bc70c6_001]")
    assert report.passed and not report.issues
    assert report.metrics["page_coverage"] == 1


def test_current_deck_bounds_follow_aliases_and_preserve_unknown_counts(folder):
    pages = {
        "aaaa0000_000": "Zero",
        "aaaa0000_001": "Plate tectonics",
        "d6bc70c6_001": "Plate tectonics",
        "aaaa0000_002": "Subduction zones",
        "beefbeef_100": "Earthquake measurements",
    }
    record_json_artifact(folder, "slides.page_analysis", "all_pages", pages)
    manifest = {"d6bc70c6": {"pages": 1, "aliases": ["aaaa0000"]}, "beefbeef": {"pages": 0}}
    UniversalFileHandler.write_checkpoint(str(Path(folder) / "pdf_manifest.json"), json.dumps(manifest))
    valid = "# Topic\n\nPlate tectonics *slides-[aaaa0000_001]\n\nEarthquake measurements *slides-[beefbeef_100]"
    report = _check(folder, valid)
    assert report.passed and not report.issues
    assert report.metrics["slide_pages"] == 2 and report.metrics["page_coverage"] == 1
    report = _check(folder, valid + "\n\nOther pages *slides-[aaaa0000_000] *slides-[d6bc70c6_002]")
    _reject(report, "invalid_slide")
    assert len(report.issues) == 2


def test_manifest_only_deck_accepts_all_real_pages_without_extending_evidence(folder):
    _deck(folder, 1)
    manifest = {"d6bc70c6": {"pages": 2}}
    UniversalFileHandler.write_checkpoint(str(Path(folder) / "pdf_manifest.json"), json.dumps(manifest))
    body = "# Topic\n\nPlate tectonics *slides-[d6bc70c6_001]\n\n*slides-[d6bc70c6_002]"
    report = _check(folder, body)
    assert report.passed and not report.issues
    assert report.metrics["slide_pages"] == report.metrics["cited_pages"] == 1
    assert report.metrics["judged_citations"] == 0
    _reject(_check(folder, body + " *slides-[d6bc70c6_003]"), "invalid_slide")


def test_registered_pdf_checks_page_bounds_without_text_coverage(folder):
    name = "lecture.pdf"
    (Path(folder) / name).write_bytes(make_pdf())
    record_reference_artifact(folder, "source.slides", name, name)
    deck = pdf_hash_for_name(name)
    report = _check(folder, f"# Topic\n\nBody *slides-[{deck}_002]")
    _reject(report, "invalid_slide")
    assert report.issues[0].example == f"*slides-[{deck}_001]"
    _reject(_check(folder, "# Topic\n\nBody *slides-[page_002]"), "invalid_slide")
    report = _check(folder, f"# Topic\n\nBody *slides-[{deck}_001]")
    assert report.passed and not report.issues
    assert report.metrics["page_coverage"] is None


def test_unreadable_page_text_warns_and_keeps_checking(folder):
    _deck(folder, 1)
    record_json_artifact(folder, "slides.page_text", "all_pages", {"d6bc70c6_001": None}, normalize=False)
    report = _check(folder, "# Topic\n\nPlate tectonics *slides-[d6bc70c6_001] *slides-[d6bc70c6_999]")
    _reject(report, "invalid_slide")
    assert [i.code for i in report.issues if i.severity == "warning"] == ["source_unavailable"]


def test_unavailable_renderer_is_retryable(folder):
    with patch.object(note_validator, "check_markdown", side_effect=AgentBridgeError("unavailable")):
        with pytest.raises(ValidationUnavailable, match="unavailable"):
            _check(folder, "# Introduction\n\nBody")


def test_import_checks_rendering_without_source_registration(folder):
    report = _check(folder, "Imported $x *slides-[d6bc70c6_004]\n\n| A | B |\n|---|---|\n| 1 |")
    assert report.passed
    assert {i.code for i in report.issues} == {"source_unavailable", "no_headings", "odd_dollar", "table_columns"}
    assert report.metrics["page_coverage"] is report.metrics["transcript_coverage"] is None
    _reject(_check(folder, r"Imported $\frac{a}{$"), "katex")


def test_empty_body_and_sections_respect_markdown_boundaries(folder):
    _reject(_check(folder, "   \n"), "empty_note")
    _reject(_check(folder, "# Topic\n### Subtitle"), "empty_note")
    report = _check(folder, "# Topic\nIntro\n## Empty\n### Title\n## Content\nBody\n## Last\n# End")
    _reject(report, "empty_section")
    assert [issue.location for issue in report.issues if issue.code == "empty_section"] == ["line 3", "line 7"]
    assert _check(folder, "## One\n### Topic\nText\n## Two\n![](https://x.test/a)\n## Three\n$$x$$").passed
    report = _check(folder, "```python\n# Only a comment\n```\n\nBody")
    assert report.passed and "no_headings" in {issue.code for issue in report.issues}


def test_local_images_include_html_references_and_unsafe_paths(folder):
    root = Path(folder)
    (root / "a b.png").write_bytes(b"image")
    (root.parent / "external.png").write_bytes(b"image")
    (root / "outside").symlink_to(root.parent)
    report = _check(
        folder,
        "# Images\n\nBody ![x](./a%20b.png) ![x](http://x/a) ![x](/api/image) `![](example.png)`\n\n"
        '<img src="data:image/png;base64,aA=="> <img src="a b.png">\n\n'
        "![alt][photo]\n\n[photo]: missing.png\n\n<img src='bad.jpg'>\n\n"
        "![](/a.png) ![](../escape.png) ![](a/%2e%2e/a%20b.png) ![](outside/external.png)\n\n"
        "```\n<img src='example.png'>\n```",
    )
    _reject(report, "missing_image")
    assert {item.source for item in report.issues if item.code == "missing_image"} == {
        "missing.png",
        "bad.jpg",
        "/a.png",
        "../escape.png",
        "a/%2e%2e/a%20b.png",
        "outside/external.png",
    }


@pytest.mark.parametrize(
    ("language", "correct", "wrong"),
    [
        ("zh-CN", "学习推荐系统", "English only"),
        ("English", "English only", "学习推荐系统"),
    ],
)
def test_script_check_only_considers_substantial_prose(folder, language, correct, wrong):
    _reject(_check(folder, "# Topic\n\n" + wrong * 30, language=language), "wrong_language")
    body = f"# {wrong * 100}\n\n{correct * 30}\n\n`{wrong * 100}` [{wrong * 100}](link) $x$\n"
    assert _check(folder, body, language=language).passed


def test_short_or_unspecified_language_is_inconclusive(folder):
    assert _check(folder, "Technical terms", language="中文").passed
    assert _check(folder, "中文内容" * 50, language="Français").passed
    assert _check(folder, "中文内容" * 50).passed


def test_translated_note_matches_english_slides_in_adjacent_blocks(folder):
    markdown = (
        "### 雨量计校准\n\n"
        "把集水筒放在水平面上，测量筒口面积和收集的水量，再换算成降雨深度 "
        "*slides-[12345a6b_042] *frames-[71:20]。\n\n"
        r"$$h = \frac{V}{A}$$"
        "\n\n"
        "两只筒口大小不同的雨量计摆在同一个地方，收集的水量会有差异。"
        "如果水面没有蒸发，换算出的降雨深度应该接近。"
    )
    skipped = {f"12345a6b_{i:03}": "Other chapter" for i in range(1, 5)}
    pages = {**skipped, "12345a6b_042": "Calculate rainfall depth from volume $V$ and opening area $A$"}
    record_json_artifact(folder, "slides.page_analysis", "all", pages)
    record_json_artifact(folder, "recording.page_analysis", "all", {"frame_71_20": "Rain gauge"})
    with patch.object(note_validator, "check_markdown", wraps=note_validator.check_markdown) as check:
        report = _check(folder, markdown, language="中文", skipped_pages=skipped)
    check.assert_called_once()
    assert report.passed and not report.issues
    assert report.metrics["citation_support"] == report.metrics["page_coverage"] == 1


def test_recording_uses_speech_windows_and_prefers_measured_duration(folder):
    _recording(folder)
    report = _check(folder, "# Recording\n\nIntro [00:01] *frames-[05:02] end [15:01]")
    assert report.passed and report.metrics["transcript_coverage"] == 1
    report = _check(folder, "# Recording\n\nIntro [00:01]")
    assert report.passed and report.metrics["transcript_coverage"] == pytest.approx(1 / 3)
    assert [issue.code for issue in report.issues] == ["low_transcript_coverage"]
    report = _check(folder, "# Recording\n\nIntro")
    assert report.passed and report.metrics["transcript_coverage"] == 0
    assert [issue.code for issue in report.issues] == ["low_transcript_coverage"]
    record_reference_artifact(folder, "recording.audio", "a.wav", "a.wav", metadata={"duration_sec": 990})
    assert _check(folder, "# Recording\n\nClosing [16:00]").passed


def test_skips_and_aliases_count_each_real_page_once(folder):
    pages = {
        "d6bc70c6_001": "Probability density function",
        "d6bc70c6_002": "Discussion",
        "d6bc70c6_003": "References",
        "d6bc70c6_004": "# 4",
    }
    record_json_artifact(folder, "slides.page_analysis", "all", pages)
    record_json_artifact(folder, "note.outline", "outline", {"skipped_keys": ["d6bc70c6_002"]})
    with patch("app.notes.source_materials_state.pdf_hash_aliases", return_value={"aaaa0000": "d6bc70c6"}):
        report = _check(
            folder,
            '# Topic\n\n连续随机变量的概率分布 <span data-citation data-page="1" data-hash="aaaa0000"></span>',
            skipped_pages={"aaaa0000_003": "bibliography", "d6bc70c6_001": "duplicate", "x": "unknown"},
        )
    assert report.passed and not report.issues
    assert report.metrics["slide_pages"] == 4
    assert report.metrics["cited_pages"] == 1
    assert report.metrics["skipped_pages"] == 3
    assert report.metrics["page_coverage"] == 1
    assert report.metrics["judged_citations"] == 0 and report.metrics["citation_support"] is None


def test_zero_citations_require_all_substantial_pages_to_have_skip_reasons(folder):
    _deck(folder, 20)
    skipped = {f"d6bc70c6_{i:03}": "Other chapter" for i in range(1, 20)}
    report = _check(folder, "# Topic\n\nBody", skipped_pages=skipped)
    _reject(report, "low_page_coverage")
    assert report.metrics["page_coverage"] == 0
    skipped["d6bc70c6_020"] = "Bibliography"
    report = _check(folder, "# Topic\n\nBody", skipped_pages=skipped)
    assert report.passed and not report.issues
    assert report.metrics["page_coverage"] is None


def test_sparse_page_coverage_distinguishes_imports_and_omissions(folder):
    _deck(folder, 20)
    report = _check(folder, "# Topic\n\nBody")
    _reject(report, "low_page_coverage")
    assert report.metrics["page_coverage"] == 0
    markdown = "# Topic\n\nPlate tectonics *slides-[d6bc70c6_001]"
    report = _check(folder, markdown)
    _reject(report, "low_page_coverage")
    assert "d6bc70c6_002" in report.issues[0].message and "d6bc70c6_020" not in report.issues[0].message
    report = _check(folder, markdown + " and volcanic eruptions *slides-[d6bc70c6_002]")
    assert report.passed and [issue.code for issue in report.issues] == ["low_page_coverage"]


def test_stuffed_citations_have_locations_and_need_sufficient_evidence(folder):
    count = 5
    _deck(folder, count)
    body = " ".join(f"See also *slides-[d6bc70c6_{i:03}]." for i in range(1, count + 1))
    report = _check(folder, "# Fruit\n\n" + body)
    assert report.metrics["page_coverage"] == 1
    assert report.metrics["judged_citations"] == report.metrics["unsupported_citations"] == count
    assert report.metrics["citation_support"] == 0
    assert not report.passed
    assert len(report.issues) == count
    assert all(i.severity == "error" for i in report.issues)
    assert all("No explanation" in i.message for i in report.issues)
    assert all(i.code == "unsupported_citations" and i.location == "block b2" and i.source for i in report.issues)


def test_chinese_bigrams_and_short_page_evidence(folder):
    pages = {
        "page_001": "海底火山喷发",
        "page_002": "大陆板块运动",
        "page_003": "序",
        "page_004": "海底",
        "page_005": "附录",
    }
    record_json_artifact(folder, "slides.page_analysis", "all", pages)
    report = _check(
        folder, "## 地理\n\n海底的景色十分美丽，阳光透过水面洒在柔软的细沙上。 *slides-[page_001] *slides-[page_002]"
    )
    assert report.passed
    assert report.metrics["judged_citations"] == 2
    assert report.metrics["citation_support"] == 0.5
    assert [(i.source, i.severity) for i in report.issues] == [("*slides-[page_002]", "warning")]
    assert "Weak support" in report.issues[0].message


def test_addresses_and_html_are_not_language_or_citation_evidence(folder):
    _deck(folder, 5)
    address = "https://site.test/" + "figure" * 30 + ".png"
    notes = [
        f'牛顿引力与行星运动 ![]({address}) <img src="{address}" class="slide picture"> *slides-[d6bc70c6_{i:03}]'
        for i in range(1, 6)
    ]
    report = _check(folder, "# 引力\n\n" + "\n\n".join(notes), language="中文")
    assert report.passed and report.metrics["judged_citations"] == 0
    html = f'<code>{"command " * 40}</code> <a href="link">{"label " * 40}</a>'
    assert _check(folder, f"# 例子\n\n简短说明 *slides-[d6bc70c6_001]\n\n{html}\n\n{address}", language="中文").passed


def test_citations_beside_nonprose_content_have_an_explanation(folder):
    _deck(folder, 5)
    contents = [
        "$$x=y$$",
        "$x$",
        "![](https://x.test/p.png)",
        '<img src="https://x.test/p.png">',
        "| A | B |\n|---|---|\n| 1 | 2 |",
        "```python\nx = 1\n```",
        "    x = 1",
        "<pre>x</pre>",
    ]
    sections = [f"## Part {n}\n\n{content}\n\nSee *slides-[d6bc70c6_001]" for n, content in enumerate(contents)]
    report = _check(folder, "# Lesson\n\n" + "\n\n".join(sections))
    assert report.passed and report.metrics["unsupported_citations"] == 0
    assert all(i.code != "unsupported_citations" for i in report.issues)


def test_four_pages_skip_ranking_but_still_require_explanations(folder):
    _deck(folder, 4)
    report = _check(folder, "# An extensive description of the first topic\n\nPage number 2 3 4 *slides-[d6bc70c6_001]")
    assert report.passed and report.metrics["judged_citations"] == 0
    assert report.metrics["citation_support"] is None
    assert all(i.code != "unsupported_citations" for i in report.issues)
    report = _check(folder, "# An extensive description of the first topic\nSee also *slides-[d6bc70c6_001]")
    assert report.passed and report.metrics["unsupported_citations"] == 1


@pytest.mark.parametrize(("total", "severity"), [(20, "error"), (21, "warning")])
def test_combined_rejection_threshold_counts_inconclusive_citations(folder, total, severity):
    _deck(folder, 5)
    citation = "*slides-[d6bc70c6_001]"
    bare = " ".join([f"See {citation}"] * 3)
    weak = f"Compare observations 2 and 3 {citation} with similar eruptions {citation}."
    unknown = " ".join([f"Plate tectonics {citation}"] * (total - 5))
    report = _check(folder, f"# Topic\n\n{bare}\n\n### Details\n\n{weak}\n\n### More\n\n{unknown}")
    assert report.passed == (severity == "warning")
    assert report.metrics["judged_citations"] == report.metrics["unsupported_citations"] == 5
    findings = [i for i in report.issues if i.code == "unsupported_citations"]
    assert len(findings) == 5 and all(i.severity == severity for i in findings)
    assert sum("No explanation" in i.message for i in findings) == 3
    assert sum("Weak support" in i.message for i in findings) == 2


def test_real_bandit_notes_require_citations_close_to_the_material(folder):
    name, language = "deepseek-zh.md", "zh"
    fixtures = Path(__file__).parent / "fixtures" / "acceptance"
    pages = json.loads((fixtures / "slides.json").read_text())
    record_json_artifact(folder, "slides.page_analysis", "all", pages)
    markdown = (fixtures / name).read_text()
    citations = list(iter_citations(markdown))
    report = _check(folder, markdown, language=language)
    assert report.passed and report.metrics["unsupported_citations"] == 0
    assert report.metrics["judged_citations"] == len(citations) == 12
    assert report.metrics["citation_support"] == 1
    assert all(i.code != "unsupported_citations" for i in report.issues)

    def replace_citations(markers):
        result = markdown
        for citation, marker in reversed(list(zip(citations, markers, strict=True))):
            result = result[: citation.start] + marker + result[citation.end :]
        return result

    markers = [citation.source for citation in citations]
    random.Random(0).shuffle(markers)
    shuffled = _check(folder, replace_citations(markers), language=language)
    _reject(shuffled, "unsupported_citations")
    assert all("Weak support" in i.message for i in shuffled.issues if i.code == "unsupported_citations")

    prose = replace_citations([""] * len(citations))
    references = "\n\n".join(f"- See also {c.source}" for c in citations)
    dumped = _check(folder, prose + "\n\n## References\n\n" + references, language=language)
    _reject(dumped, "unsupported_citations")
    assert dumped.metrics["unsupported_citations"] == len(citations)

    all_pages = [f"*slides-[{key}]" for key in pages]
    paragraph = " See also ".join(" ".join(all_pages[i : i + 3]) for i in range(0, len(all_pages), 3))
    stuffed = _check(folder, prose + "\n\n## Weather\n\nIt rained yesterday. " + paragraph, language=language)
    _reject(stuffed, "unsupported_citations")
    assert stuffed.metrics["unsupported_citations"] == len(pages)
