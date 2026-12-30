"""
User path utilities for secure per-user file operations.

Provides:
- Username validation for safe directory naming
- Per-user directory management
- Path traversal attack prevention

Moved from app.utils.user_paths to app.shared.user_paths during codebase restructuring.
"""

import os
import re
from pathlib import Path

from app.shared.path_helper import get_app_dir, get_app_path

# Username validation pattern: 3-32 chars, starts with alphanumeric
_USERNAME_PATTERN = re.compile(r"^[a-zA-Z0-9][a-zA-Z0-9_-]{2,31}$")
# `data/users` is the canonical root for every user, so it cannot also name one user.
_RESERVED_USERNAMES = frozenset({"users"})


# =============================================================================
# Username Validation
# =============================================================================


def validate_username(username: str) -> str:
    """
    Validate username for use as a directory name.

    Requirements:
    - 3-32 characters
    - Must start with a letter or number
    - Only letters, numbers, underscores, and hyphens allowed

    Raises:
        ValueError: If username is invalid
    """
    username = (username or "").strip().lower()
    if not _USERNAME_PATTERN.fullmatch(username) or username in _RESERVED_USERNAMES:
        raise ValueError(
            "Invalid username. Must be 3-32 chars, start with a letter/number, "
            "and contain only letters, numbers, underscores, or hyphens."
        )
    return username


# =============================================================================
# User Directory Functions
# =============================================================================


def get_user_base_dir(username: str) -> str:
    """
    Get (and create if needed) the base directory for a user.

    New path structure: backend/data/users/{username}

    Args:
        username: Validated username

    Returns:
        Absolute path to user's base directory
    """
    return get_app_dir(f"users/{validate_username(username)}")


def _clean_user_subdir(subdir: str) -> str:
    clean_subdir = subdir.strip().lstrip("/\\") if subdir else ""
    clean_subdir = clean_subdir.replace("\\", "/")
    if clean_subdir == "task" or clean_subdir.startswith("task/"):
        clean_subdir = "tasks" + clean_subdir[4:]
    return clean_subdir


def get_user_app_path(username: str, subdir: str = "") -> str:
    """
    Return a subdirectory path within a user's directory without creating it.

    New path structure: backend/data/users/{username}/{subdir}

    Special handling for 'task' or 'tasks' subdir:
    - 'task' -> 'tasks' (normalized to plural form)
    """
    clean_subdir = _clean_user_subdir(subdir)
    return get_app_path(os.path.join(f"users/{validate_username(username)}", clean_subdir))


def get_user_app_dir(username: str, subdir: str = "") -> str:
    """
    Get (and create if needed) a subdirectory within a user's directory.

    New path structure: backend/data/users/{username}/{subdir}

    Special handling for 'task' or 'tasks' subdir:
    - 'task' -> 'tasks' (normalized to plural form)

    Args:
        username: Validated username
        subdir: Optional subdirectory path (relative)

    Returns:
        Absolute path to the subdirectory
    """
    clean_subdir = _clean_user_subdir(subdir)
    return get_app_dir(os.path.join(f"users/{validate_username(username)}", clean_subdir))


def task_storage_prefixes(username: str) -> list[str]:
    """Account roots shared by task objects and their data-root-relative artifact workspaces."""
    return [f"users/{username}/tasks/", f"users/{username}/task/", f"{username}/task/"]


def is_task_folder_name(name: str) -> bool:
    """A single task directory segment, including readable names such as .week."""
    return bool(name) and name != "." and ".." not in name and "/" not in name and "\\" not in name


def get_user_tasks_dir(username: str) -> str:
    """
    Get (and create if needed) the tasks directory for a user.

    New path structure: backend/data/users/{username}/tasks

    Args:
        username: Validated username

    Returns:
        Absolute path to user's tasks directory
    """
    return get_user_app_dir(username, "tasks")


# =============================================================================
# Path Security Functions
# =============================================================================


def is_path_within_directory(child_path: str, parent_path: str) -> bool:
    """
    Check if a path is within or equal to a parent directory.

    This is a security function to prevent path traversal attacks.

    Args:
        child_path: Path to check
        parent_path: Parent directory that should contain child_path

    Returns:
        True if child_path is within parent_path, False otherwise
    """
    try:
        child_resolved = Path(child_path).resolve()
        parent_resolved = Path(parent_path).resolve()
        return parent_resolved == child_resolved or parent_resolved in child_resolved.parents
    except (ValueError, OSError):
        return False


# Backward compatibility alias
_is_within_dir = is_path_within_directory


def resolve_user_task_folder(username: str, task_folder_input: str) -> str:
    """
    Securely resolve a task folder path within a user's task directory.

    New path structure: backend/data/users/{username}/tasks/{task_folder}

    Prevents path traversal attacks by ensuring the resolved path
    stays within the user's task directory.

    Args:
        username: The username
        task_folder_input: Task folder identifier or path

    Returns:
        Absolute resolved path to the task folder

    Raises:
        ValueError: If task_folder is empty or resolves outside user's task directory
    """
    username = validate_username(username)
    # get_user_app_dir with "task" normalizes to "tasks".
    base_task_dir = Path(get_user_app_dir(username, "task")).resolve()

    raw_input = (task_folder_input or "").strip()
    if not raw_input:
        raise ValueError("task_folder is required")

    # Reject inputs with obvious path traversal attempts
    if ".." in raw_input:
        raise ValueError("Path traversal not allowed in task_folder")

    # Resolve the candidate path
    if os.path.isabs(raw_input):
        candidate = Path(raw_input).resolve()
    else:
        candidate = Path(base_task_dir / raw_input).resolve()

    # Security check: ensure path is within user's task directory
    if not is_path_within_directory(str(candidate), str(base_task_dir)):
        raise ValueError("task_folder must be within the current user's task directory")

    return str(candidate)
