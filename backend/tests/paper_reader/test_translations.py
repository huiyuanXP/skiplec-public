import asyncio
import hashlib
import json
import os
import signal
import subprocess
import sys
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
from contextvars import ContextVar
from dataclasses import replace
from unittest.mock import patch

import httpx
import pytest
from sqlmodel import Session

from app.auth.local_mode import ensure_local_user
from app.core.config import settings
from app.core.db import engine
from app.core.db_models import PaidAttemptRow
from app.gateway import protocols
from app.gateway.billing import CallAttribution
from app.kernel import recipe_runner
from app.kernel.artifact_schemas import migrate_payload
from app.kernel.artifacts import read_json_artifact
from app.kernel.recipe_runner import RunOptions
from app.llm.translation import SYSTEM_PROMPT, USER_PROMPT, source_hash_for_text
from app.notes.trash_store import get_trash_store
from app.paper_reader import translation_service
from app.paper_reader.storage_service import complete_paper_reader_parse
from app.paper_reader.translation_recipe import generate_and_store_translations
from app.paper_reader.translation_schemas import (
    PaperReaderTranslationBlockRequest,
    PaperReaderTranslationGenerateRequest,
)
from app.paper_reader.translation_service import (
    get_translation_store_path,
    load_visible_translations,
    read_translation_store,
    write_translation_store,
)
from app.shared.path_helper import UniversalFileHandler
from app.shared.user_paths import resolve_user_task_folder
from tests.paper_reader.conftest import translation_payload, upload_paper

pytestmark = pytest.mark.usefixtures("self_hosted_edition")

ATTRIBUTION = CallAttribution("translation")
GENERATE = "app.llm.gpt_handler.gpt_handler.generate_response"


@contextmanager
def translation_lock_waiter():
    """Signal when a second translation call starts waiting on the shared block lock."""
    waiter = threading.Event()
    original = recipe_runner.held_lock
    calls = 0
    count_lock = threading.Lock()

    def recording(name, *args, **kwargs):
        nonlocal calls
        if not kwargs.get("wait", True):
            return original(name, *args, **kwargs)
        with count_lock:
            calls += 1
            if calls >= 2:
                waiter.set()
        return original(name, *args, **kwargs)

    with patch.object(recipe_runner, "held_lock", recording):
        yield waiter


def test_translation_block_request_accepts_single_block_text_up_to_the_limit():
    text = "A" * 20_000

    block = PaperReaderTranslationBlockRequest(id="p0-long", text=text)

    assert block.text == text


def test_translation_block_request_rejects_text_beyond_the_limit():
    from pydantic import ValidationError

    with pytest.raises(ValidationError):
        PaperReaderTranslationBlockRequest(id="p0-too-long", text="A" * 20_001)


def test_generate_paper_reader_translations_persists_blocks(
    authenticated_client, created_test_user, test_data_dir, paper_route
):
    paper_route(created_test_user, "task-translate")
    task_dir = test_data_dir / "task-translate"
    task_dir.mkdir()
    translation_file = task_dir / "paper_reader_translations.json"

    mock_generate_response = [
        {"choices": [{"message": {"content": "第一段译文"}}]},
        {"choices": [{"message": {"content": "第二段译文"}}]},
    ]

    with (
        patch("app.paper_reader.translation_service.resolve_user_task_folder", return_value=str(task_dir)),
        patch(
            GENERATE, side_effect=mock_generate_response
        ) as mock_generate,
    ):
        response = authenticated_client.post(
            "/api/paper_reader/task/task-translate/translations/generate",
            json={
                "file_name": "paper.md",
                "model": "gpt-4o-mini",
                "provider": "openrouter",
                "target_language": "zh-CN",
                "blocks": [
                    {"id": "p0-b1", "text": "First paragraph."},
                    {"id": "p0-b2", "text": "Second paragraph."},
                ],
            },
        )

    assert response.status_code == 200
    assert response.json()["translations"] == {"p0-b1": "第一段译文", "p0-b2": "第二段译文"}
    assert mock_generate.call_count == 2
    assert mock_generate.call_args.kwargs["provider_id"] == "openrouter"
    assert mock_generate.call_args.kwargs["model"] == "gpt-4o-mini"

    stored = json.loads(translation_file.read_text(encoding="utf-8"))
    assert stored["file_name"] == "paper.md"
    assert stored["target_language"] == "zh-CN"
    assert stored["blocks"]["p0-b1"]["source_text"] == "First paragraph."
    assert stored["blocks"]["p0-b1"]["translated_text"] == "第一段译文"
    artifact, artifact_payload = read_json_artifact(str(task_dir), "paper.translation", "translations")
    assert artifact.status == "accepted"
    assert artifact_payload["blocks"]["p0-b1"]["translated_text"] == "第一段译文"


def test_generate_paper_reader_translations_splits_long_blocks(
    authenticated_client, created_test_user, test_data_dir, paper_route
):
    from app.llm.translation import MAX_TRANSLATION_CHUNK_CHARS

    task_dir = test_data_dir / "task-long-translate"
    task_dir.mkdir()
    long_text = ("Long academic sentence with technical terminology. " * 300).strip()
    paper_route(created_test_user, "task-long-translate", long_text)

    with (
        patch("app.paper_reader.translation_service.resolve_user_task_folder", return_value=str(task_dir)),
        patch(
            GENERATE,
            side_effect=[
                {"choices": [{"message": {"content": "第一段长译文"}}]},
                {"choices": [{"message": {"content": "第二段长译文"}}]},
            ],
        ) as mock_generate,
    ):
        response = authenticated_client.post(
            "/api/paper_reader/task/task-long-translate/translations/generate",
            json={
                "file_name": "paper.md",
                "model": "gpt-4o-mini",
                "provider": "openrouter",
                "target_language": "zh-CN",
                "blocks": [{"id": "p0-b1", "text": long_text}],
            },
        )

    assert response.status_code == 200
    assert response.json()["translations"] == {"p0-b1": "第一段长译文\n\n第二段长译文"}
    assert mock_generate.call_count == 2
    for call in mock_generate.call_args_list:
        user_message = call.kwargs["messages"][1]["content"]
        chunk = user_message.split("<text>\n", 1)[1].removesuffix("\n</text>")
        assert len(chunk) <= MAX_TRANSLATION_CHUNK_CHARS


def test_generate_paper_reader_translations_wraps_provider_errors(
    authenticated_client, created_test_user, test_data_dir, paper_route
):
    paper_route(created_test_user, "task-provider-error")
    task_dir = test_data_dir / "task-provider-error"
    task_dir.mkdir()

    with (
        patch("app.paper_reader.translation_service.resolve_user_task_folder", return_value=str(task_dir)),
        patch(
            GENERATE,
            side_effect=ValueError("Unknown endpoint: missing_provider"),
        ),
    ):
        response = authenticated_client.post(
            "/api/paper_reader/task/task-provider-error/translations/generate",
            json={
                "file_name": "paper.md",
                "model": "gpt-4o-mini",
                "provider": "openrouter",
                "target_language": "zh-CN",
                "blocks": [{"id": "p0-b1", "text": "First paragraph."}],
            },
        )

    assert response.status_code == 502
    assert response.json()["detail"] == "Unknown endpoint: missing_provider"


def test_generate_paper_reader_translations_reports_an_upstream_account_rejection(
    authenticated_client, created_test_user, test_data_dir, paper_route
):
    paper_route(created_test_user, "task-upstream-rejected")
    task_dir = test_data_dir / "task-upstream-rejected"
    task_dir.mkdir()

    def payment_required(*_args, **_kwargs):
        protocols._raise_for_status(
            httpx.Response(
                402,
                json={"error": {"message": "Insufficient credits"}},
                request=httpx.Request("POST", "https://api.example.test/v1/chat/completions"),
            ),
            "call-1",
        )

    with (
        patch("app.paper_reader.translation_service.resolve_user_task_folder", return_value=str(task_dir)),
        patch(GENERATE, side_effect=payment_required),
    ):
        response = authenticated_client.post(
            "/api/paper_reader/task/task-upstream-rejected/translations/generate",
            json={
                "file_name": "paper.md",
                "model": "gpt-4o-mini",
                "provider": "openrouter",
                "target_language": "zh-CN",
                "blocks": [{"id": "p0-b1", "text": "First paragraph."}],
            },
        )

    assert response.status_code == 502
    assert response.json()["detail"] == {
        "code": "upstream_rejected",
        "kind": "quota_exhausted",
        "message": (
            "The model service has no remaining credit (HTTP 402). "
            "Top up with the provider, then try again."
        ),
    }


def test_get_paper_reader_translations_returns_persisted_cache(
    authenticated_client, created_test_user, test_data_dir, paper_route
):
    paper_route(created_test_user, "task-read-translation")
    task_dir = test_data_dir / "task-read-translation"
    task_dir.mkdir()
    (task_dir / "paper_reader_translations.json").write_text(
        json.dumps(
            {
                "version": 1,
                "file_name": "paper.md",
                "target_language": "zh-CN",
                "blocks": {
                    "p8-b6": {
                        "source_text": "In this section, we present the essential aspects.",
                        "translated_text": "在本节中，我们介绍相关的核心内容。",
                    }
                },
            }
        ),
        encoding="utf-8",
    )

    with patch("app.paper_reader.translation_service.resolve_user_task_folder", return_value=str(task_dir)):
        response = authenticated_client.get(
            "/api/paper_reader/task/task-read-translation/translations",
            params={"file_name": "paper.md"},
        )

    assert response.status_code == 200
    assert response.json()["translations"] == {"p8-b6": "在本节中，我们介绍相关的核心内容。"}


def _fake_reply(text):
    return {"choices": [{"message": {"content": text}}]}


def _generate_with_provider(client, test_data_dir, requested_provider):
    task_dir = test_data_dir / "task-provider"
    task_dir.mkdir(exist_ok=True)
    with (
        patch("app.paper_reader.translation_service.resolve_user_task_folder", return_value=str(task_dir)),
        patch(
            GENERATE, return_value=_fake_reply("树")
        ) as generate,
    ):
        response = client.post(
            "/api/paper_reader/task/task-provider/translations/generate",
            json={
                "file_name": "paper.md",
                "model": "gpt-4o-mini",
                "provider": requested_provider,
                "target_language": "zh-CN",
                "blocks": [{"id": "p0-b1", "text": "Tree"}],
            },
        )
    assert response.status_code == 200, response.text
    generate.assert_called_once()
    assert generate.call_args.kwargs["model"] == "gpt-4o-mini"
    return generate.call_args.kwargs["provider_id"]


def test_generate_translations_passes_the_requested_provider_for_admin_users(
    unified_authenticated_client, provider_admin, test_data_dir, paper_route
):
    paper_route("testuser", "task-provider", "Tree")
    assert _generate_with_provider(unified_authenticated_client, test_data_dir, "openrouter") == "openrouter"


def test_generate_translations_pins_the_default_for_all_blocks(
    authenticated_client, created_test_user, test_data_dir, paper_route
):
    paper_route(created_test_user, "task-provider", "Tree")
    assert _generate_with_provider(authenticated_client, test_data_dir, "") == "openrouter"


RETRANSLATE_PREFIX = "/api/paper_reader/task"

# The local edition serves every request as the fixed local account.
REQUEST_USERNAME = settings.LOCAL_USER_USERNAME
REQUEST_CLERK_ID = settings.LOCAL_USER_CLERK_ID


def _generate_two_blocks(client, task_id: str, replies: list[str]) -> None:
    with patch(
        GENERATE,
        side_effect=[{"choices": [{"message": {"content": text}}]} for text in replies],
    ):
        response = client.post(
            f"{RETRANSLATE_PREFIX}/{task_id}/translations/generate",
            json={
                "file_name": "paper.md",
                "model": "gpt-4o-mini",
                "target_language": "zh-CN",
                "blocks": [
                    {"id": "p0-b1", "text": "First paragraph."},
                    {"id": "p0-b2", "text": "Second paragraph."},
                ],
            },
        )
    assert response.status_code == 200, response.text


def _retranslate_body(
    block_id: str = "p0-b1", text: str = "First paragraph.", file_name: str = "paper.md", provider: str = "openrouter"
) -> dict:
    return {
        "file_name": file_name,
        "model": "gpt-4o-mini",
        "provider": provider,
        "target_language": "zh-CN",
        "block": {"id": block_id, "text": text},
    }


def test_retranslating_one_block_replaces_only_that_block(learner, paper_route):
    client = learner.client()
    task_id = "task-retranslate"
    paper_route(REQUEST_USERNAME, task_id)
    _generate_two_blocks(client, task_id, ["第一段译文", "第二段译文"])
    before = read_translation_store(REQUEST_USERNAME, task_id, "paper.md")

    with patch(
        GENERATE,
        return_value=_fake_reply("第一段新译文"),
    ) as generate:
        response = client.post(
            f"{RETRANSLATE_PREFIX}/{task_id}/translations/retranslate",
            json=_retranslate_body(),
        )

    assert response.status_code == 200, response.text
    assert response.json()["translations"] == {"p0-b1": "第一段新译文", "p0-b2": "第二段译文"}
    assert generate.call_count == 1
    after = read_translation_store(REQUEST_USERNAME, task_id, "paper.md")
    assert after["blocks"]["p0-b1"]["translated_text"] == "第一段新译文"
    assert after["blocks"]["p0-b1"]["source_text"] == "First paragraph."
    assert after["blocks"]["p0-b2"] == before["blocks"]["p0-b2"]
    assert after["file_name"] == before["file_name"]
    assert after["target_language"] == before["target_language"]


def test_retranslation_rejects_explicit_system_provider(learner, paper_route, monkeypatch):
    """A hosted regular user can name only the platform provider."""
    monkeypatch.setattr(settings, "APP_MODE", "clerk")
    client = learner.client()
    task_id = "task-retranslate-provider"
    paper_route(learner.username, task_id)
    body = _retranslate_body(provider="openrouter")
    # The block is stored for the requesting account, so the rejection below comes from
    # the provider gate rather than a missing block.
    write_translation_store(
        learner.username,
        task_id,
        {
            "version": 1,
            "file_name": "paper.md",
            "target_language": "zh-CN",
            "blocks": {
                body["block"]["id"]: {
                    "source_text": body["block"]["text"],
                    "source_hash": source_hash_for_text(body["block"]["text"]),
                    "translated_text": "旧译文",
                }
            },
        },
    )

    with patch(
        GENERATE,
        side_effect=AssertionError("the model must not be called"),
    ) as generate:
        response = client.post(
            f"{RETRANSLATE_PREFIX}/{task_id}/translations/retranslate",
            json=body,
        )

    assert response.status_code == 404, response.text
    generate.assert_not_called()
    assert read_translation_store(learner.username, task_id, "paper.md")["blocks"][body["block"]["id"]][
        "translated_text"
    ] == "旧译文"


def test_a_failed_retranslation_keeps_the_original_translation(learner, monkeypatch, paper_route):
    client = learner.client()
    task_id = "task-retranslate-fail"
    paper_route(REQUEST_USERNAME, task_id)
    _generate_two_blocks(client, task_id, ["第一段译文", "第二段译文"])
    path = get_translation_store_path(REQUEST_USERNAME, task_id)
    stored_before_json = UniversalFileHandler.read_file(path, strict=True)
    stored_before = json.loads(stored_before_json)

    with patch(
        GENERATE,
        side_effect=RuntimeError("provider down"),
    ):
        provider_error = client.post(
            f"{RETRANSLATE_PREFIX}/{task_id}/translations/retranslate",
            json=_retranslate_body(),
        )

    assert provider_error.status_code == 502
    assert UniversalFileHandler.read_file(path, strict=True) == stored_before_json
    fetched = client.get(
        f"{RETRANSLATE_PREFIX}/{task_id}/translations", params={"file_name": "paper.md"}
    )
    assert fetched.json()["translations"] == {"p0-b1": "第一段译文", "p0-b2": "第二段译文"}

    with patch(
        GENERATE,
        return_value={"choices": [{"message": {"content": "   "}}]},
    ):
        empty_reply = client.post(
            f"{RETRANSLATE_PREFIX}/{task_id}/translations/retranslate",
            json=_retranslate_body(),
        )

    assert empty_reply.status_code == 502
    assert empty_reply.json()["detail"] == {
        "code": "translation_rejected",
        "message": "Translation model returned empty content",
    }
    after = read_translation_store(REQUEST_USERNAME, task_id, "paper.md")
    assert after["blocks"] == stored_before["blocks"]
    assert "rejected_blocks" not in after


def test_retranslation_rejects_unknown_blocks_and_invalid_names(learner, paper_route):
    client = learner.client()
    task_id = "task-retranslate-missing"
    paper_route(REQUEST_USERNAME, task_id)
    _generate_two_blocks(client, task_id, ["第一段译文", "第二段译文"])

    with patch(
        GENERATE,
        side_effect=AssertionError("the model must not be called"),
    ):
        unknown = client.post(
            f"{RETRANSLATE_PREFIX}/{task_id}/translations/retranslate",
            json=_retranslate_body(block_id="p9-b9"),
        )
        invalid_name = client.post(
            f"{RETRANSLATE_PREFIX}/{task_id}/translations/retranslate",
            json=_retranslate_body(file_name="../escape.md"),
        )
        blank = client.post(
            f"{RETRANSLATE_PREFIX}/{task_id}/translations/retranslate",
            json=_retranslate_body(text="   "),
        )

    assert unknown.status_code == 404
    assert invalid_name.status_code == 400
    assert blank.status_code == 502
    assert blank.json()["detail"] == {"code": "translation_rejected", "message": "Translation block has no text"}


def test_another_user_cannot_retranslate_or_delete_a_translation(
    learner, other_learner, paper_route, monkeypatch, configured_platform_provider
):
    monkeypatch.setattr(settings, "APP_MODE", "clerk")
    learner_client = learner.client()
    task_id = "task-retranslate-owner"
    paper_route(learner.username, task_id)
    _generate_two_blocks(learner_client, task_id, ["第一段译文", "第二段译文"])
    intruder = other_learner.client()

    with patch(
        GENERATE,
        side_effect=AssertionError("the model must not be called"),
    ):
        retranslate = intruder.post(
            f"{RETRANSLATE_PREFIX}/{task_id}/translations/retranslate",
            json=_retranslate_body(provider="builtin"),
        )

    assert retranslate.status_code == 404
    assert intruder.delete(
        f"{RETRANSLATE_PREFIX}/{task_id}/translations", params={"file_name": "paper.md"}
    ).status_code == 404
    assert intruder.get(
        f"{RETRANSLATE_PREFIX}/{task_id}/translations", params={"file_name": "paper.md"}
    ).status_code == 404
    owner = learner_client.get(
        f"{RETRANSLATE_PREFIX}/{task_id}/translations", params={"file_name": "paper.md"}
    )
    assert owner.json()["translations"] == {"p0-b1": "第一段译文", "p0-b2": "第二段译文"}


def test_retranslations_from_two_sessions_keep_both_blocks(learner, monkeypatch, paper_route):
    from app.paper_reader import translation_routes, translation_service

    task_id = "task-retranslate-two-sessions"
    paper_route(REQUEST_USERNAME, task_id)
    _generate_two_blocks(learner.client(), task_id, ["第一段译文", "第二段译文"])
    for module in (translation_routes, translation_service):
        if hasattr(module, "_get_task_lock"):
            monkeypatch.setattr(module, "_get_task_lock", lambda *_: threading.Lock())
    original_read = translation_service.read_translation_store

    def lingering_read(username: str, task_id: str, file_name: str) -> dict:
        stored = original_read(username, task_id, file_name)
        # Both final writers fall inside this window when they read without serialization.
        time.sleep(0.2)
        return stored

    monkeypatch.setattr(translation_service, "read_translation_store", lingering_read)
    start = threading.Barrier(2)
    model_entered = threading.Barrier(2)
    responses: dict[str, int] = {}

    def reply(**kwargs):
        model_entered.wait(timeout=5)
        content = kwargs["messages"][1]["content"]
        return _fake_reply("第一段新译文" if "First paragraph." in content else "第二段新译文")

    def retranslate(block_id: str, text: str) -> None:
        client = learner.client()
        start.wait(timeout=10)
        response = client.post(
            f"{RETRANSLATE_PREFIX}/{task_id}/translations/retranslate",
            json=_retranslate_body(block_id=block_id, text=text),
        )
        responses[block_id] = response.status_code

    with patch(GENERATE, side_effect=reply):
        threads = [
            threading.Thread(target=retranslate, args=("p0-b1", "First paragraph.")),
            threading.Thread(target=retranslate, args=("p0-b2", "Second paragraph.")),
        ]
        for thread in threads:
            thread.start()
        for thread in threads:
            thread.join(timeout=30)

    assert responses == {"p0-b1": 200, "p0-b2": 200}
    fetched = learner.client().get(
        f"{RETRANSLATE_PREFIX}/{task_id}/translations", params={"file_name": "paper.md"}
    )
    assert fetched.json()["translations"] == {"p0-b1": "第一段新译文", "p0-b2": "第二段新译文"}


def _restore_translation(client, trash_id: str) -> None:
    restored = client.post(f"/api/html_notes/trash/translation/{trash_id}/restore")
    assert restored.status_code == 200, restored.text


@pytest.fixture(name="task_id")
def translation_task_id():
    # The self-hosted account outlives the learner, including its recoverable translation layers.
    task_id = f"task-translation-{os.urandom(6).hex()}"
    yield task_id
    translation_service.clear_translation_trash(REQUEST_CLERK_ID, task_id)


def test_generating_after_deleting_translations_translates_every_block_again(learner, paper_route, task_id):
    client = learner.client()
    paper_route(REQUEST_USERNAME, task_id)
    _generate_two_blocks(client, task_id, ["第一段译文", "第二段译文"])
    deleted = client.delete(f"{RETRANSLATE_PREFIX}/{task_id}/translations", params={"file_name": "paper.md"})
    assert deleted.status_code == 200

    with patch(
        GENERATE,
        side_effect=[_fake_reply("第一段新译文"), _fake_reply("第二段新译文")],
    ) as generate:
        response = client.post(
            f"{RETRANSLATE_PREFIX}/{task_id}/translations/generate",
            json={
                "file_name": "paper.md",
                "model": "gpt-4o-mini",
                "provider": "openrouter",
                "target_language": "zh-CN",
                "blocks": [
                    {"id": "p0-b1", "text": "First paragraph."},
                    {"id": "p0-b2", "text": "Second paragraph."},
                ],
            },
        )

    assert response.status_code == 200, response.text
    assert generate.call_count == 2
    assert response.json()["translations"] == {"p0-b1": "第一段新译文", "p0-b2": "第二段新译文"}
    fetched = client.get(f"{RETRANSLATE_PREFIX}/{task_id}/translations", params={"file_name": "paper.md"})
    assert fetched.json()["translations"] == {"p0-b1": "第一段新译文", "p0-b2": "第二段新译文"}


def test_a_restored_translation_is_kept_when_a_concurrent_generation_finishes(learner, paper_route):
    block, language = ("p0-b3", "Third paragraph."), "zh-CN"
    task_id = "task-restore-during-generate"
    paper_route(REQUEST_USERNAME, task_id)
    client = learner.client()
    _generate_two_blocks(client, task_id, ["第一段译文", "第二段译文"])
    deleted_blocks = load_visible_translations(REQUEST_CLERK_ID, REQUEST_USERNAME, task_id, "paper.md")["blocks"]
    deleted = client.delete(f"{RETRANSLATE_PREFIX}/{task_id}/translations", params={"file_name": "paper.md"})
    assert deleted.status_code == 200
    assert _fetch_translations(learner, task_id)["translations"] == {}

    model_entered = threading.Event()
    release_model = threading.Event()
    responses: dict[str, int] = {}

    def reply(**kwargs):
        model_entered.set()
        assert release_model.wait(timeout=10)
        return _fake_reply("第三段译文")

    def generate() -> None:
        worker_client = learner.client()
        response = worker_client.post(
            f"{RETRANSLATE_PREFIX}/{task_id}/translations/generate",
            json={**_generate_body(block), "target_language": language},
        )
        responses["generate"] = response.status_code

    with patch(GENERATE, side_effect=reply):
        thread = threading.Thread(target=generate)
        thread.start()
        assert model_entered.wait(timeout=10)
        _restore_translation(client, deleted.json()["trash_id"])
        release_model.set()
        thread.join(timeout=30)

    assert not thread.is_alive()
    assert responses == {"generate": 200}
    stored = load_visible_translations(REQUEST_CLERK_ID, REQUEST_USERNAME, task_id, "paper.md")
    assert {key: stored["blocks"][key] for key in deleted_blocks} == deleted_blocks
    assert not stored.get("paid_blocks")
    assert stored["blocks"]["p0-b3"]["translated_text"] == "第三段译文"


def test_purging_a_paper_clears_its_translation_trash_marker(learner, papers):
    client, task_id = papers
    write_translation_store(
        REQUEST_USERNAME,
        task_id,
        {
            "version": 1,
            "file_name": "paper.md",
            "target_language": "zh-CN",
            "blocks": {
                "p0-b1": {
                    "source_text": "First paragraph.",
                    "source_hash": "hash-one",
                    "translated_text": "第一段译文",
                }
            },
        },
    )
    assert (
        client.delete(
            f"{RETRANSLATE_PREFIX}/{task_id}/translations", params={"file_name": "paper.md"}
        ).status_code
        == 200
    )
    assert get_trash_store().is_trashed(REQUEST_CLERK_ID, "translation", task_id) is True

    trashed = client.delete(f"{RETRANSLATE_PREFIX}/{task_id}")

    assert trashed.status_code == 200, trashed.text
    assert get_trash_store().is_trashed(REQUEST_CLERK_ID, "translation", task_id) is True

    purged = client.delete(f"/api/html_notes/trash/paper/{task_id}")

    assert purged.status_code == 200, purged.text
    assert get_trash_store().is_trashed(REQUEST_CLERK_ID, "translation", task_id) is False
    assert get_trash_store().trashed_ids(REQUEST_CLERK_ID, "translation") == []


def _single_block_generate_body() -> dict:
    return {
        "file_name": "paper.md",
        "model": "gpt-4o-mini",
        "provider": "openrouter",
        "target_language": "zh-CN",
        "blocks": [{"id": "p0-b1", "text": "First paragraph."}],
    }


def _delete_and_purge_paper(client, task_id: str) -> None:
    deleted = client.delete(f"{RETRANSLATE_PREFIX}/{task_id}")
    assert deleted.status_code == 200, deleted.text
    purged = client.delete(f"/api/html_notes/trash/paper/{task_id}")
    assert purged.status_code == 200, purged.text


def test_generating_translations_returned_while_the_paper_is_trashed_is_reused_after_restore(
    learner,
):
    client = learner.client()
    task_id = upload_paper(
        client, "Trashed Reuse Paper", payload=translation_payload("First paragraph.")
    )
    model_entered = threading.Event()
    release_model = threading.Event()
    calls: list[int] = []
    responses: dict[str, int] = {}

    def reply(**kwargs):
        calls.append(1)
        if len(calls) == 1:
            model_entered.set()
            assert release_model.wait(timeout=10)
            return _fake_reply("第一段译文")
        return _fake_reply("不应重复请求")

    def generate() -> None:
        thread_client = learner.client()
        response = thread_client.post(
            f"{RETRANSLATE_PREFIX}/{task_id}/translations/generate",
            json=_single_block_generate_body(),
        )
        responses["first"] = response.status_code

    with patch(GENERATE, side_effect=reply):
        thread = threading.Thread(target=generate)
        thread.start()
        assert model_entered.wait(timeout=10)
        deleted = client.delete(f"{RETRANSLATE_PREFIX}/{task_id}")
        assert deleted.status_code == 200, deleted.text
        assert (
            client.get(
                f"{RETRANSLATE_PREFIX}/{task_id}/translations", params={"file_name": "paper.md"}
            ).status_code
            == 404
        )
        release_model.set()
        thread.join(timeout=30)
        assert not thread.is_alive()
        assert responses == {"first": 404}

        stored = read_translation_store(REQUEST_USERNAME, task_id, "paper.md")
        assert stored["blocks"] == {}
        assert stored["paid_blocks"]["p0-b1"]["translated_text"] == "第一段译文"
        assert (
            client.get(
                f"{RETRANSLATE_PREFIX}/{task_id}/translations", params={"file_name": "paper.md"}
            ).status_code
            == 404
        )

        restored = client.post(f"/api/html_notes/trash/paper/{task_id}/restore")
        assert restored.status_code == 200, restored.text
        fetched = client.get(
            f"{RETRANSLATE_PREFIX}/{task_id}/translations", params={"file_name": "paper.md"}
        )
        assert fetched.status_code == 200, fetched.text
        assert fetched.json()["translations"] == {}

        retried = client.post(
            f"{RETRANSLATE_PREFIX}/{task_id}/translations/generate",
            json=_single_block_generate_body(),
        )

    assert retried.status_code == 200, retried.text
    assert retried.json()["translations"] == {"p0-b1": "第一段译文"}
    assert len(calls) == 1
    assert (
        read_translation_store(REQUEST_USERNAME, task_id, "paper.md")["blocks"]["p0-b1"][
            "translated_text"
        ]
        == "第一段译文"
    )
    _delete_and_purge_paper(client, task_id)


def test_generating_translations_returned_after_the_paper_is_purged_leaves_no_translation_file(
    learner,
):
    client = learner.client()
    task_id = upload_paper(
        client, "Purged In Flight Paper", payload=translation_payload("First paragraph.")
    )
    path = get_translation_store_path(REQUEST_USERNAME, task_id)
    model_entered = threading.Event()
    release_model = threading.Event()
    responses: dict[str, int] = {}

    def reply(**kwargs):
        model_entered.set()
        assert release_model.wait(timeout=10)
        return _fake_reply("第一段译文")

    def generate() -> None:
        thread_client = learner.client()
        response = thread_client.post(
            f"{RETRANSLATE_PREFIX}/{task_id}/translations/generate",
            json=_single_block_generate_body(),
        )
        responses["generate"] = response.status_code

    with patch(GENERATE, side_effect=reply):
        thread = threading.Thread(target=generate)
        thread.start()
        assert model_entered.wait(timeout=10)
        deleted = client.delete(f"{RETRANSLATE_PREFIX}/{task_id}")
        assert deleted.status_code == 200, deleted.text
        purged = client.delete(f"/api/html_notes/trash/paper/{task_id}")
        assert purged.status_code == 200, purged.text
        release_model.set()
        thread.join(timeout=30)

    assert not thread.is_alive()
    assert responses == {"generate": 404}
    assert UniversalFileHandler.read_file(path, strict=True) is None
    assert UniversalFileHandler.read_local_copy(path) is None


def test_reuploading_a_purged_paper_does_not_inherit_an_in_flight_translation(learner):
    client = learner.client()
    name = "Reupload Translation Paper"
    payload = translation_payload("First paragraph.")
    task_id = upload_paper(client, name, payload=payload)
    path = get_translation_store_path(REQUEST_USERNAME, task_id)
    model_entered = threading.Event()
    release_model = threading.Event()
    calls: list[int] = []
    responses: dict[str, int] = {}

    def reply(**kwargs):
        calls.append(1)
        if len(calls) == 1:
            model_entered.set()
            assert release_model.wait(timeout=10)
            return _fake_reply("第一段译文")
        return _fake_reply("新上传译文")

    def generate() -> None:
        thread_client = learner.client()
        response = thread_client.post(
            f"{RETRANSLATE_PREFIX}/{task_id}/translations/generate",
            json=_single_block_generate_body(),
        )
        responses["first"] = response.status_code

    with patch(GENERATE, side_effect=reply):
        thread = threading.Thread(target=generate)
        thread.start()
        assert model_entered.wait(timeout=10)
        deleted = client.delete(f"{RETRANSLATE_PREFIX}/{task_id}")
        assert deleted.status_code == 200, deleted.text
        purged = client.delete(f"/api/html_notes/trash/paper/{task_id}")
        assert purged.status_code == 200, purged.text
        reuploaded = upload_paper(client, name, payload=payload)
        assert reuploaded == task_id
        release_model.set()
        thread.join(timeout=30)
        assert not thread.is_alive()
        assert responses == {"first": 404}

        assert UniversalFileHandler.read_file(path, strict=True) is None
        assert UniversalFileHandler.read_local_copy(path) is None
        fetched = client.get(
            f"{RETRANSLATE_PREFIX}/{task_id}/translations", params={"file_name": "paper.md"}
        )
        assert fetched.status_code == 200, fetched.text
        assert fetched.json()["translations"] == {}

        retried = client.post(
            f"{RETRANSLATE_PREFIX}/{task_id}/translations/generate",
            json=_single_block_generate_body(),
        )

    assert retried.status_code == 200, retried.text
    assert retried.json()["translations"] == {"p0-b1": "新上传译文"}
    assert len(calls) == 2
    _delete_and_purge_paper(client, task_id)


def test_changed_source_text_after_restore_calls_the_model_again(learner):
    client = learner.client()
    task_id = upload_paper(
        client, "Changed Source Paper", payload=translation_payload("First paragraph.")
    )
    model_entered = threading.Event()
    release_model = threading.Event()
    calls: list[int] = []
    responses: dict[str, int] = {}

    def reply(**kwargs):
        calls.append(1)
        if len(calls) == 1:
            model_entered.set()
            assert release_model.wait(timeout=10)
            return _fake_reply("第一段译文")
        return _fake_reply("改动后译文")

    def generate() -> None:
        thread_client = learner.client()
        response = thread_client.post(
            f"{RETRANSLATE_PREFIX}/{task_id}/translations/generate",
            json=_single_block_generate_body(),
        )
        responses["first"] = response.status_code

    with patch(GENERATE, side_effect=reply):
        thread = threading.Thread(target=generate)
        thread.start()
        assert model_entered.wait(timeout=10)
        deleted = client.delete(f"{RETRANSLATE_PREFIX}/{task_id}")
        assert deleted.status_code == 200, deleted.text
        release_model.set()
        thread.join(timeout=30)
        assert not thread.is_alive()
        assert responses == {"first": 404}

        restored = client.post(f"/api/html_notes/trash/paper/{task_id}/restore")
        assert restored.status_code == 200, restored.text
        changed = translation_payload("Changed paragraph.")
        complete_paper_reader_parse(
            username=REQUEST_USERNAME,
            document_id=task_id,
            layout_json=json.dumps(changed).encode("utf-8"),
            payload=changed,
        )
        retried = client.post(
            f"{RETRANSLATE_PREFIX}/{task_id}/translations/generate",
            json=_single_block_generate_body(),
        )

    assert retried.status_code == 200, retried.text
    assert retried.json()["translations"] == {"p0-b1": "改动后译文"}
    assert len(calls) == 2
    _delete_and_purge_paper(client, task_id)


def test_retranslating_a_block_returned_while_the_paper_is_trashed_is_reused_after_restore(
    learner,
):
    client = learner.client()
    task_id = upload_paper(
        client, "Trashed Retranslation Paper", payload=translation_payload("First paragraph.")
    )
    model_entered = threading.Event()
    release_model = threading.Event()
    calls: list[int] = []
    responses: dict[str, int] = {}

    def reply(**kwargs):
        calls.append(1)
        if len(calls) == 1:
            return _fake_reply("初始译文")
        if len(calls) == 2:
            model_entered.set()
            assert release_model.wait(timeout=10)
            return _fake_reply("重译译文")
        return _fake_reply("不应重复请求")

    retranslate_body = {
        "file_name": "paper.md",
        "model": "gpt-4o-mini",
        "provider": "openrouter",
        "target_language": "zh-CN",
        "block": {"id": "p0-b1", "text": "First paragraph."},
    }

    def retranslate() -> None:
        thread_client = learner.client()
        response = thread_client.post(
            f"{RETRANSLATE_PREFIX}/{task_id}/translations/retranslate",
            json=retranslate_body,
        )
        responses["first"] = response.status_code

    with patch(GENERATE, side_effect=reply):
        seeded = client.post(
            f"{RETRANSLATE_PREFIX}/{task_id}/translations/generate",
            json=_single_block_generate_body(),
        )
        assert seeded.status_code == 200, seeded.text
        assert seeded.json()["translations"] == {"p0-b1": "初始译文"}
        thread = threading.Thread(target=retranslate)
        thread.start()
        assert model_entered.wait(timeout=10)
        deleted = client.delete(f"{RETRANSLATE_PREFIX}/{task_id}")
        assert deleted.status_code == 200, deleted.text
        assert (
            client.get(
                f"{RETRANSLATE_PREFIX}/{task_id}/translations", params={"file_name": "paper.md"}
            ).status_code
            == 404
        )
        release_model.set()
        thread.join(timeout=30)
        assert not thread.is_alive()
        assert responses == {"first": 404}

        stored = read_translation_store(REQUEST_USERNAME, task_id, "paper.md")
        assert stored["blocks"]["p0-b1"]["translated_text"] == "初始译文"
        assert stored["paid_blocks"]["p0-b1"]["translated_text"] == "重译译文"
        restored = client.post(f"/api/html_notes/trash/paper/{task_id}/restore")
        assert restored.status_code == 200, restored.text
        fetched = client.get(
            f"{RETRANSLATE_PREFIX}/{task_id}/translations", params={"file_name": "paper.md"}
        )
        assert fetched.status_code == 200, fetched.text
        assert fetched.json()["translations"] == {"p0-b1": "初始译文"}
        retried = client.post(
            f"{RETRANSLATE_PREFIX}/{task_id}/translations/retranslate",
            json=retranslate_body,
        )

    assert retried.status_code == 200, retried.text
    assert retried.json()["translations"] == {"p0-b1": "重译译文"}
    assert len(calls) == 2
    _delete_and_purge_paper(client, task_id)


def test_note_document_cannot_use_paper_translation_routes(learner):
    client = learner.client()
    task_id = "lecture-translation-note"
    # The note belongs to the account the request resolves to, so the 404s below come
    # from the paper-only guard rather than a missing document.
    note_path = os.path.join(resolve_user_task_folder(REQUEST_USERNAME, task_id), "note.md")
    assert UniversalFileHandler.write_file(note_path, "# Lecture\n\nBody.", require_s3_sync=True)
    path = get_translation_store_path(REQUEST_USERNAME, task_id)
    assert UniversalFileHandler.read_file(path, strict=True) is None

    with patch(
        GENERATE,
        side_effect=AssertionError("the model must not be called"),
    ) as generate:
        assert client.get(
            f"{RETRANSLATE_PREFIX}/{task_id}/translations", params={"file_name": "note.md"}
        ).status_code == 404
        assert client.post(
            f"{RETRANSLATE_PREFIX}/{task_id}/translations/generate",
            json={
                "file_name": "note.md",
                "model": "gpt-4o-mini",
                "provider": "openrouter",
                "target_language": "zh-CN",
                "blocks": [{"id": "p0-b1", "text": "First paragraph."}],
            },
        ).status_code == 404
        assert client.post(
            f"{RETRANSLATE_PREFIX}/{task_id}/translations/retranslate",
            json=_retranslate_body(file_name="note.md"),
        ).status_code == 404
        assert client.delete(
            f"{RETRANSLATE_PREFIX}/{task_id}/translations", params={"file_name": "note.md"}
        ).status_code == 404

    assert generate.call_count == 0
    assert UniversalFileHandler.read_file(path, strict=True) is None
    assert get_trash_store().trashed_ids(REQUEST_CLERK_ID, "translation") == []

    write_translation_store(
        REQUEST_USERNAME,
        task_id,
        {
            "version": 1,
            "file_name": "note.md",
            "target_language": "zh-CN",
            "blocks": {
                "p0-b1": {
                    "source_text": "First paragraph.",
                    "source_hash": "hash-one",
                    "translated_text": "第一段译文",
                }
            },
        },
    )
    before = UniversalFileHandler.read_file(path, strict=True)
    with patch(
        GENERATE,
        side_effect=AssertionError("the model must not be called"),
    ) as generate:
        assert client.get(
            f"{RETRANSLATE_PREFIX}/{task_id}/translations", params={"file_name": "note.md"}
        ).status_code == 404
        assert client.post(
            f"{RETRANSLATE_PREFIX}/{task_id}/translations/retranslate",
            json=_retranslate_body(file_name="note.md"),
        ).status_code == 404
        assert client.delete(
            f"{RETRANSLATE_PREFIX}/{task_id}/translations", params={"file_name": "note.md"}
        ).status_code == 404

    assert generate.call_count == 0
    assert UniversalFileHandler.read_file(path, strict=True) == before
    assert get_trash_store().trashed_ids(REQUEST_CLERK_ID, "translation") == []


def test_translation_provider_credentials(
    unified_authenticated_client, test_data_dir, paper_route, store_endpoint
):
    """Translation uses the selected Endpoint's credentials for the requested model."""
    model = "gpt-6-luna"
    requested = "translator"
    store_endpoint(ensure_local_user().clerk_user_id, requested, base_url="https://new.example/v1", api_key="selected-key", model_ids=[model])
    task_id = f"provider-role-{requested}-{model}"
    paper_route(REQUEST_USERNAME, task_id, "Tree")
    from app.gateway import core as gateway_core

    captured = {}
    real_resolve = gateway_core.resolve_chat_endpoint

    def capture_endpoint(*args, **kwargs):
        endpoint = real_resolve(*args, **kwargs)
        captured["endpoint"] = endpoint
        return endpoint

    with (
        patch("app.paper_reader.translation_service.resolve_user_task_folder", return_value=str(test_data_dir)),
        patch.object(gateway_core.PreparedChat, "complete", return_value=_fake_reply("树")),
        patch.object(gateway_core, "resolve_chat_endpoint", side_effect=capture_endpoint),
    ):
        response = unified_authenticated_client.post(
            f"/api/paper_reader/task/{task_id}/translations/generate",
            json={"file_name": "paper.md", "model": model, "provider": requested,
                  "blocks": [{"id": "p0-b1", "text": "Tree"}]},
        )
    assert response.status_code == 200, response.text
    endpoint = captured["endpoint"]
    assert (endpoint.provider_id, endpoint.api_key, endpoint.base_url) == (
        requested, "selected-key", "https://new.example/v1"
    )


def test_generate_translations_rejects_a_disabled_endpoint_without_calling_the_model(
    learner, paper_route, store_endpoint
):
    task_id = "task-translation-disabled-endpoint"
    paper_route(REQUEST_USERNAME, task_id, "Tree")
    store_endpoint(ensure_local_user().clerk_user_id, "off", display_name="Offline Endpoint", enabled=False)

    with patch(
        "app.llm.gpt_handler.gpt_handler.generate_response",
        side_effect=AssertionError("the model must not be called"),
    ) as generate:
        response = learner.client().post(
            f"/api/paper_reader/task/{task_id}/translations/generate",
            json={
                "file_name": "paper.md",
                "model": "gpt-4o-mini",
                "provider": "off",
                "target_language": "zh-CN",
                "blocks": [{"id": "p0-b1", "text": "First paragraph."}],
            },
        )

    assert response.status_code == 422, response.text
    detail = response.json()["detail"]
    assert detail["code"] == "endpoint_disabled"
    assert detail["endpoint_id"] == "off"
    assert "disabled" in detail["message"]
    generate.assert_not_called()


def _generate_body(*blocks):
    return {
        "file_name": "paper.md",
        "model": "gpt-4o-mini",
        "provider": "openrouter",
        "target_language": "zh-CN",
        "blocks": [{"id": block_id, "text": text} for block_id, text in blocks],
    }


@pytest.mark.parametrize(
    ("middle_text", "middle_reply", "message"),
    [
        ("Second paragraph.", _fake_reply(""), "Translation model returned empty content"),
        ("The loss is $x + y$ .", _fake_reply("损失是 x + y。"), "Translation did not keep the formulas intact"),
    ],
    ids=["empty", "formula"],
)
def test_a_rejected_reply_fails_only_its_block_and_keeps_the_others(
    authenticated_client, created_test_user, test_data_dir, paper_route,
    middle_text, middle_reply, message,
):
    task_id = "task-partial-failure"
    paper_route(created_test_user, task_id, "First paragraph.", middle_text, "Third paragraph.")
    task_dir = test_data_dir / task_id
    task_dir.mkdir()
    with (
        patch("app.paper_reader.translation_service.resolve_user_task_folder", return_value=str(task_dir)),
        patch(
            GENERATE,
            side_effect=[_fake_reply("第一段译文"), middle_reply, _fake_reply("第三段译文")],
        ) as generate,
    ):
        response = authenticated_client.post(
            f"/api/paper_reader/task/{task_id}/translations/generate",
            json=_generate_body(
                ("p0-b1", "First paragraph."),
                ("p0-b2", middle_text),
                ("p0-b3", "Third paragraph."),
            ),
        )

    assert response.status_code == 200, response.text
    assert response.json()["failures"] == {"p0-b2": message}
    assert response.json()["translations"] == {"p0-b1": "第一段译文", "p0-b3": "第三段译文"}
    assert generate.call_count == 3
    stored = json.loads((task_dir / "paper_reader_translations.json").read_text(encoding="utf-8"))
    assert set(stored["blocks"]) == {"p0-b1", "p0-b3"}
    assert stored["blocks"]["p0-b1"]["translated_text"] == "第一段译文"
    assert stored["blocks"]["p0-b3"]["translated_text"] == "第三段译文"
    artifact, artifact_payload = read_json_artifact(str(task_dir), "paper.translation", "translations")
    assert artifact.status == "accepted"
    assert "rejected_blocks" not in artifact_payload
    assert "rejected_blocks" not in stored

    translation = "损失是 ⟦F1⟧。" if "$" in middle_text else "第二段译文"
    with (
        patch("app.paper_reader.translation_service.resolve_user_task_folder", return_value=str(task_dir)),
        patch(GENERATE, return_value=_fake_reply(translation)) as retry,
    ):
        recovered = authenticated_client.post(
            f"/api/paper_reader/task/{task_id}/translations/generate", json=_generate_body(("p0-b2", middle_text)),
        )
    assert recovered.status_code == 200, recovered.text
    retry.assert_called_once()
    assert recovered.json()["failures"] == {}
    assert recovered.json()["translations"] == {
        "p0-b1": "第一段译文", "p0-b2": translation.replace("⟦F1⟧", "$x + y$"), "p0-b3": "第三段译文",
    }


def test_a_numeric_block_translates_without_a_model_call_and_is_cached(
    authenticated_client, created_test_user, test_data_dir, paper_route
):
    task_id = "task-numeric-block"
    paper_route(created_test_user, task_id, "42")
    task_dir = test_data_dir / task_id
    task_dir.mkdir()
    body = _generate_body(("p0-b1", "42"))

    with (
        patch("app.paper_reader.translation_service.resolve_user_task_folder", return_value=str(task_dir)),
        patch(
            GENERATE,
            side_effect=AssertionError("the model must not be called"),
        ) as generate,
    ):
        first = authenticated_client.post(f"/api/paper_reader/task/{task_id}/translations/generate", json=body)
        second = authenticated_client.post(f"/api/paper_reader/task/{task_id}/translations/generate", json=body)

    assert first.status_code == 200, first.text
    assert second.status_code == 200, second.text
    assert generate.call_count == 0
    assert first.json()["translations"] == {"p0-b1": "42"}
    assert second.json()["translations"] == {"p0-b1": "42"}
    stored = json.loads((task_dir / "paper_reader_translations.json").read_text(encoding="utf-8"))
    assert stored["blocks"]["p0-b1"]["translated_text"] == "42"


def test_a_formula_in_a_block_is_protected_and_restored(
    authenticated_client, created_test_user, test_data_dir, paper_route
):
    task_id = "task-formula-block"
    paper_route(created_test_user, task_id, "hidden states $h _ { t }$ , as a")
    task_dir = test_data_dir / task_id
    task_dir.mkdir()
    body = {
        "file_name": "paper.md",
        "model": "gpt-4o-mini",
        "provider": "openrouter",
        "target_language": "zh-CN",
        "blocks": [
            {
                "id": "p0-b1",
                "text": "hidden states $h _ { t }$ , as a",
            }
        ],
    }
    with (
        patch("app.paper_reader.translation_service.resolve_user_task_folder", return_value=str(task_dir)),
        patch(
            GENERATE,
            return_value=_fake_reply("隐藏状态 ⟦F1⟧，作为 a"),
        ) as generate,
    ):
        response = authenticated_client.post(
            f"/api/paper_reader/task/{task_id}/translations/generate", json=body
        )

    assert response.status_code == 200, response.text
    assert response.json()["translations"] == {"p0-b1": "隐藏状态 $h _ { t }$，作为 a"}
    user_message = generate.call_args.kwargs["messages"][1]["content"]
    assert "hidden states ⟦F1⟧ , as a" in user_message
    stored = json.loads((task_dir / "paper_reader_translations.json").read_text(encoding="utf-8"))
    assert stored["blocks"]["p0-b1"]["source_text"] == "hidden states $h _ { t }$ , as a"
    assert stored["blocks"]["p0-b1"]["translated_text"] == "隐藏状态 $h _ { t }$，作为 a"


def test_a_replied_name_equal_to_the_source_is_stored_and_cached(
    authenticated_client, created_test_user, test_data_dir, paper_route
):
    task_id = "task-name-reply"
    paper_route(created_test_user, task_id, "BERT")
    task_dir = test_data_dir / task_id
    task_dir.mkdir()
    body = _generate_body(("p0-b1", "BERT"))
    with (
        patch("app.paper_reader.translation_service.resolve_user_task_folder", return_value=str(task_dir)),
        patch(
            GENERATE,
            return_value=_fake_reply("BERT"),
        ) as generate,
    ):
        first = authenticated_client.post(f"/api/paper_reader/task/{task_id}/translations/generate", json=body)
    assert first.status_code == 200, first.text
    assert first.json()["translations"] == {"p0-b1": "BERT"}
    assert generate.call_count == 1

    with (
        patch("app.paper_reader.translation_service.resolve_user_task_folder", return_value=str(task_dir)),
        patch(
            GENERATE,
            side_effect=AssertionError("the model must not be called"),
        ) as again,
    ):
        second = authenticated_client.post(f"/api/paper_reader/task/{task_id}/translations/generate", json=body)

    assert second.status_code == 200, second.text
    assert second.json()["translations"] == {"p0-b1": "BERT"}
    again.assert_not_called()
    stored = json.loads((task_dir / "paper_reader_translations.json").read_text(encoding="utf-8"))
    assert stored["blocks"]["p0-b1"]["translated_text"] == "BERT"


def test_a_stored_translation_equal_to_the_source_can_be_retranslated(learner, paper_route):
    client = learner.client()
    task_id = "task-retranslate-same-as-source"
    paper_route(REQUEST_USERNAME, task_id, "BERT")
    write_translation_store(
        REQUEST_USERNAME,
        task_id,
        {
            "version": 1,
            "file_name": "paper.md",
            "target_language": "zh-CN",
            "blocks": {
                "p0-b1": {
                    "source_text": "BERT",
                    "source_hash": source_hash_for_text("BERT"),
                    "translated_text": "BERT",
                }
            },
        },
    )

    with patch(
        GENERATE,
        return_value=_fake_reply("BERT模型"),
    ) as generate:
        response = client.post(
            f"{RETRANSLATE_PREFIX}/{task_id}/translations/retranslate",
            json=_retranslate_body(block_id="p0-b1", text="BERT"),
        )

    assert response.status_code == 200, response.text
    assert response.json()["translations"] == {"p0-b1": "BERT模型"}
    assert generate.call_count == 1
    assert read_translation_store(REQUEST_USERNAME, task_id, "paper.md")["blocks"]["p0-b1"][
        "translated_text"
    ] == "BERT模型"


def test_a_rejected_retranslation_returns_translation_rejected_and_keeps_the_old_text(
    learner, paper_route
):
    client = learner.client()
    text, reply = "First paragraph.", _fake_reply("   ")
    message = "Translation model returned empty content"
    task_id = "task-retranslate-rejected"
    paper_route(REQUEST_USERNAME, task_id, text)
    write_translation_store(
        REQUEST_USERNAME,
        task_id,
        {
            "version": 1,
            "file_name": "paper.md",
            "target_language": "zh-CN",
            "blocks": {
                "p0-b1": {
                    "source_text": text,
                    "source_hash": source_hash_for_text(text),
                    "translated_text": "旧译文",
                }
            },
        },
    )
    before = read_translation_store(REQUEST_USERNAME, task_id, "paper.md")

    with patch(GENERATE, return_value=reply):
        response = client.post(
            f"{RETRANSLATE_PREFIX}/{task_id}/translations/retranslate",
            json=_retranslate_body(block_id="p0-b1", text=text),
        )

    assert response.status_code == 502, response.text
    assert response.json()["detail"] == {"code": "translation_rejected", "message": message}
    after = read_translation_store(REQUEST_USERNAME, task_id, "paper.md")
    assert after["blocks"] == before["blocks"]
    assert "rejected_blocks" not in after


def test_all_rejected_blocks_keep_stored_blocks(learner, paper_route):
    client = learner.client()
    task_id = "task-all-rejected"
    paper_route(REQUEST_USERNAME, task_id)
    _generate_two_blocks(client, task_id, ["第一段译文", "第二段译文"])
    paper_route(REQUEST_USERNAME, task_id, "First changed.", "Second changed.")
    before = read_translation_store(REQUEST_USERNAME, task_id, "paper.md")
    body = _generate_body(("p0-b1", "First changed."), ("p0-b2", "Second changed."))

    with patch(
        GENERATE,
        side_effect=[_fake_reply(""), _fake_reply("")],
    ) as generate:
        response = client.post(f"{RETRANSLATE_PREFIX}/{task_id}/translations/generate", json=body)

    assert response.status_code == 200, response.text
    assert response.json()["translations"] == {}
    assert response.json()["failures"] == {
        "p0-b1": "Translation model returned empty content",
        "p0-b2": "Translation model returned empty content",
    }
    assert generate.call_count == 2
    after = read_translation_store(REQUEST_USERNAME, task_id, "paper.md")
    assert after["file_name"] == before["file_name"]
    assert after["blocks"] == before["blocks"]
    assert "rejected_blocks" not in after


def test_partial_rejection_in_a_deleted_translation_writes_only_successful_blocks(learner, paper_route, task_id):
    client = learner.client()
    paper_route(REQUEST_USERNAME, task_id)
    _generate_two_blocks(client, task_id, ["第一段译文", "第二段译文"])
    paper_route(REQUEST_USERNAME, task_id, "First changed.", "Second changed.")
    deleted = client.delete(f"{RETRANSLATE_PREFIX}/{task_id}/translations", params={"file_name": "paper.md"})
    assert deleted.status_code == 200
    body = _generate_body(("p0-b1", "First changed."), ("p0-b2", "Second changed."))

    with patch(
        GENERATE,
        side_effect=[_fake_reply("第一段新译文"), _fake_reply("")],
    ) as generate:
        response = client.post(f"{RETRANSLATE_PREFIX}/{task_id}/translations/generate", json=body)

    assert response.status_code == 200, response.text
    assert response.json()["failures"] == {"p0-b2": "Translation model returned empty content"}
    assert response.json()["translations"] == {"p0-b1": "第一段新译文"}
    assert generate.call_count == 2
    assert get_trash_store().is_trashed(REQUEST_CLERK_ID, "translation", task_id) is True
    stored = load_visible_translations(REQUEST_CLERK_ID, REQUEST_USERNAME, task_id, "paper.md")
    assert set(stored["blocks"]) == {"p0-b1"}
    assert stored["blocks"]["p0-b1"]["translated_text"] == "第一段新译文"
    _restore_translation(client, deleted.json()["trash_id"])
    assert _fetch_translations(learner, task_id)["translations"] == {"p0-b1": "第一段译文", "p0-b2": "第二段译文"}


def _options(task_id, clerk_user_id=REQUEST_CLERK_ID):
    return RunOptions(
        clerk_user_id=clerk_user_id, task_id=task_id, endpoint="dmxapi", model="gpt-4o-mini", effort=None,
    )


@contextmanager
def two_machine_storage():
    """One shared object store and an independent local copy per simulated machine."""
    shared: dict[str, str] = {}
    local_copies: dict[str, dict[str, str]] = {"A": {}, "B": {}, "C": {}}
    current = ContextVar("machine", default="B")
    original_read_current = UniversalFileHandler.read_current_file
    original_read_local = UniversalFileHandler.read_local_copy
    original_write_local = UniversalFileHandler.write_local_copy
    original_write_checkpoint = UniversalFileHandler.write_checkpoint

    def machine() -> str:
        return current.get()

    def is_store(path: str) -> bool:
        return str(path).endswith(translation_service.TRANSLATIONS_FILE_NAME)

    def read_current(path, *args, **kwargs):
        if is_store(path):
            return shared[path] if path in shared else local_copies[machine()].get(path)
        return original_read_current(path, *args, **kwargs)

    def read_local(path):
        if is_store(path):
            return local_copies[machine()].get(path)
        return original_read_local(path)

    def write_local(path, content):
        if is_store(path):
            local_copies[machine()][path] = content
            return
        return original_write_local(path, content)

    def write_checkpoint(path, content):
        if is_store(path):
            shared[path] = content
            local_copies[machine()][path] = content
            return
        return original_write_checkpoint(path, content)

    with (
        patch.object(UniversalFileHandler, "read_current_file", staticmethod(read_current)),
        patch.object(UniversalFileHandler, "read_local_copy", staticmethod(read_local)),
        patch.object(UniversalFileHandler, "write_local_copy", staticmethod(write_local)),
        patch.object(UniversalFileHandler, "write_checkpoint", staticmethod(write_checkpoint)),
    ):
        yield shared, local_copies, current


def test_a_cache_hit_with_another_file_name_is_visible_without_a_model_call(learner, paper_route):
    task_id = "task-cache-other-file-name"
    paper_route(REQUEST_USERNAME, task_id)
    write_translation_store(
        REQUEST_USERNAME,
        task_id,
        {
            "version": 1,
            "file_name": "paper.md",
            "blocks": {
                "p0-b1": {
                    "source_text": "First paragraph.",
                    "source_hash": source_hash_for_text("First paragraph."),
                    "translated_text": "旧译文",
                    "updated_at": "2026-01-01T00:00:00Z",
                }
            },
        },
    )
    body = {**_generate_body(("p0-b1", "First paragraph.")), "file_name": "another.md"}

    with patch(
        GENERATE,
        side_effect=AssertionError("the model must not be called"),
    ) as generate:
        response = learner.client().post(
            f"{RETRANSLATE_PREFIX}/{task_id}/translations/generate", json=body
        )

    assert response.status_code == 200, response.text
    assert response.json()["translations"] == {"p0-b1": "旧译文"}
    assert response.json()["failures"] == {}
    generate.assert_not_called()
    saved = read_translation_store(REQUEST_USERNAME, task_id, "another.md")
    assert saved["file_name"] == "another.md"
    assert saved["blocks"]["p0-b1"]["translated_text"] == "旧译文"


def test_a_store_without_visible_translations_validates(learner, paper_route):
    task_id = "task-empty-translation-store"
    paper_route(REQUEST_USERNAME, task_id)
    store = {
        "version": 1,
        "file_name": "paper.md",
        "target_language": "zh-CN",
        "blocks": {},
    }
    write_translation_store(REQUEST_USERNAME, task_id, store)
    client = learner.client()

    fetched = client.get(
        f"{RETRANSLATE_PREFIX}/{task_id}/translations", params={"file_name": "paper.md"}
    )
    deleted = client.delete(
        f"{RETRANSLATE_PREFIX}/{task_id}/translations", params={"file_name": "paper.md"}
    )

    assert fetched.status_code == 200, fetched.text
    assert fetched.json()["translations"] == {}
    assert deleted.status_code == 404, deleted.text
    assert migrate_payload("paper.translation", store)["blocks"] == {}
    assert get_trash_store().is_trashed(REQUEST_CLERK_ID, "translation", task_id) is False


# --- block target language ---


def _legacy_language_store(task_id: str, store_language: str, text: str = "First paragraph.") -> None:
    write_translation_store(
        REQUEST_USERNAME,
        task_id,
        {
            "version": 1,
            "file_name": "paper.md",
            "target_language": store_language,
            "blocks": {
                "p0-b1": {
                    "source_text": text,
                    "source_hash": source_hash_for_text(text),
                    "translated_text": "旧译文",
                    "updated_at": "2026-01-01T00:00:00Z",
                }
            },
        },
    )


def _retranslate_language(
    learner, task_id: str, first_language: str, second_language: str, *, generate_at: str | None = None
):
    started = threading.Event()
    release = threading.Event()
    calls: list[str] = []
    responses: dict[str, object] = {}

    def generate(**kwargs):
        content = kwargs["messages"][1]["content"]
        language = "en" if "into English" in content else "zh-CN"
        calls.append(language)
        if len(calls) == 1:
            started.set()
            assert release.wait(10)
        return _fake_reply("New English" if language == "en" else "新中文")

    def run(label: str, language: str) -> None:
        action = "generate" if generate_at == label else "retranslate"
        body = _retranslate_body() if action == "retranslate" else _generate_body(("p0-b1", "First paragraph."))
        responses[label] = learner.client().post(
            f"{RETRANSLATE_PREFIX}/{task_id}/translations/{action}",
            json={**body, "target_language": language},
        )

    with translation_lock_waiter() as waiter, patch(GENERATE, side_effect=generate):
        first = threading.Thread(target=run, args=("first", first_language), daemon=True)
        second = threading.Thread(target=run, args=("second", second_language), daemon=True)
        first.start()
        try:
            assert started.wait(10)
            second.start()
            assert waiter.wait(10)
        finally:
            release.set()
            first.join(10)
            second.join(10)
    assert not first.is_alive() and not second.is_alive()
    return calls, responses


def _fetch_translations(learner, task_id: str) -> dict:
    response = learner.client().get(
        f"{RETRANSLATE_PREFIX}/{task_id}/translations", params={"file_name": "paper.md"}
    )
    assert response.status_code == 200, response.text
    return response.json()


def test_retranslations_into_english_then_chinese_each_get_their_language(learner, paper_route):
    task_id = "task-language-en-then-zh"
    paper_route(REQUEST_USERNAME, task_id)
    _legacy_language_store(task_id, "zh-CN")

    calls, responses = _retranslate_language(learner, task_id, "en", "zh-CN")

    assert calls == ["en", "zh-CN"]
    assert responses["first"].status_code == 200, responses["first"].text
    assert responses["first"].json()["translations"] == {"p0-b1": "New English"}
    assert responses["first"].json()["target_language"] == "en"
    assert responses["second"].status_code == 200, responses["second"].text
    assert responses["second"].json()["translations"] == {"p0-b1": "新中文"}
    assert responses["second"].json()["target_language"] == "zh-CN"
    fetched = _fetch_translations(learner, task_id)
    assert fetched["translations"] == {"p0-b1": "新中文"}
    assert fetched["target_language"] == "zh-CN"


def test_generation_waiting_with_a_retranslation_reuses_the_matching_block(learner, paper_route):
    target, expected = "en", "New English"
    task_id = "task-generate-waiting"
    paper_route(REQUEST_USERNAME, task_id)
    _legacy_language_store(task_id, "zh-CN")
    store = read_translation_store(REQUEST_USERNAME, task_id, "paper.md")
    store["blocks"]["p0-b2"] = {"translated_text": "Other"}
    write_translation_store(REQUEST_USERNAME, task_id, store)

    calls, responses = _retranslate_language(learner, task_id, target, target, generate_at="second")

    assert calls == [target]
    for response in responses.values():
        assert response.status_code == 200, response.text
        assert response.json()["target_language"] == target
        assert response.json()["translations"] == {"p0-b1": expected}

    # A language switch must also keep matching blocks outside this request.
    body = {**_generate_body(("p0-b3", "Third paragraph.")), "target_language": target}
    with patch(GENERATE, return_value=_fake_reply("Third")):
        generated = learner.client().post(f"{RETRANSLATE_PREFIX}/{task_id}/translations/generate", json=body)
    assert generated.status_code == 200, generated.text
    fetched = _fetch_translations(learner, task_id)
    assert fetched["target_language"] == target
    assert fetched["translations"] == {"p0-b1": expected, "p0-b3": "Third"}


def test_truncated_generation_reports_failure_instead_of_a_block_in_another_language(learner, paper_route):
    task_id = "task-mixed-languages"
    paper_route(REQUEST_USERNAME, task_id)
    client = learner.client()
    _generate_two_blocks(client, task_id, ["一", "二"])
    url = f"{RETRANSLATE_PREFIX}/{task_id}/translations"
    with patch(GENERATE, return_value=_fake_reply("One")):
        english = client.post(f"{url}/retranslate", json={**_retranslate_body(), "target_language": "en"})
    assert english.status_code == 200, english.text
    fetched = _fetch_translations(learner, task_id)
    assert fetched["target_language"] == "zh-CN"
    assert fetched["translations"] == {"p0-b1": "One", "p0-b2": "二"}

    truncated = {"choices": [{"finish_reason": "length", "message": {"content": "第"}}]}
    with patch(GENERATE, return_value=truncated):
        result = client.post(f"{url}/generate", json=_generate_body(("p0-b1", "First paragraph.")))
    assert result.status_code == 200, result.text
    assert result.json()["failures"] == {"p0-b1": "Translation model truncated the reply"}
    assert result.json()["translations"] == {"p0-b2": "二"}
    assert english.json()["translations"] == {"p0-b1": "One"}
    assert _fetch_translations(learner, task_id) == fetched


@pytest.mark.parametrize("source", ["shared", "local", "local-only"])
def test_only_timestamped_replies_enter_staging(source):
    task_id = "task-staging"
    path = get_translation_store_path(REQUEST_USERNAME, task_id)
    entry = {"source_hash": source_hash_for_text("Alpha"), "target_language": "zh-CN", "translated_text": "甲"}
    document = {
        "blocks": {},
        "paid_blocks": {
            "valid": {**entry, "paid_at": "2026-01-01T00:00:00Z", "unsaved": True},
            "invalid": entry,
        },
    }
    with two_machine_storage() as (remote, local, current):
        current.set("A")
        if source == "shared":
            remote[path] = json.dumps(document)
        else:
            if source == "local":
                remote[path] = json.dumps({"blocks": {}})
            local["A"][path] = json.dumps(document)
        store = read_translation_store(REQUEST_USERNAME, task_id, "paper.md")
    assert set(store["paid_blocks"]) == {"valid"}


def test_failed_retranslation_survives_deletion(learner, paper_route, task_id, failing_storage):
    client = learner.client()
    paper_route(REQUEST_USERNAME, task_id)
    endpoint = f"{RETRANSLATE_PREFIX}/{task_id}/translations"
    path = get_translation_store_path(REQUEST_USERNAME, task_id)
    failure = failing_storage("PutObject", f"{task_id}/{os.path.basename(path)}")

    _legacy_language_store(task_id, "zh-CN")
    with patch(
        GENERATE,
        side_effect=[_fake_reply("已付费"), _fake_reply("重复付费")],
    ) as generate:
        with failure:
            failed = client.post(f"{endpoint}/retranslate", json=_retranslate_body())
        assert failed.status_code == 502, failed.text
        assert _fetch_translations(learner, task_id)["translations"] == {"p0-b1": "旧译文"}
        deleted = client.delete(endpoint, params={"file_name": "paper.md"})
        assert deleted.status_code == 200, deleted.text
        retried = client.post(f"{endpoint}/generate", json=_generate_body(("p0-b1", "First paragraph.")))
    assert retried.status_code == 200, retried.text
    assert generate.call_count == 1
    assert retried.json()["translations"]["p0-b1"] == "已付费"
    _restore_translation(client, deleted.json()["trash_id"])
    assert _fetch_translations(learner, task_id)["translations"]["p0-b1"] == "旧译文"


def _run_blocks(task_id, options, *texts):
    body = _generate_body(*[(f"p0-b{i}", text) for i, text in enumerate(texts, 1)])
    return generate_and_store_translations(
        username=REQUEST_USERNAME, task_id=task_id, options=options,
        request=PaperReaderTranslationGenerateRequest(**body),
    )


def test_cancellation_publishes_finished_blocks_and_resume_pays_for_the_rest(learner, paper_route):
    task_id = "task-cancel-translation"
    texts = ("Alpha", "Beta", "Gamma")
    paper_route(REQUEST_USERNAME, task_id, *texts)
    stop = threading.Event()

    def progress(step, done, total):
        if step == "translate" and done == 1:
            stop.set()

    options = replace(_options(task_id), should_stop=stop.is_set, on_progress=progress)
    with patch(GENERATE, side_effect=[_fake_reply(text) for text in "甲乙丙"]) as generate:
        with pytest.raises(asyncio.CancelledError):
            _run_blocks(task_id, options, *texts)
        generate.assert_called_once()
        assert _fetch_translations(learner, task_id)["translations"] == {"p0-b1": "甲"}
        _run_blocks(task_id, _options(task_id), *texts)
        assert generate.call_count == 3
        for call, source in zip(generate.call_args_list, texts, strict=True):
            assert source in call.kwargs["messages"][1]["content"]
    assert _fetch_translations(learner, task_id)["translations"] == {"p0-b1": "甲", "p0-b2": "乙", "p0-b3": "丙"}


def _interrupt_after_two_blocks(folder):
    def progress(step, done, total):
        if step == "translate" and done == 2:
            assert generate.call_count == 2
            os.kill(os.getpid(), signal.SIGKILL)

    task_id = "task-interrupt-translation"
    with (
        patch.object(translation_service, "resolve_user_task_folder", return_value=folder),
        patch.object(translation_service, "translation_source_exists", return_value=True),
        patch("app.shared.path_helper.use_object_storage", return_value=False),
        patch(GENERATE, side_effect=[_fake_reply("甲"), _fake_reply("乙")]) as generate,
    ):
        _run_blocks(task_id, replace(_options(task_id), on_progress=progress), "Alpha", "Beta", "Gamma")


def test_killed_process_leaves_paid_blocks_for_the_next_request(tmp_path):
    code = (
        "from tests.paper_reader.test_translations import _interrupt_after_two_blocks; "
        "import sys; _interrupt_after_two_blocks(sys.argv[1])"
    )
    # The child keeps this worker's database; with the worker name it would clone it again.
    environment = {name: value for name, value in os.environ.items() if name != "PYTEST_XDIST_WORKER"}
    # The child imports the whole app, 15 s on a busy machine; the limit only stops a hang.
    child = subprocess.run([sys.executable, "-c", code, str(tmp_path)], env=environment, timeout=120, check=False)
    assert child.returncode == -signal.SIGKILL
    task_id = "task-interrupt-translation"
    with (
        patch.object(translation_service, "resolve_user_task_folder", return_value=str(tmp_path)),
        patch.object(translation_service, "translation_source_exists", return_value=True),
        patch("app.shared.path_helper.use_object_storage", return_value=False),
        patch(GENERATE, return_value=_fake_reply("丙")) as retry,
    ):
        before = read_translation_store(REQUEST_USERNAME, task_id, "paper.md")
        assert set(before["paid_blocks"]) == {"p0-b1", "p0-b2"}
        assert before["blocks"] == {}
        _run_blocks(task_id, _options(task_id), "Alpha", "Beta", "Gamma")
        saved = read_translation_store(REQUEST_USERNAME, task_id, "paper.md")
    retry.assert_called_once()
    assert "Gamma" in retry.call_args.kwargs["messages"][1]["content"]
    assert "paid_blocks" not in saved
    assert {key: block["translated_text"] for key, block in saved["blocks"].items()} == {
        "p0-b1": "甲", "p0-b2": "乙", "p0-b3": "丙",
    }


def test_three_different_blocks_enter_the_model_together(learner, paper_route):
    task_id = "task-three-translations"
    texts = ("Alpha", "Beta", "Gamma")
    paper_route(REQUEST_USERNAME, task_id, *texts)
    together = threading.Barrier(3, timeout=10)

    def reply(**kwargs):
        together.wait()
        content = kwargs["messages"][1]["content"]
        return _fake_reply(next(value for text, value in zip(texts, "甲乙丙", strict=True) if text in content))

    def translate(item):
        index, text = item
        return learner.client().post(
            f"{RETRANSLATE_PREFIX}/{task_id}/translations/generate", json=_generate_body((f"p0-b{index}", text))
        )

    with patch(GENERATE, side_effect=reply) as generate, ThreadPoolExecutor(max_workers=3) as pool:
        responses = list(pool.map(translate, enumerate(texts, 1)))
    assert [response.status_code for response in responses] == [200, 200, 200]
    assert generate.call_count == 3
    assert _fetch_translations(learner, task_id)["translations"] == {"p0-b1": "甲", "p0-b2": "乙", "p0-b3": "丙"}


def test_existing_paid_attempt_and_translation_layers_survive_recipe_run(learner, paper_route):
    task_id = "task-legacy-translation"
    paper_route(REQUEST_USERNAME, task_id, "Alpha")
    assert get_trash_store().trash(REQUEST_CLERK_ID, "translation", task_id, name="paper.md")
    source_hash = hashlib.sha256(b"Alpha").hexdigest()
    attempt = f"paper:{REQUEST_USERNAME}:{task_id}:p0-b1:{source_hash}:zh-CN"
    key = hashlib.sha256(attempt.encode()).hexdigest()
    with Session(engine) as session:
        session.add(PaidAttemptRow(attempt_key=key, attempt_id="previous", outcome="succeeded"))
        session.commit()
    old = {"file_name": "paper.md", "target_language": "zh-CN", "version": 1}
    entry = {"source_hash": source_hash, "translated_text": "已付费", "target_language": "zh-CN"}
    document = {
        **old, "blocks": {}, "layer": 1,
        "paid_blocks": {"p0-b1": {**entry, "paid_at": "2026-01-01T00:00:00Z"}},
        "trashed_layers": {"0": {**old, "blocks": {"p0-b1": {**entry, "translated_text": "旧译文"}}}},
    }
    path = get_translation_store_path(REQUEST_USERNAME, task_id)
    UniversalFileHandler.write_checkpoint(path, json.dumps(document))
    with patch(GENERATE) as model:
        _run_blocks(task_id, _options(task_id), "Alpha")
    model.assert_not_called()
    assert _fetch_translations(learner, task_id)["translations"] == {"p0-b1": "已付费"}
    saved = read_translation_store(REQUEST_USERNAME, task_id, "paper.md")
    assert "paid_blocks" not in saved
    assert saved["trashed_layers"]["0"]["blocks"]["p0-b1"]["translated_text"] == "旧译文"
    with Session(engine) as session:
        completed = session.get(PaidAttemptRow, key)
        assert completed.attempt_id != "previous" and completed.outcome == "succeeded"
    _restore_translation(learner.client(), task_id)
    assert _fetch_translations(learner, task_id)["translations"] == {"p0-b1": "旧译文"}


def test_codex_translates_two_blocks_and_reuses_the_saved_paper(learner, paper_route):
    task_id = "task-codex-translation"
    texts = ("Alpha", "Beta")
    paper_route(REQUEST_USERNAME, task_id, *texts)
    options = replace(_options(task_id), endpoint="agent:codex", model="chosen-model")
    with patch(GENERATE, side_effect=[_fake_reply(text) for text in "甲乙"]) as gateway:
        _run_blocks(task_id, options, *texts)
        _run_blocks(task_id, options, *texts)
    assert gateway.call_count == 2
    for call, source in zip(gateway.call_args_list, texts, strict=True):
        assert (call.kwargs["provider_id"], call.kwargs["model"]) == ("agent:codex", options.model)
        assert source in str(call.kwargs["messages"])
    assert _fetch_translations(learner, task_id)["translations"] == {"p0-b1": "甲", "p0-b2": "乙"}


def test_paper_recipe_and_goals_are_published(learner):
    client = learner.client()
    with patch(GENERATE) as model:
        recipe = client.post("/api/operations/recipe.get", json={"name": "paper.translate"})
        goals = client.post("/api/operations/goal.get", json={})
    model.assert_not_called()
    assert recipe.status_code == 200, recipe.text
    translate, place = recipe.json()["steps"]
    assert translate["name"] == "translate" and translate["per"] == "block"
    assert translate["prompt"] == f"{SYSTEM_PROMPT}\n\n{USER_PROMPT}"
    assert place["name"] == "place" and place["prompt"]
    assert place["inputs"] == [translate["produces"]]
    assert place["produces"] == "paper.translation"
    assert goals.status_code == 200, goals.text
    paper_goals = [item for item in goals.json()["goals"] if item["recipe"] == "paper.translate"]
    assert {goal["name"] for goal in paper_goals} == {"paper.translate", "paper.translate_block"}
    assert all(goal["sources"] == ["paper.layout"] and goal["target"] == "paper.translation" for goal in paper_goals)
