import hashlib
from unittest.mock import patch

from app.document_parsing.slides_processor import _build_hash_page_mappings


def _short_hash(name: str) -> str:
    return hashlib.sha256(name.encode("utf-8")).hexdigest()[:8]


def test_build_hash_page_mappings_uses_local_pages_per_pdf():
    original_filenames = ["a.pdf", "b.pdf"]
    file_paths = ["/tmp/a.pdf", "/tmp/b.pdf"]
    with patch("app.document_parsing.slides_processor.count_pdf_pages", side_effect=[2, 3]):
        mappings = _build_hash_page_mappings(original_filenames, file_paths)

    assert mappings["page_001"] == f"{_short_hash('a.pdf')}_001"
    assert mappings["page_002"] == f"{_short_hash('a.pdf')}_002"
    assert mappings["page_003"] == f"{_short_hash('b.pdf')}_001"
    assert mappings["page_004"] == f"{_short_hash('b.pdf')}_002"
    assert mappings["page_005"] == f"{_short_hash('b.pdf')}_003"


def test_slides_page_key_transform_maps_known_pages_and_falls_back_by_hash():
    from app.document_parsing.slides_processor import _slides_page_key_transform

    with patch("app.document_parsing.slides_processor.count_pdf_pages", side_effect=[2, 1]):
        transform = _slides_page_key_transform(["first.pdf", "second.pdf"], ["/tmp/first.pdf", "/tmp/second.pdf"])

    assert transform("page_001") == f"{_short_hash('first.pdf')}_001"
    assert transform("page_002") == f"{_short_hash('first.pdf')}_002"
    assert transform("page_003") == f"{_short_hash('second.pdf')}_001"
    assert transform("page_099") == f"{_short_hash('first.pdf')}_099"
    assert transform("frame_00_00") == "frame_00_00"


def test_slides_page_key_transform_strict_rejects_unknown_pages():
    import pytest

    from app.document_parsing.slides_processor import _slides_page_key_transform

    with patch("app.document_parsing.slides_processor.count_pdf_pages", side_effect=[1]):
        transform = _slides_page_key_transform(["first.pdf"], ["/tmp/first.pdf"], strict=True)

    assert transform("page_001") == f"{_short_hash('first.pdf')}_001"
    with pytest.raises(ValueError, match="Cannot map slide page key page_002"):
        transform("page_002")
