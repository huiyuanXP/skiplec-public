"""
Welcome Note Service

Creates a welcome note for new users (registered or guest) to guide them
through using the Study With LLM application.
"""

import os
from pathlib import Path

from app.notes.note_helpers import _is_note_file
from app.shared.logger import get_logger
from app.shared.path_helper import UniversalFileHandler
from app.shared.user_paths import (
    get_user_app_dir,
    get_user_tasks_dir,
    validate_username,
)

logger = get_logger(__name__)


def _welcome_event(action: str, outcome: str, **fields: object) -> dict[str, object]:
    return {
        "event_domain": "identity",
        "event_action": action,
        "event_outcome": outcome,
        "fields": fields,
    }


# Path to the welcome note template (relative to this file)
_TEMPLATE_DIR = Path(__file__).parent.parent / "static" / "welcome_notes"
_TEMPLATE_FILE = _TEMPLATE_DIR / "welcome_note.html"


class WelcomeNoteService:
    """
    Service for creating welcome notes for new users.

    The welcome note is a bilingual (English/Chinese) HTML guide that helps
    users understand how to use the application.
    """

    # Fixed folder name for welcome note
    WELCOME_FOLDER_NAME = "welcome"
    WELCOME_FILE_NAME = "welcome_note.html"

    def __init__(self):
        self._template_content: str | None = None

    def _load_template(self) -> str:
        """Load the welcome note template from static files."""
        if self._template_content is not None:
            return self._template_content

        if not _TEMPLATE_FILE.exists():
            logger.error(
                "Welcome note template not found",
                extra=_welcome_event(
                    "welcome_note_template_load",
                    "failure",
                    file_path=str(_TEMPLATE_FILE),
                ),
            )
            raise FileNotFoundError(f"Welcome note template not found: {_TEMPLATE_FILE}")

        with open(_TEMPLATE_FILE, encoding="utf-8") as f:
            self._template_content = f.read()

        return self._template_content

    def _user_has_notes_local(self, username: str) -> bool:
        """Check if user has notes in local storage.

        New path structure: backend/data/users/{username}/tasks/{task_id}/files/{file}
        """
        task_base_dir = get_user_tasks_dir(username)

        if not os.path.exists(task_base_dir):
            return False

        try:
            for task_id in os.listdir(task_base_dir):
                task_dir = os.path.join(task_base_dir, task_id)
                if not os.path.isdir(task_dir):
                    continue

                for file_name in os.listdir(task_dir):
                    if _is_note_file(file_name):
                        logger.debug(
                            "Existing local welcome note found",
                            extra=_welcome_event(
                                "welcome_note_exists",
                                "success",
                                username=username,
                                filename=file_name,
                            ),
                        )
                        return True
        except OSError:
            logger.warning(
                "Welcome note local storage check failed",
                exc_info=True,
                extra=_welcome_event("welcome_note_exists", "failure", username=username),
            )
            return False

        return False

    def user_has_notes(self, username: str) -> bool:
        """
        Check whether locally cached user data contains any HTML notes.

        Args:
            username: The username to check

        Returns:
            True if the user has at least one HTML note, False otherwise
        """
        username = validate_username(username)

        return self._user_has_notes_local(username)

    def create_welcome_note(self, username: str) -> bool:
        """
        Create or repair the user's welcome note at a deterministic key.

        New path structure:
        - Local: backend/data/users/{username}/tasks/welcome/welcome_note.html
        - S3: users/{username}/tasks/welcome/welcome_note.html

        Args:
            username: The username to create the welcome note for

        Returns:
            True if the local write succeeded, False otherwise. Object storage
            upload remains best-effort and is retried by every replay.
        """
        try:
            username = validate_username(username)

            template_content = self._load_template()
            welcome_task_dir = get_user_app_dir(username, f"tasks/{self.WELCOME_FOLDER_NAME}")
            welcome_file_path = os.path.join(welcome_task_dir, self.WELCOME_FILE_NAME)
            written = UniversalFileHandler.write_file(welcome_file_path, template_content)
            logger.info(
                "Welcome note repaired" if written else "Welcome note repair failed",
                extra=_welcome_event(
                    "welcome_note_repair",
                    "success" if written else "failure",
                    username=username,
                    file_path=welcome_file_path,
                ),
            )
            return written

        except FileNotFoundError:
            logger.error(
                "Welcome note template not found",
                exc_info=True,
                extra=_welcome_event("welcome_note_create", "failure", username=username),
            )
            return False
        except ValueError:
            logger.error(
                "Welcome note username validation failed",
                exc_info=True,
                extra=_welcome_event("welcome_note_create", "failure", username=username),
            )
            return False
        except Exception:
            logger.error(
                "Welcome note creation failed",
                exc_info=True,
                extra=_welcome_event("welcome_note_create", "failure", username=username),
            )
            return False


# Singleton instance for convenience
_welcome_note_service: WelcomeNoteService | None = None


def get_welcome_note_service() -> WelcomeNoteService:
    """Get the singleton WelcomeNoteService instance."""
    global _welcome_note_service
    if _welcome_note_service is None:
        _welcome_note_service = WelcomeNoteService()
    return _welcome_note_service
