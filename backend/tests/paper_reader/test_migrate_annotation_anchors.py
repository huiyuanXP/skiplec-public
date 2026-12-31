"""One-time migration of saved highlights to positions in the parsed paper, on real storage."""

from __future__ import annotations

import json
from io import BytesIO
from pathlib import Path
from unittest.mock import patch

import pytest

from app.paper_reader import annotation_locator
from app.paper_reader import migrate_annotation_anchors as migration
from app.paper_reader.lens_service import get_lens_workspace_path
from app.paper_reader.storage_service import build_document_item
from app.paper_reader.translation_service import get_translation_store_path
from app.shared.path_helper import StorageReadError, UniversalFileHandler
from tests.paper_reader.conftest import upload_paper

CONTRACT = json.loads((Path(__file__).parent / "fixtures" / "annotation_source_text.json").read_text(encoding="utf-8"))

INTRO = "Attention is all you need. We propose attention, an attention model."
ENERGY = "The energy (E = m c ^ { 2 }) is 𝛼-invariant, x _ { 1 } , . . . , x _ { n } hold."
CAPTION = "Figure 1: The model."
TABLE_CAPTION = "Table 1: Yield per round."
TABLE = "<table><tr><th>Stage &amp; step</th><th>Net <eq>x ^ { 2 }</eq></th></tr><tr><td>Glycolysis</td><td>2</td></tr></table>"
UNNAMED = "A block between two others."
CLOSING = "Closing words, attention included."
TRANSLATIONS = {"p0-b1": " 注意力就是你所需要的一切。 ", "p0-b4:cell:1:0": "糖酵解", "p0-b6": "结束语。"}


def mineru_block(index: int, block_type: str, **fields) -> dict:
    return {"index": index, "type": block_type, "bbox": [72, 96 + 40 * index, 320, 128 + 40 * index], **fields}


PAPER = {
    "pdf_info": [
        {
            "page_idx": 0,
            "page_size": [612, 792],
            "para_blocks": [
                mineru_block(1, "text", content=INTRO),
                mineru_block(2, "text", content=ENERGY),
                mineru_block(3, "image", blocks=[{"type": "image_caption", "content": CAPTION}]),
                mineru_block(4, "table", html=TABLE, blocks=[{"type": "table_caption", "content": TABLE_CAPTION}]),
                mineru_block(5, "text", content=UNNAMED),
                mineru_block(6, "text", content=CLOSING),
            ],
        }
    ]
}
SOURCES = {
    "p0-b1": INTRO,
    "p0-b2": ENERGY,
    "p0-b3": "\ufffc" + CAPTION,
    "p0-b4": TABLE_CAPTION + "Stage&stepNetx^{2}Glycolysis2",
    "p0-b5": UNNAMED,
    "p0-b6": CLOSING,
}

MARKUP_PAPER = {
    "pdf_info": [
        {
            "page_idx": 0,
            "page_size": [612, 792],
            "para_blocks": [
                mineru_block(1, "text", content="Aidan N. Gomez<sup>∗</sup> <sup>†</sup> University"),
                mineru_block(2, "text", content="Water is H<sub>2</sub>O and n<sup>2</sup> in memory."),
                mineru_block(3, "text", content="Stage &amp; step &lt; end"),
                mineru_block(4, "text", content="a < b and c > d"),
                mineru_block(5, "text", content="Repeated sentence."),
                mineru_block(6, "text", content="Repeated sentence."),
                mineru_block(7, "text", content="Unique paragraph."),
                mineru_block(8, "image"),
                mineru_block(9, "image"),
                mineru_block(10, "table", html="<table><tr><td>Cell</td></tr></table>"),
                mineru_block(11, "table", html="<table><tr><td>Cell</td></tr></table>"),
            ],
        }
    ]
}


def katex(tex: str) -> str:
    return (
        '<span class="katex"><span class="katex-mathml"><math><semantics><mrow><mi>garbled</mi></mrow>'
        f'<annotation encoding="application/x-tex">{tex}</annotation></semantics></math></span>'
        '<span class="katex-html" aria-hidden="true"><span class="mord">garbled</span></span></span>'
    )


def translated(text: str) -> str:
    return (
        '<span data-mineru-injected="" class="notranslate immersive-translate-target-wrapper"><br>'
        f"<span>{text}</span><button>Retranslate</button></span>"
    )


def saved(html: str, *block_ids: str, text: str = "", start: tuple[list[int], int] = ([0, 1, 0], 0), **fields) -> dict:
    """An entry as stored before the migration."""
    return {
        "id": "selection-1",
        "anchor": {"start": {"path": start[0], "offset": start[1]}, "end": {"path": [0, 3, 0], "offset": 5}},
        "blockIds": list(block_ids),
        "selectedText": text or "quote",
        "selectedHtml": html,
        "noteText": "my note",
        "color": "green",
        "createdAt": 1_700_000_000_000,
        **fields,
    }


def paper_text() -> migration.PaperText:
    return migration.PaperText(dict(SOURCES), {key: text.strip() for key, text in TRANSLATIONS.items()})


def quoted(anchor: dict | None) -> str | None:
    """The text an anchor covers, with ` | ` between blocks."""
    if anchor is None:
        return None
    start, end = anchor["start"], anchor["end"]
    paper = paper_text()

    def units(point: dict) -> bytes:
        entries = paper.blocks if point["part"] == "source" else paper.translations
        return entries[point["blockId"]].encode("utf-16-le")

    head, tail = units(start)[2 * start["offset"] :], units(end)[: 2 * end["offset"]]
    assert head.decode("utf-16-le")[:24] == start["text"]
    assert tail.decode("utf-16-le")[-24:] == end["text"]
    if (start["blockId"], start["part"]) == (end["blockId"], end["part"]):
        return units(start)[2 * start["offset"] : 2 * end["offset"]].decode("utf-16-le")
    return f"{head.decode('utf-16-le')} | {tail.decode('utf-16-le')}"


@pytest.mark.parametrize("case", CONTRACT["blocks"], ids=lambda case: case["name"])
def test_source_text_follows_the_shared_contract(case):
    assert migration.block_source_text(case["block"]) == case["source"]


@pytest.mark.parametrize("case", CONTRACT["points"], ids=lambda case: case["name"])
def test_point_text_follows_the_shared_contract(case):
    assert migration.point_text(case["source"], case["offset"], case["side"]) == case["text"]


@pytest.mark.parametrize(
    ("entry", "expected"),
    [
        pytest.param(saved("all <strong>you</strong> need.", "p0-b1"), "all you need.", id="paragraph"),
        pytest.param(saved("", "p0-b1", text="all you need."), "all you need.", id="text without html"),
        pytest.param(
            saved("<p>attention model.</p>\n<p>The energy</p>", "p0-b1", "p0-b2"),
            "attention model. | The energy",
            id="across blocks",
        ),
        pytest.param(
            saved("<p>others.</p><p>Closing</p>", "p0-b4", "p0-b6"), "others. | Closing", id="through a block not named"
        ),
        pytest.param(
            saved(f"energy ({katex('E=mc^{2}')}) is 𝛼-inv", "p0-b2"), "energy (E = m c ^ { 2 }) is 𝛼-inv", id="formula"
        ),
        pytest.param(saved("-invariant", "p0-b2"), "-invariant", id="after a character outside the BMP"),
        pytest.param(
            saved(f"{katex('x_{1},\\ldots,x_{n}')} hold", "p0-b2"),
            "x _ { 1 } , . . . , x _ { n } hold",
            id="dots rewritten in a formula",
        ),
        pytest.param(
            saved(f"<table><tr><th>step</th><th>Net {katex('x^{2}')}</th></tr></table>", "p0-b4"),
            "stepNetx^{2}",
            id="table",
        ),
        pytest.param(saved("Yield per", "p0-b4"), "Yield per", id="table caption"),
        pytest.param(
            saved("<p>per round.</p><table><tr><th>Stage &amp; step</th></tr></table>", "p0-b4"),
            "per round.Stage&step",
            id="table caption into the cells",
        ),
        pytest.param(saved('<figure><img src="a.jpg" alt="b"></figure>', "p0-b3"), "\ufffc", id="figure alone"),
        pytest.param(
            saved("<span data-image-replacement>Image failed <img></span><p>Figure 1:</p>", "p0-b3"),
            "\ufffcFigure 1:",
            id="figure with caption",
        ),
        pytest.param(saved("你所需要的", "p0-b1"), "你所需要的", id="inside a translation"),
        pytest.param(saved(translated("糖酵解"), "p0-b4"), "糖酵解", id="table cell translation"),
        pytest.param(
            saved(f"<p>attention model.{translated('注意力就是')}</p>", "p0-b1"),
            "attention model. | 注意力就是",
            id="source into its translation",
        ),
        pytest.param(
            saved(f"<p>{translated('一切。')}</p><p>The energy</p>", "p0-b1", "p0-b2"),
            "一切。 | The energy",
            id="translation into the next block",
        ),
        pytest.param(
            saved(f"<p>attention model.{translated('注意力')}</p><p>The energy</p>", "p0-b1", "p0-b2"),
            "attention model. | The energy",
            id="source around a translation",
        ),
        pytest.param(
            saved(
                "<p>attention model."
                '<span data-mineru-injected="" data-mineru-note="">Recompose</span>'
                '<span data-mineru-transient="">Translating</span></p><p>The energy</p>',
                "p0-b1",
                "p0-b2",
            ),
            "attention model. | The energy",
            id="reader interface left out",
        ),
        pytest.param(
            saved("attention", "p0-b1", start=([0, 0], 38)), "attention", id="repeated word near the saved offset"
        ),
        pytest.param(saved("attention", "p0-b1"), None, id="repeated word without a usable offset"),
        pytest.param(saved("never written", "p0-b1"), None, id="no match"),
        pytest.param(saved("all you need", "p9-b9"), None, id="unknown block"),
        pytest.param(saved("…", "p0-b1"), None, id="nothing to compare"),
    ],
)
def test_quotes_are_located_in_the_paper(entry, expected):
    assert quoted(migration.locate(entry, paper_text())) == expected


def test_the_occurrence_nearest_to_the_saved_offset_wins():
    for word_at in (INTRO.index("attention,"), INTRO.index("attention model")):
        entry = saved("attention", "p0-b1", start=([0, 0], word_at))
        assert migration.locate(entry, paper_text())["start"]["offset"] == word_at


def upload(client, name: str = "Migrated Paper", payload: dict | None = None) -> str:
    stem = name.lower().replace(" ", "-")
    response = client.post(
        "/api/paper_reader/upload",
        data={"display_name": name},
        files={
            "pdf_file": (f"{stem}.pdf", BytesIO(b"%PDF-1.4 " + name.encode()), "application/pdf"),
            "json_file": (
                f"{stem}.json",
                BytesIO(json.dumps(PAPER if payload is None else payload).encode()),
                "application/json",
            ),
        },
    )
    assert response.status_code == 200, response.text
    return response.json()["task_id"]


def store(username: str, task_id: str, *annotations: dict) -> dict:
    document = {
        "version": 4,
        "updated_at": "2026-01-01T00:00:00Z",
        "workspace": {
            "notes": {"p0-b1": "block note"},
            "annotations": list(annotations),
            "board": [
                {
                    "id": "b",
                    "blockId": "p0-b1",
                    "kind": "text",
                    "title": "T",
                    "text": "",
                    "pageIndex": 0,
                    "createdAt": 1,
                }
            ],
            "handoff": {"tags": ["os"], "remarks": "remark"},
        },
    }
    write(get_lens_workspace_path(username, task_id), document)
    return document


def write(path: str, document: dict) -> None:
    assert UniversalFileHandler.write_file(path, json.dumps(document, ensure_ascii=False), require_s3_sync=True)


def stored_bytes(username: str, task_id: str) -> bytes | None:
    return UniversalFileHandler.read_bytes(get_lens_workspace_path(username, task_id), strict=True)


def run(learner, *arguments: str) -> int:
    return migration.main(["--username", learner.username, *arguments])


@pytest.fixture
def paper(learner):
    client = learner.client()
    task_id = upload(client)
    write(
        get_translation_store_path(learner.username, task_id),
        {
            "version": 1,
            "file_name": "note.md",
            "target_language": "zh-CN",
            "blocks": {key: {"translated_text": text} for key, text in TRANSLATIONS.items()},
        },
    )
    return client, task_id


def test_a_stored_workspace_is_migrated_and_everything_else_is_kept(paper, learner, capsys):
    client, task_id = paper
    entries = [
        saved("all you need.", "p0-b1", id="a"),
        saved("你所需要的", "p0-b1", id="b", color=None),
        saved("糖酵解", "p0-b4", id="c"),
        saved("never written", "p0-b1", id="d", text="never written"),
        saved("Table 1: Yield", "p0-b4", id="e"),
    ]
    before = store(learner.username, task_id, *entries)

    assert run(learner, "--apply") == 0

    assert f"{learner.username}/{task_id}: migrated=4 lost=1 skipped=0" in capsys.readouterr().out
    after = json.loads(stored_bytes(learner.username, task_id))
    assert after["version"] == 5 and after["updated_at"] > before["updated_at"]
    anchors = [entry["anchor"] for entry in after["workspace"]["annotations"]]
    assert [quoted(anchor) for anchor in anchors] == ["all you need.", "你所需要的", "糖酵解", None, "Table 1: Yield"]
    assert anchors[0]["start"] == {
        "blockId": "p0-b1",
        "part": "source",
        "offset": 13,
        "text": "all you need. We propose",
    }
    for entry, original in zip(after["workspace"]["annotations"], entries, strict=True):
        assert {**entry, "anchor": original["anchor"]} == original
    assert {**after["workspace"], "annotations": entries} == before["workspace"]
    loaded = client.get(f"/api/paper_reader/task/{task_id}/lens-workspace")
    assert loaded.status_code == 200 and loaded.json()["version"] == 5


def test_a_rehearsal_counts_and_writes_nothing(paper, learner, capsys):
    _, task_id = paper
    store(learner.username, task_id, saved("all you need.", "p0-b1"), saved("never written", "p0-b1"))
    before = stored_bytes(learner.username, task_id)

    with (
        patch.object(UniversalFileHandler, "write_file") as write_file,
        patch("app.paper_reader.storage_service.ensure_task_artifacts") as register,
    ):
        assert run(learner) == 0

    write_file.assert_not_called()
    register.assert_not_called()
    assert stored_bytes(learner.username, task_id) == before
    assert "migrated=1 lost=1 skipped=0" in capsys.readouterr().out


def test_a_second_run_changes_nothing(paper, learner, capsys):
    _, task_id = paper
    store(learner.username, task_id, saved("all you need.", "p0-b1"), saved("never written", "p0-b1"))
    assert run(learner, "--apply") == 0
    first = stored_bytes(learner.username, task_id)
    capsys.readouterr()

    assert run(learner, "--apply") == 0

    assert stored_bytes(learner.username, task_id) == first
    assert "migrated=0 lost=0 skipped=2" in capsys.readouterr().out


def test_entries_already_in_the_new_format_stay_as_they_are(paper, learner, capsys):
    _, task_id = paper
    point = {"blockId": "p0-b1", "part": "source", "offset": 1, "text": "kept"}
    current = saved("x", "p0-b1", id="current", anchor={"start": point, "end": point})
    lost = saved("all you need.", "p0-b1", id="lost", anchor=None)
    store(learner.username, task_id, current, lost, saved("all you need.", "p0-b1"))

    assert run(learner, "--apply") == 0

    assert "migrated=1 lost=0 skipped=2" in capsys.readouterr().out
    assert json.loads(stored_bytes(learner.username, task_id))["workspace"]["annotations"][:2] == [current, lost]


def test_a_paper_without_its_layout_keeps_quotes_and_notes(paper, learner):
    _, task_id = paper
    entry = saved("all you need.", "p0-b1")
    store(learner.username, task_id, entry)

    with patch("app.paper_reader.storage_service.read_document_json", side_effect=FileNotFoundError):
        assert run(learner, "--apply") == 0

    assert json.loads(stored_bytes(learner.username, task_id))["workspace"]["annotations"] == [
        {**entry, "anchor": None}
    ]


def test_a_failed_layout_or_translation_read_fails_the_paper_and_keeps_the_file(paper, learner, capsys):
    _, task_id = paper
    store(learner.username, task_id, saved("all you need.", "p0-b1"))
    before = stored_bytes(learner.username, task_id)

    with patch("app.paper_reader.storage_service.read_document_json", side_effect=StorageReadError("storage is down")):
        assert run(learner, "--apply") == 1

    output = capsys.readouterr()
    assert f"{learner.username}/{task_id}: failed" in output.err and "failed=1" in output.out
    assert stored_bytes(learner.username, task_id) == before


@pytest.fixture
def markup_paper(learner):
    task_id = upload(learner.client(), "Markup Paper", MARKUP_PAPER)
    return task_id, annotation_locator.load_paper_text(learner.username, build_document_item(learner.username, task_id))


def test_quotes_match_rendered_text_inside_inline_html_tags(markup_paper):
    _, paper = markup_paper
    gomez = paper.blocks["p0-b1"]

    whole = annotation_locator.locate(
        saved("<p>Aidan N. Gomez<sup>∗</sup> <sup>†</sup> University</p>", "p0-b1"), paper
    )
    assert whole["start"]["offset"] == 0 and whole["end"]["offset"] == len(gomez)
    assert whole["start"]["text"] == migration.point_text(gomez, 0, "start")

    across_sup = annotation_locator.locate(saved("<p>Gomez<sup>∗</sup></p>", "p0-b1"), paper)
    assert across_sup["start"]["offset"] == gomez.index("Gomez")
    assert across_sup["end"]["offset"] == gomez.index("∗") + 1
    assert gomez[across_sup["start"]["offset"] : across_sup["end"]["offset"]] == "Gomez<sup>∗"


def test_html_entities_are_compared_as_decoded_characters_and_points_stay_in_the_source(markup_paper):
    _, paper = markup_paper
    source = paper.blocks["p0-b3"]

    whole = annotation_locator.locate(saved("<p>Stage &amp; step &lt; end</p>", "p0-b3"), paper)
    assert whole["start"]["offset"] == 0 and whole["end"]["offset"] == len(source)

    from_entity = annotation_locator.locate(saved("<p>&amp; step</p>", "p0-b3"), paper)
    assert from_entity["start"]["offset"] == source.index("&amp;")
    assert source[from_entity["start"]["offset"] : from_entity["end"]["offset"]] == "&amp; step"


def test_repeated_paragraphs_are_ambiguous_while_unique_and_identified_blocks_locate(markup_paper):
    _, paper = markup_paper

    repeated = annotation_locator.locate(saved("<p>Repeated sentence.</p>", "p0-b5"), paper)
    assert repeated is None

    unique_source = paper.blocks["p0-b7"]
    unique = annotation_locator.locate(saved("<p>Unique paragraph.</p>", "p0-b7"), paper)
    assert unique["start"]["offset"] == 0 and unique["end"]["offset"] == len(unique_source)

    for block_id in ("p0-b8", "p0-b9"):
        image = annotation_locator.locate(saved('<figure><img src="x.png"></figure>', block_id), paper)
        assert image["start"]["blockId"] == image["end"]["blockId"] == block_id
        assert (image["start"]["offset"], image["end"]["offset"]) == (0, 1)

    for block_id in ("p0-b10", "p0-b11"):
        table = annotation_locator.locate(saved("<p>Cell</p>", block_id), paper)
        assert table["start"]["blockId"] == table["end"]["blockId"] == block_id


def test_username_limits_the_run_and_omitting_it_covers_everyone(paper, learner, other_learner):
    _, task_id = paper
    foreign_id = upload(other_learner.client(), "Foreign Paper")
    store(learner.username, task_id, saved("all you need.", "p0-b1"))
    store(other_learner.username, foreign_id, saved("all you need.", "p0-b1"))
    foreign = stored_bytes(other_learner.username, foreign_id)

    assert run(learner, "--apply") == 0
    assert stored_bytes(other_learner.username, foreign_id) == foreign

    assert migration.main(["--apply"]) == 0
    assert json.loads(stored_bytes(other_learner.username, foreign_id))["version"] == 5
    assert json.loads(stored_bytes(learner.username, task_id))["version"] == 5


def test_an_unknown_user_is_refused(learner):
    with pytest.raises(SystemExit) as refusal:
        run(learner, "--username", "nobody-by-this-name")
    assert refusal.value.code != 0


def test_a_failed_write_is_reported_and_the_file_stays(paper, learner, capsys):
    _, task_id = paper
    store(learner.username, task_id, saved("all you need.", "p0-b1"))
    before = stored_bytes(learner.username, task_id)

    with patch.object(UniversalFileHandler, "write_file", return_value=False):
        assert run(learner, "--apply") == 1

    output = capsys.readouterr()
    assert f"{learner.username}/{task_id}: failed" in output.err and "failed=1" in output.out
    assert stored_bytes(learner.username, task_id) == before


def test_one_damaged_paper_does_not_hold_back_the_others(paper, learner):
    client, task_id = paper
    damaged = upload_paper(client, "Damaged Paper")
    assert UniversalFileHandler.write_file(
        get_lens_workspace_path(learner.username, damaged), "{not json", require_s3_sync=True
    )
    store(learner.username, task_id, saved("all you need.", "p0-b1"))

    assert run(learner, "--apply") == 1

    assert json.loads(stored_bytes(learner.username, task_id))["version"] == 5
    assert stored_bytes(learner.username, damaged) == b"{not json"


def test_only_typesetting_tags_leave_the_comparable_text():
    units = annotation_locator._decode_source("a List<T> and <div> hold x<sup>2</sup><br/>")

    assert "".join(unit.char for unit in units) == "a List<T> and <div> hold x2"
