"""Paper layout and translation acceptance against workspace heads."""

import json
from pathlib import Path

import pytest

import app.validator_catalog  # noqa: F401
from app.kernel.artifact_schemas import migrate_payload
from app.kernel.artifacts import record_reference_artifact, workspace_for_task_folder
from app.kernel.validation import Candidate, ValidationContext, validate
from tests.pdf_factory import Page, make_pdf

FIXTURES = Path(__file__).parents[1] / "fixtures"


@pytest.fixture
def ctx(data_tmp_path):
    folder = data_tmp_path / "paper"
    folder.mkdir()
    context = ValidationContext(workspace_for_task_folder(str(folder)))
    yield context
    context.store.delete_workspaces([context.workspace])


@pytest.fixture
def library(ctx, data_tmp_path):
    workspace = f"users/{data_tmp_path.parent.name}/PaperReader/paper"
    yield workspace
    ctx.store.delete_workspaces([workspace])


@pytest.fixture
def paper():
    return json.loads((FIXTURES / "acceptance" / "paper.json").read_text(encoding="utf-8"))


def _pdf(ctx, count=2):
    (Path(ctx.folder) / "source.pdf").write_bytes(make_pdf([Page(size=(100, 200))] * count))
    record_reference_artifact(ctx.folder, "source.paper", "source.pdf", "source.pdf")


def _page(index=0, **fields):
    block = {"id": f"p{index}-b0", "text": "Abstract", "bbox": [0, 1, 25, 45], **fields}
    return {"pageIndex": index, "width": 100, "height": 200, "blocks": [block]}


def _layout(ctx, *pages):
    return validate(Candidate("paper.layout", "source.json", {"pages": list(pages)}, {}, ctx))


def _translation(ctx, blocks):
    return validate(Candidate("paper.translation", "translations", {"blocks": blocks}, {}, ctx))


def _reject(report, code):
    assert not report.passed
    assert any(i.code == code and i.severity == "error" and i.location and i.example for i in report.issues)


def test_sample_paper_layout_matches_three_page_pdf(ctx, paper):
    _pdf(ctx, count=3)
    pages = paper["layout"]["pages"]
    report = _layout(ctx, *pages)
    assert report.passed and not report.issues
    assert report.metrics["pages"] == 3

    pages[-1]["pageIndex"] = 3
    _reject(_layout(ctx, *pages), "page_out_of_range")


def test_migrated_mineru_layout_matches_pdf_pages(ctx):
    _pdf(ctx, count=7)
    raw = (FIXTURES / "synthetic_mineru_references.json").read_text(encoding="utf-8")
    pages = migrate_payload("paper.layout", raw)["pages"]
    assert [page["pageIndex"] for page in pages] == [5, 6]
    report = _layout(ctx, *pages)
    assert report.passed and not report.issues

    pages[-1]["pageIndex"] = 7
    _reject(_layout(ctx, *pages), "page_out_of_range")


def test_layout_compares_zero_based_page_numbers_to_pdf(ctx):
    _pdf(ctx)
    assert not _layout(ctx, _page(0), _page(1)).issues
    for index in (-1, 2):
        _reject(_layout(ctx, _page(index)), "page_out_of_range")
    _reject(_layout(ctx, _page(), _page(id="p0-b1")), "duplicate_page")
    _reject(_layout(ctx, _page(), _page(1, id="p0-b0")), "duplicate_block")


def test_layout_only_rejects_blocks_fully_outside(ctx):
    _pdf(ctx)
    for box in ([-10, 10, 1, 20], [90, 190, 120, 220], [-10, -10, 110, 210]):
        assert _layout(ctx, _page(bbox=box)).passed
    for box in ([-10, 0, -1, 20], [101, 10, 110, 12], [0, -9, 10, -1], [0, 201, 10, 210]):
        _reject(_layout(ctx, _page(bbox=box)), "block_outside_page")


def test_without_pdf_layout_checks_text_and_negative_index(ctx):
    report = _layout(ctx, _page(10))
    assert report.passed and [issue.code for issue in report.issues] == ["source_unavailable"]
    _reject(_layout(ctx, _page(-1)), "page_out_of_range")
    _reject(_layout(ctx), "empty_artifact")
    _reject(_layout(ctx, _page(text="  ")), "empty_artifact")


def test_sample_translation_matches_layout_blocks_and_requires_text(ctx, library, paper):
    layout = paper["layout"]
    ctx.store.put_json(library, "paper.layout", "source.json", layout)
    source = {block["id"]: block["text"] for page in layout["pages"] for block in page["blocks"]}
    translation = paper["translation"]
    blocks = translation["blocks"]
    assert blocks.keys() <= source.keys()
    assert all(block["source_text"] == source[key] for key, block in blocks.items())
    candidate = Candidate("paper.translation", "translations", translation, {}, ctx)
    report = validate(candidate)
    assert report.passed and not report.issues
    assert report.metrics["blocks"] == 10

    blocks["p0-b12"]["translated_text"] = ""
    _reject(validate(candidate), "empty_translation")


def test_translation_checks_completed_text_and_warns_for_retained_blocks(ctx, library):
    ctx.store.put_json(library, "paper.layout", "source.json", {"pages": [_page(), _page(1, type="table")]})
    translated = {"source_hash": "abc", "translated_text": "摘要", "target_language": "zh-CN"}
    assert not _translation(ctx, {"p0-b0": translated, "p1-b0:cell:0:0": translated}).issues
    report = _translation(ctx, {"p9-b2": translated})
    assert report.passed and [issue.code for issue in report.issues] == ["unknown_block"]
    _reject(_translation(ctx, {"p0-b0": {**translated, "translated_text": " "}}), "empty_translation")


def test_translation_without_layout_warns_and_checks_text(ctx):
    report = _translation(ctx, {"p0-b0": {"translated_text": "摘要"}})
    assert report.passed and [issue.code for issue in report.issues] == ["source_unavailable"]
    _reject(_translation(ctx, {"p0-b0": {"translated_text": None}}), "empty_translation")
