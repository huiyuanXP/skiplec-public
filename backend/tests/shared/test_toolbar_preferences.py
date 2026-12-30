"""Per-user reading toolbar preferences: storage, validation and failure paths."""

from __future__ import annotations

import json
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from app.core.config import settings
from app.shared.path_helper import UniversalFileHandler
from app.shared.toolbar_preferences import (
    ToolbarPreferences,
    get_toolbar_preferences_path,
    read_toolbar_preferences,
    write_toolbar_preferences,
)

pytestmark = pytest.mark.usefixtures("self_hosted_edition")


@pytest.fixture
def preferences_dir(tmp_path, monkeypatch):
    monkeypatch.setattr("app.shared.path_helper.use_object_storage", lambda: False)
    monkeypatch.setattr("app.shared.toolbar_preferences.use_object_storage", lambda: False)
    monkeypatch.setattr(
        "app.shared.toolbar_preferences.get_toolbar_preferences_path",
        lambda username: str(tmp_path / f"{username}-toolbar-preferences.json"),
    )
    return tmp_path


def _path(preferences_dir, username):
    return preferences_dir / f"{username}-toolbar-preferences.json"


def test_save_and_read_round_trip_preferences(authenticated_client, preferences_dir):
    payload = {
        "version": 1,
        "top": ["select", "highlight", "translate-selection"],
        "floating": ["highlight", "format"],
        "hidden": ["annotate"],
    }

    saved = authenticated_client.put("/api/settings/toolbar-preferences", json=payload)
    read_back = authenticated_client.get("/api/settings/toolbar-preferences")

    assert saved.status_code == 200, saved.text
    assert saved.json() == {"preferences": payload}
    assert read_back.status_code == 200
    assert read_back.json() == {"preferences": payload}
    stored = json.loads(_path(preferences_dir, settings.LOCAL_USER_USERNAME).read_text(encoding="utf-8"))
    assert stored == payload


@pytest.mark.parametrize(
    "payload",
    [
        {"version": 0, "top": [], "floating": [], "hidden": []},
        {"version": 1001, "top": [], "floating": [], "hidden": []},
        {"version": 1, "top": ["select", "select"], "floating": [], "hidden": []},
        {"version": 1, "top": ["Select"], "floating": [], "hidden": []},
        {"version": 1, "top": ["bad id"], "floating": [], "hidden": []},
        {"version": 1, "top": ["x" * 65], "floating": [], "hidden": []},
        {"version": 1, "top": ["a"] * 201, "floating": [], "hidden": []},
        {"version": 1573, "top": [], "floating": ["a"], "hidden": []},
    ],
)
def test_invalid_preferences_are_rejected(authenticated_client, preferences_dir, payload):
    response = authenticated_client.put("/api/settings/toolbar-preferences", json=payload)

    assert response.status_code == 422
    assert list(preferences_dir.iterdir()) == []


def test_corrupt_stored_preferences_report_storage_failure(authenticated_client, preferences_dir):
    _path(preferences_dir, settings.LOCAL_USER_USERNAME).write_text("{not json", encoding="utf-8")

    response = authenticated_client.get("/api/settings/toolbar-preferences")

    assert response.status_code == 503
    assert response.headers["Retry-After"] == "1"


def test_invalid_stored_preferences_report_storage_failure(authenticated_client, preferences_dir):
    _path(preferences_dir, settings.LOCAL_USER_USERNAME).write_text(
        json.dumps({"version": 1, "top": ["BAD"]}), encoding="utf-8"
    )

    response = authenticated_client.get("/api/settings/toolbar-preferences")

    assert response.status_code == 503


def test_storage_read_failure_reports_service_unavailable(authenticated_client, monkeypatch):
    def unavailable(*_args, **_kwargs):
        raise OSError("storage unavailable")

    monkeypatch.setattr("app.shared.toolbar_preferences.UniversalFileHandler.read_file", unavailable)

    response = authenticated_client.get("/api/settings/toolbar-preferences")

    assert response.status_code == 503
    assert response.headers["Retry-After"] == "1"


def test_storage_write_failure_keeps_old_preferences_and_reports_failure(
    authenticated_client, preferences_dir, monkeypatch
):
    first = authenticated_client.put(
        "/api/settings/toolbar-preferences",
        json={"version": 1, "top": ["select"], "floating": [], "hidden": []},
    )
    assert first.status_code == 200

    def fail_write(*_args, **_kwargs):
        return False

    monkeypatch.setattr("app.shared.toolbar_preferences.UniversalFileHandler.write_file", fail_write)

    response = authenticated_client.put(
        "/api/settings/toolbar-preferences",
        json={"version": 1, "top": ["highlight"], "floating": [], "hidden": []},
    )

    assert response.status_code == 503
    stored = json.loads(_path(preferences_dir, settings.LOCAL_USER_USERNAME).read_text(encoding="utf-8"))
    assert stored["top"] == ["select"]


def test_requires_authentication(monkeypatch):
    from app.main import app

    monkeypatch.setattr(settings, "APP_MODE", "clerk")
    with TestClient(app) as anonymous:
        assert anonymous.get("/api/settings/toolbar-preferences").status_code == 401
        assert (
            anonymous.put(
                "/api/settings/toolbar-preferences",
                json={"version": 1, "top": [], "floating": [], "hidden": []},
            ).status_code
            == 401
        )


def test_real_user_settings_paths_isolate_two_users(tmp_path, monkeypatch):
    data_root = tmp_path / "data"
    monkeypatch.setattr("app.shared.path_helper._DEV_DATA_DIR", str(data_root))
    monkeypatch.setattr("app.shared.path_helper.use_object_storage", lambda: False)
    monkeypatch.setattr("app.shared.toolbar_preferences.use_object_storage", lambda: False)

    alice = ToolbarPreferences(top=["select"], floating=["highlight"], hidden=[])
    bob = ToolbarPreferences(top=["select", "translate-selection"], floating=["copy"], hidden=["annotate"])
    write_toolbar_preferences("alice", alice)
    write_toolbar_preferences("bob", bob)

    assert get_toolbar_preferences_path("alice") == str(
        data_root / "users" / "alice" / "settings" / "toolbar_preferences.json"
    )
    assert get_toolbar_preferences_path("bob") == str(
        data_root / "users" / "bob" / "settings" / "toolbar_preferences.json"
    )
    assert read_toolbar_preferences("alice") == alice
    assert read_toolbar_preferences("bob") == bob


def test_object_storage_syncs_and_reads_each_users_preferences(tmp_path, monkeypatch):
    data_root = tmp_path / "data"
    monkeypatch.setattr("app.shared.path_helper._DEV_DATA_DIR", str(data_root))
    monkeypatch.setattr("app.shared.path_helper.use_object_storage", lambda: True)
    monkeypatch.setattr("app.shared.toolbar_preferences.use_object_storage", lambda: True)

    class FakeObjectStorage:
        def __init__(self):
            self.objects: dict[str, bytes] = {}
            self.uploads: list[tuple[str, str | None]] = []

        def upload_file(self, local_file_path, destination_key, content_type=None):
            self.uploads.append((destination_key, content_type))
            self.objects[destination_key] = Path(local_file_path).read_bytes()
            return True

        def get_object_bytes(self, key, *_args, strict=False, **_kwargs):
            return self.objects.get(key)

    storage = FakeObjectStorage()
    monkeypatch.setattr(UniversalFileHandler, "_get_s3_service", staticmethod(lambda: storage))

    alice = ToolbarPreferences(top=["select"], floating=["highlight"], hidden=[])
    bob = ToolbarPreferences(top=["select"], floating=["copy"], hidden=["annotate"])
    write_toolbar_preferences("alice", alice)
    write_toolbar_preferences("bob", bob)

    assert storage.uploads == [
        ("users/alice/settings/toolbar_preferences.json", "application/json"),
        ("users/bob/settings/toolbar_preferences.json", "application/json"),
    ]
    assert read_toolbar_preferences("alice") == alice
    assert read_toolbar_preferences("bob") == bob
    assert Path(get_toolbar_preferences_path("alice")).is_relative_to(data_root)
    assert Path(get_toolbar_preferences_path("bob")).is_relative_to(data_root)
