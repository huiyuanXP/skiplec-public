"""Paper translation history through the reader, trash and checkpoint APIs."""

import json
from contextlib import contextmanager
from pathlib import Path
from unittest.mock import patch

import pytest
from sqlalchemy import text

from app.core.config import settings
from app.core.db import engine
from app.kernel.artifacts import get_artifact_store, workspace_for_task_folder
from app.kernel.history_usage import StoredFiles
from app.kernel.retention import run_retention
from app.llm.translation import source_hash_for_text
from app.notes import trash
from app.notes.trash_store import get_trash_store
from app.paper_reader.translation_layers import empty_translation_store, resolve_layers
from app.paper_reader.translation_service import get_translation_store_path
from app.shared.path_helper import UniversalFileHandler
from tests.paper_reader.test_translations import _fake_reply, _generate_body

TASK = "task-translation-layers"
PAPER = f"/api/paper_reader/task/{TASK}"
TRANSLATIONS = f"{PAPER}/translations"
TRASH = "/api/html_notes/trash"
MODEL = "app.llm.gpt_handler.gpt_handler.generate_response"
FILE = {"file_name": "paper.md"}
B1, B2, B3, B4 = "p0-b1", "p0-b2", "p0-b3", "p0-b4"
SOURCES = {B1: "First paragraph.", B2: "Second paragraph.", B3: "Third paragraph.", B4: "Fourth paragraph."}
V1, V2, V3 = "第一版", "第二版", "第三版"
ORIGINAL = {B1: V1, B2: "第二段", B3: "第三段"}


@pytest.fixture
def paper(self_hosted_edition, learner, paper_route, monkeypatch):
    # Empty-trash and expiry act on the whole account. Give each test its own local account.
    monkeypatch.setattr(settings, "LOCAL_USER_USERNAME", learner.username)
    monkeypatch.setattr(settings, "LOCAL_USER_CLERK_ID", learner.clerk_user_id)
    paper_route(learner.username, TASK, *SOURCES.values())
    with patch(MODEL, return_value=_fake_reply("意外调用")) as unexpected:
        yield learner.client()
        unexpected.assert_not_called()


def _path():
    return get_translation_store_path(settings.LOCAL_USER_USERNAME, TASK)


def _generate(client, translations, *, status=200):
    body = _generate_body(*((key, SOURCES[key]) for key in translations))
    with patch(MODEL, side_effect=[_fake_reply(value) for value in translations.values()]) as model:
        response = client.post(f"{TRANSLATIONS}/generate", json=body)
    assert response.status_code == status, response.text
    assert model.call_count == len(translations)


def _visible(client):
    response = client.get(TRANSLATIONS, params=FILE)
    assert response.status_code == 200, response.text
    return response.json()["translations"]


def _delete(client):
    response = client.delete(TRANSLATIONS, params=FILE)
    assert response.status_code == 200, response.text
    return response.json()["trash_id"]


def _layer_bytes(item_id: str) -> int:
    owner = settings.LOCAL_USER_USERNAME
    files = trash.item_files(StoredFiles.load(owner), settings.LOCAL_USER_CLERK_ID, owner, "translation", item_id)
    return sum(files.values())


def _trash_ids(client):
    response = client.get(f"{TRASH}/")
    assert response.status_code == 200, response.text
    return {item["id"] for item in response.json() if item["kind"] == "translation"}


def _restore(client, item_id, *, status=200):
    response = client.post(f"{TRASH}/translation/{item_id}/restore")
    assert response.status_code == status, response.text


def _purge(client, item_id):
    response = client.delete(f"{TRASH}/translation/{item_id}")
    assert response.status_code == 200, response.text


def _three_versions(client):
    _generate(client, {B1: V1})
    first = _delete(client)
    _generate(client, {B1: V2})
    second = _delete(client)
    _generate(client, {B1: V3})
    assert (first, second) == (TASK, f"{TASK}:1")
    assert _visible(client) == {B1: V3}
    assert _trash_ids(client) == {first, second}
    return first, second


@contextmanager
def _failed_translation_writes():
    path = _path()
    write = UniversalFileHandler.write_file

    def fail(file_path, *args, **kwargs):
        if file_path == path:
            return False
        return write(file_path, *args, **kwargs)

    with patch.object(UniversalFileHandler, "write_file", staticmethod(fail)):
        yield


def test_restore_swaps_conflicts_and_preserves_new_blocks(paper):
    _generate(paper, ORIGINAL)
    old = _delete(paper)
    assert old == TASK
    assert _visible(paper) == {}
    _generate(paper, {B1: V2, B4: "第四段"})
    assert _visible(paper) == {B1: V2, B4: "第四段"}
    assert _trash_ids(paper) == {old}

    _restore(paper, old)
    assert _visible(paper) == {**ORIGINAL, B4: "第四段"}
    (displaced,) = _trash_ids(paper)
    assert displaced == f"{TASK}:1"
    _restore(paper, displaced)
    assert _visible(paper) == {**ORIGINAL, B1: V2, B4: "第四段"}


def test_translation_trash_names_distinguish_layers_and_displaced_blocks(paper):
    def names():
        items = paper.get(f"{TRASH}/").json()
        return {item["id"]: item["name"] for item in items if item["kind"] == "translation"}

    first, second = _three_versions(paper)
    assert names() == {first: "Paper", second: "Paper #2"}
    _restore(paper, first)
    assert names() == {second: "Paper #2", f"{TASK}:2": "Paper #3"}


def test_restoring_identical_blocks_creates_no_entry(paper):
    _generate(paper, {B1: V1, B2: "第二段"})
    old = _delete(paper)
    _generate(paper, {B1: V1})
    _restore(paper, old)
    assert _visible(paper) == {B1: V1, B2: "第二段"}
    assert _trash_ids(paper) == set()


def test_three_versions_remain_recoverable(paper):
    order = (V1, V2)
    first, second = _three_versions(paper)
    hidden = {V1: first, V2: second}
    visible = V3
    for version in (*order, V3, *order):
        restored = hidden.pop(version)
        _restore(paper, restored)
        assert _visible(paper) == {B1: version}
        entries = _trash_ids(paper)
        assert len(entries) == 2
        assert restored not in entries
        (displaced,) = entries - set(hidden.values())
        hidden[visible] = displaced
        visible = version


def test_repeated_restore_leaves_visible_and_trashed_translations_unchanged(paper):
    first, second = _three_versions(paper)
    _restore(paper, first)
    entries = _trash_ids(paper)
    assert len(entries) == 2 and second in entries
    assert _visible(paper) == {B1: V1}
    _restore(paper, first, status=404)
    assert _visible(paper) == {B1: V1}
    assert _trash_ids(paper) == entries


def test_failed_save_keeps_the_deleted_layer_and_the_paid_reply(paper):
    _generate(paper, ORIGINAL)
    old = _delete(paper)
    with _failed_translation_writes():
        _generate(paper, {B1: V2}, status=502)
    assert _trash_ids(paper) == {old}
    assert _visible(paper) == {}

    with patch(MODEL, return_value=_fake_reply("重复付费")) as retry:
        response = paper.post(f"{TRANSLATIONS}/generate", json=_generate_body((B1, SOURCES[B1])))
    assert response.status_code == 200, response.text
    retry.assert_not_called()
    assert _visible(paper) == {B1: V2}
    assert _trash_ids(paper) == {old}
    _restore(paper, old)
    assert _visible(paper) == ORIGINAL


def test_a_damaged_document_can_still_be_purged(paper):
    _generate(paper, {B1: V1})
    old = _delete(paper)
    UniversalFileHandler.write_checkpoint(_path(), "{damaged")
    _restore(paper, old, status=503)
    assert _trash_ids(paper) == {old}
    _purge(paper, old)
    assert _trash_ids(paper) == set()
    assert not UniversalFileHandler.exists(_path())


def test_failed_write_before_restore_keeps_both_deletions_for_retry(paper):
    _generate(paper, {B1: V1})
    first = _delete(paper)
    _generate(paper, {B1: V2})
    second = _delete(paper)
    assert _visible(paper) == {}
    assert _trash_ids(paper) == {first, second}

    with _failed_translation_writes():
        _restore(paper, first, status=503)
    assert _visible(paper) == {}
    assert _trash_ids(paper) == {first, second}
    _restore(paper, first)
    assert _visible(paper) == {B1: V1}
    assert _trash_ids(paper) == {second}
    _restore(paper, second)
    assert _visible(paper) == {B1: V2}


def test_purging_one_layer_preserves_current_and_other_version(paper):
    ids = _three_versions(paper)
    item_id = ids[0]
    before = UniversalFileHandler.getsize(_path())
    size = _layer_bytes(item_id)
    _purge(paper, item_id)
    assert size == before - UniversalFileHandler.getsize(_path()) > 0
    remaining = ids[1]
    assert _visible(paper) == {B1: V3}
    assert _trash_ids(paper) == {remaining}
    _restore(paper, ids[0], status=404)
    _restore(paper, remaining)
    assert _visible(paper) == {B1: V2}


def test_purging_last_layer_removes_file_and_allows_new_translation(paper):
    _generate(paper, {B1: V1})
    first = _delete(paper)
    _generate(paper, {B1: V2})
    second = _delete(paper)
    assert _visible(paper) == {}

    _purge(paper, first)
    assert UniversalFileHandler.exists(_path())
    assert _trash_ids(paper) == {second}
    assert _visible(paper) == {}
    _purge(paper, second)
    assert not UniversalFileHandler.exists(_path())
    assert _trash_ids(paper) == set()
    _generate(paper, {B1: V3})
    assert _visible(paper) == {B1: V3}


def test_empty_trash_removes_every_translation_marker(paper):
    first, second = _three_versions(paper)
    third = _delete(paper)
    assert _trash_ids(paper) == {first, second, third}
    response = paper.delete(f"{TRASH}/")
    assert response.status_code == 200, response.text
    assert _trash_ids(paper) == set()
    assert not UniversalFileHandler.exists(_path())
    _generate(paper, {B1: "全新译文"})
    assert _visible(paper) == {B1: "全新译文"}


def test_expiry_purges_only_the_expired_translation(paper, learner):
    first, second = _three_versions(paper)
    with engine.begin() as connection:
        connection.execute(
            text(
                "UPDATE artifact_trash SET deleted_at = CURRENT_TIMESTAMP - INTERVAL '8 days' "
                "WHERE clerk_user_id = :user AND kind = 'translation' AND item_id = :id"
            ),
            {"user": learner.clerk_user_id, "id": first},
        )

    _restore(paper, first, status=404)
    outcome = trash.purge_expired(learner.clerk_user_id)
    assert (outcome.purged, outcome.failed) == (1, 0)
    assert _visible(paper) == {B1: V3}
    assert _trash_ids(paper) == {second}
    _restore(paper, second)
    assert _visible(paper) == {B1: V2}


def test_paper_restore_keeps_layers_and_paper_purge_removes_them(paper):
    first, second = _three_versions(paper)
    response = paper.delete(PAPER)
    assert response.status_code == 200, response.text
    response = paper.post(f"{TRASH}/paper/{TASK}/restore")
    assert response.status_code == 200, response.text
    assert _visible(paper) == {B1: V3}
    assert _trash_ids(paper) == {first, second}

    response = paper.delete(PAPER)
    assert response.status_code == 200, response.text
    response = paper.delete(f"{TRASH}/paper/{TASK}")
    assert response.status_code == 200, response.text
    assert not UniversalFileHandler.exists(_path())
    assert _trash_ids(paper) == set()


def test_legacy_file_with_task_marker_survives_generation_and_restore(paper, learner):
    legacy = {
        "version": 1,
        "file_name": "paper.md",
        "target_language": "zh-CN",
        "blocks": {
            key: {
                "source_text": SOURCES[key],
                "source_hash": source_hash_for_text(SOURCES[key]),
                "translated_text": value,
            }
            for key, value in ORIGINAL.items()
        },
    }
    UniversalFileHandler.write_checkpoint(_path(), json.dumps(legacy))
    assert get_trash_store().trash(learner.clerk_user_id, "translation", TASK, name="paper.md")
    assert _visible(paper) == {}
    assert _trash_ids(paper) == {TASK}
    with patch("app.paper_reader.translation_service.get_artifact_store", side_effect=RuntimeError("unavailable")):
        _generate(paper, {B1: V2})
    assert _visible(paper) == {B1: V2}
    _restore(paper, TASK)
    assert _visible(paper) == ORIGINAL
    (displaced,) = _trash_ids(paper)
    _restore(paper, displaced)
    assert _visible(paper) == {**ORIGINAL, B1: V2}


def test_checkpoint_rewind_preserves_recoverable_layers(paper):
    _generate(paper, {B1: V1})
    first = _delete(paper)
    _generate(paper, {B1: V2})
    second = _delete(paper)
    _generate(paper, {B1: V3})
    workspace = workspace_for_task_folder(str(Path(_path()).parent))
    listed = paper.get("/api/checkpoints", params={"workspace": workspace})
    assert listed.status_code == 200, listed.text
    checkpoint = next(item["id"] for item in listed.json() if item["kind"] == "paper.translation")
    _generate(paper, {B2: "第二段"})
    assert _visible(paper) == {B1: V3, B2: "第二段"}

    response = paper.post(f"/api/checkpoints/{checkpoint}/rewind", json={"workspace": workspace})
    assert response.status_code == 200, response.text
    assert _visible(paper) == {B1: V3}
    head = get_artifact_store().head(workspace, "paper.translation", "translations")
    assert head.input_lineage["rewind"]["checkpoint_id"] == checkpoint
    assert json.loads(UniversalFileHandler.read_current_file(_path()))["input_lineage"] == head.input_lineage
    assert _trash_ids(paper) == {first, second}
    _restore(paper, first)
    assert _visible(paper) == {B1: V1}
    _restore(paper, second)
    assert _visible(paper) == {B1: V2}


def test_item_files_account_for_each_layer_and_the_last_file(paper):
    _generate(paper, {B1: V1})
    first = _delete(paper)
    assert _layer_bytes(first) == UniversalFileHandler.getsize(_path()) > 0

    _generate(paper, {B1: "更长的第二版", B2: "第二段", B3: "第三段"})
    second = _delete(paper)
    assert 0 < _layer_bytes(first) < _layer_bytes(second) < UniversalFileHandler.getsize(_path())
    before = UniversalFileHandler.getsize(_path())
    freed = _layer_bytes(first)
    _purge(paper, first)
    assert freed == before - UniversalFileHandler.getsize(_path())
    assert _layer_bytes(second) == UniversalFileHandler.getsize(_path()) > 0


def test_retention_stops_after_first_translation_layer_frees_enough_space(paper, learner, paper_route):
    texts = {f"p0-b{i}": f"Paragraph {i}." for i in range(1, 21)}
    texts[B1] = SOURCES[B1]
    paper_route(learner.username, TASK, *texts.values())
    with patch(MODEL, return_value=_fake_reply(V1)):
        response = paper.post(f"{TRANSLATIONS}/generate", json=_generate_body(*texts.items()))
    assert response.status_code == 200, response.text
    workspace = workspace_for_task_folder(str(Path(_path()).parent))
    original = get_artifact_store().head(workspace, "paper.translation", "translations")
    first = _delete(paper)
    _generate(paper, {B1: V2})
    second = _delete(paper)
    _generate(paper, {B1: V3})

    # A replaced version ages from updated_at, and trash ages have second precision.
    # Separate the first two candidates from newer history.
    with engine.begin() as connection:
        connection.execute(
            text("UPDATE artifacts SET updated_at = CURRENT_TIMESTAMP - INTERVAL '2 days' WHERE id = :id"),
            {"id": original.id},
        )
        connection.execute(
            text(
                "UPDATE artifact_trash SET deleted_at = CURRENT_TIMESTAMP - INTERVAL '1 day' "
                "WHERE clerk_user_id = :user AND kind = 'translation' AND item_id = :id"
            ),
            {"user": learner.clerk_user_id, "id": first},
        )
    history = get_artifact_store().history(workspace, "paper.translation", "translations")
    # The last layer also owns the enclosing trashed_layers field.
    document = json.loads(UniversalFileHandler.read_current_file(_path()))
    del document["trashed_layers"]["0"]
    with_second = len(json.dumps(document, ensure_ascii=False, indent=2).encode())
    del document["trashed_layers"]
    visible = len(json.dumps(document, ensure_ascii=False, indent=2).encode())
    quota = sum(row.content_ref["size"] for row in history[1:-1]) + with_second - visible
    outcome = run_retention(
        username=learner.username, clerk_user_id=learner.clerk_user_id, workspace=workspace, quota_bytes=quota,
    )
    assert (outcome.pruned_versions, outcome.purged_trash) == (1, 1)
    remaining = get_artifact_store().history(workspace, "paper.translation", "translations")
    assert outcome.remaining_bytes == sum(row.content_ref["size"] for row in remaining[:-1]) + _layer_bytes(second)
    assert outcome.remaining_bytes == quota
    assert _trash_ids(paper) == {second}
    _restore(paper, second)
    assert _visible(paper) == {B1: V2}


def test_resolve_layers_keeps_block_languages_and_uses_restored_file_language():
    store = {
        "layer": 1,
        "target_language": "en",
        "blocks": {B1: {"translated_text": "First"}, B2: {"translated_text": "Second"}},
        "trashed_layers": {
            "0": {"target_language": "zh-CN", "blocks": {B1: {"translated_text": "第一段"}}},
        },
    }
    restored, _ = resolve_layers(store, {1}, "paper.md")
    assert restored["target_language"] == "zh-CN"
    assert restored["blocks"] == {
        B1: {"translated_text": "第一段", "target_language": "zh-CN"},
        B2: {"translated_text": "Second", "target_language": "en"},
    }
    swapped, _ = resolve_layers(restored, {2}, "paper.md")
    assert swapped["target_language"] == "en"
    assert swapped["blocks"][B1] == {"translated_text": "First", "target_language": "en"}


def test_resolve_layers_keeps_new_translations_visible_with_orphaned_markers():
    hidden = {0, 2}
    fresh, _ = resolve_layers(empty_translation_store("paper.md"), hidden, "paper.md")
    fresh["blocks"][B1] = {"translated_text": V3}
    visible, _ = resolve_layers(fresh, hidden, "paper.md")
    assert visible["blocks"] == {B1: {"translated_text": V3}}
