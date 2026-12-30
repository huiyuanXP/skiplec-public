"""Write a whole-note generation back against the version the generation started from.

A whole-note generation runs for minutes while the user may keep editing. The draft is written
as the current note only while the stored version still equals ``base_version`` (or already
holds this exact draft as ``base_version + 1`` after an interrupted write). Otherwise the
user's body, file name and version stay current, and the draft is stored as a superseded
``user:generate`` version with its acceptance report. Repeating the same save records one
history version and never creates a second copy.
"""

from __future__ import annotations

import hashlib
import os
from collections.abc import Callable
from dataclasses import dataclass
from typing import Any

from app.kernel.artifact_legacy import record_note_final
from app.kernel.artifacts import current_write_context, get_artifact_store, workspace_for_task_folder
from app.notes import note_helpers, note_store

KEPT_CURRENT_MESSAGE = (
    "You edited this note while it was being generated, so your text stays. "
    "The generated version is in version history."
)


@dataclass(frozen=True)
class GeneratedSave:
    version: int
    file_name: str
    kept_current: bool


def _replaced_file(current_file: str, file_name: str) -> tuple[str, ...]:
    """The current markdown file a markdown target replaces; an HTML target leaves it alone."""
    both_markdown = current_file.lower().endswith(".md") and file_name.lower().endswith(".md")
    return (current_file,) if both_markdown and current_file != file_name else ()


def _generated_version_recorded(username: str, task_id: str, content: str) -> bool:
    task_folder = note_helpers.resolve_user_task_folder(username, task_id)
    workspace = workspace_for_task_folder(task_folder)
    digest = hashlib.sha256(content.encode("utf-8")).hexdigest()
    return any(
        artifact.producer == "user:generate"
        and artifact.status in {"accepted", "superseded"}
        and (artifact.content_ref or {}).get("sha256") == digest
        for artifact in get_artifact_store().history(workspace, "note.final", "note")
    )


def _record_superseded_generation(
    username: str,
    task_id: str,
    content: str,
    *,
    file_name: str,
    acceptance: dict[str, Any] | None,
) -> None:
    task_folder = note_helpers.resolve_user_task_folder(username, task_id)
    context = current_write_context()
    record_note_final(
        task_folder,
        content,
        file_name=file_name,
        producer="user:generate",
        force_new=True,
        status="superseded",
        acceptance=acceptance,
        writer_type=context.writer_type if context else "user",
        writer_id=context.writer_id if context else username,
        run_id=context.run_id if context else None,
    )


def save_generated_note(
    username: str,
    task_id: str,
    content: str,
    *,
    base_version: int,
    file_name: str = "note.md",
    language: str | None = None,
    before_replace: Callable[[], None] | None = None,
) -> GeneratedSave:
    note_store._validate_task_id(task_id)
    note_store._validate_file_name(file_name)
    acceptance: dict[str, Any] | None = None
    acceptance_ready = False
    while True:
        continue_from_base = False
        old_files: tuple[str, ...] = ()
        with note_store.note_lock(username, task_id):
            current = note_store.read_current_note(username, task_id)
            version = current.version if current is not None else note_store.current_note_version(username, task_id)
            current_file = current.file_name if current is not None else note_store._find_current_note_file(username, task_id)
            current_content = current.content if current is not None else None
            target_content = (
                current_content
                if file_name == current_file
                else note_store._read_note_content(username, task_id, file_name)
            )
            continue_from_base = version == base_version or (
                version == base_version + 1 and target_content == content
            )
            if continue_from_base:
                old_files = _replaced_file(current_file, file_name)
            elif current_content == content:
                return GeneratedSave(version=version, file_name=current_file, kept_current=False)
            elif acceptance_ready:
                if before_replace is not None:
                    before_replace()
                if not _generated_version_recorded(username, task_id, content):
                    history_file = (
                        current_file
                        if os.path.splitext(current_file)[1].lower() == os.path.splitext(file_name)[1].lower()
                        else file_name
                    )
                    _record_superseded_generation(
                        username,
                        task_id,
                        content,
                        file_name=history_file,
                        acceptance=acceptance,
                    )
                return GeneratedSave(version=version, file_name=current_file, kept_current=True)
        if continue_from_base:
            try:
                saved = note_store.save_note(
                    username,
                    task_id,
                    content,
                    source="generate",
                    file_name=file_name,
                    resume_from_version=base_version,
                    remove_file_names=old_files,
                    before_replace=before_replace,
                    language=language,
                )
            except note_store.NoteVersionConflict:
                continue
            return GeneratedSave(version=saved.version, file_name=saved.file_name, kept_current=False)
        task_folder = note_helpers.resolve_user_task_folder(username, task_id)
        acceptance = note_store._generated_note_acceptance(
            task_folder,
            content,
            source="generate",
            target_file=file_name,
            language=language,
            reuse_existing=True,
        )
        acceptance_ready = True
