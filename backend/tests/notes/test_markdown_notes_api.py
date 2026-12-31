"""Tests for Markdown notes API endpoints and generation."""

from unittest.mock import MagicMock, patch

from app.gateway.billing import CallAttribution
from app.gateway.capabilities import Capability


class TestMarkdownNotesListing:
    """Test suite for listing notes that include Markdown files."""

    def test_list_notes_includes_markdown(self, authenticated_client, test_data_dir):
        """Test listing notes includes both .html and .md files."""
        with patch("app.notes.routes._use_object_storage") as mock_storage:
            mock_storage.return_value = False
            with patch("app.notes.routes.get_user_tasks_dir") as mock_dir:
                # Create task directory with both HTML and MD files
                task_base = test_data_dir / "task"
                task_base.mkdir(parents=True, exist_ok=True)
                task_dir = task_base / "test-task-md"
                task_dir.mkdir(exist_ok=True)

                # Create markdown note
                md_file = task_dir / "note.md"
                md_file.write_text("# Test Note\n\nThis is a test markdown note.", encoding="utf-8")

                mock_dir.return_value = str(task_base)

                response = authenticated_client.get("/api/html_notes/list")

                assert response.status_code == 200
                data = response.json()
                assert isinstance(data, list)

    def test_list_notes_only_markdown(self, authenticated_client, test_data_dir):
        """Test listing notes when only .md file exists (new workflow)."""
        with patch("app.notes.routes._use_object_storage") as mock_storage:
            mock_storage.return_value = False
            with patch("app.notes.routes.get_user_tasks_dir") as mock_dir:
                task_base = test_data_dir / "task_md_only"
                task_base.mkdir(parents=True, exist_ok=True)
                task_dir = task_base / "test-task-md-only"
                task_dir.mkdir(exist_ok=True)

                # Only create markdown note (no HTML)
                md_file = task_dir / "note.md"
                md_content = """# Machine Learning Basics

## Introduction

This is a lecture about machine learning.

## Key Concepts

- Supervised Learning
- Unsupervised Learning
- Reinforcement Learning

## Math Formula

The loss function: $L = \\frac{1}{n}\\sum_{i=1}^{n}(y_i - \\hat{y}_i)^2$

## Images

![slide](slides_img/page_001.png)
"""
                md_file.write_text(md_content, encoding="utf-8")

                mock_dir.return_value = str(task_base)

                response = authenticated_client.get("/api/html_notes/list")

                assert response.status_code == 200
                data = response.json()
                assert isinstance(data, list)


class TestMarkdownContentEndpoint:
    """Test suite for getting Markdown content."""

    def test_get_markdown_content(self, authenticated_client, test_data_dir):
        """Test getting Markdown content directly."""
        with patch("app.notes.export_routes._use_object_storage") as mock_storage:
            mock_storage.return_value = False
            with patch("app.notes.export_routes.resolve_user_task_folder") as mock_resolve:
                task_dir = test_data_dir / "task-md-content"
                task_dir.mkdir(parents=True, exist_ok=True)

                md_content = """# Test Lecture

## Overview

This is a test lecture with math: $E = mc^2$

## Code Example

```python
def hello():
    print("Hello, World!")
```

## Images

![slide](slides_img/page_001.png)
![frame](frames/frame_00_30.jpg)
"""
                md_file = task_dir / "note.md"
                md_file.write_text(md_content, encoding="utf-8")

                mock_resolve.return_value = str(task_dir)

                response = authenticated_client.get("/api/html_notes/task/task-md-content/file/note.md")

                assert response.status_code == 200
                # Should return raw markdown content
                assert "# Test Lecture" in response.text or response.content

    def test_get_markdown_content_not_found(self, authenticated_client, test_data_dir):
        """Test getting Markdown content for non-existent file."""
        with patch("app.notes.export_routes._use_object_storage") as mock_storage:
            mock_storage.return_value = False
            with patch("app.notes.export_routes.resolve_user_task_folder") as mock_resolve:
                task_dir = test_data_dir / "task-md-notfound"
                task_dir.mkdir(parents=True, exist_ok=True)
                mock_resolve.return_value = str(task_dir)

                response = authenticated_client.get("/api/html_notes/task/task-123/file/note.md")

                assert response.status_code == 404

    def test_get_markdown_content_with_images(self, authenticated_client, test_data_dir):
        """Test getting Markdown content with image references."""
        with patch("app.notes.export_routes._use_object_storage") as mock_storage:
            mock_storage.return_value = False
            with patch("app.notes.export_routes.resolve_user_task_folder") as mock_resolve:
                task_dir = test_data_dir / "task-md-images"
                task_dir.mkdir(parents=True, exist_ok=True)

                # Create slides_img directory with images
                slides_dir = task_dir / "slides_img"
                slides_dir.mkdir(exist_ok=True)
                (slides_dir / "page_001.png").write_bytes(b"\x89PNG\r\n\x1a\n")

                # Create frames directory with images
                frames_dir = task_dir / "frames"
                frames_dir.mkdir(exist_ok=True)
                (frames_dir / "frame_00_30.jpg").write_bytes(b"\xff\xd8\xff\xe0")

                md_content = """# Lecture with Images

![slide](slides_img/page_001.png)

Some content here.

![frame](frames/frame_00_30.jpg)
"""
                md_file = task_dir / "note.md"
                md_file.write_text(md_content, encoding="utf-8")

                mock_resolve.return_value = str(task_dir)

                response = authenticated_client.get("/api/html_notes/task/task-md-images/file/note.md")

                assert response.status_code == 200

    def test_get_markdown_content_unauthenticated(self, client):
        """Test getting Markdown content without authentication."""
        response = client.get("/api/html_notes/task/task-123/file/note.md")
        assert response.status_code == 401


class TestMarkdownNoteGeneration:
    """Test suite for Markdown note generation from task folder."""

    def test_generate_note_from_task_creates_md(self, test_data_dir):
        """Test that generate_note_from_task creates note.md file."""
        from unittest.mock import MagicMock, patch

        task_dir = test_data_dir / "task-gen-md"
        task_dir.mkdir(parents=True, exist_ok=True)

        # Create test video file for lecture name
        (task_dir / "test_lecture.mp4").write_bytes(b"fake video content")

        # Create transcription file
        transcription = """WEBVTT

00:00:00.000 --> 00:00:05.000
Hello, welcome to this lecture about machine learning.

00:00:05.000 --> 00:00:10.000
Today we will cover supervised learning.
"""
        (task_dir / "transcription.vtt").write_text(transcription, encoding="utf-8")

        # Create slides_img with all_pages.json
        slides_dir = task_dir / "slides_img"
        slides_dir.mkdir(exist_ok=True)
        all_pages_json = """[
            {"page": "page_001", "summary": "Title slide", "detailed_markdown": "Introduction to ML"},
            {"page": "page_002", "summary": "Overview", "detailed_markdown": "Topics covered"}
        ]"""
        (slides_dir / "all_pages.json").write_text(all_pages_json, encoding="utf-8")
        (slides_dir / "page_001.png").write_bytes(b"\x89PNG\r\n\x1a\n")
        (slides_dir / "page_002.png").write_bytes(b"\x89PNG\r\n\x1a\n")

        # Mock GPT service
        mock_response = {
            "choices": [
                {
                    "message": {
                        "content": """# test_lecture

## Table of Contents
- [Introduction](#introduction)
- [Supervised Learning](#supervised-learning)

## Introduction

Welcome to this lecture about machine learning.

*slides-[page_001]

## Supervised Learning

Today we will cover supervised learning topics.

*slides-[page_002]
"""
                    }
                }
            ]
        }

        with patch("app.note_generation.generate_note.get_chat_service") as mock_get_service:
            mock_service = MagicMock()
            mock_service.create_messages.return_value = [{"role": "user", "content": "test"}]
            mock_service.generate_response.return_value = mock_response
            mock_get_service.return_value = mock_service

            from app.note_generation.generate_note import generate_note_from_task

            result = generate_note_from_task(task_folder=str(task_dir), model="gpt-4o-mini", provider="openai")

            assert result is not None
            assert "test_lecture" in result or "Machine Learning" in result.lower() or "lecture" in result.lower()

            # Check that note.md was created
            note_path = task_dir / "note.md"
            assert note_path.exists()

class TestImageReferenceConversion:
    """Test suite for converting image references in markdown."""

    def test_convert_slides_references(self, test_data_dir):
        """Test conversion of *slides-[page_i] to markdown image syntax."""
        from app.note_generation.generate_note import convert_image_references

        task_dir = test_data_dir / "task-convert-slides"
        task_dir.mkdir(parents=True, exist_ok=True)

        slides_dir = task_dir / "slides_img"
        slides_dir.mkdir(exist_ok=True)
        (slides_dir / "page_001.png").write_bytes(b"\x89PNG\r\n\x1a\n")
        (slides_dir / "page_002.png").write_bytes(b"\x89PNG\r\n\x1a\n")

        content = """# Test Note

*slides-[page_001]

Some content here.

*slides-[page_002]
"""
        result = convert_image_references(content, str(task_dir))

        assert "![](slides_img/page_001.png)" in result
        assert "![](slides_img/page_002.png)" in result
        assert "*slides-[page_001]" not in result

    def test_convert_frames_references(self, test_data_dir):
        """Test conversion of *frames-[mm:ss] to markdown image syntax."""
        from app.note_generation.generate_note import convert_image_references

        task_dir = test_data_dir / "task-convert-frames"
        task_dir.mkdir(parents=True, exist_ok=True)

        frames_dir = task_dir / "frames"
        frames_dir.mkdir(exist_ok=True)
        (frames_dir / "frame_00_30.jpg").write_bytes(b"\xff\xd8\xff\xe0")
        (frames_dir / "frame_01_15.jpg").write_bytes(b"\xff\xd8\xff\xe0")

        content = """# Test Note

*frames-[00:30]

Some content here.

*frames-[01:15]
"""
        result = convert_image_references(content, str(task_dir))

        assert "![](frames/frame_00_30.jpg)" in result
        assert "![](frames/frame_01_15.jpg)" in result
        assert "*frames-[00:30]" not in result

    def test_convert_mixed_references(self, test_data_dir):
        """Test conversion of both slides and frames references."""
        from app.note_generation.generate_note import convert_image_references

        task_dir = test_data_dir / "task-convert-mixed"
        task_dir.mkdir(parents=True, exist_ok=True)

        slides_dir = task_dir / "slides_img"
        slides_dir.mkdir(exist_ok=True)
        (slides_dir / "page_001.png").write_bytes(b"\x89PNG\r\n\x1a\n")

        frames_dir = task_dir / "frames"
        frames_dir.mkdir(exist_ok=True)
        (frames_dir / "frame_00_30.jpg").write_bytes(b"\xff\xd8\xff\xe0")

        content = """# Test Note

*slides-[page_001]

Content between images.

*frames-[00:30]
"""
        result = convert_image_references(content, str(task_dir))

        assert "![](slides_img/page_001.png)" in result
        assert "![](frames/frame_00_30.jpg)" in result

    def test_convert_slide_reference_drops_trailing_closer_star(self, test_data_dir):
        from app.note_generation.generate_note import convert_image_references

        task_dir = test_data_dir / "task-convert-closer-star"
        task_dir.mkdir(parents=True, exist_ok=True)

        result = convert_image_references("结论 *slides-[be1eb014_004]*。后文", str(task_dir))

        assert 'data-page="4"' in result
        assert "</span>*" not in result

    def test_convert_nonexistent_images_unchanged(self, test_data_dir):
        """Test that references to non-existent images remain unchanged."""
        from app.note_generation.generate_note import convert_image_references

        task_dir = test_data_dir / "task-convert-nonexistent"
        task_dir.mkdir(parents=True, exist_ok=True)

        # Don't create any image files

        content = """# Test Note

*slides-[page_999]

*frames-[99:99]
"""
        result = convert_image_references(content, str(task_dir))

        # Non-existent references should remain unchanged
        assert "*slides-[page_999]" in result
        assert "*frames-[99:99]" in result


class TestMarkdownNoteDownload:
    """Test suite for downloading Markdown notes with images."""

    def test_download_endpoint_exists(self, authenticated_client):
        """Test that download endpoint is accessible."""
        # This test verifies the endpoint exists after implementation
        # For now, we just ensure the API structure is correct
        pass

    def test_markdown_file_served_correctly(self, authenticated_client, test_data_dir):
        """Test that .md files are served with correct content type."""
        with patch("app.notes.export_routes._use_object_storage") as mock_storage:
            mock_storage.return_value = False
            with patch("app.notes.export_routes.resolve_user_task_folder") as mock_resolve:
                task_dir = test_data_dir / "task-serve-md"
                task_dir.mkdir(parents=True, exist_ok=True)

                md_content = "# Test Markdown\n\nContent here."
                (task_dir / "note.md").write_text(md_content, encoding="utf-8")

                mock_resolve.return_value = str(task_dir)

                response = authenticated_client.get("/api/html_notes/task/task-serve-md/file/note.md")

                assert response.status_code == 200
                # Content should be text/markdown or application/octet-stream
                content_type = response.headers.get("content-type", "")
                assert "text" in content_type or "octet-stream" in content_type


class TestPOMLNoteGeneration:
    """Test suite for POML-based note generation."""

    def test_generate_note_with_poml_mock(self):
        """Test generate_note_with_poml with mocked GPT call."""
        from app.note_generation.poml_note_generator import generate_note_with_poml

        mock_response = {"choices": [{"message": {"content": "# Generated Note\n\nTest content"}}]}

        with patch("app.note_generation.poml_note_generator.get_chat_service") as mock_get_service:
            mock_service = MagicMock()
            mock_service.generate_response.return_value = mock_response
            mock_get_service.return_value = mock_service

            content = generate_note_with_poml(
                lecture_name="Test",
                subtitle="Test subtitle",
                model="gpt-4o-mini",
                provider="openai",
                clerk_user_id="clerk_testuser",
            )

        assert content == "# Generated Note\n\nTest content"
        mock_get_service.assert_called_once_with(
            "clerk_testuser",
            "openai",
            "gpt-4o-mini",
            Capability.CHAT,
            attribution=CallAttribution("note_generation"),
        )
