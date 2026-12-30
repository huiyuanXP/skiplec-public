"""Usernames and task folders resolve to paths inside the user's own directory."""

import os

import pytest

from app.shared.user_paths import (
    get_user_app_dir,
    get_user_base_dir,
    get_user_tasks_dir,
    is_path_within_directory,
    resolve_user_task_folder,
    validate_username,
)


class TestValidateUsername:
    def test_validate_username_with_valid_alphanumeric(self):
        """Given valid alphanumeric username, should return the username."""
        # Arrange
        username = "testuser"

        # Act
        result = validate_username(username)

        # Assert
        assert result == "testuser"

    def test_validate_username_with_numbers_and_underscores(self):
        """Given username with numbers and underscores, should return the username."""
        # Arrange
        username = "user_123"

        # Act
        result = validate_username(username)

        # Assert
        assert result == "user_123"

    def test_validate_username_with_hyphens(self):
        """Given username with hyphens, should return the username."""
        # Arrange
        username = "john-doe"

        # Act
        result = validate_username(username)

        # Assert
        assert result == "john-doe"

    def test_validate_username_with_leading_whitespace_trims(self):
        """Given username with leading whitespace, should trim and validate."""
        # Arrange
        username = "  validuser"

        # Act
        result = validate_username(username)

        # Assert
        assert result == "validuser"

    def test_validate_username_too_short_raises_error(self):
        """Given username shorter than 3 characters, should raise ValueError."""
        # Arrange
        username = "ab"

        # Act & Assert
        with pytest.raises(ValueError) as exc_info:
            validate_username(username)
        assert "Invalid username" in str(exc_info.value)

    def test_validate_username_too_long_raises_error(self):
        """Given username longer than 32 characters, should raise ValueError."""
        # Arrange
        username = "a" * 33

        # Act & Assert
        with pytest.raises(ValueError) as exc_info:
            validate_username(username)
        assert "Invalid username" in str(exc_info.value)

    def test_validate_username_starts_with_underscore_raises_error(self):
        """Given username starting with underscore, should raise ValueError."""
        # Arrange
        username = "_invaliduser"

        # Act & Assert
        with pytest.raises(ValueError) as exc_info:
            validate_username(username)
        assert "Invalid username" in str(exc_info.value)

    def test_validate_username_with_special_chars_raises_error(self):
        """Given username with special characters, should raise ValueError."""
        # Arrange
        username = "user@name"

        # Act & Assert
        with pytest.raises(ValueError) as exc_info:
            validate_username(username)
        assert "Invalid username" in str(exc_info.value)

    def test_validate_username_empty_raises_error(self):
        """Given empty username, should raise ValueError."""
        # Arrange
        username = ""

        # Act & Assert
        with pytest.raises(ValueError) as exc_info:
            validate_username(username)
        assert "Invalid username" in str(exc_info.value)

    def test_validate_username_rejects_canonical_users_root(self):
        """Given the shared users directory name, validation must reject it."""
        with pytest.raises(ValueError) as exc_info:
            validate_username("users")
        assert "Invalid username" in str(exc_info.value)


class TestGetUserBaseDir:
    def test_get_user_base_dir_uses_new_structure(self):
        """Given valid username, should return path containing users/{username}."""
        # Arrange
        username = "testuser"

        # Act
        result = get_user_base_dir(username)

        # Assert
        # Normalize path separators for cross-platform testing
        normalized_result = result.replace("\\", "/")
        assert "users" in normalized_result
        assert "users/testuser" in normalized_result

    def test_get_user_base_dir_does_not_use_old_format(self):
        """Given valid username, should NOT return old format (direct username folder)."""
        # Arrange
        username = "testuser"

        # Act
        result = get_user_base_dir(username)

        # Assert
        # The old format was: backend/data/{username}
        # The new format is: backend/data/users/{username}
        # Ensure the path doesn't end with just /{username} without /users/ prefix
        normalized_result = result.replace("\\", "/")
        # Check that "users/" appears before the username
        assert "/users/" in normalized_result or normalized_result.startswith("users/")

    def test_get_user_base_dir_returns_absolute_path(self):
        """Given valid username, should return an absolute path."""
        # Arrange
        username = "testuser"

        # Act
        result = get_user_base_dir(username)

        # Assert
        assert os.path.isabs(result)

    def test_get_user_base_dir_creates_directory(self):
        """Given valid username, should create the directory if it doesn't exist."""
        # Arrange
        username = "testuser"

        # Act
        result = get_user_base_dir(username)

        # Assert
        assert os.path.isdir(result)

    def test_get_user_base_dir_with_invalid_username_raises_error(self):
        """Given invalid username, should raise ValueError."""
        # Arrange
        username = "ab"  # Too short

        # Act & Assert
        with pytest.raises(ValueError) as exc_info:
            get_user_base_dir(username)
        assert "Invalid username" in str(exc_info.value)


class TestGetUserAppDir:
    def test_get_user_app_dir_with_empty_subdir(self):
        """Given empty subdir, should return user's base directory."""
        # Arrange
        username = "testuser"

        # Act
        result = get_user_app_dir(username, "")

        # Assert
        normalized_result = result.replace("\\", "/")
        assert "users/testuser" in normalized_result

    def test_get_user_app_dir_normalizes_task_to_tasks(self):
        """Given subdir 'task', should convert to 'tasks' in path."""
        # Arrange
        username = "john"

        # Act
        result = get_user_app_dir(username, "task")

        # Assert
        normalized_result = result.replace("\\", "/")
        # Should contain "tasks" not "task"
        assert "users/john/tasks" in normalized_result
        # Ensure it's not the old single "task" format
        assert normalized_result.endswith("/tasks") or "/tasks/" in normalized_result

    def test_get_user_app_dir_normalizes_task_prefix_to_tasks(self):
        """Given subdir starting with 'task/', should convert to 'tasks/'."""
        # Arrange
        username = "john"

        # Act
        result = get_user_app_dir(username, "task/abc")

        # Assert
        normalized_result = result.replace("\\", "/")
        assert "users/john/tasks/abc" in normalized_result

    def test_get_user_app_dir_preserves_tasks_plural(self):
        """Given subdir 'tasks', should keep it as 'tasks'."""
        # Arrange
        username = "testuser"

        # Act
        result = get_user_app_dir(username, "tasks")

        # Assert
        normalized_result = result.replace("\\", "/")
        assert "users/testuser/tasks" in normalized_result

    def test_get_user_app_dir_with_other_subdirs(self):
        """Given non-task subdir, should preserve the subdir name."""
        # Arrange
        username = "testuser"

        # Act
        result = get_user_app_dir(username, "notes")

        # Assert
        normalized_result = result.replace("\\", "/")
        assert "users/testuser/notes" in normalized_result

    def test_get_user_app_dir_handles_backslashes(self):
        """Given subdir with backslashes (Windows), should normalize to forward slashes."""
        # Arrange
        username = "testuser"

        # Act
        result = get_user_app_dir(username, "task\\subfolder")

        # Assert
        normalized_result = result.replace("\\", "/")
        # Should normalize "task" to "tasks" and handle backslash
        assert "users/testuser/tasks/subfolder" in normalized_result

    def test_get_user_app_dir_strips_leading_slashes(self):
        """Given subdir with leading slashes, should strip them."""
        # Arrange
        username = "testuser"

        # Act
        result = get_user_app_dir(username, "/task/abc")

        # Assert
        normalized_result = result.replace("\\", "/")
        assert "users/testuser/tasks/abc" in normalized_result

    def test_get_user_app_dir_returns_absolute_path(self):
        """Given valid inputs, should return an absolute path."""
        # Arrange
        username = "testuser"

        # Act
        result = get_user_app_dir(username, "task")

        # Assert
        assert os.path.isabs(result)


class TestGetUserTasksDir:
    def test_get_user_tasks_dir_uses_new_structure(self):
        """Given valid username, should return path containing users/{username}/tasks."""
        # Arrange
        username = "testuser"

        # Act
        result = get_user_tasks_dir(username)

        # Assert
        normalized_result = result.replace("\\", "/")
        assert "users/testuser/tasks" in normalized_result

    def test_get_user_tasks_dir_uses_plural_tasks(self):
        """Given valid username, should use 'tasks' (plural) not 'task' (singular)."""
        # Arrange
        username = "testuser"

        # Act
        result = get_user_tasks_dir(username)

        # Assert
        normalized_result = result.replace("\\", "/")
        # Should end with "tasks" or have "tasks" before further path
        assert (
            normalized_result.endswith("/tasks")
            or "/tasks/" in normalized_result
            or normalized_result.endswith("/tasks/")
        )

    def test_get_user_tasks_dir_does_not_use_old_task_singular(self):
        """Given valid username, should NOT use old 'task' (singular) format."""
        # Arrange
        username = "testuser"

        # Act
        result = get_user_tasks_dir(username)

        # Assert
        normalized_result = result.replace("\\", "/")
        # The old format was: backend/data/{username}/task
        # Should NOT be the old format
        # Check that "tasks" appears, not just "task"
        path_parts = normalized_result.split("/")
        assert "tasks" in path_parts
        # And it should be in the new structure with "users" prefix
        assert "users" in path_parts

    def test_get_user_tasks_dir_returns_absolute_path(self):
        """Given valid username, should return an absolute path."""
        # Arrange
        username = "testuser"

        # Act
        result = get_user_tasks_dir(username)

        # Assert
        assert os.path.isabs(result)

    def test_get_user_tasks_dir_creates_directory(self):
        """Given valid username, should create the directory if it doesn't exist."""
        # Arrange
        username = "testuser"

        # Act
        result = get_user_tasks_dir(username)

        # Assert
        assert os.path.isdir(result)


class TestIsPathWithinDirectory:
    def test_is_path_within_directory_child_within_parent(self):
        """Given child path within parent, should return True."""
        # Arrange
        parent = "/home/user/data"
        child = "/home/user/data/subfolder/file.txt"

        # Act
        result = is_path_within_directory(child, parent)

        # Assert
        assert result is True

    def test_is_path_within_directory_equal_paths(self):
        """Given equal parent and child paths, should return True."""
        # Arrange
        parent = "/home/user/data"
        child = "/home/user/data"

        # Act
        result = is_path_within_directory(child, parent)

        # Assert
        assert result is True

    def test_is_path_within_directory_child_outside_parent(self):
        """Given child path outside parent, should return False."""
        # Arrange
        parent = "/home/user/data"
        child = "/home/user/other/file.txt"

        # Act
        result = is_path_within_directory(child, parent)

        # Assert
        assert result is False

    def test_is_path_within_directory_path_traversal_attempt(self):
        """Given path traversal attempt, should return False."""
        # Arrange
        parent = "/home/user/data"
        child = "/home/user/data/../other/file.txt"

        # Act
        result = is_path_within_directory(child, parent)

        # Assert
        assert result is False


class TestResolveUserTaskFolder:
    def test_resolve_user_task_folder_uses_new_structure(self):
        """Given valid inputs, should resolve to new path structure with users/{username}/tasks."""
        # Arrange
        username = "testuser"
        task_folder = "26-01-19-15-30"

        # Act
        result = resolve_user_task_folder(username, task_folder)

        # Assert
        normalized_result = result.replace("\\", "/")
        assert "users/testuser/tasks/26-01-19-15-30" in normalized_result

    def test_resolve_user_task_folder_returns_absolute_path(self):
        """Given valid inputs, should return an absolute path."""
        # Arrange
        username = "testuser"
        task_folder = "my-task-folder"

        # Act
        result = resolve_user_task_folder(username, task_folder)

        # Assert
        assert os.path.isabs(result)

    def test_resolve_user_task_folder_empty_task_folder_raises_error(self):
        """Given empty task folder, should raise ValueError."""
        # Arrange
        username = "testuser"
        task_folder = ""

        # Act & Assert
        with pytest.raises(ValueError) as exc_info:
            resolve_user_task_folder(username, task_folder)
        assert "task_folder is required" in str(exc_info.value)

    def test_resolve_user_task_folder_whitespace_only_raises_error(self):
        """Given whitespace-only task folder, should raise ValueError."""
        # Arrange
        username = "testuser"
        task_folder = "   "

        # Act & Assert
        with pytest.raises(ValueError) as exc_info:
            resolve_user_task_folder(username, task_folder)
        assert "task_folder is required" in str(exc_info.value)

    def test_resolve_user_task_folder_path_traversal_raises_error(self):
        """Given task folder with path traversal, should raise ValueError."""
        # Arrange
        username = "testuser"
        task_folder = "../../../etc/passwd"

        # Act & Assert
        with pytest.raises(ValueError) as exc_info:
            resolve_user_task_folder(username, task_folder)
        assert "Path traversal not allowed" in str(exc_info.value)

    def test_resolve_user_task_folder_double_dots_in_name_raises_error(self):
        """Given task folder containing '..' anywhere, should raise ValueError."""
        # Arrange
        username = "testuser"
        task_folder = "valid-folder/../evil"

        # Act & Assert
        with pytest.raises(ValueError) as exc_info:
            resolve_user_task_folder(username, task_folder)
        assert "Path traversal not allowed" in str(exc_info.value)

    def test_resolve_user_task_folder_invalid_username_raises_error(self):
        """Given invalid username, should raise ValueError."""
        # Arrange
        username = "ab"  # Too short
        task_folder = "valid-folder"

        # Act & Assert
        with pytest.raises(ValueError) as exc_info:
            resolve_user_task_folder(username, task_folder)
        assert "Invalid username" in str(exc_info.value)

    def test_resolve_user_task_folder_normalizes_task_to_tasks(self):
        """Should use 'tasks' (plural) directory, not 'task' (singular)."""
        # Arrange
        username = "testuser"
        task_folder = "my-folder"

        # Act
        result = resolve_user_task_folder(username, task_folder)

        # Assert
        normalized_result = result.replace("\\", "/")
        # Verify it uses "tasks" (plural) in the path
        assert "/tasks/" in normalized_result or normalized_result.endswith("/tasks")


class TestPathStructureConsistency:
    def test_user_base_dir_is_parent_of_tasks_dir(self):
        """get_user_base_dir should be a parent of get_user_tasks_dir."""
        # Arrange
        username = "testuser"

        # Act
        base_dir = get_user_base_dir(username)
        tasks_dir = get_user_tasks_dir(username)

        # Assert
        assert tasks_dir.startswith(base_dir)

    def test_user_app_dir_task_equals_tasks_dir(self):
        """get_user_app_dir with 'task' should equal get_user_tasks_dir."""
        # Arrange
        username = "testuser"

        # Act
        app_dir_task = get_user_app_dir(username, "task")
        tasks_dir = get_user_tasks_dir(username)

        # Assert
        assert app_dir_task == tasks_dir

    def test_resolve_task_folder_within_tasks_dir(self):
        """resolve_user_task_folder should return path within get_user_tasks_dir."""
        # Arrange
        username = "testuser"
        task_folder = "my-task-123"

        # Act
        tasks_dir = get_user_tasks_dir(username)
        resolved = resolve_user_task_folder(username, task_folder)

        # Assert
        assert resolved.startswith(tasks_dir)
        assert is_path_within_directory(resolved, tasks_dir)

    def test_all_functions_use_users_prefix(self):
        """All user path functions should include 'users' in the path structure."""
        # Arrange
        username = "testuser"

        # Act
        base_dir = get_user_base_dir(username).replace("\\", "/")
        app_dir = get_user_app_dir(username, "task").replace("\\", "/")
        tasks_dir = get_user_tasks_dir(username).replace("\\", "/")
        resolved = resolve_user_task_folder(username, "folder").replace("\\", "/")

        # Assert
        assert "/users/" in base_dir or base_dir.startswith("users/")
        assert "/users/" in app_dir or app_dir.startswith("users/")
        assert "/users/" in tasks_dir or tasks_dir.startswith("users/")
        assert "/users/" in resolved or resolved.startswith("users/")


def test_username_is_normalized():
    assert validate_username("  John-Doe_1") == "john-doe_1"


@pytest.mark.parametrize("username", ["ab", "a" * 33, "../x", "users"])
def test_unsafe_username_is_rejected(username):
    with pytest.raises(ValueError, match="Invalid username"):
        validate_username(username)


def test_path_outside_the_directory_is_detected():
    assert is_path_within_directory("/srv/data/sub/file.txt", "/srv/data")
    assert not is_path_within_directory("/srv/data/../other/file.txt", "/srv/data")


def test_task_folder_resolves_inside_the_users_tasks_directory():
    tasks = get_user_tasks_dir("testuser")

    assert tasks.replace("\\", "/").endswith("/users/testuser/tasks")
    assert resolve_user_task_folder("testuser", "my-task") == os.path.join(tasks, "my-task")
    assert get_user_app_dir("testuser", "task") == tasks


@pytest.mark.parametrize("task_folder", ["", "../../../etc/passwd"])
def test_unsafe_task_folder_is_rejected(task_folder):
    with pytest.raises(ValueError):
        resolve_user_task_folder("testuser", task_folder)
