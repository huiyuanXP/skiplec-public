"""Draft files kept through a stepwise regeneration until the note is saved.

A run stores its selected actions in ``run.json`` and keeps paid results under
``{task_folder}/.regenerate/``. Image descriptions stay until their source commits.
Outline, chapter and repair results stay until the note commits.
"""

from __future__ import annotations

import os
import re
import shutil
import threading
from typing import Any

from pydantic import BaseModel, Field

from app.shared.logger import get_logger
from app.shared.path_helper import StorageWriteError, UniversalFileHandler
from app.shared.task_folders import DRAFT_DIR

logger = get_logger(__name__)

IMAGE_PATTERNS = {"slides_img": "page_*.png", "frames": "frame_*.jpg"}
_RUN_FILE = "run.json"
_CHAPTER_META = re.compile(r"^ch_(\d+)\.meta\.json$")
_RUN_LOCK = threading.Lock()


def draft_dir(task_folder: str) -> str:
    return os.path.join(task_folder, DRAFT_DIR)


class DraftRun(BaseModel):
    """The plan and model settings of an unfinished regeneration run."""

    steps: dict[str, str]
    model: str
    provider: str
    language: str | None = None
    chapters: list[int] = Field(default_factory=list)


def _run_path(task_folder: str) -> str:
    return os.path.join(draft_dir(task_folder), _RUN_FILE)


def save_run(task_folder: str, run: DraftRun) -> None:
    """Write ``run.json``; a failed write raises so paid work does not start."""
    UniversalFileHandler.write_checkpoint(_run_path(task_folder), run.model_dump_json(indent=2))


def load_run(task_folder: str) -> DraftRun | None:
    """The saved run, or None when it is missing or unreadable as a run; a storage fault raises."""
    try:
        raw = UniversalFileHandler.read_current_file(_run_path(task_folder))
        return DraftRun.model_validate_json(raw) if raw else None
    except ValueError:
        return None


def record_chapter(task_folder: str, chapter_id: int) -> None:
    """Add ``chapter_id`` to the run's finished chapters; a failed write only logs a warning."""
    with _RUN_LOCK:
        try:
            run = load_run(task_folder)
            if run is None:
                logger.warning(
                    "Could not record finished chapter %s: no readable run under %s",
                    chapter_id,
                    draft_dir(task_folder),
                )
                return
            if chapter_id in run.chapters:
                return
            save_run(
                task_folder,
                run.model_copy(update={"chapters": sorted([*run.chapters, chapter_id])}),
            )
        except Exception as exc:
            logger.warning(
                "Could not record finished chapter %s for %s: %s", chapter_id, task_folder, exc
            )


def finished_chapters(task_folder: str, model: str) -> list[int]:
    """Ids of the chapters this run finished under ``model`` whose draft pair still matches."""
    paths = UniversalFileHandler.list_files(draft_dir(task_folder), "ch_*.meta.json", strict=True)
    run = load_run(task_folder)
    if run is None or run.model != model:
        return []
    waiting = set(run.chapters)
    if not waiting:
        return []
    chapter_ids: set[int] = set()
    for meta_path in paths:
        match = _CHAPTER_META.match(os.path.basename(meta_path))
        if match and int(match.group(1)) in waiting and _drafted_by(meta_path, model):
            chapter_ids.add(int(match.group(1)))
    return sorted(chapter_ids)


def _drafted_by(meta_path: str, model: str) -> bool:
    body_path = f"{meta_path.removesuffix('.meta.json')}.md"

    def accept(_markdown: str, meta: dict[str, Any]) -> bool | None:
        return True if meta.get("model") == model else None

    return bool(UniversalFileHandler.load_checkpoint_pair(body_path, meta_path, accept))


def clear(task_folder: str, image_dir: str | None = None, *, strict: bool = False) -> None:
    """Clear one committed source or the whole run from local and object storage."""
    directory = draft_dir(task_folder)
    if image_dir is not None:
        directory = os.path.join(directory, image_dir)
    try:
        for relative in list(UniversalFileHandler.list_tree(directory)):
            path = os.path.join(directory, relative)
            if strict:
                if not UniversalFileHandler.remove(path, strict=True):
                    raise StorageWriteError(f"Could not remove {os.path.basename(path)}; try again later")
            else:
                UniversalFileHandler.remove(path)
    except Exception as exc:
        if strict:
            raise
        logger.warning("Could not remove regeneration draft files under %s: %s", directory, exc)
    if strict:
        try:
            shutil.rmtree(directory)
        except FileNotFoundError:
            pass
    else:
        shutil.rmtree(directory, ignore_errors=True)
