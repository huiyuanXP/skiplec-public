"""Upload routes store files only through save_file(), which writes the object storage key itself."""

from pathlib import Path

import pytest

DOCUMENT_PARSING = Path(__file__).parents[2] / "app" / "document_parsing"


@pytest.mark.parametrize("module", ["upload_routes.py", "routes.py"])
def test_routes_leave_object_storage_uploads_to_save_file(module):
    content = (DOCUMENT_PARSING / module).read_text(encoding="utf-8")
    assert "UniversalFileHandler" not in content
    assert "upload_to_s3_or_raise" not in content
