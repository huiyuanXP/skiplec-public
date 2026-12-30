"""Storage behaviour of UniversalFileHandler."""

import errno

import pytest
from botocore.exceptions import ClientError

from app.shared import path_helper
from app.shared.path_helper import StorageWriteError, UniversalFileHandler, build_s3_key, build_s3_prefix, parse_s3_key
from app.shared.s3_service import S3Service


@pytest.mark.parametrize("error_code", ["NoSuchKey", "404", "AccessDenied", "NoSuchBucket", "RequestTimeout"])
def test_strict_storage_distinguishes_confirmed_absence_from_failed_operations(tmp_path, monkeypatch, error_code):
    path = tmp_path / "users" / "alice" / "vibe_study" / "trees" / "first.json"
    path.parent.mkdir(parents=True)
    path.write_text("stale local copy")
    store = S3Service(bucket_name="test")
    monkeypatch.setattr(path_helper, "get_app_dir", lambda _: str(tmp_path))
    monkeypatch.setattr(path_helper, "use_object_storage", lambda: True)
    monkeypatch.setattr(UniversalFileHandler, "_get_s3_service", staticmethod(lambda: store))

    def fail(**kwargs):
        raise ClientError({"Error": {"Code": error_code}}, "S3")

    monkeypatch.setattr(store.s3_client, "get_object", fail)
    monkeypatch.setattr(store.s3_client, "delete_object", fail)
    assert UniversalFileHandler.read_file(str(path)) == "stale local copy"
    if error_code in ("NoSuchKey", "404"):
        assert UniversalFileHandler.read_file(str(path), strict=True) is None
        assert UniversalFileHandler.remove(str(path), strict=True)
        assert not path.exists()
        assert UniversalFileHandler.remove(str(path), strict=True)
    else:
        with pytest.raises(ClientError):
            UniversalFileHandler.read_file(str(path), strict=True)
        assert not UniversalFileHandler.remove(str(path), strict=True)
        assert path.exists()


def test_strict_disk_storage_only_treats_missing_files_as_absent(tmp_path, monkeypatch):
    monkeypatch.setattr(path_helper, "use_object_storage", lambda: False)
    path = tmp_path / "vibe.json"
    assert UniversalFileHandler.read_file(str(path), strict=True) is None
    path.write_bytes(b"\xff")
    with pytest.raises(UnicodeDecodeError):
        UniversalFileHandler.read_file(str(path), strict=True)
    assert UniversalFileHandler.remove(str(path), strict=True)
    assert UniversalFileHandler.remove(str(path), strict=True)


class TestBuildS3Key:
    def test_build_s3_key_with_valid_inputs(self):
        """Given valid username, task_folder, and filename, should return correct S3 key format."""
        # Arrange
        username = "testuser"
        task_folder = "26-01-19-15-30"
        filename = "slides.pdf"

        # Act
        result = build_s3_key(username, task_folder, filename)

        # Assert
        assert result == "users/testuser/tasks/26-01-19-15-30/slides.pdf"

    def test_build_s3_key_with_nested_filename(self):
        """Given a nested filename path, should include the full path in the key."""
        # Arrange
        username = "john_doe"
        task_folder = "25-12-25-10-00"
        filename = "subfolder/image.png"

        # Act
        result = build_s3_key(username, task_folder, filename)

        # Assert
        assert result == "users/john_doe/tasks/25-12-25-10-00/subfolder/image.png"

    def test_build_s3_key_with_special_characters_in_username(self):
        """Given username with special characters, should preserve them in the key."""
        # Arrange
        username = "user.name_123"
        task_folder = "26-01-01-00-00"
        filename = "file.txt"

        # Act
        result = build_s3_key(username, task_folder, filename)

        # Assert
        assert result == "users/user.name_123/tasks/26-01-01-00-00/file.txt"

    def test_build_s3_key_with_empty_filename(self):
        """Given empty filename, should still build key with empty filename part."""
        # Arrange
        username = "testuser"
        task_folder = "26-01-19-15-30"
        filename = ""

        # Act
        result = build_s3_key(username, task_folder, filename)

        # Assert
        assert result == "users/testuser/tasks/26-01-19-15-30/"


class TestBuildS3Prefix:
    def test_build_s3_prefix_with_valid_inputs(self):
        """Given valid username and task_folder, should return correct S3 prefix."""
        # Arrange
        username = "testuser"
        task_folder = "26-01-19-15-30"

        # Act
        result = build_s3_prefix(username, task_folder)

        # Assert
        assert result == "users/testuser/tasks/26-01-19-15-30"

    def test_build_s3_prefix_does_not_have_trailing_slash(self):
        """Given valid inputs, should return prefix without trailing slash."""
        # Arrange
        username = "testuser"
        task_folder = "26-01-19-15-30"

        # Act
        result = build_s3_prefix(username, task_folder)

        # Assert
        assert not result.endswith("/")

    def test_build_s3_prefix_with_different_task_folder_formats(self):
        """Given different task folder formats, should handle them correctly."""
        # Arrange
        username = "testuser"
        task_folder = "custom-folder-name"

        # Act
        result = build_s3_prefix(username, task_folder)

        # Assert
        assert result == "users/testuser/tasks/custom-folder-name"


class TestParseS3Key:
    def test_parse_s3_key_with_valid_simple_key(self):
        """Given a valid S3 key with simple filename, should parse correctly."""
        # Arrange
        s3_key = "users/testuser/tasks/26-01-19-15-30/document.pdf"

        # Act
        result = parse_s3_key(s3_key)

        # Assert
        assert result is not None
        assert result["username"] == "testuser"
        assert result["task_folder"] == "26-01-19-15-30"
        assert result["filename"] == "document.pdf"

    def test_parse_s3_key_with_nested_path(self):
        """Given a valid S3 key with nested filename path, should parse correctly."""
        # Arrange
        s3_key = "users/john_doe/tasks/25-12-25-10-00/slides_img/page_001.png"

        # Act
        result = parse_s3_key(s3_key)

        # Assert
        assert result is not None
        assert result["username"] == "john_doe"
        assert result["task_folder"] == "25-12-25-10-00"
        assert result["filename"] == "slides_img/page_001.png"

    def test_parse_s3_key_with_deeply_nested_path(self):
        """Given a valid S3 key with deeply nested path, should include full path in filename."""
        # Arrange
        s3_key = "users/user1/tasks/26-01-01-00-00/a/b/c/deep_file.txt"

        # Act
        result = parse_s3_key(s3_key)

        # Assert
        assert result is not None
        assert result["username"] == "user1"
        assert result["task_folder"] == "26-01-01-00-00"
        assert result["filename"] == "a/b/c/deep_file.txt"

    def test_parse_s3_key_with_invalid_prefix(self):
        """Given S3 key with invalid prefix, should return None."""
        # Arrange
        s3_key = "invalid/testuser/tasks/26-01-19-15-30/document.pdf"

        # Act
        result = parse_s3_key(s3_key)

        # Assert
        assert result is None

    def test_parse_s3_key_with_missing_tasks_segment(self):
        """Given S3 key missing 'tasks' segment, should return None."""
        # Arrange
        s3_key = "users/testuser/folder/26-01-19-15-30/document.pdf"

        # Act
        result = parse_s3_key(s3_key)

        # Assert
        assert result is None

    def test_parse_s3_key_with_subdirectory(self):
        """Given S3 key with subdirectory in path, should parse correctly."""
        # Arrange
        s3_key = "users/testuser/tasks/26-01-19-15-30/docs/document.pdf"

        # Act
        result = parse_s3_key(s3_key)

        # Assert
        assert result is not None
        assert result["username"] == "testuser"
        assert result["task_folder"] == "26-01-19-15-30"
        assert result["filename"] == "docs/document.pdf"

    def test_parse_s3_key_with_too_few_parts(self):
        """Given S3 key with insufficient path parts, should return None."""
        # Arrange
        s3_key = "users/testuser/tasks"

        # Act
        result = parse_s3_key(s3_key)

        # Assert
        assert result is None

    def test_parse_s3_key_with_empty_string(self):
        """Given empty string, should return None."""
        # Arrange
        s3_key = ""

        # Act
        result = parse_s3_key(s3_key)

        # Assert
        assert result is None

    def test_parse_s3_key_with_legacy_format(self):
        """Given S3 key in legacy format (without 'users' prefix), should return None."""
        # Arrange
        s3_key = "testuser/task/26-01-19-15-30/document.pdf"

        # Act
        result = parse_s3_key(s3_key)

        # Assert
        assert result is None

    def test_parse_s3_key_with_minimum_valid_structure(self):
        """Given S3 key with exactly 5 parts (minimum valid), should parse correctly."""
        # Arrange
        s3_key = "users/u/tasks/t/f"

        # Act
        result = parse_s3_key(s3_key)

        # Assert
        assert result is not None
        assert result["username"] == "u"
        assert result["task_folder"] == "t"
        assert result["filename"] == "f"


class TestS3KeyRoundTrip:
    def test_round_trip_simple_key(self):
        """Given build_s3_key output, parse_s3_key should recover original values."""
        # Arrange
        username = "testuser"
        task_folder = "26-01-19-15-30"
        filename = "document.pdf"

        # Act
        built_key = build_s3_key(username, task_folder, filename)
        parsed = parse_s3_key(built_key)

        # Assert
        assert parsed is not None
        assert parsed["username"] == username
        assert parsed["task_folder"] == task_folder
        assert parsed["filename"] == filename

    def test_round_trip_nested_filename(self):
        """Given build_s3_key with nested filename, parse_s3_key should recover original values."""
        # Arrange
        username = "john_doe"
        task_folder = "25-12-25-10-00"
        filename = "slides_img/page_001.png"

        # Act
        built_key = build_s3_key(username, task_folder, filename)
        parsed = parse_s3_key(built_key)

        # Assert
        assert parsed is not None
        assert parsed["username"] == username
        assert parsed["task_folder"] == task_folder
        assert parsed["filename"] == filename

    def test_prefix_is_proper_prefix_of_key(self):
        """Given same inputs, build_s3_prefix output should be a prefix of build_s3_key output."""
        # Arrange
        username = "testuser"
        task_folder = "26-01-19-15-30"
        filename = "document.pdf"

        # Act
        prefix = build_s3_prefix(username, task_folder)
        key = build_s3_key(username, task_folder, filename)

        # Assert
        assert key.startswith(prefix + "/")


class TestHasAnyFiles:
    def test_has_any_files_local(self, tmp_path, monkeypatch):
        data_root = tmp_path / "data"
        data_root.mkdir()
        monkeypatch.setattr(path_helper, "get_app_dir", lambda _: str(data_root))

        task_dir = data_root / "users" / "test" / "tasks" / "task1"
        task_dir.mkdir(parents=True)

        assert UniversalFileHandler.has_any_files(str(task_dir)) is False


def test_a_storage_key_names_its_owner_and_task():
    key = build_s3_key("john_doe", "task-1", "slides_img/page_001.png")

    assert parse_s3_key(key) == {"username": "john_doe", "task_folder": "task-1", "filename": "slides_img/page_001.png"}
    assert parse_s3_key("users/john_doe/folder/task-1/document.pdf") is None


class TestEnsureFileFallback:
    """Tests for UniversalFileHandler.ensure_file fallback behavior."""

    def test_ensure_file_tries_fallback_keys(self, tmp_path, monkeypatch):
        data_root = tmp_path / "data"
        data_root.mkdir()
        monkeypatch.setattr(path_helper, "get_app_dir", lambda _: str(data_root))

        task_dir = data_root / "users" / "guest_1" / "tasks" / "task1" / "slides_img"
        task_dir.mkdir(parents=True)
        target_path = task_dir / "all_pages.json"

        attempted_keys = []

        class DummyS3:
            bucket_name = "test-bucket"

            def download_file(self, key, destination, **_kwargs):
                attempted_keys.append(key)
                if key.endswith("/files/slides_img/all_pages.json"):
                    return True
                return False

        monkeypatch.setattr(
            UniversalFileHandler,
            "_get_s3_service",
            staticmethod(lambda: DummyS3()),
        )
        monkeypatch.setattr(path_helper.os.path, "exists", lambda _: False)

        result = UniversalFileHandler.ensure_file(str(target_path))

        assert result is True
        assert any(key.endswith("/files/slides_img/all_pages.json") for key in attempted_keys)

        (task_dir / "note.md").write_text("hello")

        assert UniversalFileHandler.has_any_files(str(task_dir)) is True

    def test_has_any_files_s3(self, tmp_path, monkeypatch):
        data_root = tmp_path / "data"
        data_root.mkdir()
        monkeypatch.setattr(path_helper, "get_app_dir", lambda _: str(data_root))

        task_dir = data_root / "users" / "test" / "tasks" / "task2"
        task_dir.mkdir(parents=True)

        class DummyS3:
            def list_files(self, prefix=None):
                return [{"name": f"{prefix}slides_img/page_001.png"}]

        monkeypatch.setattr(
            UniversalFileHandler,
            "_get_s3_service",
            staticmethod(lambda: DummyS3()),
        )

        assert UniversalFileHandler.has_any_files(str(task_dir)) is True

    def test_has_any_files_empty_everywhere(self, tmp_path, monkeypatch):
        data_root = tmp_path / "data"
        data_root.mkdir()
        monkeypatch.setattr(path_helper, "get_app_dir", lambda _: str(data_root))

        task_dir = data_root / "users" / "test" / "tasks" / "task3"
        task_dir.mkdir(parents=True)

        class DummyS3:
            def list_files(self, prefix=None):
                return []

        monkeypatch.setattr(
            UniversalFileHandler,
            "_get_s3_service",
            staticmethod(lambda: DummyS3()),
        )

        assert UniversalFileHandler.has_any_files(str(task_dir)) is False


class TestUniversalFileHandlerS3FirstIO:
    """Tests for UniversalFileHandler S3-first I/O wrappers."""

    def test_exists_s3_first(self, tmp_path, monkeypatch):
        """exists() returns True when S3 has object, without touching local."""
        data_root = tmp_path / "data"
        data_root.mkdir()
        monkeypatch.setattr(path_helper, "get_app_dir", lambda _: str(data_root))
        file_path = str(data_root / "users" / "u" / "tasks" / "t1" / "note.md")
        assert not path_helper.os.path.exists(file_path)

        class S3WithExists:
            def object_exists(self, key):
                return "note.md" in key

        monkeypatch.setattr(
            UniversalFileHandler,
            "_get_s3_service",
            staticmethod(lambda: S3WithExists()),
        )
        assert UniversalFileHandler.exists(file_path) is True

    def test_read_file_s3_first(self, tmp_path, monkeypatch):
        """read_file() returns content from S3 when available."""
        data_root = tmp_path / "data"
        data_root.mkdir()
        monkeypatch.setattr(path_helper, "get_app_dir", lambda _: str(data_root))
        file_path = str(data_root / "users" / "u" / "tasks" / "t1" / "note.md")

        class S3WithGet:
            def get_object_bytes(self, key):
                if "note.md" in key:
                    return b"content from s3"
                return None

        monkeypatch.setattr(
            UniversalFileHandler,
            "_get_s3_service",
            staticmethod(lambda: S3WithGet()),
        )
        out = UniversalFileHandler.read_file(file_path)
        assert out == "content from s3"

    def test_read_bytes_s3_first(self, tmp_path, monkeypatch):
        """read_bytes() returns bytes from S3 when available."""
        data_root = tmp_path / "data"
        data_root.mkdir()
        monkeypatch.setattr(path_helper, "get_app_dir", lambda _: str(data_root))
        file_path = str(data_root / "users" / "u" / "tasks" / "t1" / "img.png")

        class S3WithGet:
            def get_object_bytes(self, key):
                if "img.png" in key:
                    return b"\x89PNG\r\n"
                return None

        monkeypatch.setattr(
            UniversalFileHandler,
            "_get_s3_service",
            staticmethod(lambda: S3WithGet()),
        )
        out = UniversalFileHandler.read_bytes(file_path)
        assert out == b"\x89PNG\r\n"

    def test_getsize_s3_first(self, tmp_path, monkeypatch):
        """getsize() returns size from S3 metadata when available."""
        data_root = tmp_path / "data"
        data_root.mkdir()
        monkeypatch.setattr(path_helper, "get_app_dir", lambda _: str(data_root))
        file_path = str(data_root / "users" / "u" / "tasks" / "t1" / "file.bin")

        class S3WithMeta:
            def get_object_metadata(self, key, **_kwargs):
                if "file.bin" in key:
                    return {"size": 12345, "last_modified": None}
                return None

        monkeypatch.setattr(
            UniversalFileHandler,
            "_get_s3_service",
            staticmethod(lambda: S3WithMeta()),
        )
        assert UniversalFileHandler.getsize(file_path) == 12345

    def test_open_read_bytes(self, tmp_path, monkeypatch):
        """UniversalFileHandler.open('rb') reads from S3 first."""
        data_root = tmp_path / "data"
        data_root.mkdir()
        monkeypatch.setattr(path_helper, "get_app_dir", lambda _: str(data_root))
        file_path = str(data_root / "users" / "u" / "tasks" / "t1" / "data.bin")

        class S3WithGet:
            def get_object_bytes(self, key):
                if "data.bin" in key:
                    return b"binary content"
                return None

        monkeypatch.setattr(
            UniversalFileHandler,
            "_get_s3_service",
            staticmethod(lambda: S3WithGet()),
        )
        with UniversalFileHandler.open(file_path, "rb") as f:
            data = f.read()
        assert data == b"binary content"

    def test_write_bytes_then_upload(self, tmp_path, monkeypatch):
        """write_bytes() writes locally and calls upload_file."""
        data_root = tmp_path / "data"
        data_root.mkdir()
        (data_root / "users" / "u" / "tasks" / "t1").mkdir(parents=True)
        monkeypatch.setattr(path_helper, "get_app_dir", lambda _: str(data_root))
        file_path = str(data_root / "users" / "u" / "tasks" / "t1" / "out.bin")
        upload_called = []

        def capture_upload(path, content_type=None):
            upload_called.append((path, content_type))
            return True

        monkeypatch.setattr(UniversalFileHandler, "upload_file", staticmethod(capture_upload))
        result = UniversalFileHandler.write_bytes(file_path, b"data", content_type="application/octet-stream")
        assert result is True
        assert path_helper.os.path.isfile(file_path)
        with open(file_path, "rb") as f:
            assert f.read() == b"data"
        assert len(upload_called) == 1
        assert upload_called[0][0] == file_path

    def test_write_file_forwards_content_type_to_s3_upload(self, tmp_path, monkeypatch):
        data_root = tmp_path / "data"
        task_dir = data_root / "users" / "u" / "tasks" / "t1"
        task_dir.mkdir(parents=True)
        monkeypatch.setattr(path_helper, "get_app_dir", lambda _: str(data_root))
        monkeypatch.setattr(path_helper, "use_object_storage", lambda: True)
        uploads: list[tuple[str, str | None]] = []

        class UploadService:
            def upload_file(self, local_file_path, destination_key, content_type=None):
                uploads.append((destination_key, content_type))
                return True

        monkeypatch.setattr(
            UniversalFileHandler,
            "_get_s3_service",
            staticmethod(lambda: UploadService()),
        )
        file_path = task_dir / "note.md"

        assert UniversalFileHandler.write_file(
            str(file_path),
            "# note",
            require_s3_sync=True,
            content_type="text/markdown; charset=utf-8",
        )
        assert uploads == [("users/u/tasks/t1/note.md", "text/markdown; charset=utf-8")]
        assert file_path.read_text(encoding="utf-8") == "# note"

    @pytest.mark.parametrize("name", ["note.md", "长" * 82 + "x.md"])
    def test_write_file_preserves_existing_content_when_replace_fails(self, tmp_path, monkeypatch, name):
        """An interrupted replacement must leave the previous file intact."""
        data_root = tmp_path / "data"
        task_dir = data_root / "users" / "u" / "tasks" / "t1"
        task_dir.mkdir(parents=True)
        monkeypatch.setattr(path_helper, "get_app_dir", lambda _: str(data_root))
        monkeypatch.setattr(UniversalFileHandler, "upload_file", staticmethod(lambda *_args, **_kwargs: True))

        file_path = task_dir / name
        file_path.write_text("previous note", encoding="utf-8")
        replacements = []

        def fail_replace(source, destination):
            replacements.append((source, destination))
            raise OSError("simulated replacement failure")

        monkeypatch.setattr(path_helper.os, "replace", fail_replace)

        assert UniversalFileHandler.write_file(str(file_path), "replacement note") is False
        (source, destination), = replacements
        assert path_helper.os.path.dirname(source) == str(task_dir)
        assert destination == str(file_path)
        assert file_path.read_text(encoding="utf-8") == "previous note"
        assert list(task_dir.glob(".*.tmp")) == []

    def test_write_file_preserves_existing_content_when_required_upload_fails(self, tmp_path, monkeypatch):
        """A required S3 upload failure must not replace the previous file."""
        data_root = tmp_path / "data"
        task_dir = data_root / "users" / "u" / "tasks" / "t1"
        task_dir.mkdir(parents=True)
        monkeypatch.setattr(path_helper, "get_app_dir", lambda _: str(data_root))
        monkeypatch.setattr(path_helper, "use_object_storage", lambda: True)

        class FailedUploadService:
            def upload_file(self, _local_file_path, _destination_key):
                return False

        monkeypatch.setattr(
            UniversalFileHandler,
            "_get_s3_service",
            staticmethod(lambda: FailedUploadService()),
        )

        file_path = task_dir / "note.md"
        file_path.write_text("previous note", encoding="utf-8")

        assert UniversalFileHandler.write_file(
            str(file_path),
            "replacement note",
            require_s3_sync=True,
        ) is False
        assert file_path.read_text(encoding="utf-8") == "previous note"
        assert list(task_dir.glob(".*.tmp")) == []


def test_reserve_local_space_holds_written_bytes_and_cleans_up(tmp_path):
    target = tmp_path / "knowledge" / "explanations" / "point.json"

    with UniversalFileHandler.reserve_local_space(str(target), 150_000):
        staged = list(target.parent.glob(".skiplec-*.tmp"))
        assert len(staged) == 1 and staged[0].stat().st_size == 150_000
    assert list(target.parent.glob(".skiplec-*.tmp")) == []

    with pytest.raises(RuntimeError):
        with UniversalFileHandler.reserve_local_space(str(target), 4096):
            raise RuntimeError("leave the block")
    assert list(target.parent.glob(".skiplec-*.tmp")) == []


def test_reserve_local_space_reports_a_full_disk_and_cleans_up(tmp_path, monkeypatch):
    target = tmp_path / "knowledge" / "explanations" / "point.json"

    def full(_descriptor):
        raise OSError(errno.ENOSPC, "No space left on device")

    monkeypatch.setattr(path_helper.os, "fsync", full)

    with pytest.raises(StorageWriteError):
        with UniversalFileHandler.reserve_local_space(str(target), 4096):
            pass
    assert list(target.parent.glob(".skiplec-*.tmp")) == []
