"""Behavior tests for the chat Agent original-source tools (pages, images, frames, transcript)."""

import base64
import io
import json
from pathlib import Path

import pytest
from PIL import Image

from app.auth.dependencies import CurrentUser
from app.document_parsing.task_service import task_manager
from app.kernel.operations import OperationCaller, OperationError, execute_operation
from app.paper_reader import storage_service as paper_storage
from app.shared.path_helper import UniversalFileHandler
from tests.pdf_factory import Page, make_pdf

USER = CurrentUser(clerk_user_id="clerk_alice", username="alice", role="user")


SOURCE_OPERATIONS = ("source.page_text", "source.page_images", "source.video_frames", "source.transcript")


SLIDES = {
    "ab1234c5_001": {"detailed_markdown": "Title slide: Markov Models"},
    "ab1234c5_002": {"detailed_markdown": "Agenda: chains and queues"},
    "ab1234c5_003": {"detailed_markdown": "Figure: birth-death state diagram"},
    "ab1234c5_004": {"detailed_markdown": "Queueing networks"},
    "ab1234c5_005": {"detailed_markdown": "Summary of the birth-death process"},
}
FRAMES = {
    "frame_00_00": {"detailed_markdown": "Course title on screen"},
    "frame_01_00": {"detailed_markdown": "Whiteboard with utilisation law"},
    "frame_10_00": {"detailed_markdown": "Final slide with homework"},
}
TRANSCRIPT = {
    "text": "full text",
    "segments": [
        {"start": 0.0, "end": 5.0, "text": "Welcome to the lecture."},
        {"start": 62.0, "end": 70.0, "text": "The utilisation law relates throughput."},
        {"start": 600.0, "end": 610.0, "text": "Homework is due next week."},
    ],
}


def _read(name: str, payload: dict):
    return execute_operation(name, payload, OperationCaller.session(USER))


def _png(width: int, height: int) -> bytes:
    buffer = io.BytesIO()
    Image.new("RGB", (width, height), "white").save(buffer, format="PNG")
    return buffer.getvalue()


def _scope(**extra) -> dict:
    return {"kind": "html_note", "task_id": "lecture-1", "file_name": "lecture.md", **extra}


def _own_lecture(
    monkeypatch,
    username: str,
    *,
    read_paths: list[str] | None = None,
    slides: dict | None = None,
    pdf_pages: dict[str, int] | None = None,
) -> None:
    def owns_folder(task_id: str, clerk_user_id: str) -> bool:
        return task_id == "lecture-1" and clerk_user_id == f"clerk_{username}"

    def read_file(path: str, encoding: str = "utf-8") -> str | None:
        del encoding
        if read_paths is not None:
            read_paths.append(path)
        normalized = path.replace("\\", "/")
        if normalized.endswith("/slides_img/all_pages.json"):
            return json.dumps(SLIDES if slides is None else slides)
        if normalized.endswith("/frames/all_pages.json"):
            return json.dumps(FRAMES)
        if normalized.endswith("/transcription.txt"):
            return json.dumps(TRANSCRIPT)
        return None

    def read_bytes(path: str) -> bytes | None:
        if read_paths is not None:
            read_paths.append(path)
        name = Path(path).name
        if name.startswith("page_") and name.endswith(".png"):
            return _png(3000, 2000)
        if name.startswith("frame_") and name.endswith(".jpg"):
            return _png(1280, 720)
        if pdf_pages and name.removesuffix(".pdf") in pdf_pages:
            return make_pdf(pdf_pages[name.removesuffix(".pdf")])
        return None

    monkeypatch.setattr(task_manager, "tasks_exist_for_folder", owns_folder)
    monkeypatch.setattr(UniversalFileHandler, "read_file", staticmethod(read_file))
    monkeypatch.setattr(UniversalFileHandler, "read_bytes", staticmethod(read_bytes))


def test_page_text_widens_from_current_page_to_neighbors_to_lecture(monkeypatch):
    _own_lecture(monkeypatch, USER.username)
    scope = _scope(current_page=3, current_hash="ab1234c5")

    def pages(source_scope: str, query: str = "") -> list[int]:
        response = _read("source.page_text", {"resource_scope": scope, "scope": source_scope, "query": query})
        return [item.page for item in response.items]

    assert pages("current") == [3]
    assert pages("neighbors") == [2, 3, 4]
    assert pages("lecture", "birth-death")[:2] == [3, 5]
    assert sorted(pages("lecture")) == [1, 2, 3, 4, 5]

    response = _read("source.page_text", {"resource_scope": scope, "scope": "current"})
    assert response.items[0].ref == "ab1234c5_003"
    assert response.items[0].label == "p.3"
    assert "*slides-[ab1234c5_003]" in response.content
    assert "birth-death state diagram" in response.content


def test_page_text_without_reading_position_searches_whole_lecture(monkeypatch):
    _own_lecture(monkeypatch, USER.username)

    response = _read("source.page_text", {"resource_scope": _scope(), "scope": "current", "query": "queueing"})

    assert response.items[0].page == 4
    assert "No current page" in response.content


def test_page_text_explicit_pages_override_scope(monkeypatch):
    _own_lecture(monkeypatch, USER.username)

    response = _read(
        "source.page_text", {"resource_scope": _scope(current_page=1), "scope": "current", "pages": [5, 2, 99]}
    )

    assert [item.page for item in response.items] == [2, 5]


def test_page_image_returns_downscaled_current_page(monkeypatch):
    read_paths: list[str] = []
    _own_lecture(monkeypatch, USER.username, read_paths=read_paths)

    response = _read(
        "source.page_images", {"resource_scope": _scope(current_page=3, current_hash="ab1234c5"), "scope": "current"}
    )

    assert [image.page for image in response.images] == [3]
    image = response.images[0]
    assert image.ref == "ab1234c5_003"
    assert image.mime_type == "image/jpeg"
    decoded = Image.open(io.BytesIO(base64.b64decode(image.data)))
    assert max(decoded.size) <= 1568
    assert any(path.replace("\\", "/").endswith("/slides_img/page_003.png") for path in read_paths)
    assert "*slides-[ab1234c5_003]" in response.content


def test_page_image_neighbors_and_missing_position(monkeypatch):
    _own_lecture(monkeypatch, USER.username)

    neighbors = _read("source.page_images", {"resource_scope": _scope(current_page=1), "scope": "neighbors"})
    assert [image.page for image in neighbors.images] == [1, 2]

    with pytest.raises(OperationError) as missing:
        _read("source.page_images", {"resource_scope": _scope(), "scope": "current"})
    assert (missing.value.code, missing.value.status_code) == ("invalid_input", 400)
    assert "pages" in missing.value.detail

    with pytest.raises(OperationError) as too_many:
        _read("source.page_images", {"resource_scope": _scope(), "pages": [1, 2, 3, 4]})
    assert (too_many.value.code, too_many.value.status_code) == ("invalid_input", 422)


def test_transcript_widens_around_current_time(monkeypatch):
    _own_lecture(monkeypatch, USER.username)

    def texts(source_scope: str, **extra) -> str:
        response = _read(
            "source.transcript", {"resource_scope": _scope(current_time=65), "scope": source_scope, **extra}
        )
        return response.content

    current = texts("current")
    assert "utilisation law" in current
    assert "Homework" not in current
    assert "Homework" in texts("lecture")
    assert "Homework" in texts("current", start="09:50", end="10:20")


def test_frames_return_descriptions_and_optional_images(monkeypatch):
    _own_lecture(monkeypatch, USER.username)

    response = _read(
        "source.video_frames", {"resource_scope": _scope(current_time=60), "scope": "current", "include_images": True}
    )

    assert [item.label for item in response.items] == ["01:00"]
    assert "*frames-[01:00]" in response.content
    assert len(response.images) == 1
    assert response.images[0].mime_type == "image/jpeg"


@pytest.mark.parametrize("name", SOURCE_OPERATIONS)
def test_sources_hide_unowned_task_without_reading(name, monkeypatch):
    read_paths: list[str] = []
    _own_lecture(monkeypatch, "bob", read_paths=read_paths)
    with pytest.raises(OperationError) as missing:
        _read(name, {"resource_scope": _scope(current_page=1)})
    assert (missing.value.code, missing.value.status_code) == ("not_found", 404)
    assert missing.value.detail == "Current document not found"
    assert read_paths == []


@pytest.mark.parametrize("name", SOURCE_OPERATIONS)
def test_sources_require_authentication(client, name):
    response = client.post(f"/api/operations/{name}", json={"resource_scope": _scope(current_page=1)})
    assert response.status_code == 401


@pytest.mark.parametrize("name", (*SOURCE_OPERATIONS, "source.document_context"))
def test_document_operations_require_sources_read(name):
    with pytest.raises(OperationError) as denied:
        execute_operation(name, {"resource_scope": _scope()}, OperationCaller(USER, frozenset()))
    assert (denied.value.code, denied.value.status_code) == ("forbidden", 403)
    assert "sources:read" in denied.value.detail


@pytest.mark.parametrize("name", ["source.transcript", "source.video_frames"])
@pytest.mark.parametrize("start", ["bad-time", "01:02:00"])
def test_sources_reject_invalid_time_range(name, start):
    with pytest.raises(OperationError) as invalid:
        _read(name, {"resource_scope": _scope(), "start": start, "end": "10:20"})
    assert invalid.value.code == "invalid_input"


@pytest.mark.parametrize(
    ("name", "extra"),
    [
        ("source.video_frames", {"max_chars": 1000}),
        ("source.transcript", {"include_images": True}),
        ("source.page_text", {"username": "bob"}),
        ("source.page_images", {"query": "test"}),
        ("source.document_context", {"unexpected": True}),
    ],
)
def test_document_operations_reject_unknown_fields(name, extra):
    with pytest.raises(OperationError) as invalid:
        _read(name, {"resource_scope": _scope(), **extra})
    assert (invalid.value.code, invalid.value.status_code) == ("invalid_input", 422)
    assert invalid.value.details[0]["type"] == "extra_forbidden"


def test_sources_reject_unsafe_identifiers():
    for bad_scope in (
        _scope(task_id="../other-user/task"),
        _scope(current_hash="../../etc"),
        _scope(current_page=0),
        _scope(username="bob"),
    ):
        with pytest.raises(OperationError) as invalid:
            _read("source.page_text", {"resource_scope": bad_scope})
        assert (invalid.value.code, invalid.value.status_code) == ("invalid_input", 422)


def test_paper_reader_pages_come_from_mineru_and_rendered_pdf(monkeypatch):
    pdf_bytes = make_pdf([Page(text=f"Paper page {index + 1}", size=(612, 792)) for index in range(3)])
    pdf_reads: list[tuple[str, str, str]] = []

    monkeypatch.setattr(
        paper_storage,
        "is_paper_reader_document",
        lambda candidate, document_id: candidate == USER.username and document_id == "paper-1",
    )
    monkeypatch.setattr(
        paper_storage,
        "get_document_mineru_layout",
        lambda *_args: {
            "pages": [
                {"pageIndex": index, "blocks": [{"id": f"b{index}", "text": f"Block on page {index + 1}"}]}
                for index in range(3)
            ]
        },
    )
    monkeypatch.setattr(
        paper_storage,
        "get_document_pdf_manifest",
        lambda *_args: {"1a23b4567c8901de": {"original_name": "paper.pdf", "hash_name": "paper.pdf"}},
    )
    monkeypatch.setattr(
        paper_storage,
        "read_document_file_bytes",
        lambda candidate, document_id, file_path: pdf_reads.append((candidate, document_id, file_path)) or pdf_bytes,
    )
    scope = {"kind": "paper_reader", "task_id": "paper-1", "file_name": "note.md", "current_page": 2}

    text = _read("source.page_text", {"resource_scope": scope, "scope": "neighbors"})
    assert [item.ref for item in text.items] == [
        "1a23b4567c8901de_001",
        "1a23b4567c8901de_002",
        "1a23b4567c8901de_003",
    ]

    image = _read("source.page_images", {"resource_scope": scope})
    assert [item.page for item in image.images] == [2]
    assert pdf_reads == [(USER.username, "paper-1", "paper.pdf")]


def test_page_numbers_follow_slide_keys_when_a_slide_is_missing(monkeypatch):
    read_paths: list[str] = []
    slides = {key: value for key, value in SLIDES.items() if key != "ab1234c5_002"}
    _own_lecture(monkeypatch, USER.username, read_paths=read_paths, slides=slides)
    scope = _scope(current_page=4, current_hash="ab1234c5")

    image = _read("source.page_images", {"resource_scope": scope})
    neighbors = _read("source.page_text", {"resource_scope": scope, "scope": "neighbors"})

    assert [item.ref for item in image.images] == ["ab1234c5_004"]
    assert any(path.replace("\\", "/").endswith("/slides_img/page_004.png") for path in read_paths)
    assert [item.page for item in neighbors.items] == [3, 4, 5]


def test_multi_deck_pages_resolve_within_the_deck_being_read(monkeypatch):
    read_paths: list[str] = []
    slides = {
        "aaaaaaaa_001": {"detailed_markdown": "Deck A page 1"},
        "aaaaaaaa_002": {"detailed_markdown": "Deck A page 2"},
        "bbbbbbbb_001": {"detailed_markdown": "Deck B page 1"},
        "bbbbbbbb_002": {"detailed_markdown": "Deck B page 2"},
    }
    _own_lecture(
        monkeypatch, USER.username, read_paths=read_paths, slides=slides, pdf_pages={"aaaaaaaa": 3, "bbbbbbbb": 2}
    )
    scope = _scope(current_page=1, current_hash="bbbbbbbb")

    text = _read("source.page_text", {"resource_scope": scope, "pages": [2]})
    image = _read("source.page_images", {"resource_scope": scope})

    assert [item.ref for item in text.items] == ["bbbbbbbb_002"]
    assert [item.ref for item in image.images] == ["bbbbbbbb_001"]
    # Deck A has 3 PDF pages (its third slide failed), so deck B page 1 is global slide 4.
    assert any(path.replace("\\", "/").endswith("/slides_img/page_004.png") for path in read_paths)


def test_paper_without_layout_uses_pdf_page_count(monkeypatch):
    monkeypatch.setattr(paper_storage, "is_paper_reader_document", lambda *_args: True)
    monkeypatch.setattr(paper_storage, "get_document_mineru_layout", lambda *_args: {"pages": []})
    monkeypatch.setattr(
        paper_storage, "get_document_pdf_manifest", lambda *_args: {"1a23b4567c8901de": {"hash_name": "paper.pdf"}}
    )
    monkeypatch.setattr(paper_storage, "read_document_file_bytes", lambda *_args: make_pdf(2))
    scope = {"kind": "paper_reader", "task_id": "paper-1", "file_name": "note.md", "current_page": 2}

    response = _read("source.page_images", {"resource_scope": scope})

    assert [item.ref for item in response.images] == ["1a23b4567c8901de_002"]
