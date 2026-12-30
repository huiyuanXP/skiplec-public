import subprocess
import sys

import pytest

from app.media_processing import md2html


def test_export_uses_the_note_name_and_accepts_a_custom_title(tmp_path):
    source = tmp_path / "Note & diagrams.md"
    source.write_text("# 雨量计", encoding="utf-8")
    command = [sys.executable, md2html.__file__, source]
    subprocess.run(command, check=True)
    html = source.with_suffix(".html").read_text(encoding="utf-8")
    assert "<title>Note &amp; diagrams</title>" in html
    assert "雨量计</h1>" in html
    assert "<footer" not in html

    target = tmp_path / "custom.html"
    subprocess.run([*command, "-o", target, "--title", "Rain <data>"], check=True)
    assert "<title>Rain &lt;data&gt;</title>" in target.read_text(encoding="utf-8")


def test_export_preserves_the_input(tmp_path):
    source = tmp_path / "note.html"
    source.write_text("original", encoding="utf-8")
    with pytest.raises(ValueError, match="separate"):
        md2html.convert_md_to_html(source, source, "Title")
    assert source.read_text(encoding="utf-8") == "original"
