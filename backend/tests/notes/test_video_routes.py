"""Video manifest and Range streaming routes in both storage modes."""

from __future__ import annotations

import os
from datetime import datetime, timezone
from pathlib import Path

import pytest
from fastapi import HTTPException, Request
from fastapi.testclient import TestClient

from app.auth.dependencies import CurrentUser, get_current_user
from app.main import app
from app.notes import video_routes
from app.shared import path_helper
from app.shared.path_helper import UniversalFileHandler, get_app_dir

VIDEO_BYTES = b"0123456789ABCDEF"


@pytest.fixture
def local_storage(monkeypatch):
    monkeypatch.setattr(path_helper, "use_object_storage", lambda: False)


def _client_for_task(monkeypatch, task_dir: str) -> TestClient:
    monkeypatch.setattr(video_routes, "resolve_user_task_folder", lambda _username, _task_id: task_dir)
    return TestClient(app)


def _write_task(tmp_path: Path, name: str = "lecture.mp4", content: bytes = VIDEO_BYTES) -> Path:
    task_dir = tmp_path / "task-video"
    task_dir.mkdir(parents=True, exist_ok=True)
    (task_dir / name).write_bytes(content)
    return task_dir


def test_manifest_lists_videos_newest_first_and_ignores_other_files(authenticated_client, tmp_path, monkeypatch, local_storage):
    task_dir = _write_task(tmp_path, "older.mp4")
    newer = task_dir / "newer.webm"
    newer.write_bytes(b"newer")
    (task_dir / "note.md").write_text("# Note")
    (task_dir / ".hidden.mp4").write_bytes(b"hidden")
    os.utime(task_dir / "older.mp4", (100, 100))
    os.utime(newer, (200, 200))
    monkeypatch.setattr(video_routes, "resolve_user_task_folder", lambda _username, _task_id: str(task_dir))

    response = authenticated_client.get("/api/html_notes/task/task-video/video-manifest")

    assert response.status_code == 200
    videos = response.json()["videos"]
    assert [video["file_name"] for video in videos] == ["newer.webm", "older.mp4"]
    assert videos[0]["content_type"] == "video/webm"
    assert videos[0]["size"] == 5
    assert videos[0]["modified_at"] == 200
    assert videos[1]["content_type"] == "video/mp4"
    assert videos[1]["size"] == len(VIDEO_BYTES)


@pytest.mark.parametrize(
    ("file_name", "content_type"),
    [
        ("lecture.mp4", "video/mp4"),
        ("clip.avi", "video/x-msvideo"),
        ("talk.mov", "video/quicktime"),
        ("lesson.mkv", "video/x-matroska"),
        ("capture.webm", "video/webm"),
        ("stream.flv", "video/x-flv"),
        ("class.wmv", "video/x-ms-wmv"),
        ("recording.ts", "video/mp2t"),
    ],
)
def test_video_content_types_use_explicit_extension_map(file_name, content_type):
    assert video_routes._video_content_type(file_name) == content_type


def test_manifest_and_stream_use_explicit_content_type_for_ts(
    authenticated_client, tmp_path, monkeypatch, local_storage
):
    task_dir = _write_task(tmp_path, "lecture.ts")
    (task_dir / "clip.mkv").write_bytes(b"mkv")
    monkeypatch.setattr(video_routes, "resolve_user_task_folder", lambda _username, _task_id: str(task_dir))

    manifest = authenticated_client.get("/api/html_notes/task/task-video/video-manifest")
    assert manifest.status_code == 200
    content_types = {video["file_name"]: video["content_type"] for video in manifest.json()["videos"]}
    assert content_types == {"lecture.ts": "video/mp2t", "clip.mkv": "video/x-matroska"}

    stream = authenticated_client.get("/api/html_notes/task/task-video/video/lecture.ts")
    assert stream.status_code == 200
    assert stream.headers["content-type"] == "video/mp2t"


def test_manifest_is_empty_without_videos(authenticated_client, tmp_path, monkeypatch, local_storage):
    task_dir = tmp_path / "empty"
    task_dir.mkdir()
    (task_dir / "note.md").write_text("# Note")
    monkeypatch.setattr(video_routes, "resolve_user_task_folder", lambda _username, _task_id: str(task_dir))

    response = authenticated_client.get("/api/html_notes/task/task-video/video-manifest")

    assert response.status_code == 200
    assert response.json() == {"videos": []}


def test_full_and_range_requests_return_expected_bytes(authenticated_client, tmp_path, monkeypatch, local_storage):
    task_dir = _write_task(tmp_path)
    monkeypatch.setattr(video_routes, "resolve_user_task_folder", lambda _username, _task_id: str(task_dir))
    url = "/api/html_notes/task/task-video/video/lecture.mp4"

    full = authenticated_client.get(url)
    assert full.status_code == 200
    assert full.content == VIDEO_BYTES
    assert full.headers["accept-ranges"] == "bytes"
    assert full.headers["content-length"] == str(len(VIDEO_BYTES))
    assert full.headers["content-type"] == "video/mp4"
    assert full.headers["cache-control"] == "private"

    partial = authenticated_client.get(url, headers={"Range": "bytes=4-9"})
    assert partial.status_code == 206
    assert partial.content == b"456789"
    assert partial.headers["content-range"] == f"bytes 4-9/{len(VIDEO_BYTES)}"
    assert partial.headers["content-length"] == "6"
    assert partial.headers["accept-ranges"] == "bytes"
    assert partial.headers["cache-control"] == "private"

    suffix = authenticated_client.get(url, headers={"Range": "bytes=-4"})
    assert suffix.status_code == 206
    assert suffix.content == b"CDEF"
    assert suffix.headers["content-range"] == f"bytes 12-15/{len(VIDEO_BYTES)}"

    open_ended = authenticated_client.get(url, headers={"Range": "bytes=10-"})
    assert open_ended.status_code == 206
    assert open_ended.content == b"ABCDEF"
    assert open_ended.headers["content-range"] == f"bytes 10-15/{len(VIDEO_BYTES)}"

    clamped = authenticated_client.get(url, headers={"Range": "bytes=12-999"})
    assert clamped.status_code == 206
    assert clamped.content == b"CDEF"
    assert clamped.headers["content-range"] == f"bytes 12-15/{len(VIDEO_BYTES)}"


@pytest.mark.parametrize(
    "header",
    ["bytes=16-", "bytes=9-3", "bytes=", "bytes=-0", "bytes=0-1,4-5", "items=0-1", "bytes=abc-def"],
)
def test_unsatisfiable_or_invalid_ranges_return_416(authenticated_client, tmp_path, monkeypatch, local_storage, header):
    task_dir = _write_task(tmp_path)
    monkeypatch.setattr(video_routes, "resolve_user_task_folder", lambda _username, _task_id: str(task_dir))

    response = authenticated_client.get(
        "/api/html_notes/task/task-video/video/lecture.mp4",
        headers={"Range": header},
    )

    assert response.status_code == 416
    assert response.headers["content-range"] == f"bytes */{len(VIDEO_BYTES)}"


@pytest.mark.parametrize(
    "header",
    [
        "bytes=" + "9" * 5000 + "-",
        "bytes=0-" + "9" * 5000,
        "bytes=-" + "9" * 5000,
        "bytes=" + "1" * 19 + "-",
        "bytes=0-" + "1" * 19,
        "bytes=-" + "1" * 19,
    ],
)
def test_overlong_range_numbers_return_416(authenticated_client, tmp_path, monkeypatch, local_storage, header):
    task_dir = _write_task(tmp_path)
    monkeypatch.setattr(video_routes, "resolve_user_task_folder", lambda _username, _task_id: str(task_dir))

    response = authenticated_client.get(
        "/api/html_notes/task/task-video/video/lecture.mp4",
        headers={"Range": header},
    )

    assert response.status_code == 416
    assert response.headers["content-range"] == f"bytes */{len(VIDEO_BYTES)}"


def test_head_returns_headers_without_a_body(authenticated_client, tmp_path, monkeypatch, local_storage):
    task_dir = _write_task(tmp_path)
    monkeypatch.setattr(video_routes, "resolve_user_task_folder", lambda _username, _task_id: str(task_dir))
    url = "/api/html_notes/task/task-video/video/lecture.mp4"

    full_head = authenticated_client.head(url)
    assert full_head.status_code == 200
    assert full_head.content == b""
    assert full_head.headers["content-length"] == str(len(VIDEO_BYTES))
    assert full_head.headers["accept-ranges"] == "bytes"

    range_head = authenticated_client.head(url, headers={"Range": "bytes=2-5"})
    assert range_head.status_code == 206
    assert range_head.content == b""
    assert range_head.headers["content-range"] == f"bytes 2-5/{len(VIDEO_BYTES)}"
    assert range_head.headers["content-length"] == "4"


def test_missing_and_non_video_names_return_not_found_or_bad_request(authenticated_client, tmp_path, monkeypatch, local_storage):
    task_dir = _write_task(tmp_path)
    (task_dir / "note.md").write_text("# Note")
    monkeypatch.setattr(video_routes, "resolve_user_task_folder", lambda _username, _task_id: str(task_dir))

    missing = authenticated_client.get("/api/html_notes/task/task-video/video/absent.mp4")
    assert missing.status_code == 404

    non_video = authenticated_client.get("/api/html_notes/task/task-video/video/note.md")
    assert non_video.status_code == 400

    traversal = authenticated_client.get("/api/html_notes/task/task-video/video/..%2Fsecret.mp4")
    assert traversal.status_code in (400, 404)


def test_invalid_task_id_is_rejected(authenticated_client, local_storage):
    for task_id in ("..", "a/b", "a\\b"):
        with pytest.raises(HTTPException) as raised:
            video_routes._resolve_task_dir("testuser", task_id)
        assert raised.value.status_code == 400


def test_video_requests_require_authentication(client):
    assert client.get("/api/html_notes/task/task-video/video-manifest").status_code == 401
    assert client.get("/api/html_notes/task/task-video/video/lecture.mp4").status_code == 401


def test_another_users_task_is_not_found(tmp_path, monkeypatch):
    monkeypatch.setattr(path_helper, "use_object_storage", lambda: False)
    monkeypatch.setattr("app.shared.user_paths.get_app_dir", lambda subdir: str(tmp_path / subdir))

    alice_task = tmp_path / "users" / "alice" / "tasks" / "lecture"
    alice_task.mkdir(parents=True)
    (alice_task / "lecture.mp4").write_bytes(VIDEO_BYTES)

    def fake_user(request: Request) -> CurrentUser:
        username = request.headers["x-test-user"]
        return CurrentUser(clerk_user_id=f"clerk_{username}", username=username, role="user")

    monkeypatch.setitem(app.dependency_overrides, get_current_user, fake_user)
    try:
        client = TestClient(app)
        owner_manifest = client.get(
            "/api/html_notes/task/lecture/video-manifest",
            headers={"x-test-user": "alice"},
        )
        assert owner_manifest.status_code == 200
        assert owner_manifest.json()["videos"][0]["file_name"] == "lecture.mp4"

        other_manifest = client.get(
            "/api/html_notes/task/lecture/video-manifest",
            headers={"x-test-user": "bob"},
        )
        assert other_manifest.status_code == 200
        assert other_manifest.json() == {"videos": []}

        other_stream = client.get(
            "/api/html_notes/task/lecture/video/lecture.mp4",
            headers={"x-test-user": "bob"},
        )
        assert other_stream.status_code == 404
        other_range = client.get(
            "/api/html_notes/task/lecture/video/lecture.mp4",
            headers={"x-test-user": "bob", "Range": "bytes=0-3"},
        )
        assert other_range.status_code == 404
    finally:
        app.dependency_overrides.pop(get_current_user, None)


class _FakeBody:
    def __init__(self, data: bytes):
        self._data = data
        self.closed = False

    def iter_chunks(self, chunk_size: int = 8192):
        for start in range(0, len(self._data), chunk_size):
            yield self._data[start : start + chunk_size]

    def close(self):
        self.closed = True


class _FakeS3:
    def __init__(self, objects: dict[str, bytes], modified: dict[str, datetime]):
        self.objects = objects
        self.modified = modified
        self.last_range: tuple[str, int, int] | None = None
        self.last_body: _FakeBody | None = None
        self.signed_calls: list[tuple[str, int]] = []
        self.signed_url: str | None = None

    def list_files(self, prefix: str | None = None):
        out = []
        for key, data in self.objects.items():
            if key.startswith(prefix or ""):
                out.append({"name": key, "size": len(data), "last_modified": self.modified[key]})
        return out

    def get_object_metadata(self, key: str, **_kwargs):
        if key not in self.objects:
            return None
        return {"size": len(self.objects[key]), "last_modified": self.modified[key]}

    def get_object_range(self, key: str, start: int, end: int):
        if key not in self.objects:
            return None
        self.last_range = (key, start, end)
        body = _FakeBody(self.objects[key][start : end + 1])
        self.last_body = body
        return {"Body": body}

    def generate_signed_url(self, key: str, expiration_seconds: int = 3600) -> str | None:
        self.signed_calls.append((key, expiration_seconds))
        if self.signed_url is not None:
            return self.signed_url
        return f"https://signed.example.test/{key}?expires={expiration_seconds}"


def test_s3_storage_manifest_and_presigned_redirect(authenticated_client, monkeypatch):
    task_id = "task-s3-video"
    task_dir = os.path.join(get_app_dir(""), "users", "testuser", "tasks", task_id)
    prefix = f"users/testuser/tasks/{task_id}/"
    fake = _FakeS3(
        {
            prefix + "lecture.mp4": VIDEO_BYTES,
            prefix + "note.md": b"# Note",
            prefix + "images/frame.jpg": b"image",
        },
        {
            prefix + "lecture.mp4": datetime(2026, 1, 2, tzinfo=timezone.utc),
            prefix + "note.md": datetime(2026, 1, 1, tzinfo=timezone.utc),
            prefix + "images/frame.jpg": datetime(2026, 1, 1, tzinfo=timezone.utc),
        },
    )
    monkeypatch.setattr(path_helper, "use_object_storage", lambda: True)
    monkeypatch.setattr(UniversalFileHandler, "_get_s3_service", staticmethod(lambda: fake))
    monkeypatch.setattr(video_routes, "resolve_user_task_folder", lambda _username, _task_id: task_dir)

    manifest = authenticated_client.get(f"/api/html_notes/task/{task_id}/video-manifest")
    assert manifest.status_code == 200
    assert [video["file_name"] for video in manifest.json()["videos"]] == ["lecture.mp4"]
    assert manifest.json()["videos"][0]["size"] == len(VIDEO_BYTES)

    url = f"/api/html_notes/task/{task_id}/video/lecture.mp4"
    full = authenticated_client.get(url, follow_redirects=False)
    assert full.status_code == 302
    assert full.headers["location"] == f"https://signed.example.test/{prefix}lecture.mp4?expires=900"
    assert full.headers["cache-control"] == "private, no-store"
    assert fake.signed_calls[-1] == (prefix + "lecture.mp4", 900)

    partial = authenticated_client.get(url, headers={"Range": "bytes=3-8"}, follow_redirects=False)
    assert partial.status_code == 302
    assert partial.headers["location"] == full.headers["location"]
    assert partial.headers["cache-control"] == "private, no-store"
    assert fake.last_range is None

    signed_count = len(fake.signed_calls)
    head = authenticated_client.head(url, follow_redirects=False)
    assert head.status_code == 200
    assert head.content == b""
    assert head.headers["content-length"] == str(len(VIDEO_BYTES))
    assert head.headers["accept-ranges"] == "bytes"
    assert head.headers["content-type"] == "video/mp4"
    assert head.headers["cache-control"] == "private"
    assert "location" not in head.headers
    assert len(fake.signed_calls) == signed_count

    missing = authenticated_client.get(f"/api/html_notes/task/{task_id}/video/absent.mp4", follow_redirects=False)
    assert missing.status_code == 404
    assert fake.signed_calls[-1] == (prefix + "lecture.mp4", 900)

    fake.signed_url = ""
    unavailable = authenticated_client.get(url, follow_redirects=False)
    assert unavailable.status_code == 502
    assert unavailable.json()["detail"] == "Failed to generate video access URL"


def test_local_read_range_opens_lazily_and_closes_on_early_close(tmp_path, monkeypatch):
    media = tmp_path / "lecture.mp4"
    media.write_bytes(b"0123456789")
    real_open = open
    handles = []

    class TrackingFile:
        def __init__(self, handle):
            self._handle = handle
            self.closed = False

        def __enter__(self):
            return self

        def __exit__(self, *exc):
            self.closed = True
            self._handle.close()

        def seek(self, *args):
            return self._handle.seek(*args)

        def read(self, *args):
            return self._handle.read(*args)

    def fake_open(*args, **kwargs):
        handle = TrackingFile(real_open(*args, **kwargs))
        handles.append(handle)
        return handle

    monkeypatch.setattr(path_helper, "use_object_storage", lambda: False)
    monkeypatch.setattr("builtins.open", fake_open)

    chunks = UniversalFileHandler.read_range(str(media), 2, 6)
    assert handles == []
    iterator = iter(chunks)
    assert next(iterator) == b"23456"
    assert len(handles) == 1 and not handles[0].closed
    iterator.close()
    assert handles[0].closed


def test_s3_read_range_acquires_body_lazily_and_closes_when_closed(monkeypatch):
    task_id = "task-s3-lazy"
    task_dir = os.path.join(get_app_dir(""), "users", "testuser", "tasks", task_id)
    prefix = f"users/testuser/tasks/{task_id}/"
    fake = _FakeS3(
        {prefix + "lecture.mp4": VIDEO_BYTES},
        {prefix + "lecture.mp4": datetime(2026, 1, 2, tzinfo=timezone.utc)},
    )
    monkeypatch.setattr(path_helper, "use_object_storage", lambda: True)
    monkeypatch.setattr(UniversalFileHandler, "_get_s3_service", staticmethod(lambda: fake))

    chunks = UniversalFileHandler.read_range(os.path.join(task_dir, "lecture.mp4"), 2, 6)
    assert fake.last_range is None
    iterator = iter(chunks)
    assert next(iterator) == b"23456"
    assert fake.last_range == (prefix + "lecture.mp4", 2, 6)
    assert fake.last_body is not None and not fake.last_body.closed
    iterator.close()
    assert fake.last_body.closed


def test_parse_byte_range_matches_route_rules():
    assert video_routes.parse_byte_range("bytes=0-0", 10) == (0, 0)
    assert video_routes.parse_byte_range("bytes=5-", 10) == (5, 9)
    assert video_routes.parse_byte_range("bytes=-20", 10) == (0, 9)
    assert video_routes.parse_byte_range("bytes=8-99", 10) == (8, 9)
    assert video_routes.parse_byte_range("bytes=10-", 10) is None
    assert video_routes.parse_byte_range("bytes=0-", 0) is None
    assert video_routes.parse_byte_range(None, 10) is None
