"""filter_similar_images: per-image hashing, time order, failures surfaced."""

import random

from PIL import Image

from app.media_processing.image_comparator import filter_similar_images


def _noise(path, seed):
    rng = random.Random(seed)
    img = Image.new("L", (64, 64))
    img.putdata([rng.randrange(256) for _ in range(64 * 64)])
    img.save(path)


def test_duplicates_are_dropped_in_time_order_past_100_minutes(tmp_path):
    _noise(tmp_path / "frame_10_30.jpg", 1)
    _noise(tmp_path / "frame_99_50.jpg", 2)
    _noise(tmp_path / "frame_100_00.jpg", 2)  # same slide as 99:50
    _noise(tmp_path / "frame_146_00.jpg", 3)

    result = filter_similar_images(str(tmp_path), threshold=5)

    assert result.keep == ["frame_10_30.jpg", "frame_99_50.jpg", "frame_146_00.jpg"]
    assert result.failures == []


def test_one_unreadable_image_is_kept_and_reported_without_affecting_others(tmp_path):
    _noise(tmp_path / "frame_00_00.jpg", 1)
    _noise(tmp_path / "frame_00_02.jpg", 1)
    (tmp_path / "frame_00_04.jpg").write_bytes(b"not a jpeg")
    _noise(tmp_path / "frame_00_06.jpg", 1)
    _noise(tmp_path / "frame_00_08.jpg", 2)

    result = filter_similar_images(str(tmp_path), threshold=5)

    assert result.keep == ["frame_00_00.jpg", "frame_00_04.jpg", "frame_00_08.jpg"]
    assert [name for name, _reason in result.failures] == ["frame_00_04.jpg"]
    assert "UnidentifiedImageError" in result.failures[0][1]


def test_empty_folder(tmp_path):
    result = filter_similar_images(str(tmp_path), threshold=5)
    assert result.keep == [] and result.failures == []

