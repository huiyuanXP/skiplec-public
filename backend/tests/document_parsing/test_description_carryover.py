"""Paid slide descriptions follow the same page across renderer changes."""

import base64
import hashlib
import json
import time
from pathlib import Path
from types import SimpleNamespace

import pytest
from fastapi import HTTPException
from PIL import Image

from app.auth.account_export import _skipped_logical
from app.auth.dependencies import CurrentUser
from app.document_parsing import description_carryover, slides_processor
from app.document_parsing.helpers import slide_splitter
from app.document_parsing.sidenote_handler import dedup_slides
from app.document_parsing.task_specs import SlidesSpec
from app.kernel.artifact_legacy import record_slide_pages, register_source_artifacts
from app.kernel.artifacts import get_artifact_store, workspace_for_task_folder
from app.note_generation.stepwise import pipeline
from app.note_generation.stepwise.plan import SlideInputs
from app.notes.operation_routes import _copyable
from app.notes.source_materials import delete_material, enumerate_materials, replace_material, restore_material
from app.notes.source_materials_state import MaterialEntry, write_state
from app.shared.path_helper import StorageReadError, StorageWriteError, UniversalFileHandler, build_s3_key
from app.shared.pdf import RENDERER, PdfError
from app.shared.s3_service import S3Service
from app.shared.stage_inputs import file_sha256, input_sha256, mark_stage_current
from tests.conftest import create_user
from tests.pdf_factory import Page, make_pdf


class Vision:
    provider_id = "builtin"

    def __init__(self):
        self.calls = []
        self.images: dict[bytes, str] = {}

    def remember(self, image_folder: Path) -> None:
        if image_folder.exists():
            for path in image_folder.glob("page_*.png"):
                self.images[path.read_bytes()] = path.stem

    def generate_response(self, *, messages, model, **_kwargs):
        page = "?"
        for message in messages:
            content = message.get("content")
            if not isinstance(content, list):
                continue
            for part in content:
                if part.get("type") == "image_url":
                    data = base64.b64decode(part["image_url"]["url"].split(",", 1)[1])
                    page = self.images.get(data, "?")
        self.calls.append(page)
        return {"choices": [{"message": {"content": f"paid {page}"}}], "usage": {"total_tokens": 5}}


_ACTIVE_VISION: Vision | None = None


@pytest.fixture
def note(data_tmp_path):
    folder = data_tmp_path / "lecture"
    (folder / "slides_img").mkdir(parents=True)
    yield folder
    get_artifact_store().delete_workspaces(
        [workspace_for_task_folder(str(p)) for p in (folder, folder / ".stepwise/run")]
    )


@pytest.fixture
def vision(monkeypatch):
    from app.core.config import settings
    from app.llm.gpt_handler import gpt_handler

    global _ACTIVE_VISION
    model = Vision()
    _ACTIVE_VISION = model
    monkeypatch.setattr(settings, "PICTURE_AGENT_MAX_CONCURRENCY", 1)
    monkeypatch.setattr(gpt_handler, "get_endpoint_config", lambda *_args, **_kwargs: SimpleNamespace(endpoint_id="builtin"))
    monkeypatch.setattr("app.llm.gpt_handler.get_chat_service", lambda *_args, **_kwargs: model)
    return model


def _describe(folder, checkpoint_dir=None, **kwargs):
    from app.document_parsing.image_descriptions import Selection, image_options
    from app.document_parsing.slides_recipe import SlidesInputs, run_slides

    folder_path = Path(folder)
    image_folder = folder_path / "slides_img"
    assert _ACTIVE_VISION is not None
    _ACTIVE_VISION.remember(image_folder)
    selected = kwargs.pop("selected_files", None)
    names = selected if selected is not None else sorted(path.name for path in image_folder.glob("page_*.png"))
    selection = Selection(
        str(image_folder),
        slide_splitter,
        names,
        [],
        page_key=kwargs.pop("page_key_transform", None),
        describe_keys=kwargs.pop("describe_keys", None),
    )
    assert not kwargs, kwargs
    options = image_options(clerk_user_id="owner", task_id="t", model="vision", provider="")
    result = run_slides(
        SlidesInputs(str(folder_path), [], [], SlidesSpec()),
        options,
        given={"select": selection},
    )
    assert not result.failed_images
    return json.loads((image_folder / "all_pages.json").read_text(encoding="utf-8"))


def _pdf(*texts):
    return make_pdf([Page(text=text, size=(180, 100)) for text in texts])


def _deck(note, name, *texts, presigned=False):
    path = note / name
    data = _pdf(*texts)
    assert UniversalFileHandler.write_bytes(str(path), data, require_s3_sync=True)
    register_source_artifacts(
        str(note),
        [
            {
                "kind": "source.slides",
                "key": name,
                "sha256": None if presigned else hashlib.sha256(data).hexdigest(),
                "size": len(data),
            }
        ],
    )
    return path


def _legacy_images(images, decks):
    images.mkdir(parents=True, exist_ok=True)
    number = 0
    for path in decks:
        with description_carryover.open_pdf(str(path)) as pdf:
            for index in range(pdf.page_count):
                number += 1
                color = tuple(hashlib.sha256(pdf.text(index).encode()).digest()[:3])
                Image.new("RGB", (10, 10), color).save(images / f"page_{number:03d}.png")
    return number


def _publish(note, vision, decks):
    images = note / "slides_img"
    hashes = [file_sha256(str(path)) for path in decks]
    mark_stage_current(
        str(images / "pages.input.json"), input_sha256(pdfs=hashes, dpi=slides_processor.SLIDES_RENDER_DPI)
    )
    count = _legacy_images(images, decks)
    record_slide_pages(str(note))
    _describe(note)
    assert len(vision.calls) == count
    vision.calls.clear()


def _regenerate(note, decks, *, dedup=False):
    staging = note / ".stepwise/run"
    paths = [str(path) for path in decks]
    names = [path.name for path in decks]
    slides = SlideInputs(paths, names, names, "vision", SlidesSpec(), True)
    job = pipeline._slides_source(SimpleNamespace(task_folder=str(note), slides=slides), provider="", username="owner")
    job.prepare(str(staging))
    slides_processor.render_slide_pages(str(staging), paths)
    selected = dedup_slides(str(staging / "slides_img"), 5)[0] if dedup else None
    _describe(staging, str(note / ".regenerate/slides_img"), selected_files=selected)
    job.commit(str(note), str(staging), lambda: False, "run")


def test_append_only_describes_new_pages(note, vision):
    first = _deck(note, "first.pdf", "one", "two")
    _publish(note, vision, [first])
    second = _deck(note, "second.pdf", "three", "four")

    _regenerate(note, [first, second])

    assert sorted(vision.calls) == ["page_003", "page_004"]


def _replace(note, path, name, data):
    username = note.parent.parent.name
    user = CurrentUser(clerk_user_id=username, username=username, role="user")
    assert UniversalFileHandler.write_file(str(note / "note.md"), "# Slides", require_s3_sync=True)
    materials = enumerate_materials(username, note.name)
    material = next(item for item in materials if item.relative_path == path.name)
    key = build_s3_key(username, note.name, f".staging/materials/{material.id}/{'b' * 32}/{name}")
    service = S3Service()
    service.s3_client.put_object(Bucket=service.bucket_name, Key=key, Body=data)
    result = replace_material(user, note.name, material.id, uploaded_s3_key=key, uploaded_filename=name)
    assert result["success"]
    target = note / name
    assert UniversalFileHandler.ensure_file(str(target))
    return target


def test_replace_only_describes_changed_page_and_cleans_copy(note, vision):
    name = "renamed.pdf"
    first = _deck(note, "z.pdf", "one", "two")
    second = _deck(note, "a.pdf", "three", "four")
    _publish(note, vision, [first, second])
    original = first.read_bytes()
    copy = note / "slides_img/previous_decks" / f"{hashlib.sha256(original).hexdigest()}.pdf"
    target = _replace(note, first, name, _pdf("one", "changed"))
    for filename in (copy.name, "manifest.json"):
        relative = f"slides_img/previous_decks/{filename}"
        assert not _copyable(relative)
        assert _skipped_logical(f"tasks/{note.name}/{relative}")
    assert UniversalFileHandler.read_bytes(str(copy), strict=True) == original

    _regenerate(note, [target, second])

    assert vision.calls == ["page_002"]
    assert not UniversalFileHandler.exists(str(copy))
    assert name in (note / "pdf_manifest.json").read_text()
    assert copy.name not in (note / "pdf_manifest.json").read_text()


def test_in_place_render_uses_head_for_missing_image_and_keeps_other_fields(note, vision):
    first = _deck(note, "first.pdf", "one", "two")
    _publish(note, vision, [first])
    images = note / "slides_img"
    checkpoint = images / "page_001.json"
    before = json.loads(checkpoint.read_text())
    assert UniversalFileHandler.remove(str(images / "page_001.png"), strict=True)
    second = _deck(note, "extra.pdf", "three")

    slides_processor.render_slide_pages(str(note), [str(first), str(second)])
    _describe(note)

    assert vision.calls == ["page_003"]
    after = json.loads(checkpoint.read_text())
    assert after.pop("input_sha256") != before.pop("input_sha256")
    assert after == before
    assert json.loads((images / "pages.input.json").read_text())["renderer"] == RENDERER


def test_unavailable_pdf_uses_only_verified_offsets(note, vision):
    first = _deck(note, "z.pdf", "one")
    second = _deck(note, "a.pdf", "two")
    _publish(note, vision, [first, second])
    _deck(note, "z.pdf", "changed")

    _regenerate(note, [first, second])

    assert vision.calls == ["page_001"]


@pytest.mark.parametrize("change", ["twice", "delete", "restore"])
def test_upload_order_survives_material_changes(note, vision, change):
    decks = [_deck(note, f"{n}.pdf", f"deck {n}", f"end {n}", presigned=True) for n in range(3, 0, -1)]
    assert write_state(
        str(note),
        [
            MaterialEntry(
                "slides", path.name, path.name, (build_s3_key(note.parent.parent.name, note.name, path.name),)
            )
            for path in decks
        ],
    )
    _publish(note, vision, decks)
    first = decks[0]
    if change == "twice":
        _replace(note, first, first.name, _pdf("deck 3", "changed"))
        _replace(note, first, first.name, _pdf("deck 3", "changed again"))
    else:
        username = note.parent.parent.name
        user = CurrentUser(clerk_user_id=create_user(username), username=username, role="user")
        assert UniversalFileHandler.write_file(str(note / "note.md"), "# Slides", require_s3_sync=True)
        material = next(m for m in enumerate_materials(username, note.name) if m.relative_path == first.name)
        deleted = delete_material(user, note.name, material.id)
        if change == "restore":
            assert restore_material(user, deleted["trash_id"])
            assert UniversalFileHandler.ensure_file(str(first), strict=True)
        else:
            decks.pop(0)
    _regenerate(note, decks)
    assert vision.calls == (["page_002"] if change == "twice" else [])
    assert not UniversalFileHandler.has_any_files(str(note / "slides_img/previous_decks"))


@pytest.mark.parametrize("resume", [True, False])
def test_draft_or_intentional_redescription(note, vision, monkeypatch, resume):
    first = _deck(note, "slides.pdf", "one", "two", presigned=True)
    _publish(note, vision, [first])
    draft = note / ".regenerate/slides_img"
    saved = json.loads((note / "slides_img/page_001.json").read_text())
    saved["detailed_markdown"] = "paid draft"
    UniversalFileHandler.write_checkpoint(str(draft / "page_001.json"), json.dumps(saved))
    slides = SlideInputs([str(first)], [first.name], [first.name], "vision", SlidesSpec(), True)
    ctx = SimpleNamespace(task_folder=str(note), slides=slides)

    def dispatch(**kwargs):
        staging = Path(pipeline._staging_path(str(note), kwargs["task_id"]))
        slides_processor.render_slide_pages(str(staging), [str(first)])
        _describe(staging, str(draft))

    monkeypatch.setattr(pipeline.task_manager, "create_task", lambda **kwargs: None)
    monkeypatch.setattr(pipeline, "_wait_source_task", lambda *a, **kw: SimpleNamespace(result={}))
    monkeypatch.setattr(pipeline, "dispatch_slides_task", dispatch)
    pipeline._run_dispatched_source(
        ctx,
        "slides",
        short_id=note.name,
        provider="",
        username="owner",
        clerk_user_id="owner",
        progress=lambda _: None,
        should_stop=lambda: False,
        resume=resume,
    )
    assert vision.calls == (["page_002"] if resume else ["page_001", "page_002"])
    assert json.loads((note / "slides_img/page_001.json").read_text())["detailed_markdown"] == (
        "paid draft" if resume else "paid page_001"
    )


@pytest.mark.parametrize("fault", ["save", "read"])
def test_storage_failure_stops_before_payment_and_retries(note, vision, failing_storage, fault):
    first = _deck(note, "slides.pdf", "one", "two", presigned=True)
    _publish(note, vision, [first])
    original = first.read_bytes()
    copy = f"previous_decks/{file_sha256(str(first))}.pdf"
    data = _pdf("one", "changed")
    if fault == "save":
        with failing_storage("PutObject", copy), pytest.raises(HTTPException) as failure:
            _replace(note, first, first.name, data)
        assert failure.value.status_code == 503
        assert UniversalFileHandler.read_bytes(str(first), strict=True) == original
    _replace(note, first, first.name, data)
    if fault == "read":
        with failing_storage("GetObject", copy), pytest.raises(StorageReadError):
            _regenerate(note, [first])
    assert vision.calls == []
    _regenerate(note, [first])
    assert vision.calls == ["page_002"]


def test_recover_reader_copy_after_pre_upgrade_replace(note, vision, monkeypatch):
    first = _deck(note, "slides.pdf", "one", "two", presigned=True)
    _publish(note, vision, [first])
    copy = hashlib.sha256(first.name.encode()).hexdigest()[:8] + ".pdf"
    assert UniversalFileHandler.write_bytes(str(note / copy), first.read_bytes(), require_s3_sync=True)
    manifest = {"deck": {"original_name": first.name, "hash_name": copy, "pages": 2}}
    UniversalFileHandler.write_checkpoint(str(note / "pdf_manifest.json"), json.dumps(manifest))
    monkeypatch.setattr("app.notes.source_materials.preserve_slide_deck", lambda *a, **kw: None)
    target = _replace(note, first, "new.pdf", _pdf("one", "changed"))
    _regenerate(note, [target])
    assert vision.calls == ["page_002"]


@pytest.mark.parametrize(("in_place", "failure", "permanent"), [(False, "render", False), (True, "open", True)])
def test_previous_deck_failure_stops_before_payment_and_retries(
    note, vision, monkeypatch, in_place, failure, permanent
):
    first = _deck(note, "first.pdf", "one", "two", "three")
    _publish(note, vision, [first])
    _replace(note, first, first.name, _pdf("one", "changed", "three"))
    name = "_render_input" if failure == "render" else "open_pdf"
    original = getattr(description_carryover, name)
    attempts = 0

    def fail(*args):
        nonlocal attempts
        if failure == "open" or args[1] == 0:
            attempts += 1
            if permanent or attempts == 1:
                raise PdfError("previous deck unavailable")
        return original(*args)

    def run():
        if in_place:
            slides_processor.render_slide_pages(str(note), [str(first)])
            _describe(note)
        else:
            _regenerate(note, [first])

    monkeypatch.setattr(description_carryover, name, fail)
    with pytest.raises(RuntimeError, match="Retry"):
        run()
    assert vision.calls == []
    run()
    assert attempts == 2
    expected = ["page_002"]
    if permanent:
        expected.append("page_001")
        if failure == "open":
            expected.append("page_003")
    assert sorted(vision.calls) == sorted(expected)
    assert not UniversalFileHandler.has_any_files(str(note / "slides_img/previous_decks"))


def test_unreadable_previous_pdf_keeps_verified_offset_for_next_deck(note, vision, monkeypatch):
    first = _deck(note, "a.pdf", "one")
    second = _deck(note, "b.pdf", "two")
    _publish(note, vision, [first, second])
    original = first.read_bytes()
    open_pdf = description_carryover.open_pdf

    def fail_old_pdf(data):
        if data == original:
            raise PdfError("unreadable old PDF")
        return open_pdf(data)

    monkeypatch.setattr(description_carryover, "open_pdf", fail_old_pdf)
    _replace(note, first, first.name, _pdf("replaced"))
    with pytest.raises(RuntimeError, match="Retry"):
        _regenerate(note, [first, second])
    assert vision.calls == []
    _regenerate(note, [first, second])
    assert vision.calls == ["page_001"]


@pytest.mark.parametrize("change", ["resume", "replace_again"])
def test_replaced_deck_draft_after_summary_failure(note, vision, monkeypatch, failing_storage, change):
    deck = _deck(note, "slides.pdf", "first", "second", "third", presigned=True)
    _publish(note, vision, [deck])
    copy = hashlib.sha256(deck.name.encode()).hexdigest()[:8] + ".pdf"
    assert UniversalFileHandler.write_bytes(str(note / copy), deck.read_bytes(), require_s3_sync=True)
    manifest = {"deck": {"original_name": deck.name, "hash_name": copy, "pages": 3}}
    UniversalFileHandler.write_checkpoint(str(note / "pdf_manifest.json"), json.dumps(manifest))
    with monkeypatch.context() as patch:
        patch.setattr("app.notes.source_materials.preserve_slide_deck", lambda *a, **kw: None)
        _replace(note, deck, deck.name, _pdf("first", "new second", "new third"))

    staging = note / ".stepwise/run"
    images = staging / "slides_img"
    drafts = note / ".regenerate/slides_img"
    run = pipeline.draft.DraftRun(steps={"slides": "regenerate"}, model="vision", provider="")
    pipeline.draft.save_run(str(note), run)
    # S3 reports whole seconds. Place the paid results strictly after the replacement.
    time.sleep(1 - time.time() % 1)
    _legacy_images(images, [deck])
    for page in (note / "slides_img").glob("page_*.json"):
        UniversalFileHandler.write_checkpoint(str(images / page.name), page.read_text())
    with failing_storage("PutObject", "slides_img/all_pages.json"), pytest.raises(StorageWriteError):
        _describe(staging, str(drafts))
    assert vision.calls == ["page_002", "page_003"]
    assert sorted(path.stem for path in drafts.glob("*.json")) == vision.calls
    pipeline._cleanup_staging(str(staging))
    vision.calls.clear()

    if change == "replace_again":
        _replace(note, deck, deck.name, _pdf("first", "second", "another third"))
    pipeline.draft.save_run(str(note), run)
    _regenerate(note, [deck])
    assert vision.calls == ([] if change == "resume" else ["page_003"])
    pages = json.loads((note / "slides_img/all_pages.json").read_text())
    assert list(pages) == ["page_001", "page_002", "page_003"]


@pytest.mark.parametrize(("in_place", "append"), [(False, True), (True, False)])
def test_paid_pages_survive_phash_change(note, vision, in_place, append):
    deck = _deck(note, "a.pdf", "Vectors", "Definition")
    _publish(note, vision, [deck])
    name = deck.name if append else "rename.pdf"
    data = _pdf("Vectors", "Definition", "Example 3") if append else deck.read_bytes()
    deck = _replace(note, deck, name, data)
    images = note / "slides_img"
    if in_place:
        slides_processor.render_slide_pages(str(note), [str(deck)])
        selected, _ = dedup_slides(str(images), 5)
        _describe(note, selected_files=selected)
    else:
        _regenerate(note, [deck], dedup=True)
    assert vision.calls == (["page_003"] if append else [])
    expected = {"page_001", "page_002"} | set(vision.calls)
    assert set(json.loads((images / "all_pages.json").read_text())) == expected
    assert {path.stem for path in images.glob("page_*.png")} == expected
    heads = get_artifact_store().list_heads(workspace_for_task_folder(str(note)), kind="slides.pages")
    assert {head.key for head in heads} == expected


def test_dedup_checks_local_copy_after_failed_checkpoint_upload(note, vision, failing_storage):
    deck = _deck(note, "a.pdf", "Vectors", "Definition")
    slides_processor.render_slide_pages(str(note), [str(deck)])
    images = note / "slides_img"
    checkpoint = images / "page_002.json"
    UniversalFileHandler.write_checkpoint(str(checkpoint), json.dumps({"input_sha256": "stale"}))
    with failing_storage("PutObject", "slides_img/page_002.json"), pytest.raises(StorageWriteError):
        _describe(note)
    assert vision.calls == ["page_001", "page_002"]
    vision.calls.clear()
    selected, _ = dedup_slides(str(images), 5)
    pages = _describe(note, selected_files=selected)
    assert list(pages) == ["page_001", "page_002"]
    assert vision.calls == []


def test_first_parse_keeps_default_dedup(note, vision):
    deck = _deck(note, "a.pdf", "Vectors", "Definition")
    slides_processor.render_slide_pages(str(note), [str(deck)])
    selected, _ = dedup_slides(str(note / "slides_img"), 5)
    _describe(note, selected_files=selected)
    assert vision.calls == ["page_001"]


@pytest.mark.parametrize("source", ["verified", "wrong_hash"])
def test_unknown_page_count_requires_verified_source(note, vision, monkeypatch, source):
    first = _deck(note, "a.pdf", "one", "two")
    second = _deck(note, "b.pdf", "three")
    _publish(note, vision, [first, second])
    summary = note / "slides_img/all_pages.json"
    original = summary.read_bytes()
    if source == "wrong_hash":
        assert UniversalFileHandler.write_bytes(str(first), _pdf("different"), require_s3_sync=True)
    monkeypatch.setattr(slides_processor, "count_pdf_pages", lambda path: 0 if path == str(first) else 1)
    assert UniversalFileHandler.remove(str(note / "slides_img/page_002.json"), strict=True)

    def describe():
        transform = slides_processor._slides_page_key_transform([first.name, second.name], [str(first), str(second)])
        return _describe(note, page_key_transform=transform)

    if source == "verified":
        pages = describe()
        assert list(pages) == ["a7949e62_001", "a7949e62_002", "9a3f9691_001"]
        assert vision.calls == ["page_002"]
    else:
        with pytest.raises(ValueError, match="page count"):
            describe()
        assert vision.calls == []
        assert summary.read_bytes() == original


def test_recover_trashed_deck_from_before_upgrade(note, vision, monkeypatch):
    first = _deck(note, "z.pdf", "one", "two", presigned=True)
    _publish(note, vision, [first])
    username = note.parent.parent.name
    user = CurrentUser(clerk_user_id=create_user(username), username=username, role="user")
    assert UniversalFileHandler.write_file(str(note / "note.md"), "# Slides", require_s3_sync=True)
    material = enumerate_materials(username, note.name)[0]
    monkeypatch.setattr("app.notes.source_materials.preserve_slide_deck", lambda *a, **kw: None)
    delete_material(user, note.name, material.id)
    replacement = _deck(note, "new.pdf", "one", "changed")
    _regenerate(note, [replacement])
    assert vision.calls == ["page_002"]


def test_current_renderer_reuses_unchanged_pages_without_saving_a_copy(note, vision, monkeypatch):
    first = _deck(note, "first.pdf", "one", "two")
    slides_processor.render_slide_pages(str(note), [str(first)])
    _describe(note)
    vision.calls.clear()
    monkeypatch.setattr(description_carryover, "_render_input", lambda *a, **kw: pytest.fail("unexpected render"))

    _replace(note, first, first.name, _pdf("one", "changed"))
    assert not UniversalFileHandler.has_any_files(str(note / "slides_img/previous_decks"))
    _regenerate(note, [first])

    assert vision.calls == ["page_002"]
