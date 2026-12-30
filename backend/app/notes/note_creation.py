"""Create a standalone Markdown note from generated content on either persistence backend."""

from __future__ import annotations

import os
from dataclasses import dataclass
from uuid import uuid4

from sqlmodel import Session

from app.core.config import settings
from app.core.db import engine
from app.core.db_models import TaskJob
from app.notes import search_index
from app.notes.note_helpers import _sanitize_note_filename, sanitize_note_display_name
from app.notes.share_helpers import save_imported_note
from app.persistence import task_jobs as data_api_tasks
from app.shared.path_helper import UniversalFileHandler
from app.shared.user_paths import resolve_user_task_folder


class NoteCreationError(RuntimeError):
    """A generated note could not be stored."""


@dataclass(frozen=True)
class CreatedNote:
    task_id: str
    file_name: str
    title: str


def _data_api_runtime() -> bool:
    return settings.PERSISTENCE_BACKEND.strip().lower() == "data_api"


def create_markdown_note(
    *,
    username: str,
    clerk_user_id: str,
    title: str,
    content: str,
    source_conversation_id: str,
) -> CreatedNote:
    """Write a new Markdown note under the user's task folder, index it and register its task row."""
    task_id = f"chat-{uuid4().hex[:12]}"
    display_name = sanitize_note_display_name(title)
    file_name = _sanitize_note_filename(display_name)
    task_dir = resolve_user_task_folder(username, task_id)
    note_path = os.path.join(task_dir, file_name)
    version_path = os.path.join(task_dir, ".note_version")

    try:
        save_imported_note(username, task_id, file_name, content)
        if _data_api_runtime():
            data_api_tasks.create_exported_note_task(
                task_id=task_id,
                clerk_user_id=clerk_user_id,
                display_name=display_name,
                source_conversation_id=source_conversation_id,
            )
        else:
            with Session(engine) as session:
                session.add(
                    TaskJob(
                        id=task_id,
                        clerk_user_id=clerk_user_id,
                        type="note",
                        status="completed",
                        short_id=task_id,
                        display_name=display_name,
                        result={"exported_from_conversation": source_conversation_id},
                    )
                )
                session.commit()
    except Exception as exc:
        UniversalFileHandler.remove(note_path)
        UniversalFileHandler.remove(version_path)
        search_index.sync_projection(search_index.delete_note, username, task_id)
        raise NoteCreationError("Could not save the exported note") from exc
    return CreatedNote(task_id=task_id, file_name=file_name, title=display_name)
