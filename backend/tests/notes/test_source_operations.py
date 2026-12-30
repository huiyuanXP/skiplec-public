"""Source operations share the materials library and its ownership boundaries."""

from urllib.parse import quote

import pytest

from app.auth.dependencies import CurrentUser
from app.kernel.operations import OperationCaller, OperationError, execute_operation
from app.notes.trash_store import get_trash_store
from app.shared.path_helper import UniversalFileHandler
from tests.notes.test_source_materials import harness as harness
from tests.notes.test_source_materials import scratch_database as scratch_database


def _caller(user: str) -> OperationCaller:
    return OperationCaller(CurrentUser(clerk_user_id=user, username=user, role="user"), frozenset({"sources:read"}))


def _read(user: str, task_id: str, material_id: str):
    return execute_operation("source.read", {"task_id": task_id, "material_id": material_id}, _caller(user))


def test_list_matches_materials_route(harness):
    harness.seed_recording_note(harness.alice)
    harness.seed_slides_note(harness.bob)
    response = harness.call(harness.alice, "GET", "/materials")
    assert response.status_code == 200, response.text
    library = execute_operation("source.list", {}, _caller(harness.alice))
    assert library.model_dump() == response.json()
    assert [note.task_id for course in library.courses for note in course.notes] == ["recording"]


@pytest.mark.parametrize(
    ("body", "omitted"),
    [
        pytest.param("你好".encode(), False, id="utf8"),
        pytest.param("你好".encode("gbk"), True, id="gbk"),
        pytest.param(b"x" * (2 * 1024 * 1024 + 1), True, id="over_limit"),
    ],
)
def test_read_subtitle(harness, body, omitted):
    harness.put_note(harness.alice, "lecture")
    harness.put_file(harness.alice, "lecture", "captions.srt", body)
    (material,) = harness.materials(harness.alice, "lecture")
    result = _read(harness.alice, "lecture", material["id"])
    assert result.material.model_dump() == material
    assert result.size == len(body)
    assert result.content_omitted is omitted
    assert result.content == (None if omitted else body.decode())


def test_read_pdf_returns_downloadable_path_and_workspace(harness):
    task_id = "lesson 1"
    filename = "中文 课件.pdf"
    body = b"%PDF-1.7"
    harness.put_note(harness.alice, task_id)
    harness.put_file(harness.alice, task_id, filename, body)
    (material,) = harness.materials(harness.alice, task_id)

    result = _read(harness.alice, task_id, material["id"])
    assert result.task_id == task_id
    assert result.workspace == f"users/{harness.alice}/tasks/{task_id}"
    assert result.media_type == "application/pdf"
    assert result.size == len(body)
    assert result.content is None and result.content_omitted
    assert result.download_path == f"/api/html_notes/task/lesson%201/file/{quote(filename, safe='')}"
    response = harness.client.get(result.download_path, headers={"x-test-user": harness.alice})
    assert response.status_code == 200, response.text
    assert response.content == body


@pytest.mark.parametrize("case", ["other_user", "trash"])
def test_read_hides_inaccessible_materials(harness, case):
    harness.seed_slides_note(harness.alice)
    material_id = harness.materials(harness.alice, "lecture")[0]["id"]
    user = harness.alice
    if case == "other_user":
        user = harness.bob
    else:
        assert get_trash_store().trash(user, "note", "lecture")
    with pytest.raises(OperationError) as error:
        _read(user, "lecture", material_id)
    assert error.value.status_code == 404
    assert error.value.code == "not_found"


def test_read_handles_disappearing_subtitle(harness, monkeypatch):
    harness.seed_recording_note(harness.alice)
    subtitle = next(m for m in harness.materials(harness.alice, "recording") if m["role"] == "subtitle")
    original = UniversalFileHandler.read_current_file

    def missing_subtitle(path, **kwargs):
        return None if path.endswith("lecture.srt") else original(path, **kwargs)

    monkeypatch.setattr(UniversalFileHandler, "read_current_file", missing_subtitle)
    with pytest.raises(OperationError) as error:
        _read(harness.alice, "recording", subtitle["id"])
    assert error.value.status_code == 404
    assert error.value.detail == "Material not found"
