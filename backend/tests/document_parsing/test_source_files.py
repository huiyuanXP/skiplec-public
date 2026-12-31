"""Source file rules: upload types, available names and subtitle encodings."""

import codecs

import pytest
from fastapi import HTTPException

from app.document_parsing.source_files import (
    SLIDES_NEED_PDF,
    SUBTITLE_UNREADABLE,
    SubtitleEncodingError,
    available_source_name,
    check_upload_type,
    decode_subtitle,
)


@pytest.mark.parametrize(
    ("data", "text"),
    [
        pytest.param("你好，今天学习数学。".encode(), "你好，今天学习数学。", id="utf-8"),
        pytest.param(codecs.BOM_UTF8 + "你好".encode(), "你好", id="utf-8-bom"),
        pytest.param("你好".encode("utf-16"), "你好", id="utf-16-bom"),
        pytest.param(
            "1\n00:00:00,000 --> 00:00:02,000\n你好，今天学习数学。\n".encode("gbk"),
            "1\n00:00:00,000 --> 00:00:02,000\n你好，今天学习数学。\n",
            id="gbk",
        ),
        pytest.param(
            "1\n00:00:00,000 --> 00:00:02,000\n這是一段繁體中文字幕，用來測試編碼。\n".encode("big5"),
            "1\n00:00:00,000 --> 00:00:02,000\n這是一段繁體中文字幕，用來測試編碼。\n",
            id="big5",
        ),
        pytest.param("été, déjà vu, c'est là".encode("cp1252"), "été, déjà vu, c'est là", id="cp1252"),
        pytest.param(
            "¿Qué tal? ¡Muy bien, señor Núñez!".encode("cp1252"),
            "¿Qué tal? ¡Muy bien, señor Núñez!",
            id="cp1252-spanish",
        ),
    ],
)
def test_decode_subtitle_recognizes_text(data: bytes, text: str) -> None:
    assert decode_subtitle(data) == text


@pytest.mark.parametrize(
    "data",
    [
        pytest.param("今日は数学を勉強します".encode("euc_jp"), id="euc-jp"),
        pytest.param("今日は数学を勉強します".encode("shift_jis"), id="shift-jis"),
    ],
)
def test_decode_subtitle_rejects_japanese_with_a_clear_hint(data: bytes) -> None:
    with pytest.raises(SubtitleEncodingError) as error:
        decode_subtitle(data)
    assert str(error.value) == SUBTITLE_UNREADABLE


def test_available_source_name_numbers_a_taken_name() -> None:
    assert available_source_name("slides.pdf", ["Slides.PDF"]) == "slides (2).pdf"


@pytest.mark.parametrize(
    ("filename", "expected"),
    [
        pytest.param("transcription.vtt", "transcription (2).vtt", id="transcription"),
        pytest.param("note.md", "note (2).md", id="reserved"),
    ],
)
def test_available_source_name_renames_reserved_names(filename: str, expected: str) -> None:
    assert available_source_name(filename, []) == expected


def test_available_source_name_moves_a_media_file_sharing_a_stem() -> None:
    assert available_source_name("lecture.mp3", ["lecture.mp4"]) == "lecture (2).mp3"


def test_available_source_name_truncates_the_stem_to_fit_255() -> None:
    name = available_source_name("a" * 300 + ".vtt", [])
    assert len(name) == 255
    assert name.endswith(".vtt")


@pytest.mark.parametrize("role", [None, "slides"])
def test_check_upload_type_asks_for_pdf_export_of_slides(role) -> None:
    with pytest.raises(HTTPException) as error:
        check_upload_type("deck.PPTX", role)
    assert error.value.status_code == 400
    assert error.value.detail == SLIDES_NEED_PDF
