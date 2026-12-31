"""Outline review over the streaming API: pause after the outline, read it back, resume once with the edited outline."""

import json
import os
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from dataclasses import replace
from unittest.mock import patch

import httpx
import pytest
from fastapi import HTTPException
from sqlmodel import Session

from app.auth.local_mode import ensure_local_user
from app.core.db import engine
from app.core.db_models import TaskJob
from app.document_parsing import streaming as streaming_mod
from app.document_parsing.task_service import TaskStatus, TaskType, task_manager
from app.gateway.errors import EndpointNotConfiguredError, GatewayError
from app.kernel import recipe_runner
from app.llm import agent_provider_registry
from app.llm import endpoint_config_service as endpoints
from app.llm.agent_provider_registry import AgentProvider, CatalogModel, ProviderCapabilities
from app.note_generation.chaptered.models import Outline, OutlineFallback, Usage
from app.note_generation.chaptered.pipeline import OutlinePlan
from app.note_generation.chaptered.regenerate import load_outline_fallback
from app.note_generation.chaptered.writer import GenerationCancelled, parts_dir
from tests.conftest import UNIFIED_TEST_USER_CLERK_ID
from tests.note_generation.test_chaptered_writer import TEXTS, _index, _outline, _outline_reply

pytestmark = pytest.mark.usefixtures("configured_platform_provider")

STREAM_URL = "/api/file_parser/generate-note-stream"
REVIEW_URL = "/api/file_parser/notes/test-task/outline-review"
MODEL = "gpt-6-luna"


def _events(response) -> list[dict]:
    return [json.loads(line[6:]) for line in response.text.splitlines() if line.startswith("data: ")]


@pytest.fixture
def folder(test_data_dir):
    task_folder = test_data_dir / "task" / "test-task"
    (task_folder / "slides_img").mkdir(parents=True)
    (task_folder / "slides_img" / "all_pages.json").write_text(
        json.dumps({k: {"detailed_markdown": v} for k, v in TEXTS.items()}), encoding="utf-8"
    )
    (task_folder / "note_parts").mkdir()
    (task_folder / "note_parts" / "outline.json").write_text(_outline().model_dump_json(), encoding="utf-8")
    with patch("app.document_parsing.note_routes.resolve_task_folder_or_raise", return_value=str(task_folder)):
        yield task_folder


@pytest.fixture
def created():
    ids: list[str] = []
    yield ids
    with Session(engine) as session:
        for task_id in ids:
            job = session.get(TaskJob, task_id)
            if job:
                session.delete(job)
        session.commit()


def _waiting_task(clerk_user_id: str, created: list[str], status=TaskStatus.AWAITING_OUTLINE_REVIEW):
    task = task_manager.create_task(
        task_type=TaskType.NOTE_GENERATION,
        model=MODEL,
        original_filename="Streaming Note generation for test-task",
        clerk_user_id=clerk_user_id,
        short_id="test-task",
    )
    created.append(task.id)
    task_manager.update_task_status(
        task.id,
        status,
        progress=20,
        result={
            "outline_review": {"language": "English", "provider": "builtin"},
            "note_base_version": 0,
        },
    )
    return task


def _edited_outline_json(first_title: str = "Graphs first") -> str:
    original = _outline()
    edited = original.model_copy(
        update={
            "chapters": [
                original.chapters[1].model_copy(update={"id": 2, "title": first_title}),
                original.chapters[0].model_copy(update={"id": 1}),
            ]
        }
    )
    return edited.model_dump_json()


def _fake_pipeline(seen: dict):
    def run(task_folder, model, **kwargs):
        seen.update(kwargs, task_folder=task_folder, model=model)
        kwargs["on_event"]({"type": "outline", "lecture_title": "L", "chapters": []})
        return "# L", None

    return run


class TestPauseAfterOutline:
    @pytest.mark.usefixtures("self_hosted_edition")
    @pytest.mark.parametrize(("external", "retry"), [(False, False), (True, True)])
    def test_automatic_chapter_routing_survives_review(self, client, folder, created, monkeypatch, external, retry):
        active = replace(
            endpoints._empty_builtin_endpoint(),
            endpoint_id="active",
            is_system=False,
            model_ids=[MODEL],
            api_key="test",
            base_url="https://example.test/v1",
        )
        monkeypatch.setattr(endpoints, "list_endpoint_configs", lambda _: [active])
        data = {"task_folder": "test-task", "mode": "chaptered", "review_outline": "true", "model": MODEL}
        if external:
            provider = AgentProvider(
                provider_id="codex",
                label="Codex",
                description="",
                extends="codex",
                enabled=True,
                available=True,
                unavailable_reason="",
                unavailable_code="",
                models=(CatalogModel(id="agent-model", label="agent-model", hidden=False),),
                modes=(),
                thinking_options=(),
                capabilities=ProviderCapabilities(images=True, structured_output="native", streaming=True),
            )
            monkeypatch.setattr(agent_provider_registry, "get_agent_provider", lambda clerk, pid: provider)
            data.update(provider="agent:codex", model="agent-model", chapter_model=MODEL)
        endpoint_field = "chapter_provider" if external else "provider"
        model_field = "chapter_model" if external else "model"
        rejected = client.post(STREAM_URL, data={**data, endpoint_field: active.endpoint_id, model_field: "unlisted"})
        assert rejected.status_code == 422
        assert rejected.json()["detail"]["code"] == "model_unavailable"

        plan = OutlinePlan(_index(), TEXTS, _outline(), Usage(), reused=False)
        seen: dict = {}
        with (
            patch.object(streaming_mod, "plan_outline", side_effect=_publish_plan(plan)) as planner,
            patch.object(streaming_mod, "generate_chaptered_note", side_effect=_fake_pipeline(seen)),
            patch.object(streaming_mod.note_store, "save_note"),
        ):
            response = client.post(STREAM_URL, data=data)
            task_id = response.headers["X-Task-Id"]
            created.append(task_id)
            assert _events(response)[-1]["type"] == "outline_review"
            outline_provider = "agent:codex" if external else active.endpoint_id
            assert planner.call_args.kwargs["provider"] == outline_provider
            assert "agent_provider" not in planner.call_args.kwargs
            if retry:
                response = client.post(RETRY_URL, data={"task_id": task_id})
                assert response.status_code == 200, response.text
                assert _events(response)[-1]["type"] == "outline_review"
                assert planner.call_args.kwargs["provider"] == outline_provider
                assert "agent_provider" not in planner.call_args.kwargs
            submitted = client.post(REVIEW_URL, data={"task_id": task_id, "outline": _edited_outline_json()})

        assert submitted.status_code == 200, submitted.text
        assert _events(submitted)[-1]["type"] == "done"
        assert seen["model"] == MODEL and seen["provider"] == active.endpoint_id
        assert task_manager.get_task(task_id).result["note_selection"] == {
            "model": MODEL,
            "provider": active.endpoint_id,
            "mode": "chaptered",
        }

    def test_review_stops_after_the_outline_and_persists_the_wait(self, authenticated_client_with_user, folder, created):
        client, _ = authenticated_client_with_user
        plan = OutlinePlan(_index(), TEXTS, _outline(), Usage(input_tokens=100, output_tokens=50), reused=False)
        with (
            patch.object(streaming_mod, "plan_outline", return_value=plan) as planner,
            patch.object(streaming_mod, "generate_chaptered_note") as pipeline,
        ):
            response = client.post(
                STREAM_URL,
                data={"task_folder": "test-task", "model": MODEL, "mode": "chaptered", "review_outline": "true"},
            )
        created.append(response.headers["X-Task-Id"])

        events = _events(response)
        assert [e["type"] for e in events] == ["start", "outline", "outline_review"]
        assert events[-1]["task_id"] == response.headers["X-Task-Id"]
        assert [c["title"] for c in events[-1]["outline"]["chapters"]] == ["Intro", "Graphs"]
        pipeline.assert_not_called()
        planner.assert_called_once()
        assert planner.call_args.kwargs["task_id"] == response.headers["X-Task-Id"]
        task = task_manager.get_task(response.headers["X-Task-Id"])
        assert task.status == TaskStatus.AWAITING_OUTLINE_REVIEW
        assert task.result["outline_review"]["language"] == "中文"

    def test_without_the_flag_the_stream_generates_the_whole_note_as_before(
        self, authenticated_client_with_user, folder, created
    ):
        client, _ = authenticated_client_with_user
        seen: dict = {}
        with (
            patch.object(streaming_mod, "plan_outline") as planner,
            patch.object(streaming_mod, "generate_chaptered_note", side_effect=_fake_pipeline(seen)),
            patch.object(streaming_mod.UniversalFileHandler, "write_file", return_value=True),
        ):
            response = client.post(STREAM_URL, data={"task_folder": "test-task", "model": MODEL, "mode": "chaptered"})
        created.append(response.headers["X-Task-Id"])

        assert [e["type"] for e in _events(response)] == ["start", "outline", "done"]
        planner.assert_not_called()
        assert seen["outline"] is None and seen["reuse"] is False
        assert task_manager.get_task(response.headers["X-Task-Id"]).status == TaskStatus.COMPLETED

    def test_review_is_ignored_in_single_mode(self, authenticated_client_with_user, folder, created):
        client, _ = authenticated_client_with_user
        with (
            patch.object(streaming_mod, "plan_outline") as planner,
            patch.object(streaming_mod, "generate_markdown_note_stream", return_value=iter(["# n"])),
            patch.object(streaming_mod.UniversalFileHandler, "write_file", return_value=True),
        ):
            response = client.post(
                STREAM_URL,
                data={"task_folder": "test-task", "model": MODEL, "mode": "single", "review_outline": "true"},
            )
        created.append(response.headers["X-Task-Id"])

        planner.assert_not_called()
        assert "outline_review" not in response.text

    def test_a_dropped_connection_after_the_pause_keeps_the_task_waiting(self, folder, created, unified_test_user):
        task = task_manager.create_task(
            task_type=TaskType.NOTE_GENERATION,
            model=MODEL,
            original_filename="n",
            clerk_user_id=UNIFIED_TEST_USER_CLERK_ID,
            short_id="test-task",
        )
        created.append(task.id)
        plan = OutlinePlan(_index(), TEXTS, _outline(), Usage(), reused=False)
        with patch.object(streaming_mod, "plan_outline", return_value=plan):
            stream = streaming_mod.generate_chaptered_note_stream_sse(
                task_folder=str(folder),
                model=MODEL,
                language="中文",
                provider="builtin",
                task_id=task.id,
                username="testuser",
                clerk_user_id=UNIFIED_TEST_USER_CLERK_ID,
                review_outline=True,
                base_version=0,
            )
            for chunk in stream:
                if '"outline_review"' in chunk:
                    break
            stream.close()  # the browser went away right after the pause event

        assert task_manager.get_task(task.id).status == TaskStatus.AWAITING_OUTLINE_REVIEW

    def test_a_task_deleted_while_the_outline_was_made_does_not_pause(self, folder, created, unified_test_user):
        task = task_manager.create_task(
            task_type=TaskType.NOTE_GENERATION,
            model=MODEL,
            original_filename="n",
            clerk_user_id=UNIFIED_TEST_USER_CLERK_ID,
            short_id="test-task",
        )
        created.append(task.id)
        task_manager.update_task_status(task.id, TaskStatus.CANCELLED)
        plan = OutlinePlan(_index(), TEXTS, _outline(), Usage(), reused=False)
        with patch.object(streaming_mod, "plan_outline", return_value=plan):
            events = [
                json.loads(c[6:])
                for c in streaming_mod.generate_chaptered_note_stream_sse(
                    task_folder=str(folder),
                    model=MODEL,
                    language="中文",
                    provider="builtin",
                    task_id=task.id,
                    username="testuser",
                    clerk_user_id=UNIFIED_TEST_USER_CLERK_ID,
                    review_outline=True,
                    base_version=0,
                )
                if c.startswith("data: ")
            ]

        assert events[-1]["type"] == "error"
        assert task_manager.get_task(task.id).status == TaskStatus.CANCELLED


class TestReadWaitingOutline:
    def test_returns_the_saved_outline_of_the_waiting_task(self, authenticated_client_with_user, folder, created):
        client, username = authenticated_client_with_user
        task = _waiting_task(f"clerk_{username}", created)

        response = client.get(REVIEW_URL)

        assert response.status_code == 200
        body = response.json()
        assert body["task_id"] == task.id
        assert [c["title"] for c in body["outline"]["chapters"]] == ["Intro", "Graphs"]

    def test_is_404_without_a_waiting_task(self, authenticated_client_with_user, folder, created):
        client, username = authenticated_client_with_user
        _waiting_task(f"clerk_{username}", created, status=TaskStatus.PROCESSING)

        assert client.get(REVIEW_URL).status_code == 404

    def test_does_not_expose_another_users_waiting_task(self, authenticated_client_with_user, folder, created):
        client, _ = authenticated_client_with_user
        _waiting_task(UNIFIED_TEST_USER_CLERK_ID, created)

        assert client.get(REVIEW_URL).status_code == 404

    def test_a_deleted_task_has_nothing_to_review(self, authenticated_client_with_user, folder, created):
        client, username = authenticated_client_with_user
        task = _waiting_task(f"clerk_{username}", created)

        task_manager.update_task_status(task.id, TaskStatus.CANCELLED)

        assert client.get(REVIEW_URL).status_code == 404


class TestSubmitReviewedOutline:
    def _submit(self, client, task_id: str, outline: str, **fields):
        return client.post(REVIEW_URL, data={"task_id": task_id, "outline": outline, **fields})

    @pytest.mark.usefixtures("self_hosted_edition")
    def test_a_new_chapter_endpoint_is_recorded_on_the_task(
        self, authenticated_client_with_user, folder, created, monkeypatch
    ):
        client, _ = authenticated_client_with_user
        active = replace(
            endpoints._empty_builtin_endpoint(),
            endpoint_id="active",
            is_system=False,
            model_ids=[MODEL],
            api_key="test",
            base_url="https://example.test/v1",
        )
        second = replace(active, endpoint_id="second", is_active=False)
        monkeypatch.setattr(endpoints, "list_endpoint_configs", lambda _: [active, second])
        task = _waiting_task(ensure_local_user().clerk_user_id, created)
        task_manager.update_task_status(
            task.id,
            TaskStatus.AWAITING_OUTLINE_REVIEW,
            result={
                "outline_review": {
                    "language": "English",
                    "provider": "agent:codex",
                    "chapter_model": MODEL,
                    "chapter_provider": "active",
                }
            },
        )
        seen: dict = {}
        with (
            patch.object(streaming_mod, "generate_chaptered_note", side_effect=_fake_pipeline(seen)),
            patch.object(streaming_mod.UniversalFileHandler, "write_file", return_value=True),
        ):
            response = self._submit(client, task.id, _edited_outline_json(), model=MODEL, provider="second")

        assert response.status_code == 200, response.text
        assert seen["provider"] == "second"
        saved = task_manager.get_task(task.id).result
        assert saved["outline_review"] == {
            "language": "English",
            "provider": "agent:codex",
            "chapter_model": MODEL,
            "chapter_provider": "second",
        }
        assert saved["note_selection"] == {"model": MODEL, "provider": "second", "mode": "chaptered"}

    @pytest.mark.usefixtures("self_hosted_edition")
    def test_a_save_failure_restores_the_outline_review_source(
        self, authenticated_client_with_user, folder, created, monkeypatch
    ):
        client, _ = authenticated_client_with_user
        active = replace(
            endpoints._empty_builtin_endpoint(),
            endpoint_id="active",
            is_system=False,
            model_ids=[MODEL],
            api_key="test",
            base_url="https://example.test/v1",
        )
        second = replace(active, endpoint_id="second", is_active=False)
        monkeypatch.setattr(endpoints, "list_endpoint_configs", lambda _: [active, second])
        task = _waiting_task(ensure_local_user().clerk_user_id, created)
        task_manager.update_task_status(
            task.id,
            TaskStatus.AWAITING_OUTLINE_REVIEW,
            result={
                "outline_review": {
                    "language": "English",
                    "provider": "agent:codex",
                    "chapter_model": MODEL,
                    "chapter_provider": "active",
                }
            },
        )
        real_replace = os.replace
        failed = False

        def fail_once(src, dst):
            nonlocal failed
            if not failed and os.path.basename(str(dst)) == "outline.json":
                failed = True
                raise OSError("disk full")
            return real_replace(src, dst)

        monkeypatch.setattr(os, "replace", fail_once)
        response = self._submit(client, task.id, _edited_outline_json(), model=MODEL, provider="second")

        assert response.status_code == 503
        assert failed
        saved = task_manager.get_task(task.id).result
        assert saved["outline_review"] == {
            "language": "English",
            "provider": "agent:codex",
            "chapter_model": MODEL,
            "chapter_provider": "active",
        }

    def test_resumes_generation_from_the_edited_outline(self, authenticated_client_with_user, folder, created):
        client, username = authenticated_client_with_user
        task = _waiting_task(f"clerk_{username}", created)
        seen: dict = {}
        with (
            patch.object(streaming_mod, "generate_chaptered_note", side_effect=_fake_pipeline(seen)),
            patch.object(streaming_mod, "plan_outline") as planner,
            patch.object(streaming_mod.UniversalFileHandler, "write_file", return_value=True),
        ):
            response = self._submit(client, task.id, _edited_outline_json())

        assert response.status_code == 200
        assert response.headers["X-Task-Id"] == task.id
        assert [e["type"] for e in _events(response)] == ["start", "outline", "done"]
        planner.assert_not_called()
        assert seen["outline"] is None
        reviewed: Outline = seen["plan"].outline
        assert [c.title for c in reviewed.chapters] == ["Graphs first", "Intro"]
        assert [c.id for c in reviewed.chapters] == [1, 2]
        assert seen["plan"].fallback is None
        assert seen["plan"].input_sha256
        assert seen["reuse"] is False and seen["language"] == "English" and seen["model"] == MODEL
        assert seen["task_id"] == task.id
        assert task_manager.get_task(task.id).status == TaskStatus.COMPLETED

    def test_a_second_submit_does_not_start_a_second_generation(self, authenticated_client_with_user, folder, created):
        client, username = authenticated_client_with_user
        task = _waiting_task(f"clerk_{username}", created)
        seen: dict = {}
        with (
            patch.object(streaming_mod, "generate_chaptered_note", side_effect=_fake_pipeline(seen)) as pipeline,
            patch.object(streaming_mod.UniversalFileHandler, "write_file", return_value=True),
        ):
            first = self._submit(client, task.id, _edited_outline_json())
            second = self._submit(client, task.id, _edited_outline_json())

        assert first.status_code == 200
        assert second.status_code == 409
        assert pipeline.call_count == 1

    def test_an_invalid_outline_is_rejected_and_the_task_keeps_waiting(
        self, authenticated_client_with_user, folder, created
    ):
        client, username = authenticated_client_with_user
        task = _waiting_task(f"clerk_{username}", created)
        with patch.object(streaming_mod, "generate_chaptered_note") as pipeline:
            blank = self._submit(client, task.id, _edited_outline_json(first_title="   "))
            malformed = self._submit(client, task.id, "{not json")

        assert blank.status_code == 422 and "title" in blank.json()["detail"]
        assert malformed.status_code == 422
        pipeline.assert_not_called()
        assert task_manager.get_task(task.id).status == TaskStatus.AWAITING_OUTLINE_REVIEW

    def test_an_outline_that_loses_a_slide_is_rejected(self, authenticated_client_with_user, folder, created):
        client, username = authenticated_client_with_user
        task = _waiting_task(f"clerk_{username}", created)
        outline = _outline()
        outline.chapters[1].slide_keys = outline.chapters[1].slide_keys[:1]

        response = self._submit(client, task.id, outline.model_dump_json())

        assert response.status_code == 422
        assert "aaaa0000_004" in response.json()["detail"]

    def test_another_users_task_cannot_be_resumed(self, authenticated_client_with_user, folder, created):
        client, _ = authenticated_client_with_user
        task = _waiting_task(UNIFIED_TEST_USER_CLERK_ID, created)
        with patch.object(streaming_mod, "generate_chaptered_note") as pipeline:
            response = self._submit(client, task.id, _edited_outline_json())

        assert response.status_code == 404
        pipeline.assert_not_called()
        assert task_manager.get_task(task.id).status == TaskStatus.AWAITING_OUTLINE_REVIEW

    def test_a_task_of_another_folder_cannot_be_resumed_through_this_one(
        self, authenticated_client_with_user, folder, created
    ):
        client, username = authenticated_client_with_user
        task = _waiting_task(f"clerk_{username}", created)
        with Session(engine) as session:
            job = session.get(TaskJob, task.id)
            job.short_id = "other-folder"
            session.add(job)
            session.commit()

        assert self._submit(client, task.id, _edited_outline_json()).status_code == 404

    def test_a_deleted_material_cannot_be_resumed(self, authenticated_client_with_user, folder, created):
        client, username = authenticated_client_with_user
        task = _waiting_task(f"clerk_{username}", created)
        task_manager.update_task_status(task.id, TaskStatus.CANCELLED)
        with patch.object(streaming_mod, "generate_chaptered_note") as pipeline:
            response = self._submit(client, task.id, _edited_outline_json())

        assert response.status_code == 409
        pipeline.assert_not_called()
        assert task_manager.get_task(task.id).status == TaskStatus.CANCELLED

    def test_a_failed_resumed_run_marks_the_task_failed(self, authenticated_client_with_user, folder, created):
        client, username = authenticated_client_with_user
        task = _waiting_task(f"clerk_{username}", created)
        with patch.object(streaming_mod, "generate_chaptered_note", side_effect=RuntimeError("boom")):
            response = self._submit(client, task.id, _edited_outline_json())

        assert _events(response)[-1]["type"] == "error"
        assert task_manager.get_task(task.id).status == TaskStatus.FAILED

    def test_a_save_failure_returns_to_review_and_restores_the_files(
        self, authenticated_client_with_user, folder, created, monkeypatch
    ):
        client, username = authenticated_client_with_user
        task = _waiting_task(f"clerk_{username}", created)
        before = _review_files(str(folder))
        real_replace = os.replace
        failed = False

        def fail_once(src, dst):
            nonlocal failed
            if not failed and os.path.basename(str(dst)) == "outline.json":
                failed = True
                raise OSError("disk full")
            return real_replace(src, dst)

        monkeypatch.setattr(os, "replace", fail_once)
        response = self._submit(client, task.id, _edited_outline_json("USER EDIT"))

        assert response.status_code == 503
        assert "Failed to save the reviewed outline" in response.json()["detail"]
        assert failed
        assert task_manager.get_task(task.id).status == TaskStatus.AWAITING_OUTLINE_REVIEW
        assert _review_files(str(folder)) == before

        seen: dict = {}
        with patch.object(streaming_mod, "generate_chaptered_note", side_effect=_fake_pipeline(seen)):
            retry = self._submit(client, task.id, _edited_outline_json("USER EDIT"))
        assert retry.status_code == 200, retry.text
        assert seen["plan"].outline.chapters[0].title == "USER EDIT"
        assert task_manager.get_task(task.id).status == TaskStatus.COMPLETED


RETRY_URL = "/api/file_parser/generate-note-stream/notes/test-task/outline-review/retry"


def _review_files(task_id: str) -> list[tuple[str, str | None]]:
    """The persisted outline files as raw text, for asserting retry failures leave them untouched."""
    names = ("outline.json", "outline.meta.json", "source_index.json")
    paths = [f"{parts_dir(task_id)}/{name}" for name in names]
    from app.shared.path_helper import UniversalFileHandler

    return [(path, UniversalFileHandler.read_file(path)) for path in paths]


def _new_outline(title: str = "Model outline") -> Outline:
    original = _outline()
    return original.model_copy(update={"lecture_title": title})


def _publish_plan(plan: OutlinePlan | None = None, *, build=None):
    """A plan_outline stand-in that calls the retry handler's publish callback on its result."""
    def run(*args, **kwargs):
        result = build(*args, **kwargs) if build is not None else plan
        if publish := kwargs.get("publish"):
            publish(result)
        return result

    return run


class TestRetryOutlineReview:
    def _waiting_with_fallback(
        self, client, username: str, folder, created: list[str], title: str = "Old outline",
        clerk_user_id: str | None = None,
    ):
        task = _waiting_task(clerk_user_id or f"clerk_{username}", created)
        fallback = OutlineFallback(reason="invalid_reply", split_by="pages")
        outline = _new_outline(title)
        (folder / "note_parts" / "outline.json").write_text(outline.model_dump_json(), encoding="utf-8")
        (folder / "note_parts" / "outline.meta.json").write_text(
            json.dumps({"input_sha256": "sha-old", "fallback": fallback.model_dump(mode="json")}),
            encoding="utf-8",
        )
        return task, fallback

    def test_get_review_reports_the_recorded_fallback(self, authenticated_client_with_user, folder, created):
        client, username = authenticated_client_with_user
        task, fallback = self._waiting_with_fallback(client, username, folder, created)

        body = client.get(REVIEW_URL).json()

        assert body["task_id"] == task.id
        assert body["fallback"] == fallback.model_dump(mode="json")

    def test_retry_success_replaces_the_outline_clears_the_fallback_and_keeps_waiting(
        self, authenticated_client_with_user, folder, created
    ):
        client, username = authenticated_client_with_user
        task, _ = self._waiting_with_fallback(client, username, folder, created)
        replacement = _new_outline("Retried outline")
        plan = OutlinePlan(
            _index(),
            TEXTS,
            replacement,
            Usage(input_tokens=100, output_tokens=50),
            reused=False,
            input_sha256="sha-new",
        )
        with patch.object(streaming_mod, "plan_outline", side_effect=_publish_plan(plan)) as planner:
            response = client.post(RETRY_URL, data={"task_id": task.id})

        assert response.status_code == 200
        events = _events(response)
        assert [e["type"] for e in events] == ["start", "outline_review"]
        assert events[-1]["task_id"] == task.id
        assert events[-1]["outline"]["lecture_title"] == "Retried outline"
        assert events[-1]["fallback"] is None
        assert planner.call_args.kwargs["save"] is False
        assert planner.call_args.kwargs["reuse"] is False
        assert planner.call_args.kwargs["language"] == "English"
        assert task_manager.get_task(task.id).status == TaskStatus.AWAITING_OUTLINE_REVIEW
        assert load_outline_fallback(str(folder)) is None
        assert (folder / "note_parts" / "outline.json").read_text(encoding="utf-8").find("Retried outline") >= 0
        meta = json.loads((folder / "note_parts" / "outline.meta.json").read_text(encoding="utf-8"))
        assert meta["input_sha256"] == "sha-new"
        assert meta["fallback"] is None

    def test_a_second_fallback_is_not_saved_and_keeps_the_outline(
        self, authenticated_client_with_user, folder, created
    ):
        client, username = authenticated_client_with_user
        task, fallback = self._waiting_with_fallback(client, username, folder, created)
        before = _review_files(str(folder))
        plan = OutlinePlan(
            _index(),
            TEXTS,
            _new_outline("Never saved"),
            Usage(input_tokens=10, output_tokens=5),
            reused=False,
            fallback=OutlineFallback(reason="no_usable_chapters", split_by="pages"),
            input_sha256="sha-new",
        )
        with patch.object(streaming_mod, "plan_outline", side_effect=_publish_plan(plan)):
            response = client.post(RETRY_URL, data={"task_id": task.id})

        events = _events(response)
        assert [e["type"] for e in events] == ["start", "error"]
        assert events[-1]["code"] == "outline_fallback"
        assert "current outline is kept" in events[-1]["message"]
        assert task_manager.get_task(task.id).status == TaskStatus.AWAITING_OUTLINE_REVIEW
        assert _review_files(str(folder)) == before
        assert load_outline_fallback(str(folder)) == fallback

    def test_a_model_configuration_error_is_reported_with_its_original_message(
        self, authenticated_client_with_user, folder, created
    ):
        client, username = authenticated_client_with_user
        task, fallback = self._waiting_with_fallback(client, username, folder, created)
        before = _review_files(str(folder))
        detail = endpoints.endpoint_not_configured_message("My Endpoint")

        def fail(*args, **kwargs):
            raise RuntimeError(f"Outline model error: {detail}") from EndpointNotConfiguredError(detail)

        with patch.object(streaming_mod, "plan_outline", side_effect=fail):
            response = client.post(RETRY_URL, data={"task_id": task.id})

        events = _events(response)
        assert [e["type"] for e in events] == ["start", "error"]
        assert events[-1]["message"] == detail
        assert task_manager.get_task(task.id).status == TaskStatus.AWAITING_OUTLINE_REVIEW
        assert _review_files(str(folder)) == before
        assert load_outline_fallback(str(folder)) == fallback

    def test_a_gateway_failure_reason_is_returned_and_the_outline_stays(
        self, authenticated_client_with_user, folder, created
    ):
        client, username = authenticated_client_with_user
        task, _ = self._waiting_with_fallback(client, username, folder, created)
        before = _review_files(str(folder))

        def fail(*args, **kwargs):
            raise RuntimeError("Outline model error: upstream busy") from GatewayError("upstream busy")

        with patch.object(streaming_mod, "plan_outline", side_effect=fail):
            response = client.post(RETRY_URL, data={"task_id": task.id})

        events = _events(response)
        assert events[-1]["type"] == "error" and events[-1]["message"] == "upstream busy"
        assert _review_files(str(folder)) == before
        assert task_manager.get_task(task.id).status == TaskStatus.AWAITING_OUTLINE_REVIEW

    def test_an_unexpected_internal_error_is_not_exposed(self, authenticated_client_with_user, folder, created):
        client, username = authenticated_client_with_user
        task, fallback = self._waiting_with_fallback(client, username, folder, created)
        before = _review_files(str(folder))
        with patch.object(
            streaming_mod, "plan_outline", side_effect=RuntimeError("postgresql://user@10.0.0.5 refused")
        ):
            response = client.post(RETRY_URL, data={"task_id": task.id})

        events = _events(response)
        assert events[-1]["type"] == "error"
        assert events[-1]["message"] == "Failed to generate the outline with the model."
        assert "10.0.0.5" not in response.text and "postgresql" not in response.text
        assert _review_files(str(folder)) == before
        assert load_outline_fallback(str(folder)) == fallback

    def test_a_write_failure_restores_the_previous_files_and_keeps_the_wait(
        self, authenticated_client_with_user, folder, created, monkeypatch
    ):
        client, username = authenticated_client_with_user
        task, fallback = self._waiting_with_fallback(client, username, folder, created)
        before = _review_files(str(folder))
        plan = OutlinePlan(
            _index(),
            TEXTS,
            _new_outline("Half written"),
            Usage(),
            reused=False,
            input_sha256="sha-new",
        )
        real_replace = os.replace
        failed = False

        def fail_once(src, dst):
            nonlocal failed
            if not failed and os.path.basename(str(dst)) == "outline.meta.json":
                failed = True
                raise OSError("No space left on device")
            return real_replace(src, dst)

        monkeypatch.setattr(os, "replace", fail_once)
        with patch.object(streaming_mod, "plan_outline", side_effect=_publish_plan(plan)):
            response = client.post(RETRY_URL, data={"task_id": task.id})

        events = _events(response)
        assert events[-1]["type"] == "error"
        assert events[-1]["message"] == "Failed to save the new outline."
        assert failed
        assert task_manager.get_task(task.id).status == TaskStatus.AWAITING_OUTLINE_REVIEW
        assert _review_files(str(folder)) == before
        assert load_outline_fallback(str(folder)) == fallback

    def test_another_tab_resuming_during_the_call_discards_the_result(
        self, authenticated_client_with_user, folder, created
    ):
        client, username = authenticated_client_with_user
        task, fallback = self._waiting_with_fallback(client, username, folder, created)
        before = _review_files(str(folder))
        plan = OutlinePlan(_index(), TEXTS, _new_outline("Discarded"), Usage(), reused=False, input_sha256="sha-new")

        def change_task(*args, **kwargs):
            task_manager.update_task_status(task.id, TaskStatus.PROCESSING)
            return plan

        with (
            patch.object(streaming_mod, "plan_outline", side_effect=_publish_plan(build=change_task)),
            patch.object(streaming_mod, "save_outline_plan") as save,
        ):
            response = client.post(RETRY_URL, data={"task_id": task.id})

        events = _events(response)
        assert events[-1]["type"] == "error"
        assert events[-1]["code"] == "task_closed"
        assert "already resumed, cancelled or deleted" in events[-1]["message"]
        save.assert_not_called()
        assert _review_files(str(folder)) == before
        assert load_outline_fallback(str(folder)) == fallback

    def test_concurrent_retries_with_the_real_planner_pay_and_save_once(
        self, authenticated_client_with_user, folder, created
    ):
        client, username = authenticated_client_with_user
        task, _ = self._waiting_with_fallback(client, username, folder, created)
        started = threading.Event()
        release = threading.Event()
        model_calls: list[int] = []

        def fake_complete(*_args, **_kwargs):
            model_calls.append(1)
            started.set()
            assert release.wait(5)
            return _outline_reply(_outline()), Usage(input_tokens=10, output_tokens=5)

        def run_retry(_: int) -> list[dict]:
            stream = streaming_mod.retry_outline_review_stream_sse(
                task_folder=str(folder),
                model=MODEL,
                language="English",
                provider="dmxapi",
                task_id=task.id,
                username=username,
                clerk_user_id=UNIFIED_TEST_USER_CLERK_ID,
            )
            return [json.loads(chunk[6:]) for chunk in stream if chunk.startswith("data: ")]

        with (
            patch.object(recipe_runner, "complete", side_effect=fake_complete),
            patch.object(streaming_mod, "save_outline_plan", wraps=streaming_mod.save_outline_plan) as save,
        ):
            with ThreadPoolExecutor(max_workers=2) as pool:
                first = pool.submit(run_retry, 0)
                assert started.wait(5)
                second = pool.submit(run_retry, 1)
                time.sleep(0.2)
                release.set()
                results = [first.result(timeout=10), second.result(timeout=10)]

        assert len(model_calls) == 1
        assert save.call_count == 1
        assert [result[-1]["type"] for result in results] == ["outline_review", "outline_review"]
        assert task_manager.get_task(task.id).status == TaskStatus.AWAITING_OUTLINE_REVIEW

    def test_a_disconnect_during_the_model_call_keeps_waiting_and_the_outline(
        self, authenticated_client_with_user, folder, created, monkeypatch
    ):
        client, username = authenticated_client_with_user
        task, fallback = self._waiting_with_fallback(client, username, folder, created)
        before = _review_files(str(folder))
        monkeypatch.setattr(streaming_mod, "HEARTBEAT_INTERVAL_S", 0.01)
        finished = threading.Event()

        def slow_plan(*args, **kwargs):
            should_stop = kwargs["should_stop"]
            limit = time.monotonic() + 5
            while not should_stop() and time.monotonic() < limit:
                time.sleep(0.01)
            assert should_stop()
            finished.set()
            raise GenerationCancelled("note stream closed")

        with patch.object(streaming_mod, "plan_outline", side_effect=slow_plan):
            stream = streaming_mod.retry_outline_review_stream_sse(
                task_folder=str(folder),
                model=MODEL,
                language="English",
                provider="builtin",
                task_id=task.id,
                username=username,
                clerk_user_id=UNIFIED_TEST_USER_CLERK_ID,
            )
            try:
                start = next(stream)
                assert json.loads(start[6:])["type"] == "start"
                assert next(stream) == ": ping\n\n"
            finally:
                stream.close()

        assert finished.wait(timeout=2)
        assert task_manager.get_task(task.id).status == TaskStatus.AWAITING_OUTLINE_REVIEW
        assert _review_files(str(folder)) == before
        assert load_outline_fallback(str(folder)) == fallback

    def test_another_users_task_is_not_found(self, authenticated_client_with_user, folder, created):
        client, _ = authenticated_client_with_user
        task, _ = self._waiting_with_fallback(
            client, "other", folder, created, clerk_user_id=UNIFIED_TEST_USER_CLERK_ID
        )
        with patch.object(streaming_mod, "plan_outline") as planner:
            response = client.post(RETRY_URL, data={"task_id": task.id})
        assert response.status_code == 404
        planner.assert_not_called()

    def test_a_task_not_waiting_for_review_is_a_conflict(self, authenticated_client_with_user, folder, created):
        client, username = authenticated_client_with_user
        task, _ = self._waiting_with_fallback(client, username, folder, created)
        task_manager.update_task_status(task.id, TaskStatus.PROCESSING)
        with patch.object(streaming_mod, "plan_outline") as planner:
            response = client.post(RETRY_URL, data={"task_id": task.id})
        assert response.status_code == 409
        planner.assert_not_called()

    def test_a_negative_balance_blocks_the_retry_before_the_model_call(
        self, authenticated_client_with_user, folder, created
    ):
        client, username = authenticated_client_with_user
        task, _ = self._waiting_with_fallback(client, username, folder, created)
        with (
            patch(
                "app.document_parsing.note_routes.check_negative_balance",
                side_effect=HTTPException(status_code=402, detail="Insufficient balance"),
            ),
            patch.object(streaming_mod, "plan_outline") as planner,
        ):
            response = client.post(RETRY_URL, data={"task_id": task.id})
        assert response.status_code == 402
        planner.assert_not_called()


class TestNoteContentFallback:
    def test_note_content_reports_acceptance_errors(
        self, authenticated_client_with_user, folder, created
    ):
        from app.kernel.artifacts import get_artifact_store, workspace_for_task_folder

        client, username = authenticated_client_with_user
        task = _waiting_task(f"clerk_{username}", created)
        (folder / "note.md").write_text("# Note\n", encoding="utf-8")
        (folder / ".note_version").write_text("1", encoding="utf-8")
        workspace = workspace_for_task_folder(str(folder))
        store = get_artifact_store()
        store.put_text(
            workspace,
            "note.final",
            "note",
            "# Note\n",
            validation_report={
                "file_name": "note.md",
                "acceptance": {
                    "passed": False,
                    "issues": [
                        {
                            "code": "empty_section",
                            "severity": "error",
                            "message": "This section needs content.",
                            "location": "line 3",
                        },
                        {"code": "no_headings", "severity": "warning", "message": "Add headings."},
                    ],
                    "issue_count": 2,
                    "metrics": {},
                },
            },
        )
        try:
            with (
                patch("app.notes.crud_routes.resolve_user_task_folder", return_value=str(folder)),
                patch("app.notes.note_helpers.resolve_user_task_folder", return_value=str(folder)),
                patch("app.notes.note_helpers._use_object_storage", return_value=False),
            ):
                response = client.get(f"/api/html_notes/task/{task.short_id}/content")
            assert response.status_code == 200
            body = response.json()
            assert body["content"] == "# Note\n"
            assert body["acceptance"]["issues"] == [
                {
                    "kind": "note.final",
                    "code": "empty_section",
                    "severity": "error",
                    "message": "This section needs content.",
                    "location": "line 3",
                }
            ]
            assert isinstance(body["acceptance"]["report_id"], str)
        finally:
            store.delete_workspaces([workspace])

    def test_note_content_reports_the_fallback_metadata(
        self, authenticated_client_with_user, folder, created
    ):
        client, username = authenticated_client_with_user
        task, fallback = TestRetryOutlineReview()._waiting_with_fallback(client, username, folder, created)
        (folder / "note.md").write_text("# Note\n", encoding="utf-8")
        (folder / ".note_version").write_text("1", encoding="utf-8")

        with (
            patch("app.notes.crud_routes.resolve_user_task_folder", return_value=str(folder)),
            patch("app.notes.note_helpers.resolve_user_task_folder", return_value=str(folder)),
            patch("app.notes.note_helpers._use_object_storage", return_value=False),
        ):
            response = client.get(f"/api/html_notes/task/{task.short_id}/content")

        assert response.status_code == 200
        assert response.json()["outline_fallback"] == fallback.model_dump(mode="json")
        assert response.json()["chaptered"] is True

    def test_note_content_has_no_fallback_for_a_model_made_outline(
        self, authenticated_client_with_user, folder, created
    ):
        client, username = authenticated_client_with_user
        task = _waiting_task(f"clerk_{username}", created)
        (folder / "note_parts" / "outline.meta.json").write_text(
            json.dumps({"input_sha256": "x", "fallback": None}), encoding="utf-8"
        )
        (folder / "note.md").write_text("# Note\n", encoding="utf-8")
        (folder / ".note_version").write_text("1", encoding="utf-8")

        with (
            patch("app.notes.crud_routes.resolve_user_task_folder", return_value=str(folder)),
            patch("app.notes.note_helpers.resolve_user_task_folder", return_value=str(folder)),
            patch("app.notes.note_helpers._use_object_storage", return_value=False),
        ):
            body = client.get(f"/api/html_notes/task/{task.short_id}/content").json()

        assert body["outline_fallback"] is None


SINGLE_STREAM = (STREAM_URL, {"mode": "single"})
CHAPTERED_STREAM = (STREAM_URL, {"mode": "chaptered"})
EVERY_STREAM = pytest.mark.parametrize(
    ("url", "options"),
    [
        SINGLE_STREAM,
        CHAPTERED_STREAM,
        (STREAM_URL, {"mode": "chaptered", "review_outline": "true"}),
        (f"{STREAM_URL}-v2", {}),
    ],
    ids=["single", "chaptered", "review", "v2"],
)


class TestInitialStreamErrors:
    @pytest.mark.parametrize(("url", "options"), [SINGLE_STREAM, CHAPTERED_STREAM], ids=["single", "chaptered"])
    def test_upstream_404_reaches_stream_and_task(self, authenticated_client_with_user, folder, created, url, options):
        client, _ = authenticated_client_with_user
        upstream = httpx.MockTransport(lambda _: httpx.Response(404, json={"error": {"message": "private detail"}}))
        with (
            patch("app.gateway.endpoints.validate_provider_base_url"),
            patch("app.gateway.protocols.new_client", side_effect=lambda *args, **kwargs: httpx.Client(transport=upstream)),
        ):
            response = client.post(url, data={"task_folder": "test-task", "model": MODEL, **options})
        task_id = response.headers["X-Task-Id"]
        created.append(task_id)
        event = _events(response)[-1]
        assert event["type"] == "error"
        assert "Upstream returned HTTP 404" in event["message"]
        assert "private detail" not in response.text
        task = task_manager.get_task(task_id)
        assert task.status == TaskStatus.FAILED and task.error_message == event["message"]

    @EVERY_STREAM
    def test_an_endpoint_removed_after_dispatch_reaches_stream_and_task(
        self, authenticated_client_with_user, folder, created, url, options
    ):
        client, _ = authenticated_client_with_user
        message = "Endpoint 'selected' is in the Trash. Restore it or choose another endpoint."
        with (
            patch.object(streaming_mod.gpt_handler, "get_endpoint_config", side_effect=endpoints.EndpointNotFoundError(message)),
            patch("app.gateway.protocols.new_client") as upstream,
        ):
            response = client.post(url, data={"task_folder": "test-task", "model": MODEL, **options})
        task_id = response.headers["X-Task-Id"]
        created.append(task_id)
        assert _events(response)[-1] == {"type": "error", "message": message}
        task = task_manager.get_task(task_id)
        assert task.status == TaskStatus.FAILED and task.error_message == message
        upstream.assert_not_called()

    @EVERY_STREAM
    @pytest.mark.parametrize("gateway", [True, False])
    def test_only_gateway_details_are_public(self, authenticated_client_with_user, folder, created, url, options, gateway):
        client, _ = authenticated_client_with_user
        failure = RuntimeError("private detail")
        if gateway:
            failure.__cause__ = GatewayError("Model unavailable")
        with (
            patch.object(streaming_mod, "_iter_with_heartbeat", side_effect=failure),
            patch.object(streaming_mod, "capture_error") as reported,
        ):
            response = client.post(url, data={"task_folder": "test-task", "model": MODEL, **options})
        task_id = response.headers["X-Task-Id"]
        created.append(task_id)
        event = _events(response)[-1]
        expected = "Model unavailable" if gateway else "An internal error occurred during note generation"
        assert event == {"type": "error", "message": expected}
        assert "private detail" not in response.text
        assert task_manager.get_task(task_id).error_message == event["message"]
        if gateway:
            reported.assert_not_called()
        else:
            reported.assert_called_once()
            assert reported.call_args.args[0] is failure

    @pytest.mark.parametrize(("url", "options"), [SINGLE_STREAM, CHAPTERED_STREAM], ids=["single", "chaptered"])
    def test_internal_details_stay_private(self, authenticated_client_with_user, folder, created, url, options):
        client, _ = authenticated_client_with_user
        failure = RuntimeError("private detail")
        with (
            patch.object(streaming_mod, "_iter_with_heartbeat", side_effect=failure),
            patch.object(streaming_mod, "capture_error") as reported,
        ):
            response = client.post(url, data={"task_folder": "test-task", "model": MODEL, **options})
        task_id = response.headers["X-Task-Id"]
        created.append(task_id)
        event = _events(response)[-1]
        assert event == {"type": "error", "message": "An internal error occurred during note generation"}
        assert "private detail" not in response.text
        assert task_manager.get_task(task_id).error_message == event["message"]
        reported.assert_called_once()
        assert reported.call_args.args[0] is failure


class TestStreamConfigurationErrors:
    DETAIL = endpoints.endpoint_not_configured_message("My Endpoint")

    def test_chaptered_stream_reports_the_provider_configuration_message(
        self, authenticated_client_with_user, folder, created
    ):
        client, _ = authenticated_client_with_user

        def fail(*args, **kwargs):
            raise RuntimeError(f"Outline model error: {self.DETAIL}") from EndpointNotConfiguredError(self.DETAIL)

        with patch.object(streaming_mod, "plan_outline", side_effect=fail):
            response = client.post(
                STREAM_URL,
                data={
                    "task_folder": "test-task",
                    "model": MODEL,
                    "mode": "chaptered",
                    "review_outline": "true",
                },
            )
        task_id = response.headers["X-Task-Id"]
        created.append(task_id)

        events = _events(response)
        assert [e["type"] for e in events] == ["start", "error"]
        assert events[-1]["message"] == self.DETAIL
        task = task_manager.get_task(task_id)
        assert task.status == TaskStatus.FAILED and task.error_message == self.DETAIL

    def test_chapter_stage_reports_the_provider_configuration_message(
        self, authenticated_client_with_user, folder, created, monkeypatch
    ):
        client, _ = authenticated_client_with_user
        monkeypatch.setattr(endpoints.settings, "APP_MODE", "local")

        response = client.post(
            STREAM_URL,
            data={"task_folder": "test-task", "model": MODEL, "mode": "chaptered"},
        )
        task_id = response.headers["X-Task-Id"]
        created.append(task_id)

        events = _events(response)
        assert [e["type"] for e in events] == ["start", "error"]
        assert events[-1]["message"].startswith("OpenRouter is not configured.")
        task = task_manager.get_task(task_id)
        assert task.status == TaskStatus.FAILED and task.error_message.startswith("OpenRouter is not configured.")

    def test_chapter_regeneration_stream_reports_the_provider_configuration_message(self, monkeypatch, created):
        monkeypatch.setattr(endpoints.settings, "APP_MODE", "local")
        outline = Outline.model_validate(_outline().model_dump())
        task_id = "chapter-config-error"
        created.append(task_id)

        events = [
            json.loads(chunk[6:])
            for chunk in streaming_mod.regenerate_chapter_stream_sse(
                task_folder="/unused/task",
                outline=outline,
                chapter=outline.chapters[0],
                model=MODEL,
                language="English",
                provider="",
                clerk_user_id=UNIFIED_TEST_USER_CLERK_ID,
                task_id=task_id,
            )
            if chunk.startswith("data: ")
        ]

        assert [event["type"] for event in events] == ["start", "error"]
        assert events[-1]["message"].startswith("OpenRouter is not configured.")


def test_interrupted_paid_outline_resumes_in_its_language_then_pauses_at_review(
    authenticated_client_with_user, folder, created
):
    from tests.note_generation.test_generation_recipe import Model, patched_model

    client, _ = authenticated_client_with_user
    data = {"task_folder": "test-task", "model": MODEL, "mode": "chaptered", "review_outline": "true"}
    model = Model(_outline())
    marker = folder / "note_parts/generation.json"

    def cancel(*args, **kwargs):
        result = model.complete(*args, **kwargs)
        assert task_manager.update_task_status(kwargs["task_id"], TaskStatus.CANCELLED)
        return result

    with patched_model(model):
        with patch.object(recipe_runner, "complete", cancel):
            first = client.post(STREAM_URL, data={**data, "language": "English"})
        created.append(first.headers["X-Task-Id"])
        assert task_manager.get_task(created[0]).status == TaskStatus.CANCELLED
        assert (folder / "note_parts/outline.meta.json").exists()
        retry = client.post(STREAM_URL, data=data)
        created.append(retry.headers["X-Task-Id"])
        assert _events(retry)[-1]["type"] == "outline_review"
        assert model.counts() == (1, 0, 0)
        assert task_manager.get_task(created[-1]).result["outline_review"]["language"] == "English"
        record = json.loads(marker.read_text())
        assert record["paused"] and record["task_id"] == created[-1]
        assert record["id"] == json.loads((folder / "note_parts/outline.meta.json").read_text())["generation"]
        redo = client.post(RETRY_URL, data={"task_id": created[-1]})
        assert redo.status_code == 200 and model.counts() == (2, 0, 0)
        assert json.loads(marker.read_text()) == record


@pytest.mark.parametrize("source", ["chapter", "task", "manifest"])
def test_legacy_retry_recovers_english_from_saved_progress(authenticated_client_with_user, folder, created, source):
    from tests.note_generation.test_generation_recipe import Model, patched_model

    client, username = authenticated_client_with_user
    model = Model(_outline())
    with patched_model(model):
        streaming_mod.generate_chaptered_note(
            str(folder), MODEL, language="English", write_note=False, lecture_name=folder.name
        )
        parts = folder / "note_parts"
        (parts / "generation.json").unlink(missing_ok=True)
        for name in ("repair/final.md", "repair/final.meta.json"):
            (parts / name).unlink()
        if source != "manifest":
            (parts / "run.json").unlink()
        if source != "chapter":
            (parts / "ch_02.md").unlink()
            (parts / "ch_02.meta.json").unlink()
        for path in parts.glob("*.meta.json"):
            meta = json.loads(path.read_text())
            meta.pop("generation", None)
            if path.name == "ch_02.meta.json":
                meta["language"] = "English"
            path.write_text(json.dumps(meta))
        if source == "task":
            _waiting_task(f"clerk_{username}", created, status=TaskStatus.FAILED)
        retry = client.post(STREAM_URL, data={"task_folder": "test-task", "model": MODEL, "mode": "chaptered"})
        created.append(retry.headers["X-Task-Id"])
    assert _events(retry)[-1]["type"] == "done"
    assert task_manager.get_task(created[-1]).result["language"] == "English"
    if source == "chapter":
        assert model.counts() == (1, 2, 0)
    else:
        assert model.counts() == (1, 3, 0) and model.calls()[-1] == "Graphs"


def test_review_retry_reuses_unchanged_chapters_after_save_failure(
    authenticated_client_with_user, folder, created, failing_storage
):
    from tests.note_generation.test_generation_recipe import TaggedModel, patched_model

    client, _ = authenticated_client_with_user
    model = TaggedModel(_outline())
    model.titles.append("Overview")
    marker = folder / "note_parts/generation.json"

    def start():
        data = {"task_folder": "test-task", "model": MODEL, "mode": "chaptered", "review_outline": "true"}
        response = client.post(STREAM_URL, data=data)
        created.append(response.headers["X-Task-Id"])
        event = _events(response)[-1]
        assert event["type"] == "outline_review"
        return event["outline"]

    def submit(outline):
        return client.post(REVIEW_URL, data={"task_id": created[-1], "outline": json.dumps(outline)})

    with patched_model(model):
        outline = start()
        generation = json.loads(marker.read_text())["id"]
        with failing_storage("PutObject", "/test-task/note.md"):
            assert _events(submit(outline))[-1]["type"] == "error"
        active = json.loads(marker.read_text())
        assert active["id"] == generation and "paused" not in active
        assert model.counts() == (1, 2, 0)
        model.tag = "NEW"
        retry = start()
        retry["chapters"][0]["title"] = "Overview"
        paused = json.loads(marker.read_text())
        assert paused["id"] == generation and paused["paused"] and paused["task_id"] == created[-1]
        done = _events(submit(retry))[-1]
    assert done["type"] == "done"
    assert model.counts() == (1, 3, 0) and model.calls()[-1] == "Overview"
    assert "Overview body NEW" in done["final_content"]
    assert "Graphs body OLD" in done["final_content"]
    assert not marker.exists()


def test_leaving_review_then_generate_requests_a_new_outline(authenticated_client_with_user, folder, created):
    from tests.note_generation.test_generation_recipe import Model, patched_model

    client, _ = authenticated_client_with_user
    model = Model(_outline())
    data = {"task_folder": "test-task", "model": MODEL, "mode": "chaptered", "review_outline": "true"}
    with patched_model(model):
        first = client.post(STREAM_URL, data=data)
        created.append(first.headers["X-Task-Id"])
        assert _events(first)[-1]["type"] == "outline_review"
        marker = folder / "note_parts/generation.json"
        record = json.loads(marker.read_text())
        client.post(f"/api/file_parser/task/{created[-1]}/cancel").raise_for_status()
        model.reply = _outline_reply(_new_outline("Fresh outline"))
        second = client.post(STREAM_URL, data=data)
        created.append(second.headers["X-Task-Id"])
    assert model.counts() == (2, 0, 0)
    assert _events(second)[-1]["outline"]["lecture_title"] == "Fresh outline"
    assert json.loads(marker.read_text())["id"] != record["id"]
