"""Stepwise regeneration reuses per-page checkpoints only for stale sources."""

import hashlib
import json
import shutil
from pathlib import Path
from unittest.mock import patch

import pytest

from app.document_parsing import streaming as streaming_mod
from app.document_parsing.task_service import TaskStatus, TaskType, task_manager
from app.document_parsing.transcript_pipeline import TRANSCRIPTION_META
from app.kernel import recipe_runner
from app.kernel.artifact_legacy import ensure_task_artifacts, register_source_artifacts
from app.kernel.artifacts import (
    get_artifact_store,
    read_text_artifact,
    workspace_for_task_folder,
)
from app.note_generation.chaptered import recipe as chaptered_recipe
from app.note_generation.chaptered.models import Chapter, ChapterResult, Outline, Usage
from app.note_generation.chaptered.pipeline import plan_outline
from app.note_generation.chaptered.writer import save_chapter
from app.note_generation.stepwise import pipeline as stepwise_mod
from app.shared import path_helper
from app.shared.agents_bridge import AgentBridgeError
from tests.note_generation.test_chaptered_writer import _outline_reply
from tests.notes import test_stepwise_regenerate_api as regenerate_api
from tests.notes.test_stepwise_regenerate_api import (
    CATALOG_URL,
    SLIDES_MODEL,
    _events,
    _plan,
    _post,
    _slides_dispatch,
)

api = regenerate_api.api
created = regenerate_api.created
folder = regenerate_api.folder

pytestmark = pytest.mark.usefixtures("configured_platform_provider")


@pytest.fixture(autouse=True)
def local_storage(monkeypatch):
    monkeypatch.setattr(path_helper, "use_object_storage", lambda: False)


def _replace_source(folder_path: Path, kind: str, filename: str, data: bytes) -> None:
    (folder_path / filename).write_bytes(data)
    register_source_artifacts(
        str(folder_path),
        [
            {
                "kind": kind,
                "key": filename,
                "path": filename,
                "filename": filename,
                "size": len(data),
                "sha256": hashlib.sha256(data).hexdigest(),
            }
        ],
    )


def _two_chapter_outline() -> Outline:
    return Outline(
        lecture_title="L",
        summary="s",
        chapters=[
            Chapter(
                id=1,
                title="Slides",
                summary="",
                slide_keys=["page_001"],
                max_chars=2000,
            ),
            Chapter(
                id=2,
                title="Recording",
                summary="",
                slide_keys=[],
                time_range=(0.0, 60.0),
                max_chars=2000,
            ),
        ],
    )


def _persist_chapter(folder: Path, chapter: Chapter, *, prefix: str) -> tuple[str, ChapterResult]:
    markdown = f"## {chapter.title}\n\n{prefix} {chapter.id}"
    result = ChapterResult(
        chapter_id=chapter.id,
        status="done",
        chars=len(markdown),
        attempts=1,
        model="m",
        input_sha256=f"{prefix}-{chapter.id}",
        usage=Usage(input_tokens=1, output_tokens=1),
    )
    save_chapter(str(folder), markdown, result, chapter=chapter)
    return markdown, result


def _seed_two_chapter_note(client, username: str, folder: Path) -> Outline:
    regenerate_api._seed_slides_source_task(client, username, folder)
    regenerate_api._seed_screenshot_source_task(username, folder)
    (folder / "transcription.vtt").write_text(
        "WEBVTT\n\n00:00.000 --> 00:05.000\nhello\n", encoding="utf-8"
    )
    slides = folder / "slides_img"
    (slides / "page_001.png").write_bytes(b"old png")
    (slides / "all_pages.json").write_text(
        json.dumps({"page_001": {"detailed_markdown": "old slide description"}}), encoding="utf-8"
    )
    shutil.rmtree(folder / "note_parts", ignore_errors=True)
    ensure_task_artifacts(str(folder))
    outline = _two_chapter_outline()
    with (
        patch.object(recipe_runner, "complete", return_value=(_outline_reply(outline), Usage())),
        patch.object(
            chaptered_recipe,
            "repair_outline_with_report",
            side_effect=lambda saved, index: (saved, {}),
        ),
    ):
        plan_outline(str(folder), model="m", language="\u4e2d\u6587", lecture_name="L", reuse=False)
    for chapter in outline.chapters:
        _persist_chapter(folder, chapter, prefix="old")
    return outline


def _refresh_slides(client, folder: Path, created: list[str]) -> None:
    catalog = client.get(CATALOG_URL).json()
    new_pages = {"page_001": {"detailed_markdown": "new slide description"}}
    with (
        patch.object(
            stepwise_mod,
            "dispatch_slides_task",
            side_effect=_slides_dispatch(
                folder, created, pages=("page_001.png",), all_pages=new_pages
            ),
        ),
        patch.object(streaming_mod.note_store, "save_note"),
    ):
        response = _post(client, _plan(catalog, {"slides"}))
    created.append(response.headers["X-Task-Id"])
    assert response.status_code == 200, response.text
    assert _events(response)[-1]["type"] == "done"


def _persisting_chapter_writer(
    folder: Path,
    *,
    prefix: str = "new",
    fail_ids: frozenset[int] = frozenset(),
):
    def stream(payload, on_event=None, *, timeout=0, env=None, cancel_event=None):
        chapter = regenerate_api._chapter_for_payload(folder, payload)
        if chapter.id in fail_ids:
            raise AgentBridgeError(f"chapter {chapter.id} failed")
        markdown = f"## {chapter.title}\n\n{prefix} {chapter.id}"
        Path(payload["tool_context"]["draft_path"]).write_text(markdown, encoding="utf-8")
        return {"final_text": markdown, "steps": [], "usage": {"input_tokens": 1, "output_tokens": 1}}

    return stream


def _head_text(folder: Path, kind: str, key: str) -> str:
    found = read_text_artifact(str(folder), kind, key)
    assert found is not None, f"missing head {kind}/{key}"
    return found[1]


def _stale_steps(client) -> dict[str, bool]:
    return {
        step["id"]: step["stale"]
        for step in client.get(CATALOG_URL).json()["steps"]
        if step["id"] in ("outline", "chapter:1", "chapter:2", "repair")
    }


def _seed_slides_note(username: str, folder_path: Path, created_ids: list[str]):
    (folder_path / "slides.pdf").write_bytes(b"%PDF-1.4 old")
    task = task_manager.create_task(
        task_type=TaskType.SLIDES,
        model=SLIDES_MODEL,
        original_filename="slides.pdf",
        clerk_user_id=f"clerk_{username}",
        short_id="test-task",
    )
    created_ids.append(task.id)
    task_manager.update_task_status(
        task.id,
        TaskStatus.COMPLETED,
        result={
            "workflow": {"slides": {"similarity_threshold": 10}},
            "inputs": {"keys": [f"users/{username}/tasks/test-task/slides.pdf"]},
        },
    )
    slides = folder_path / "slides_img"
    (slides / "page_001.png").write_bytes(b"old page png")
    (slides / "page_001.json").write_text(
        json.dumps({"detailed_markdown": "old description", "input_sha256": "old-image-hash"}),
        encoding="utf-8",
    )
    (slides / "pages.input.json").write_text('{"input_sha256": "old-pdfs"}', encoding="utf-8")
    ensure_task_artifacts(str(folder_path))
    return task


def _seed_transcript_note(username: str, folder_path: Path, created_ids: list[str]):
    (folder_path / "recording.mp4").write_bytes(b"old video")
    task = task_manager.create_task(
        task_type=TaskType.RECORDING,
        model=SLIDES_MODEL,
        original_filename="recording.mp4",
        clerk_user_id=f"clerk_{username}",
        short_id="test-task",
    )
    created_ids.append(task.id)
    task_manager.update_task_status(
        task.id,
        TaskStatus.COMPLETED,
        result={
            "workflow": {"recording": {"sources": ["transcript"], "frame_interval_seconds": 10}},
            "inputs": {"file_key": f"users/{username}/tasks/test-task/recording.mp4"},
        },
    )
    (folder_path / "transcription.vtt").write_text("old transcript", encoding="utf-8")
    (folder_path / TRANSCRIPTION_META).write_text(
        json.dumps({"input_sha256": "old-transcript-hash", "file": "transcription.vtt"}),
        encoding="utf-8",
    )
    ensure_task_artifacts(str(folder_path))
    return task


def _transcript_dispatch(folder_path: Path, created_ids: list[str], *, meta: dict | None):
    def dispatch(**kwargs):
        created_ids.append(kwargs["task_id"])
        staging = folder_path / ".stepwise" / kwargs["task_id"]
        staging.mkdir(parents=True, exist_ok=True)
        (staging / "transcription.vtt").write_text("new transcript", encoding="utf-8")
        if meta is not None:
            (staging / TRANSCRIPTION_META).write_text(json.dumps(meta), encoding="utf-8")
        task_manager.update_task_status(kwargs["task_id"], TaskStatus.PROCESSING, progress=50)
        task_manager.update_task_status(
            kwargs["task_id"], TaskStatus.COMPLETED, progress=100, result={"total_tokens": 0}
        )

    return dispatch


class TestStaleSourceCatalog:
    def test_catalog_marks_slides_stale_after_source_replace_and_clears_it_after_regeneration(
        self, api, created
    ):
        client, username, folder = api
        _seed_slides_note(username, folder, created)
        _replace_source(folder, "source.slides", "slides.pdf", b"%PDF-1.4 new")

        catalog = client.get(CATALOG_URL).json()
        steps = {step["id"]: step for step in catalog["steps"]}
        assert steps["slides"]["stale"] is True

        seen: dict = {}
        with (
            patch.object(
                stepwise_mod,
                "dispatch_slides_task",
                side_effect=_slides_dispatch(
                    folder,
                    created,
                    seen=seen,
                    pages=("page_001.png",),
                    all_pages={"page_001": {"detailed_markdown": "new slide"}},
                ),
            ),
            patch.object(streaming_mod.note_store, "save_note"),
        ):
            response = _post(client, _plan(catalog, {"slides"}))
        created.append(response.headers["X-Task-Id"])

        assert response.status_code == 200, response.text
        assert _events(response)[-1]["type"] == "done"
        refreshed = {step["id"]: step for step in client.get(CATALOG_URL).json()["steps"]}
        assert refreshed["slides"]["stale"] is False

    def test_artifact_index_failure_keeps_sources_current(self, api):
        client, _username, _folder = api
        with patch("app.note_generation.stepwise.plan.stale_artifacts", side_effect=RuntimeError("index down")):
            response = client.get(CATALOG_URL)
        assert response.status_code == 200
        assert all(step["stale"] is False for step in response.json()["steps"])


class TestStalePageCheckpoints:
    def test_stale_slides_copy_page_checkpoints_to_staging_without_all_pages(self, api, created):
        client, username, folder = api
        _seed_slides_note(username, folder, created)
        _replace_source(folder, "source.slides", "slides.pdf", b"%PDF-1.4 new")
        catalog = client.get(CATALOG_URL).json()
        assert {step["id"]: step for step in catalog["steps"]}["slides"]["stale"] is True
        seen: dict = {}

        with (
            patch.object(
                stepwise_mod,
                "dispatch_slides_task",
                side_effect=_slides_dispatch(
                    folder,
                    created,
                    seen=seen,
                    pages=("page_001.png",),
                    all_pages={"page_001": {"detailed_markdown": "new slide"}},
                ),
            ),
            patch.object(streaming_mod.note_store, "save_note"),
        ):
            response = _post(client, _plan(catalog, {"slides"}))
        created.append(response.headers["X-Task-Id"])

        assert response.status_code == 200, response.text
        assert _events(response)[-1]["type"] == "done"
        assert seen["staged_images"] == ["page_001.json"]

    def test_stale_screenshots_copy_frame_checkpoints_to_staging(self, api, created):
        client, username, folder = api
        (folder / "recording.mp4").write_bytes(b"old video")
        task = task_manager.create_task(
            task_type=TaskType.RECORDING,
            model=SLIDES_MODEL,
            original_filename="recording.mp4",
            clerk_user_id=f"clerk_{username}",
            short_id="test-task",
        )
        created.append(task.id)
        task_manager.update_task_status(
            task.id,
            TaskStatus.COMPLETED,
            result={
                "workflow": {"recording": {"sources": ["screenshot"], "frame_interval_seconds": 10}},
                "inputs": {"file_key": f"users/{username}/tasks/test-task/recording.mp4"},
            },
        )
        frames = folder / "frames"
        frames.mkdir(exist_ok=True)
        (frames / "frame_001.jpg").write_bytes(b"old frame")
        (frames / "frame_001.json").write_text(
            json.dumps({"detailed_markdown": "old frame", "input_sha256": "old-image-hash"}),
            encoding="utf-8",
        )
        (frames / "frames.input.json").write_text('{"input_sha256": "old-video"}', encoding="utf-8")
        (frames / "all_pages.json").write_text(
            json.dumps({"frame_001": {"detailed_markdown": "old frame"}}), encoding="utf-8"
        )
        ensure_task_artifacts(str(folder))
        _replace_source(folder, "source.recording", "recording.mp4", b"new video")
        catalog = client.get(CATALOG_URL).json()
        assert {step["id"]: step for step in catalog["steps"]}["screenshots"]["stale"] is True
        seen: dict = {}

        def dispatch(**kwargs):
            created.append(kwargs["task_id"])
            staging = folder / ".stepwise" / kwargs["task_id"]
            frame_dir = staging / "frames"
            frame_dir.mkdir(parents=True, exist_ok=True)
            seen["staged"] = sorted(path.name for path in frame_dir.iterdir())
            (frame_dir / "frame_001.jpg").write_bytes(b"new frame")
            (frame_dir / "all_pages.json").write_text(
                json.dumps({"frame_001": {"detailed_markdown": "new frame"}}), encoding="utf-8"
            )
            task_manager.update_task_status(kwargs["task_id"], TaskStatus.PROCESSING, progress=50)
            task_manager.update_task_status(
                kwargs["task_id"], TaskStatus.COMPLETED, progress=100, result={"total_tokens": 0}
            )

        with (
            patch.object(stepwise_mod, "dispatch_recording_task", side_effect=dispatch),
            patch.object(streaming_mod.note_store, "save_note"),
        ):
            response = _post(client, _plan(catalog, {"screenshots"}))
        created.append(response.headers["X-Task-Id"])

        assert response.status_code == 200, response.text
        assert _events(response)[-1]["type"] == "done"
        assert seen["staged"] == ["frame_001.json"]


class TestTranscriptMetadataCommit:
    def test_regenerated_transcript_commits_metadata_and_clears_staleness(self, api, created):
        client, username, folder = api
        _seed_transcript_note(username, folder, created)
        _replace_source(folder, "source.recording", "recording.mp4", b"new video")
        catalog = client.get(CATALOG_URL).json()
        steps = {step["id"]: step for step in catalog["steps"]}
        assert steps["transcript"]["stale"] is True
        new_meta = {"input_sha256": "new-transcript-hash", "file": "transcription.vtt"}

        with (
            patch.object(
                stepwise_mod,
                "dispatch_recording_task",
                side_effect=_transcript_dispatch(folder, created, meta=new_meta),
            ),
            patch.object(streaming_mod.note_store, "save_note"),
        ):
            response = _post(client, _plan(catalog, {"transcript"}))
        created.append(response.headers["X-Task-Id"])

        assert response.status_code == 200, response.text
        assert _events(response)[-1]["type"] == "done"
        assert (folder / "transcription.vtt").read_text(encoding="utf-8") == "new transcript"
        assert json.loads((folder / TRANSCRIPTION_META).read_text(encoding="utf-8")) == new_meta
        assert not (folder / "transcription.txt").exists()
        refreshed = {step["id"]: step for step in client.get(CATALOG_URL).json()["steps"]}
        assert refreshed["transcript"]["stale"] is False

    def test_regenerating_transcript_with_the_same_content_keeps_chapters_current(self, api, created):
        from app.note_generation.step_inputs import load_note_sources

        client, username, folder = api
        _seed_two_chapter_note(client, username, folder)
        load_note_sources(str(folder))
        store = get_artifact_store()
        workspace = workspace_for_task_folder(str(folder))
        transcript_head = store.head(workspace, "recording.transcript", "transcript")
        chapter_heads = {key: store.head(workspace, "note.chapter", key) for key in ("ch_01", "ch_02")}
        assert not any(_stale_steps(client).values())
        catalog = client.get(CATALOG_URL).json()
        transcript = (folder / "transcription.vtt").read_text(encoding="utf-8")

        def dispatch(**kwargs):
            created.append(kwargs["task_id"])
            staging = folder / ".stepwise" / kwargs["task_id"]
            staging.mkdir(parents=True, exist_ok=True)
            (staging / "transcription.vtt").write_text(transcript, encoding="utf-8")
            task_manager.update_task_status(kwargs["task_id"], TaskStatus.PROCESSING, progress=50)
            task_manager.update_task_status(
                kwargs["task_id"], TaskStatus.COMPLETED, progress=100, result={"total_tokens": 0}
            )

        with (
            patch.object(stepwise_mod, "dispatch_recording_task", side_effect=dispatch),
            patch.object(streaming_mod.note_store, "save_note"),
        ):
            response = _post(client, _plan(catalog, {"transcript"}))
        created.append(response.headers["X-Task-Id"])

        assert response.status_code == 200, response.text
        assert _events(response)[-1]["type"] == "done"
        assert store.head(workspace, "recording.transcript", "transcript").id == transcript_head.id
        assert store.head(workspace, "recording.transcript", "transcript").version == transcript_head.version
        for key, head in chapter_heads.items():
            assert store.head(workspace, "note.chapter", key).id == head.id
        assert _stale_steps(client) == {
            "outline": False,
            "chapter:1": False,
            "chapter:2": False,
            "repair": False,
        }


class TestStaleNoteArtifacts:
    def test_slides_regeneration_marks_outline_and_slide_chapter_stale_only(
        self, api, created, monkeypatch
    ):
        client, username, folder = api
        outline = _seed_two_chapter_note(client, username, folder)

        steps = {step["id"]: step for step in client.get(CATALOG_URL).json()["steps"]}
        assert steps["outline"]["stale"] is False
        assert steps["chapter:1"]["stale"] is False
        assert steps["chapter:2"]["stale"] is False

        _refresh_slides(client, folder, created)

        steps = {step["id"]: step for step in client.get(CATALOG_URL).json()["steps"]}
        assert steps["outline"]["stale"] is True
        assert steps["chapter:1"]["stale"] is True
        assert steps["chapter:2"]["stale"] is False

        catalog = client.get(CATALOG_URL).json()
        with (
            patch.object(recipe_runner, "complete", return_value=(_outline_reply(outline), Usage())),
            patch.object(
                chaptered_recipe,
                "repair_outline_with_report",
                side_effect=lambda saved, index: (saved, {}),
            ),
            patch.object(
                recipe_runner,
                "run_agent_stream",
                side_effect=_persisting_chapter_writer(folder, prefix="new"),
            ),
            patch.object(
                streaming_mod.note_store,
                "save_note",
                side_effect=regenerate_api._save_note_to(folder),
            ),
        ):
            response = _post(client, _plan(catalog, {"outline", "chapter:1", "chapter:2"}))
        created.append(response.headers["X-Task-Id"])
        assert response.status_code == 200, response.text
        assert _events(response)[-1]["type"] == "done"

        steps = {step["id"]: step for step in client.get(CATALOG_URL).json()["steps"]}
        assert steps["outline"]["stale"] is False
        assert steps["chapter:1"]["stale"] is False
        assert steps["chapter:2"]["stale"] is False


class TestFailedStepwiseRollbackHeads:
    def test_failed_regeneration_restores_note_part_heads_and_stale_marks(self, api, created):
        client, username, folder = api
        outline = _seed_two_chapter_note(client, username, folder)
        _refresh_slides(client, folder, created)
        assert _stale_steps(client) == {
            "outline": True,
            "chapter:1": True,
            "chapter:2": False,
            "repair": False,
        }
        parts = folder / "note_parts"
        old_outline = (parts / "outline.json").read_text(encoding="utf-8")
        old_source_index = (parts / "source_index.json").read_text(encoding="utf-8")
        old_source_head = json.loads(_head_text(folder, "note.source_index", "source_index"))
        old_ch1 = (parts / "ch_01.md").read_text(encoding="utf-8")
        old_ch2 = (parts / "ch_02.md").read_text(encoding="utf-8")
        expanded = outline.model_copy(
            update={
                "summary": "new outline",
                "chapters": [
                    *outline.chapters,
                    Chapter(
                        id=3,
                        title="Extra",
                        summary="s3",
                        slide_keys=["page_001"],
                        max_chars=2000,
                    ),
                ],
            }
        )
        catalog = client.get(CATALOG_URL).json()
        with (
            patch.object(recipe_runner, "complete", return_value=(_outline_reply(expanded), Usage())),
            patch.object(
                chaptered_recipe,
                "repair_outline_with_report",
                side_effect=lambda saved, index: (saved, {}),
            ),
            patch.object(
                recipe_runner,
                "run_agent_stream",
                side_effect=_persisting_chapter_writer(folder, fail_ids=frozenset({2})),
            ),
        ):
            response = _post(client, _plan(catalog, {"outline", "chapter:1", "chapter:2"}))
        created.append(response.headers["X-Task-Id"])
        events = _events(response)
        assert events[-1]["type"] == "error"
        assert events[-1]["step_id"] == "chapter:2"

        assert (parts / "outline.json").read_text(encoding="utf-8") == old_outline
        assert (parts / "source_index.json").read_text(encoding="utf-8") == old_source_index
        assert (parts / "ch_01.md").read_text(encoding="utf-8") == old_ch1
        assert (parts / "ch_02.md").read_text(encoding="utf-8") == old_ch2
        assert not (parts / "ch_03.md").exists()
        assert _head_text(folder, "note.chapter", "ch_01") == old_ch1
        assert _head_text(folder, "note.chapter", "ch_02") == old_ch2
        assert json.loads(_head_text(folder, "note.outline", "outline")) == json.loads(old_outline)
        assert json.loads(_head_text(folder, "note.source_index", "source_index")) == old_source_head
        store = get_artifact_store()
        workspace = workspace_for_task_folder(str(folder))
        assert store.head(workspace, "note.chapter", "ch_03") is None
        assert _stale_steps(client) == {
            "outline": True,
            "chapter:1": True,
            "chapter:2": False,
            "repair": False,
        }

        catalog = client.get(CATALOG_URL).json()
        with (
            patch.object(
                recipe_runner,
                "run_agent_stream",
                side_effect=_persisting_chapter_writer(folder, prefix="retried"),
            ),
            patch.object(
                streaming_mod.note_store,
                "save_note",
                side_effect=regenerate_api._save_note_to(folder),
            ),
        ):
            response = _post(client, _plan(catalog, {"chapter:2"}))
        created.append(response.headers["X-Task-Id"])
        assert response.status_code == 200, response.text
        assert _events(response)[-1]["type"] == "done"
        assert _stale_steps(client) == {
            "outline": True,
            "chapter:1": True,
            "chapter:2": False,
            "repair": False,
        }

    def test_note_save_failure_restores_note_part_heads_and_stale_marks(self, api, created):
        client, username, folder = api
        outline = _seed_two_chapter_note(client, username, folder)
        _refresh_slides(client, folder, created)
        parts = folder / "note_parts"
        old_outline = (parts / "outline.json").read_text(encoding="utf-8")
        old_ch1 = (parts / "ch_01.md").read_text(encoding="utf-8")
        old_ch2 = (parts / "ch_02.md").read_text(encoding="utf-8")
        new_outline = outline.model_copy(update={"summary": "new outline"})
        catalog = client.get(CATALOG_URL).json()
        with (
            patch.object(recipe_runner, "complete", return_value=(_outline_reply(new_outline), Usage())),
            patch.object(
                chaptered_recipe,
                "repair_outline_with_report",
                side_effect=lambda saved, index: (saved, {}),
            ),
            patch.object(
                recipe_runner,
                "run_agent_stream",
                side_effect=_persisting_chapter_writer(folder),
            ),
            patch.object(streaming_mod.note_store, "save_note", side_effect=RuntimeError("disk full")),
        ):
            response = _post(client, _plan(catalog, {"outline", "chapter:1", "chapter:2"}))
        created.append(response.headers["X-Task-Id"])
        events = _events(response)
        assert events[-1]["type"] == "error"
        assert "Failed to save note file" in events[-1]["message"]
        assert (folder / "note.md").read_text(encoding="utf-8") == "# Previous note\n\nold content"
        assert (parts / "outline.json").read_text(encoding="utf-8") == old_outline
        assert (parts / "ch_01.md").read_text(encoding="utf-8") == old_ch1
        assert (parts / "ch_02.md").read_text(encoding="utf-8") == old_ch2
        assert _head_text(folder, "note.chapter", "ch_01") == old_ch1
        assert _head_text(folder, "note.chapter", "ch_02") == old_ch2
        assert json.loads(_head_text(folder, "note.outline", "outline")) == json.loads(old_outline)
        draft = folder / ".regenerate"
        assert "new 1" in (draft / "ch_01.md").read_text(encoding="utf-8")
        assert "new 2" in (draft / "ch_02.md").read_text(encoding="utf-8")
        assert _stale_steps(client) == {
            "outline": True,
            "chapter:1": True,
            "chapter:2": False,
            "repair": False,
        }


class TestSingleNoteStaleness:
    @pytest.fixture
    def single_api(self, authenticated_client_with_user, test_data_dir, monkeypatch):
        from contextlib import nullcontext

        from fastapi import HTTPException

        from app.document_parsing import note_routes
        from app.notes import note_helpers, note_store

        client, username = authenticated_client_with_user
        folder = test_data_dir / "task" / "test-task"
        slides = folder / "slides_img"
        slides.mkdir(parents=True)
        (slides / "all_pages.json").write_text(
            json.dumps({"page_001": {"detailed_markdown": "old slide description"}}), encoding="utf-8"
        )
        (folder / "slides.pdf").write_bytes(b"%PDF-1.4 old")
        monkeypatch.setattr(note_helpers, "_use_object_storage", lambda: False)
        monkeypatch.setattr(
            note_helpers, "resolve_user_task_folder", lambda *_args: str(folder)
        )
        monkeypatch.setattr(note_store, "named_lock", lambda *_args, **_kwargs: nullcontext())

        def resolve(user: str, task_folder: str) -> str:
            if user == username and task_folder == "test-task":
                return str(folder)
            raise HTTPException(status_code=404, detail="Task folder not found")

        monkeypatch.setattr(note_routes, "resolve_task_folder_or_raise", resolve)
        ensure_task_artifacts(str(folder))
        note_store.save_note(
            username, "test-task", "# Previous note\n\nold content", source="generate", file_name="note.md"
        )
        return client, username, folder

    def test_source_update_marks_note_stale_through_edits_until_regenerated(
        self, single_api, created
    ):
        from app.document_parsing.sidenote_handler import record_slide_page_analysis
        from app.notes import note_store

        client, username, folder = single_api
        steps = {step["id"]: step for step in client.get(CATALOG_URL).json()["steps"]}
        assert steps["note"]["stale"] is False

        record_slide_page_analysis(
            str(folder), {"page_001": {"detailed_markdown": "new slide description"}}
        )
        steps = {step["id"]: step for step in client.get(CATALOG_URL).json()["steps"]}
        assert steps["note"]["stale"] is True

        note_store.save_note(
            username, "test-task", "# User edit\n\nedited", source="edit", file_name="note.md"
        )
        steps = {step["id"]: step for step in client.get(CATALOG_URL).json()["steps"]}
        assert steps["note"]["stale"] is True

        catalog = client.get(CATALOG_URL).json()

        def fake_stream(**_kwargs):
            yield "# Regenerated\n\nnew body"
            yield '[USAGE]: {"total_tokens": 12}'
            yield "[DONE]"

        with patch.object(stepwise_mod, "generate_markdown_note_stream", side_effect=fake_stream):
            response = _post(client, _plan(catalog, {"note"}), language="English")
        created.append(response.headers["X-Task-Id"])
        assert response.status_code == 200, response.text
        assert _events(response)[-1]["type"] == "done"

        steps = {step["id"]: step for step in client.get(CATALOG_URL).json()["steps"]}
        assert steps["note"]["stale"] is False
        assert (folder / "note.md").read_text(encoding="utf-8").startswith("# Regenerated")
