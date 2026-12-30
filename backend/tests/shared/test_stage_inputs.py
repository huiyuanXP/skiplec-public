"""Stage input fingerprints and completion markers."""

import hashlib

import pytest

from app.shared.path_helper import StorageReadError, UniversalFileHandler
from app.shared.stage_inputs import (
    clear_stage_marker,
    file_sha256,
    input_sha256,
    mark_stage_current,
    stage_is_current,
)


def test_key_order_does_not_change_the_input_hash():
    assert input_sha256(a=1, b={"x": 2, "y": 3}) == input_sha256(b={"y": 3, "x": 2}, a=1)


def test_changed_value_changes_the_input_hash():
    assert input_sha256(a="one") != input_sha256(a="two")


def test_file_sha256_hashes_content(data_tmp_path):
    page = data_tmp_path / "page.png"
    page.parent.mkdir(parents=True, exist_ok=True)
    page.write_bytes(b"page content")

    assert file_sha256(str(page)) == hashlib.sha256(b"page content").hexdigest()


def test_unreadable_file_raises_storage_read_error(data_tmp_path):
    missing = data_tmp_path / "pages" / "missing.png"

    with pytest.raises(StorageReadError, match="^Could not read missing.png; try again later$"):
        file_sha256(str(missing))


def test_marker_is_current_only_for_the_same_input(data_tmp_path):
    marker = data_tmp_path / "rendered" / "stage.marker.json"
    mark_stage_current(str(marker), "input-a")

    assert stage_is_current(str(marker), "input-a") is True
    assert stage_is_current(str(marker), "input-b") is False


def test_corrupt_marker_is_not_current(data_tmp_path):
    marker = data_tmp_path / "corrupt.marker.json"
    UniversalFileHandler.write_checkpoint(str(marker), "{not json")

    assert stage_is_current(str(marker), "input-a") is False


def test_missing_marker_is_not_current(data_tmp_path):
    assert stage_is_current(str(data_tmp_path / "absent.marker.json"), "input-a") is False


def test_cleared_marker_is_no_longer_current(data_tmp_path):
    marker = data_tmp_path / "cleared.marker.json"
    mark_stage_current(str(marker), "input-a")
    clear_stage_marker(str(marker))

    assert stage_is_current(str(marker), "input-a") is False


def test_clearing_an_absent_marker_succeeds(data_tmp_path):
    clear_stage_marker(str(data_tmp_path / "absent.marker.json"))
