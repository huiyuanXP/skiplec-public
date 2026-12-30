"""Post-lecture enrichment: note splitting, citation guard, backup-before-write, alignment and per-chapter checkpoints."""

import json
import re
from datetime import UTC, datetime
from pathlib import Path
from unittest.mock import patch

import pytest

from app.gateway.errors import InsufficientBalanceError
from app.kernel import recipe_runner
from app.kernel.artifacts import get_artifact_store, record_json_artifact, workspace_for_task_folder
from app.note_generation.chaptered.models import Chapter, Outline, Usage
from app.note_generation.chaptered.transcript import transcript_file
from app.note_generation.enrichment.pipeline import (
    EnrichmentFailed,
    TranscriptMissing,
    enrich_note,
    load_enrich_inputs,
)
from app.note_generation.enrichment.sections import (
    assemble_note,
    cited_slide_keys,
    missing_protected,
    split_note,
)
from app.shared.path_helper import UniversalFileHandler

SPAN = '<span data-citation="" data-hash="ab1234c5" data-page="{p}" data-label="p.{p}"></span>'

NOTE = (
    "# EX1001-L2 Markov\n\n"
    "Intro paragraph before any chapter.\n\n"
    "## 一、Markov 基础\n\n"
    f"Markov chain is memoryless.{SPAN.format(p=3)}\n\n"
    "```python\n## not a heading inside code\n```\n\n"
    "---\n\n"
    "## 二、Poisson 分布\n\n"
    f"$$P(X=x)=e^{{-\\lambda}}$$ {SPAN.format(p=4)}\n\n"
    "![](frames/frame_01_30.jpg)\n"
)

VTT = (
    "WEBVTT\n\n"
    "00:00:05.000 --> 00:00:20.000\nToday we talk about Markov chains, they are memoryless.\n\n"
    "00:02:00.000 --> 00:02:30.000\nThis memoryless property will be on the midterm, remember it.\n\n"
    "00:05:00.000 --> 00:05:40.000\nPoisson counts arrivals in a fixed interval, for example web requests.\n\n"
    "00:09:00.000 --> 00:09:20.000\nAdmin: the project deadline moved to week 10.\n"
)


# --- sections ---------------------------------------------------------------------------------


def test_split_note_keeps_h1_and_preamble_and_ignores_headings_in_code():
    sections = split_note(NOTE)

    assert sections.head.startswith("# EX1001-L2 Markov\n\nIntro paragraph")
    assert [c.title for c in sections.chapters] == ["一、Markov 基础", "二、Poisson 分布"]
    assert "## not a heading inside code" in sections.chapters[0].text
    assert sections.chapters[0].text.rstrip().endswith("---")
    assert assemble_note(sections.head, [c.text for c in sections.chapters]) == NOTE


def test_split_note_without_h2_is_one_untitled_chapter():
    sections = split_note("# T\n\nonly body\n")
    assert sections.head == "# T\n\n"
    assert len(sections.chapters) == 1 and sections.chapters[0].heading == ""
    assert assemble_note(sections.head, [c.text for c in sections.chapters]) == "# T\n\nonly body\n"


def test_cited_slide_keys_follow_the_span_hash_and_page():
    assert cited_slide_keys(split_note(NOTE).chapters[1].text) == ["ab1234c5_004"]


def test_citation_guard_reports_dropped_spans_and_images_but_tolerates_attribute_order():
    reordered = NOTE.replace(
        SPAN.format(p=3), '<span data-label="p.3" data-page="3" data-hash="ab1234c5" data-citation=""></span>'
    )
    assert missing_protected(NOTE, reordered + "\n> [00:05] added") == []

    dropped = NOTE.replace(SPAN.format(p=4), "").replace("![](frames/frame_01_30.jpg)", "")
    assert sorted(missing_protected(NOTE, dropped)) == ["cite:ab1234c5:4", "img:frames/frame_01_30.jpg"]


# --- pipeline ---------------------------------------------------------------------------------


class FakeLLM:
    """Scripted ``recipe_runner.complete``: alignment JSON for the align call, enriched chapters echoing the input."""

    def __init__(self, alignment: dict, drop_citation_in: str | None = None):
        self.alignment = alignment
        self.drop_citation_in = drop_citation_in
        self.calls: list[str] = []

    def __call__(self, messages, model, effort, *, json_schema=None, **kwargs):
        user = messages[-1]["content"]
        if json_schema is not None:
            self.calls.append("align")
            return json.dumps(self.alignment), Usage(input_tokens=10, output_tokens=5)
        original = next((c.text.strip() for c in split_note(NOTE).chapters if c.text.strip() in user), None)
        if original is None:  # the extra section
            self.calls.append("extra")
            return "## 课堂补充\n\n> **[09:00] 课堂补充**：项目截止日期改到第 10 周。", Usage(output_tokens=7)
        text = original
        title = text.splitlines()[0]
        self.calls.append(title)
        if self.drop_citation_in and self.drop_citation_in in title:
            text = re.sub(r"<span data-citation[^>]*></span>", "", text)
        stamp = re.search(r"\[(\d\d:\d\d)\]", user).group(1)
        return f"{text}\n\n> **[{stamp}] 老师强调**：这一点会考。", Usage(output_tokens=20)


ALIGNMENT = {
    "chapters": [
        {"id": 1, "ranges": [{"start": "00:00", "end": "03:00"}]},
        {"id": 2, "ranges": [{"start": "04:30", "end": "06:00"}]},
    ],
    "extra": [{"start": "08:50", "end": "09:30"}],
}

NOW = datetime(2026, 11, 1, 8, 30, 0, tzinfo=UTC)


def _task(tmp_path, note_file="EX1001-L2.md", outline: Outline | None = None, transcript: str | None = VTT):
    (tmp_path / note_file).write_text(NOTE, encoding="utf-8")
    (tmp_path / "slides_img").mkdir()
    (tmp_path / "slides_img" / "all_pages.json").write_text(
        json.dumps({f"ab1234c5_{p:03d}": {"detailed_markdown": f"# Slide {p}\n\nslide {p} text"} for p in (3, 4)}),
        encoding="utf-8",
    )
    if transcript is not None:
        (tmp_path / "transcription.vtt").write_text(transcript, encoding="utf-8")
    if outline is not None:
        (tmp_path / "note_parts").mkdir()
        (tmp_path / "note_parts" / "outline.json").write_text(outline.model_dump_json(), encoding="utf-8")
    return str(tmp_path)


def enrich(
    folder,
    note_file,
    model,
    *,
    inputs,
    save_note,
    job_id,
    clerk_user_id="",
    endpoint=None,
    effort="medium",
    concurrency=4,
    retry_wait=0,
    on_progress=None,
    should_stop=None,
    original=None,
    **kwargs,
):
    options = recipe_runner.RunOptions(
        model=model,
        effort=effort,
        endpoint=endpoint,
        clerk_user_id=clerk_user_id,
        task_id=job_id,
        concurrency=concurrency,
        retry_wait=retry_wait,
        on_progress=on_progress or recipe_runner.RunOptions.on_progress,
        should_stop=should_stop or recipe_runner.RunOptions.should_stop,
    )
    body = original if original is not None else (Path(folder) / note_file).read_text(encoding="utf-8")
    with recipe_runner.recipe_run("note.enrich", folder, options) as run:
        return enrich_note(run, note_file, original=body, inputs=inputs, save_note=save_note, **kwargs)


def _run(folder, fake, saved: list[str], **kwargs):
    with patch.object(recipe_runner, "complete", fake):
        return enrich(
            folder,
            "EX1001-L2.md",
            "claude-opus-5-5",
            inputs=load_enrich_inputs(folder),
            save_note=saved.append,
            job_id="job-1",
            recording_files=["lecture.m4a"],
            now=NOW,
            **kwargs,
        )


def test_a_note_checkpoint_is_recorded_before_the_note_is_saved(tmp_path):
    folder = _task(tmp_path)

    seen_checkpoint_at_save: list[str] = []

    def save(markdown: str) -> None:
        store = get_artifact_store()
        head = store.head(workspace_for_task_folder(folder), "note.final", "note")
        seen_checkpoint_at_save.append(store.read_text(head))

    with patch.object(recipe_runner, "complete", FakeLLM(ALIGNMENT)):
        enrich(folder, "EX1001-L2.md", "m", inputs=load_enrich_inputs(folder), save_note=save, job_id="j", now=NOW)

    assert seen_checkpoint_at_save == [NOTE]
    assert not (tmp_path / "note_history").exists()


def test_enriches_each_chapter_with_its_transcript_slice_and_adds_the_extra_section(tmp_path):
    folder = _task(tmp_path)
    fake = FakeLLM(ALIGNMENT)
    saved: list[str] = []

    result = _run(folder, fake, saved)

    assert len(saved) == 1
    note = saved[0]
    assert note.startswith("# EX1001-L2 Markov\n\nIntro paragraph before any chapter.")
    assert "> **[00:05] 老师强调**" in note  # chapter 1 got its own slice (starts at 00:05)
    assert "> **[05:00] 老师强调**" in note  # chapter 2 got 04:30-06:00
    assert note.rstrip().endswith("项目截止日期改到第 10 周。")
    assert missing_protected(NOTE, note) == []
    assert sorted(fake.calls) == sorted(["align", "## 一、Markov 基础", "## 二、Poisson 分布", "extra"])

    manifest = json.loads((tmp_path / "note_parts" / "enrich.json").read_text(encoding="utf-8"))
    assert manifest["status"] == "completed" and manifest["job_id"] == "job-1"
    assert manifest["recording_files"] == ["lecture.m4a"]
    assert manifest["model"] == "claude-opus-5-5"
    assert [c["status"] for c in manifest["chapters"]] == ["enriched", "enriched"]
    assert manifest["usage"]["output_tokens"] == 5 + 20 + 20 + 7
    assert manifest["transcript_sha256"]


def test_chapter_that_loses_citations_twice_keeps_its_original_text(tmp_path):
    folder = _task(tmp_path)
    saved: list[str] = []

    result = _run(folder, FakeLLM(ALIGNMENT, drop_citation_in="Poisson"), saved)

    chapters = split_note(saved[0]).chapters
    assert chapters[1].text.rstrip("\n") == split_note(NOTE).chapters[1].text.rstrip("\n")
    assert [c.status for c in result.manifest.chapters] == ["enriched", "kept"]
    assert missing_protected(NOTE, saved[0]) == []


def test_assembled_note_missing_citations_fails_and_leaves_the_note_untouched(tmp_path):
    folder = _task(tmp_path)
    saved: list[str] = []

    with (
        patch("app.note_generation.enrichment.recipe.missing_protected", return_value=["cite:ab1234c5:3"]),
        pytest.raises(EnrichmentFailed, match="citation"),
    ):
        _run(folder, FakeLLM(ALIGNMENT), saved)

    assert saved == []
    assert (tmp_path / "EX1001-L2.md").read_text(encoding="utf-8") == NOTE
    assert not (tmp_path / "note_history").exists()

    head = get_artifact_store().head(workspace_for_task_folder(str(tmp_path)), "note.final", "note")
    assert head is not None and get_artifact_store().read_text(head) == NOTE
    manifest = json.loads((tmp_path / "note_parts" / "enrich.json").read_text(encoding="utf-8"))
    assert manifest["status"] == "failed" and "citation" in manifest["error"]


def test_missing_transcript_is_reported_before_any_model_call(tmp_path):
    folder = _task(tmp_path, transcript=None)
    fake = FakeLLM(ALIGNMENT)
    with pytest.raises(TranscriptMissing):
        _run(folder, fake, [])
    assert fake.calls == []


def test_legacy_transcript_preference_matches_chaptered_generation(tmp_path):
    folder = _task(tmp_path, transcript=None)
    for extension in ("srt", "json", "txt"):
        (tmp_path / f"transcription.{extension}").write_text(f"Selected {extension}", encoding="utf-8")
    inputs = load_enrich_inputs(folder)
    assert str(tmp_path / inputs.transcript_file) == transcript_file(folder)
    assert inputs.segments[0].text == "Selected srt"


@pytest.fixture
def legacy_enrichment():
    # Preserve the exact checkpoint bytes, including the two trailing newlines covered by each content hash.
    path = Path(__file__).parent / "fixtures" / "enrichment_49aa8494.json"
    return json.loads(path.read_text(encoding="utf-8"))


def test_reuses_pre_runner_checkpoints_without_model_calls(tmp_path, legacy_enrichment):
    folder = _task(tmp_path)
    cache = tmp_path / "note_parts" / "enrich"
    cache.mkdir(parents=True, exist_ok=True)
    for name, content in legacy_enrichment["checkpoints"].items():
        (cache / name).write_text(content, encoding="utf-8")

    fake, saved = FakeLLM(ALIGNMENT), []
    result = _run(folder, fake, saved)

    assert fake.calls == []
    assert result.manifest.usage.total_tokens == 0
    assert saved == [legacy_enrichment["markdown"]]


def test_restart_after_exit_only_pays_for_remaining_sections(tmp_path, legacy_enrichment):
    folder = _task(tmp_path)
    first, saved = FakeLLM(ALIGNMENT), []

    def interrupt(messages, *args, **kwargs):
        if "## 二、Poisson 分布" in messages[-1]["content"] and not kwargs.get("json_schema"):
            raise SystemExit
        return first(messages, *args, **kwargs)

    with pytest.raises(SystemExit):
        _run(folder, interrupt, saved, concurrency=1)
    assert first.calls == ["align", "## 一、Markov 基础"]
    assert saved == []
    assert (tmp_path / "EX1001-L2.md").read_text(encoding="utf-8") == NOTE
    assert (tmp_path / "note_parts" / "enrich" / "ch_01.meta.json").is_file()

    retry = FakeLLM(ALIGNMENT)
    result = _run(folder, retry, saved)

    assert retry.calls == ["## 二、Poisson 分布", "extra"]
    assert result.manifest.usage.output_tokens == 20 + 7
    assert saved == [legacy_enrichment["markdown"]]


def test_retry_reuses_chapter_checkpoints(tmp_path):
    folder = _task(tmp_path)
    first = FakeLLM(ALIGNMENT)

    def failing_save(markdown: str) -> None:
        raise RuntimeError("storage down")

    with patch.object(recipe_runner, "complete", first), pytest.raises(RuntimeError, match="storage down"):
        enrich(
            folder, "EX1001-L2.md", "m", inputs=load_enrich_inputs(folder), save_note=failing_save, job_id="j", now=NOW
        )

    second = FakeLLM(ALIGNMENT)
    saved: list[str] = []
    with patch.object(recipe_runner, "complete", second):
        enrich(
            folder, "EX1001-L2.md", "m", inputs=load_enrich_inputs(folder), save_note=saved.append, job_id="j", now=NOW
        )

    assert second.calls == []  # alignment, chapters and the extra section all came from checkpoints
    assert "> **[00:05] 老师强调**" in saved[0]


def test_outline_summaries_reach_the_aligner_and_slides_reach_the_writer(tmp_path):
    outline = Outline(
        lecture_title="L2",
        summary="",
        chapters=[
            Chapter(id=1, title="一、Markov 基础", summary="memoryless chains", slide_keys=["ab1234c5_003"], max_chars=900),
            Chapter(id=2, title="二、Poisson 分布", summary="arrivals", slide_keys=["ab1234c5_004"], max_chars=900),
        ],
    )
    folder = _task(tmp_path, outline=outline)
    outline.chapters[0].summary = "accepted summary"
    record_json_artifact(folder, "note.outline", "outline", outline.model_dump())
    record_json_artifact(folder, "slides.page_analysis", "all_pages", {"ab1234c5_004": "accepted slide"})
    prompts: list[str] = []
    fake = FakeLLM(ALIGNMENT)

    def recording(messages, *args, **kwargs):
        prompts.append(messages[-1]["content"])
        return fake(messages, *args, **kwargs)

    _run(folder, recording, [])

    assert "accepted summary" in prompts[0] and "memoryless chains" not in prompts[0]
    assert any("accepted slide" in p and "二、Poisson 分布" in p for p in prompts[1:])
    assert all("slide 4 text" not in p for p in prompts)


def test_provider_outage_fails_the_job_and_a_retry_calls_the_model_again(tmp_path):
    folder = _task(tmp_path)
    alignment_only = FakeLLM(ALIGNMENT)

    def down(messages, model, effort, *, json_schema=None, **kwargs):
        if json_schema is not None:
            return alignment_only(messages, model, effort, json_schema=json_schema, **kwargs)
        raise RuntimeError("503 Service Unavailable")

    saved: list[str] = []
    with patch.object(recipe_runner, "complete", down), pytest.raises(EnrichmentFailed, match="provider"):
        enrich(
            folder,
            "EX1001-L2.md",
            "m",
            inputs=load_enrich_inputs(folder),
            save_note=saved.append,
            job_id="j",
            now=NOW,
            retry_wait=0,
        )
    assert saved == []
    assert not list((tmp_path / "note_parts" / "enrich").glob("ch_*.md"))

    retry = FakeLLM(ALIGNMENT)
    with patch.object(recipe_runner, "complete", retry):
        enrich(
            folder, "EX1001-L2.md", "m", inputs=load_enrich_inputs(folder), save_note=saved.append, job_id="j", now=NOW
        )
    assert {"## 一、Markov 基础", "## 二、Poisson 分布", "extra"} <= set(retry.calls)
    assert "> **[00:05] 老师强调**" in saved[0]


def test_responses_without_a_message_fail_the_job_and_a_retry_calls_the_model_again(tmp_path):
    folder = _task(tmp_path)
    chapter_calls = 0

    def respond(*, response_format=None, **kwargs):
        nonlocal chapter_calls
        if response_format is not None:
            return {"choices": [{"message": {"content": json.dumps(ALIGNMENT)}}], "usage": {"prompt_tokens": 1}}
        chapter_calls += 1
        return {"choices": []}

    saved: list[str] = []
    with (
        patch("app.llm.gpt_handler.gpt_handler.generate_response", side_effect=respond),
        pytest.raises(EnrichmentFailed),
    ):
        enrich(
            folder,
            "EX1001-L2.md",
            "m",
            inputs=load_enrich_inputs(folder),
            save_note=saved.append,
            job_id="j",
            now=NOW,
            retry_wait=0,
        )
    assert saved == []
    assert not list((tmp_path / "note_parts" / "enrich").glob("ch_*.md"))
    assert chapter_calls > 0

    retry = FakeLLM(ALIGNMENT)
    with patch.object(recipe_runner, "complete", retry):
        enrich(
            folder, "EX1001-L2.md", "m", inputs=load_enrich_inputs(folder), save_note=saved.append, job_id="j", now=NOW
        )
    assert {"## 一、Markov 基础", "## 二、Poisson 分布", "extra"} <= set(retry.calls)
    assert "> **[00:05] 老师强调**" in saved[0]


def test_an_alignment_outage_names_the_model_error_and_keeps_the_note(tmp_path):
    folder, saved = _task(tmp_path), []

    def down(*args, **kwargs):
        raise RuntimeError("503 Service Unavailable")

    # The frontend translates errors by this prefix.
    with pytest.raises(EnrichmentFailed, match="^Enrichment model error: 503 Service Unavailable$"):
        _run(folder, down, saved)
    assert saved == []


def test_a_saved_note_stays_completed_when_the_manifest_cannot_be_written(tmp_path):
    folder, saved = _task(tmp_path), []
    write = UniversalFileHandler.write_file

    def refuse_manifest(path, *args, **kwargs):
        return False if path.endswith("enrich.json") else write(path, *args, **kwargs)

    with patch.object(UniversalFileHandler, "write_file", side_effect=refuse_manifest) as writes:
        result = _run(folder, FakeLLM(ALIGNMENT), saved)
    assert any(call.args[0].endswith("enrich.json") for call in writes.call_args_list)
    assert result.manifest.status == "completed" and saved == [result.markdown]


def test_a_refused_call_fails_the_job_without_retrying(tmp_path):
    refusal = InsufficientBalanceError("Insufficient token balance for this request")
    folder, saved = _task(tmp_path), []
    complete = recipe_runner.complete

    def llm(messages, model, effort, *, json_schema=None, **kwargs):
        if json_schema is not None:
            return json.dumps(ALIGNMENT), Usage()
        return complete(messages, model, effort, **kwargs)

    with (
        patch.object(recipe_runner.gpt_handler, "generate_response", side_effect=refusal) as gateway,
        pytest.raises(EnrichmentFailed, match=str(refusal)),
    ):
        _run(folder, llm, saved, concurrency=1)

    gateway.assert_called_once()
    assert gateway.call_args.kwargs["attribution"].task_id == "job-1"
    assert saved == []
    manifest = json.loads((tmp_path / "note_parts" / "enrich.json").read_text(encoding="utf-8"))
    assert manifest["status"] == "failed"
