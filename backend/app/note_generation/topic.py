"""The user's focus topic for one note, stored at the task folder root as ``.note_topic.json``.

Every generation path reads it from there, so first generation, outline review, chapter and stepwise
regeneration and copies of the note share one value. The root location keeps it outside ``note_parts/``,
which stepwise regeneration restores after a failed run.
"""

import json
import os

from app.shared.path_helper import UniversalFileHandler, get_app_path

TOPIC_FILE = ".note_topic.json"
TOPIC_MAX_CHARS = 200


def normalize(topic: str | None) -> str | None:
    """One line of at most ``TOPIC_MAX_CHARS`` characters; ``None`` when nothing is left."""
    return " ".join((topic or "").split())[:TOPIC_MAX_CHARS].rstrip() or None


def save_topic(task_folder: str, topic: str | None) -> None:
    """Store a non-empty topic; raises ``OSError`` when it cannot be stored."""
    normalized = normalize(topic)
    if normalized is None:
        return
    content = json.dumps({"topic": normalized}, ensure_ascii=False)
    path = os.path.join(task_folder, TOPIC_FILE)
    if not UniversalFileHandler.write_file(path, content, require_s3_sync=True):
        raise OSError("Could not save the note topic")


def _read(path: str) -> str | None:
    """File content, or ``None`` when the file is absent; every other failure raises."""
    if path.startswith(os.path.join(os.path.abspath(get_app_path()), "")):
        return UniversalFileHandler.read_file(path, strict=True)
    # A worker's downloaded copy of the task folder lives outside the data root and has no object key.
    try:
        with open(path, encoding="utf-8") as handle:  # local-ok: transient copy of the task folder
            return handle.read()
    except FileNotFoundError:
        return None


def load_topic(task_folder: str) -> str | None:
    """The stored topic, ``None`` for a note without one.

    A failed read or damaged content raises, so a generation never silently drops the topic.
    """
    path = os.path.abspath(os.path.join(task_folder, TOPIC_FILE))
    raw = _read(path)
    if raw is None:
        return None
    try:
        data = json.loads(raw)
    except ValueError as exc:
        raise ValueError(f"Damaged note topic file: {path}") from exc
    topic = data.get("topic") if isinstance(data, dict) else None
    if not isinstance(topic, str) or (normalized := normalize(topic)) is None:
        raise ValueError(f"Damaged note topic file: {path}")
    return normalized
