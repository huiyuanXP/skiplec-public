"""Tests for base_service helpers."""


def test_get_image_mime_type_jpeg():
    from app.llm.base_service import get_image_mime_type

    assert get_image_mime_type("test.jpg") == "jpeg"
    assert get_image_mime_type("test.jpeg") == "jpeg"


def test_get_image_mime_type_defaults_to_png():
    from app.llm.base_service import get_image_mime_type

    assert get_image_mime_type("test.gif") == "png"
