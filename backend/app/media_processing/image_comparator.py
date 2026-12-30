import os
from dataclasses import dataclass, field

import imagehash
from PIL import Image

from app.media_processing.frame_names import frame_seconds
from app.shared.logger import get_logger
from app.shared.path_helper import UniversalFileHandler

logger = get_logger(__name__)

_IMAGE_EXTENSIONS = (".png", ".jpg", ".jpeg", ".bmp", ".gif")

# Largest perceptual-hash distance at which an image counts as a repeat of the last kept one.
DEFAULT_SIMILARITY_THRESHOLD = 5


@dataclass
class DedupResult:
    keep: list[str] = field(default_factory=list)  # basenames to keep, in time/name order
    failures: list[tuple[str, str]] = field(default_factory=list)  # (basename, reason); these images are kept


def is_image_file(path: str) -> bool:
    return os.path.basename(path).lower().endswith(_IMAGE_EXTENSIONS)


def filter_similar_images(folder_path: str, threshold: int = DEFAULT_SIMILARITY_THRESHOLD) -> DedupResult:
    """
    Pick the images to keep: each image is compared with the last kept one.

    Images are ordered by frame time (``frame_MM_SS``, MM may be 3 digits),
    other names alphabetically. Each image is hashed independently; an image
    that cannot be fetched or decoded is kept and reported in ``failures``.
    Nothing is deleted here.

    Args:
        folder_path (str): The path to the folder containing images (local or S3-backed).
        threshold (int): The maximum hash difference to consider images as similar.

    Returns:
        DedupResult with the kept basenames and the hashing failures.
    """
    all_files = UniversalFileHandler.list_files(folder_path, strict=True)
    images = sorted((f for f in all_files if is_image_file(f)), key=_order_key)

    result = DedupResult()
    last_hash = None
    for image_path in images:
        name = os.path.basename(image_path)
        try:
            if not UniversalFileHandler.ensure_file(image_path):
                raise FileNotFoundError(image_path)
            with Image.open(image_path) as img:  # local-ok: file guaranteed by ensure_file above
                image_hash = imagehash.phash(img)
        except Exception as e:
            logger.warning("Could not hash image %s: %s", image_path, e)
            result.failures.append((name, f"{type(e).__name__}: {e}"))
            result.keep.append(name)
            continue
        if last_hash is None or image_hash - last_hash > threshold:
            result.keep.append(name)
            last_hash = image_hash

    return result


def _order_key(path: str) -> tuple[float, str]:
    name = os.path.basename(path)
    seconds = frame_seconds(name)
    return (float("inf") if seconds is None else seconds, name)

