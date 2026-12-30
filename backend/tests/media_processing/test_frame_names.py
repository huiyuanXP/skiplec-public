"""Frame file names and note references must round-trip past 100 minutes."""

import pytest

from app.document_parsing.helpers import frame_splitter


@pytest.mark.parametrize(
    ("seconds", "name"),
    [(0, "frame_00_00.jpg"), (5990, "frame_99_50.jpg"), (6000, "frame_100_00.jpg"), (8760, "frame_146_00.jpg")],
)
def test_frame_splitter_reads_two_and_three_digit_minutes(seconds, name):
    assert frame_splitter(name) == (seconds, name)


def test_convert_image_references_handles_three_digit_minutes(tmp_path):
    from app.note_generation.generate_note import convert_image_references

    (tmp_path / "frames").mkdir()
    (tmp_path / "frames" / "frame_100_30.jpg").write_bytes(b"\xff\xd8\xff\xe0")

    result = convert_image_references("*frames-[100:30]", str(tmp_path))

    assert result == "![](frames/frame_100_30.jpg)"
