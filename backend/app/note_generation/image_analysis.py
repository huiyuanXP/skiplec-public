"""
Image file enumeration helper.

Used by the PictureProcessingAgent orchestrator.
"""

import os
from collections.abc import Callable

from app.shared.logger import get_logger
from app.shared.path_helper import UniversalFileHandler

logger = get_logger(__name__)


def get_image_files(folder_path: str, splitter: Callable[[str], tuple[int, str] | None]) -> list[str]:
    """Get all matching image files in a folder and sort them by numeric key.

    Uses UniversalFileHandler.list_files() to discover files from both
    local disk and S3. An unlistable store raises StorageReadError, because a
    partial listing would drop pages from the saved results.
    """
    all_paths = UniversalFileHandler.list_files(folder_path, strict=True)
    files = []

    for full_path in all_paths:
        filename = os.path.basename(full_path)
        result = splitter(filename)
        if result:
            files.append(result)

    # Sort by numeric key
    files.sort(key=lambda x: x[0])
    return [os.path.join(folder_path, f[1]) for f in files]
