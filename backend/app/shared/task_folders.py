"""Work directory names and folder resolution shared by parsing and note generation."""

import os

MEDIA_STAGING_PREFIX = ".skiplec-"
STEPWISE_STAGING_DIR = ".stepwise"
DRAFT_DIR = ".regenerate"


def note_folder(base_dir: str) -> str:
    """The note task folder that owns a recording's files.

    Stepwise regeneration run in ``<note>/.stepwise/<source task>`` still keeps its
    paid chunk results and lock in the note folder, so a retry reuses them.
    """
    trimmed = base_dir.rstrip("/\\")
    parent = os.path.dirname(trimmed)
    if os.path.basename(parent) == STEPWISE_STAGING_DIR:
        return os.path.dirname(parent)
    return base_dir
