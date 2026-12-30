"""Paper translation as a metered multi-step request.

The gateway bills every model call as it runs: the route blocks a negative balance
before any call, a call the gateway refuses or fails leaves the finished blocks stored,
and translation only says what each call was for.
"""

import json
import threading
import uuid
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
from pathlib import Path
from unittest.mock import Mock, patch

import httpx
import pytest
from botocore.client import BaseClient
from botocore.exceptions import ClientError
from sqlmodel import Session, select

from app.core.db import engine
from app.core.db_models import AuthUser, UsageEvent
from app.gateway import endpoints as gateway_endpoints
from app.gateway.errors import InsufficientBalanceError, ModelNotPricedError
from app.kernel import recipe_runner
from app.kernel.recipe_runner import RunOptions
from app.llm.translation import source_hash_for_text
from app.notes.trash_store import get_trash_store
from app.paper_reader import translation_service
from app.paper_reader.storage_service import create_paper_reader_document
from app.paper_reader.translation_recipe import generate_and_store_translations
from app.paper_reader.translation_schemas import PaperReaderTranslationGenerateRequest
from app.paper_reader.translation_service import (
    get_translation_store_path,
    load_visible_translations,
    read_translation_store,
    write_translation_store,
)
from app.persistence import paid_attempts
from app.shared.document_ownership import PAPER_READER_METADATA_FILE
from app.shared.path_helper import UniversalFileHandler
from tests.cheatsheet.conftest import set_balance
from tests.gateway.conftest import gateway_http  # noqa: F401
from tests.paper_reader.conftest import translation_payload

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


def _reply(text: str) -> dict:
    return {"choices": [{"message": {"content": text}}]}


def _refusal() -> InsufficientBalanceError:
    return InsufficientBalanceError("Insufficient token balance for this request", call_id="call_refused")


def _generate_body(*texts: str) -> dict:
    return {
        "file_name": "paper.md",
        "model": "gpt-4o-mini",
        "provider": "builtin",
        "target_language": "zh-CN",
        "blocks": [
            {"id": f"p0-b{index}", "text": text}
            for index, text in enumerate(texts or ("First paragraph.",), start=1)
        ],
    }


def _retranslate_body(text: str = "First paragraph.") -> dict:
    return {
        "file_name": "paper.md",
        "model": "gpt-4o-mini",
        "provider": "builtin",
        "target_language": "zh-CN",
        "block": {"id": "p0-b1", "text": text},
    }


def _translations(username: str, task_id: str) -> dict:
    blocks = read_translation_store(username, task_id, "paper.md").get("blocks")
    return {block_id: block["translated_text"] for block_id, block in blocks.items()}


def _store_with_one_block(username: str, task_id: str, text: str = "First paragraph.") -> dict:
    write_translation_store(
        username,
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
                    "updated_at": "2026-01-01T00:00:00Z",
                }
            },
        },
    )
    return read_translation_store(username, task_id, "paper.md")


def _url(task_id: str, action: str = "generate") -> str:
    return f"/api/paper_reader/task/{task_id}/translations/{action}"


def test_cache_hit_makes_no_model_call(authenticated_client_with_user, paper_route):
    client, username = authenticated_client_with_user
    paper_route(username, "task-cache-hit")
    _store_with_one_block(username, "task-cache-hit")

    with patch(GENERATE) as generate:
        response = client.post(_url("task-cache-hit"), json=_generate_body())

    assert response.status_code == 200, response.text
    generate.assert_not_called()


def test_only_a_changed_block_is_translated_again(authenticated_client_with_user, paper_route):
    client, username = authenticated_client_with_user
    task_id = "task-changed-block"
    paper_route(username, task_id)
    body = _generate_body("First paragraph.", "Second paragraph.", "Third paragraph.")

    with patch(GENERATE, side_effect=[_reply("第一段译文"), _reply("第二段译文"), _reply("第三段译文")]):
        initial = client.post(_url(task_id), json=body)
    assert initial.status_code == 200, initial.text
    before = read_translation_store(username, task_id, "paper.md")["blocks"]

    paper_route(username, task_id, "First paragraph.", "Second paragraph changed.", "Third paragraph.")
    changed = _generate_body("First paragraph.", "Second paragraph changed.", "Third paragraph.")
    with patch(GENERATE, return_value=_reply("第二段新译文")) as generate:
        response = client.post(_url(task_id), json=changed)

    assert response.status_code == 200, response.text
    assert generate.call_count == 1
    after = read_translation_store(username, task_id, "paper.md")["blocks"]
    assert after["p0-b1"] == before["p0-b1"]
    assert after["p0-b2"]["translated_text"] == "第二段新译文"
    assert after["p0-b3"] == before["p0-b3"]


def test_changing_target_language_translates_every_block_again(authenticated_client_with_user, paper_route):
    client, username = authenticated_client_with_user
    task_id = "task-language-switch"
    paper_route(username, task_id)
    body = _generate_body("First paragraph.", "Second paragraph.", "Third paragraph.")
    with patch(GENERATE, side_effect=[_reply("第一段中文"), _reply("第二段中文"), _reply("第三段中文")]):
        assert client.post(_url(task_id), json=body).status_code == 200

    english = {**body, "target_language": "en"}
    replies = [_reply("First in English"), _reply("Second in English"), _reply("Third in English")]
    with patch(GENERATE, side_effect=replies) as generate:
        response = client.post(_url(task_id), json=english)

    assert response.status_code == 200, response.text
    assert generate.call_count == 3
    assert _translations(username, task_id) == {
        "p0-b1": "First in English",
        "p0-b2": "Second in English",
        "p0-b3": "Third in English",
    }
    assert read_translation_store(username, task_id, "paper.md")["target_language"] == "en"


def test_a_language_switch_merges_into_a_concurrent_same_language_store(authenticated_client_with_user, paper_route):
    _client, username = authenticated_client_with_user
    task_id = "task-language-switch-concurrent"
    paper_route(username, task_id)
    _store_with_one_block(username, task_id)
    first = PaperReaderTranslationGenerateRequest(
        file_name="paper.md",
        model="gpt-4o-mini",
        provider="builtin",
        target_language="en",
        blocks=[{"id": "p0-b1", "text": "First paragraph."}],
    )
    second = PaperReaderTranslationGenerateRequest(
        file_name="paper.md",
        model="gpt-4o-mini",
        provider="builtin",
        target_language="en",
        blocks=[{"id": "p0-b2", "text": "Second paragraph."}],
    )
    started = threading.Event()
    release = threading.Event()
    failures: list[BaseException] = []

    def generate(**kwargs):
        if "First paragraph." in kwargs["messages"][1]["content"]:
            started.set()
            assert release.wait(timeout=10)
            return _reply("First in English")
        return _reply("Second in English")

    options = RunOptions(
        endpoint="dmxapi", model=first.model, effort=None, clerk_user_id=f"clerk_{username}", task_id=task_id,
    )

    def run_first():
        try:
            generate_and_store_translations(
                options=options,
                username=username,
                task_id=task_id,
                request=first,
            )
        except BaseException as exc:
            failures.append(exc)

    with patch(GENERATE, side_effect=generate) as upstream:
        worker = threading.Thread(target=run_first)
        worker.start()
        assert started.wait(timeout=10)
        generate_and_store_translations(
            options=options,
            username=username,
            task_id=task_id,
            request=second,
        )
        release.set()
        worker.join(timeout=10)

    assert not worker.is_alive()
    assert not failures
    assert upstream.call_count == 2
    assert read_translation_store(username, task_id, "paper.md")["target_language"] == "en"
    assert _translations(username, task_id) == {
        "p0-b1": "First in English",
        "p0-b2": "Second in English",
    }


@pytest.mark.parametrize(
    "first_block, replacement, language, fail",
    [
        ("hit", "Alpha", "en", False),
        ("generated", "Gamma", "en", False),
        ("generated", "Gamma", "en", True),
    ],
)
def test_batch_keeps_a_concurrent_retranslation(
    learner, paper_route, gateway_http, configured_platform_provider, monkeypatch,  # noqa: F811
    first_block, replacement, language, fail,
):
    monkeypatch.setattr(gateway_endpoints, "validate_provider_base_url", lambda base_url, **_: base_url)
    task_id = f"task-batch-{uuid.uuid4().hex[:8]}"
    paper_route(learner.username, task_id, "Alpha", "Beta", "Third")
    _store_with_one_block(learner.username, task_id, "Old" if first_block == "generated" else "Alpha")
    texts = ["Alpha", "Beta"]
    if fail:
        texts.append("Third")
    body = _generate_body(*texts)
    started = threading.Event()
    release = threading.Event()
    current = "English-v2"

    def handle(request: httpx.Request) -> httpx.Response:
        prompt = json.loads(request.content)["messages"][-1]["content"]
        if "Beta" in prompt:
            started.set()
            assert release.wait(15)
            return _paper_success(request, "第二段")
        if "Third" in prompt:
            return _paper_failure_reply("error-usage", request)
        return _paper_success(request, current if started.is_set() else "甲")

    gateway_http["handler"] = handle
    with ThreadPoolExecutor(max_workers=1) as pool:
        first = pool.submit(learner.client().post, _url(task_id), json=body)
        try:
            assert started.wait(15)
            paper_route(learner.username, task_id, replacement, "Beta", "Third")
            second = learner.client().post(
                _url(task_id, "retranslate"), json={**_retranslate_body(replacement), "target_language": language}
            )
            assert second.status_code == 200, second.text
            assert second.json()["translations"] == {"p0-b1": current}
        finally:
            release.set()
        response = first.result(timeout=30)

    expected = {"p0-b1": current, "p0-b2": "第二段"}
    if fail:
        assert response.status_code == 502, response.text
        # A failed language switch leaves the second reply staged for its retry.
        expected.pop("p0-b2")
    else:
        assert response.status_code == 200, response.text
        assert response.json()["translations"] == expected
        assert response.json()["failures"] == {}
    fetched = learner.client().get(_url(task_id, "").rstrip("/"), params={"file_name": "paper.md"})
    assert fetched.status_code == 200, fetched.text
    assert fetched.json()["translations"] == expected
    store = read_translation_store(learner.username, task_id, "paper.md")
    assert store["blocks"]["p0-b1"]["target_language"] == language
    assert store["blocks"]["p0-b1"]["source_text"] == replacement
    if fail:
        assert set(store["paid_blocks"]) == {"p0-b2"}
        retry = learner.client().post(_url(task_id), json={**body, "blocks": body["blocks"][1:2]})
        assert retry.status_code == 200, retry.text
        assert retry.json()["translations"] == {"p0-b2": "第二段"}
    else:
        assert "paid_blocks" not in store
    assert len({event.call_id for event in _paper_metered_events(learner) if event.amount > 0}) == (
        2 + int(first_block == "generated") + int(fail)
    )


def test_a_failed_language_switch_keeps_the_old_language_and_reuses_finished_blocks(
    authenticated_client_with_user, paper_route
):
    client, username = authenticated_client_with_user
    task_id = "task-language-switch-failure"
    paper_route(username, task_id)
    body = _generate_body("First paragraph.", "Second paragraph.", "Third paragraph.")
    with patch(GENERATE, side_effect=[_reply("第一段中文"), _reply("第二段中文"), _reply("第三段中文")]):
        assert client.post(_url(task_id), json=body).status_code == 200
    old = _translations(username, task_id)

    english = {**body, "target_language": "en"}
    with patch(GENERATE, side_effect=[_reply("First in English"), _refusal()]):
        failed = client.post(_url(task_id), json=english)

    assert failed.status_code == 402, failed.text
    assert _translations(username, task_id) == old
    assert read_translation_store(username, task_id, "paper.md")["target_language"] == "zh-CN"

    with patch(GENERATE, side_effect=[_reply("Second in English"), _reply("Third in English")]) as retry:
        retried = client.post(_url(task_id), json=english)

    assert retried.status_code == 200, retried.text
    assert retry.call_count == 2
    assert _translations(username, task_id) == {
        "p0-b1": "First in English",
        "p0-b2": "Second in English",
        "p0-b3": "Third in English",
    }
    assert read_translation_store(username, task_id, "paper.md")["target_language"] == "en"


def test_negative_balance_is_refused_before_the_model_call(authenticated_client_with_user, paper_route):
    client, username = authenticated_client_with_user
    clerk_user_id = f"clerk_{username}"
    paper_route(username, "task-negative")
    with Session(engine) as session:
        user = session.exec(select(AuthUser).where(AuthUser.clerk_user_id == clerk_user_id)).one()
        user.token_balance = -5.0
        session.add(user)
        session.commit()

    with patch(GENERATE) as generate:
        response = client.post(_url("task-negative"), json=_generate_body())

    assert response.status_code == 402
    generate.assert_not_called()


def test_a_refused_block_answers_402_and_keeps_the_finished_blocks(authenticated_client_with_user, paper_route):
    client, username = authenticated_client_with_user
    paper_route(username, "task-refused")
    body = _generate_body("First paragraph.", "Second paragraph.", "Third paragraph.")

    with patch(GENERATE, side_effect=[_reply("第一段译文"), _refusal()]) as generate:
        response = client.post(_url("task-refused"), json=body)

    assert response.status_code == 402, response.text
    assert response.json()["error"]["code"] == "insufficient_balance"
    assert response.json()["error"]["message"] == "Insufficient token balance for this request"
    assert generate.call_count == 2
    assert _translations(username, "task-refused") == {"p0-b1": "第一段译文"}

    # A retry only pays for the blocks that are still missing.
    with patch(GENERATE, side_effect=[_reply("第二段译文"), _reply("第三段译文")]) as retry:
        retried = client.post(_url("task-refused"), json=body)

    assert retried.status_code == 200, retried.text
    assert retry.call_count == 2
    assert _translations(username, "task-refused") == {
        "p0-b1": "第一段译文",
        "p0-b2": "第二段译文",
        "p0-b3": "第三段译文",
    }


def test_a_failed_batch_keeps_a_deleted_translation_and_reuses_its_paid_blocks(
    authenticated_client_with_user, paper_route
):
    client, username = authenticated_client_with_user
    clerk_user_id = f"clerk_{username}"
    task_id = "task-trashed-partial"
    paper_route(username, task_id)
    _store_with_one_block(username, task_id)
    deleted = client.delete(f"/api/paper_reader/task/{task_id}/translations", params={"file_name": "paper.md"})
    assert deleted.status_code == 200, deleted.text
    body = _generate_body("First paragraph.", "Second paragraph.")

    with patch(GENERATE, side_effect=[_reply("第一段新译文"), _refusal()]):
        response = client.post(_url(task_id), json=body)

    assert response.status_code == 402, response.text
    assert get_trash_store().is_trashed(clerk_user_id, "translation", task_id)
    visible = load_visible_translations(clerk_user_id, username, task_id, "paper.md")
    assert visible["blocks"] == {}
    assert visible["paid_blocks"]["p0-b1"]["translated_text"] == "第一段新译文"

    with patch(GENERATE, side_effect=[_reply("第二段新译文")]) as retry:
        retried = client.post(_url(task_id), json=body)

    assert retried.status_code == 200, retried.text
    assert retry.call_count == 1
    assert get_trash_store().is_trashed(clerk_user_id, "translation", task_id)
    assert retried.json()["translations"] == {"p0-b1": "第一段新译文", "p0-b2": "第二段新译文"}
    assert set(read_translation_store(username, task_id, "paper.md")) == {
        "version",
        "file_name",
        "target_language",
        "model",
        "provider",
        "blocks",
        "layer",
        "input_lineage",
        "trashed_layers",
    }
    restored = client.post(f"/api/html_notes/trash/translation/{deleted.json()['trash_id']}/restore")
    assert restored.status_code == 200, restored.text
    fetched = client.get(f"/api/paper_reader/task/{task_id}/translations", params={"file_name": "paper.md"})
    assert fetched.status_code == 200, fetched.text
    assert fetched.json()["translations"] == {"p0-b1": "旧译文", "p0-b2": "第二段新译文"}


def test_a_paid_reply_survives_until_its_block_is_requested_again(authenticated_client_with_user, paper_route):
    client, username = authenticated_client_with_user
    task_id = "task-trashed-other-batch"
    paper_route(username, task_id)
    _store_with_one_block(username, task_id)
    deleted = client.delete(f"/api/paper_reader/task/{task_id}/translations", params={"file_name": "paper.md"})
    assert deleted.status_code == 200, deleted.text
    with patch(GENERATE, side_effect=[_reply("第一段新译文"), _refusal()]):
        assert client.post(_url(task_id), json=_generate_body("First paragraph.", "Second paragraph.")).status_code == 402

    other = {**_generate_body(), "blocks": [{"id": "p0-b3", "text": "Third paragraph."}]}
    with patch(GENERATE, return_value=_reply("第三段译文")):
        assert client.post(_url(task_id), json=other).status_code == 200
    with patch(GENERATE) as generate:
        retried = client.post(_url(task_id), json=_generate_body())

    assert retried.status_code == 200, retried.text
    generate.assert_not_called()
    assert retried.json()["translations"] == {"p0-b1": "第一段新译文", "p0-b3": "第三段译文"}
    assert "paid_blocks" not in read_translation_store(username, task_id, "paper.md")


def test_a_failed_block_answers_502_and_keeps_the_finished_blocks(
    authenticated_client_with_user, paper_route
):
    client, username = authenticated_client_with_user
    paper_route(username, "task-failed-block")

    with patch(GENERATE, side_effect=[_reply("第一段译文"), RuntimeError("provider down")]):
        response = client.post(
            _url("task-failed-block"), json=_generate_body("First paragraph.", "Second paragraph.")
        )

    assert response.status_code == 502
    assert _translations(username, "task-failed-block") == {"p0-b1": "第一段译文"}


def test_an_empty_reply_fails_only_its_block_and_keeps_the_finished_blocks(
    authenticated_client_with_user, paper_route
):
    client, username = authenticated_client_with_user
    paper_route(username, "task-empty-reply")

    with patch(GENERATE, side_effect=[_reply("第一段译文"), _reply("")]) as generate:
        response = client.post(
            _url("task-empty-reply"), json=_generate_body("First paragraph.", "Second paragraph.")
        )

    assert response.status_code == 200, response.text
    assert response.json()["failures"] == {"p0-b2": "Translation model returned empty content"}
    assert response.json()["translations"] == {"p0-b1": "第一段译文"}
    assert generate.call_count == 2
    assert _translations(username, "task-empty-reply") == {"p0-b1": "第一段译文"}


def test_a_failed_chunk_stores_no_partial_block(authenticated_client_with_user, paper_route):
    client, username = authenticated_client_with_user
    text = "word " * 2401
    paper_route(username, "task-failed-chunk", text)

    # Just over 12000 characters split into two chunks.
    with patch(GENERATE, side_effect=[_reply("第一段译文"), RuntimeError("provider down")]) as generate:
        response = client.post(_url("task-failed-chunk"), json=_generate_body(text))

    assert generate.call_count == 2
    assert response.status_code == 502
    assert _translations(username, "task-failed-chunk") == {}


def test_an_unpriced_model_answers_400(authenticated_client_with_user, paper_route):
    client, username = authenticated_client_with_user
    paper_route(username, "task-unpriced")

    with patch(GENERATE, side_effect=ModelNotPricedError("Model has no price", call_id="call_unpriced")):
        response = client.post(_url("task-unpriced"), json=_generate_body())

    assert response.status_code == 400
    assert response.json()["error"]["code"] == "model_not_priced"


@pytest.mark.parametrize(("failure", "status"), [(RuntimeError("provider down"), 502), (_refusal(), 402)])
def test_a_failed_retranslation_keeps_the_old_text(authenticated_client_with_user, paper_route, failure, status):
    client, username = authenticated_client_with_user
    paper_route(username, "task-retranslate-failure")
    before = _store_with_one_block(username, "task-retranslate-failure")

    with patch(GENERATE, side_effect=failure):
        response = client.post(_url("task-retranslate-failure", "retranslate"), json=_retranslate_body())

    assert response.status_code == status
    assert read_translation_store(username, "task-retranslate-failure", "paper.md") == before


def test_a_cache_write_failure_answers_502_and_keeps_the_old_text(authenticated_client_with_user, paper_route):
    client, username = authenticated_client_with_user
    paper_route(username, "task-cache-fail")
    before = _store_with_one_block(username, "task-cache-fail")

    from app.paper_reader.translation_service import UniversalFileHandler

    real_write = UniversalFileHandler.write_file

    def fail_cache(path, *args, **kwargs):
        if str(path).endswith("paper_reader_translations.json"):
            return False
        return real_write(path, *args, **kwargs)

    with (
        patch(GENERATE, return_value=_reply("第一段新译文")),
        patch.object(UniversalFileHandler, "write_file", side_effect=fail_cache),
    ):
        response = client.post(_url("task-cache-fail", "retranslate"), json=_retranslate_body())

    assert response.status_code == 502
    assert read_translation_store(username, "task-cache-fail", "paper.md")["blocks"] == before["blocks"]


def test_translation_request_rejects_text_beyond_the_limit_at_the_route(
    authenticated_client_with_user, paper_route
):
    client, username = authenticated_client_with_user
    paper_route(username, "task-limit")

    response = client.post(_url("task-limit"), json=_generate_body("A" * 20_001))

    assert response.status_code == 422
    assert "String should have at most 20000 characters" in str(response.json())


def test_unconfigured_platform_fails_translation_with_a_clear_service_error(
    authenticated_client_with_user, paper_route
):
    """The real unconfigured hosted state answers 503 before any model request."""
    client, username = authenticated_client_with_user
    paper_route(username, "task-unconfigured")

    response = client.post(_url("task-unconfigured"), json=_generate_body())

    assert response.status_code == 503
    assert "not configured" in response.json()["detail"]


def test_a_failed_batch_with_an_unreadable_store_leaves_a_deleted_translation_untouched(
    authenticated_client_with_user, paper_route, unreadable_object
):
    client, username = authenticated_client_with_user
    task_id = "task-unreadable-batch"
    paper_route(username, task_id)
    _store_with_one_block(username, task_id, "Third paragraph.")
    deleted = client.delete(f"/api/paper_reader/task/{task_id}/translations", params={"file_name": "paper.md"})
    assert deleted.status_code == 200, deleted.text
    path = Path(get_translation_store_path(username, task_id))
    path.unlink()  # another instance serves the request
    replies = []

    def generate(**_kwargs):
        replies.append(1)
        if len(replies) == 1:
            return _reply("第一段译文")
        raise _refusal()

    # The store reads fine at first and fails once the model has been called.
    with unreadable_object(path, when=lambda: bool(replies)), patch(GENERATE, side_effect=generate):
        response = client.post(_url(task_id), json=_generate_body("First paragraph.", "Second paragraph."))

    assert response.status_code == 503, response.text
    assert len(replies) == 1
    assert load_visible_translations(f"clerk_{username}", username, task_id, "paper.md")["blocks"] == {}
    restored = client.post(f"/api/html_notes/trash/translation/{deleted.json()['trash_id']}/restore")
    assert restored.status_code == 200, restored.text
    assert _translations(username, task_id) == {"p0-b1": "旧译文"}


@pytest.mark.parametrize("action", ["generate", "retranslate"])
def test_an_unreadable_store_answers_503_before_any_model_call(
    authenticated_client_with_user, paper_route, unreadable_object, action
):
    client, username = authenticated_client_with_user
    task_id = f"task-unreadable-{action}"
    paper_route(username, task_id, "Second paragraph." if action == "generate" else "First paragraph.")
    _store_with_one_block(username, task_id)
    path = Path(get_translation_store_path(username, task_id))
    path.unlink()
    body = _generate_body("Second paragraph.") if action == "generate" else _retranslate_body()

    with unreadable_object(path), patch(GENERATE) as generate:
        response = client.post(_url(task_id, action), json=body)

    assert response.status_code == 503, response.text
    generate.assert_not_called()
    assert _translations(username, task_id) == {"p0-b1": "旧译文"}


def test_a_translation_whose_upload_fails_answers_502_and_is_reused(
    authenticated_client_with_user, paper_route, failing_storage
):
    client, username = authenticated_client_with_user
    task_id = f"task-upload-{uuid.uuid4().hex[:8]}"
    paper_route(username, task_id)
    store = Path(get_translation_store_path(username, task_id))

    with patch(GENERATE, return_value=_reply("译文")) as generate:
        with failing_storage("PutObject", f"{task_id}/{store.name}"):
            response = client.post(_url(task_id), json=_generate_body())
        assert response.status_code == 502, response.text
        assert response.json()["detail"] == "Failed to save paper translations"
        assert generate.call_count == 1

        recovered = client.post(_url(task_id), json=_generate_body())

    assert recovered.status_code == 200, recovered.text
    assert generate.call_count == 1
    assert _translations(username, task_id) == {"p0-b1": "译文"}


def test_a_lasting_upload_outage_pays_no_block_twice_and_no_new_one(
    authenticated_client_with_user, paper_route, failing_storage
):
    client, username = authenticated_client_with_user
    task_id = f"task-outage-{uuid.uuid4().hex[:8]}"
    paper_route(username, task_id)
    _store_with_one_block(username, task_id)
    store = get_translation_store_path(username, task_id)
    two = _generate_body("First paragraph.", "Second paragraph.")
    three = _generate_body("First paragraph.", "Second paragraph.", "Third paragraph.")

    with patch(GENERATE, side_effect=lambda **_kwargs: _reply("译文")) as generate:
        with failing_storage("PutObject", f"{task_id}/{Path(store).name}"):
            assert client.post(_url(task_id), json=two).status_code == 502
            assert generate.call_count == 1
            for body in (two, three):
                assert client.post(_url(task_id), json=body).status_code == 502
                assert generate.call_count == 1

        recovered = client.post(_url(task_id), json=three)

    assert recovered.status_code == 200, recovered.text
    assert generate.call_count == 2
    saved = json.loads(UniversalFileHandler.read_file(store, strict=True))
    assert sorted(saved["blocks"]) == ["p0-b1", "p0-b2", "p0-b3"]
    assert "paid_blocks" not in saved


def test_a_retranslation_whose_upload_fails_is_reused(
    authenticated_client_with_user, paper_route, failing_storage
):
    client, username = authenticated_client_with_user
    task_id = f"task-retranslate-outage-{uuid.uuid4().hex[:8]}"
    paper_route(username, task_id)
    _store_with_one_block(username, task_id)
    store = get_translation_store_path(username, task_id)
    url = _url(task_id, "retranslate")

    with patch(GENERATE, return_value=_reply("新译文")) as generate:
        with failing_storage("PutObject", f"{task_id}/{Path(store).name}"):
            for _attempt in range(2):
                assert client.post(url, json=_retranslate_body()).status_code == 502
                assert generate.call_count == 1
                assert _translations(username, task_id) == {"p0-b1": "旧译文"}

        recovered = client.post(url, json=_retranslate_body())

    assert recovered.status_code == 200, recovered.text
    assert generate.call_count == 1
    saved = json.loads(UniversalFileHandler.read_file(store, strict=True))
    assert saved["blocks"]["p0-b1"]["translated_text"] == "新译文"
    assert "paid_blocks" not in saved


@pytest.fixture
def uploaded_paper(authenticated_client_with_user):
    """A paper whose metadata lives in object storage, so existence checks read it there."""
    client, username = authenticated_client_with_user
    task_id = f"task-read-{uuid.uuid4().hex[:8]}"
    create_paper_reader_document(
        username=username, document_id=task_id, display_name="Paper",
        pdf_name="paper.pdf", pdf_data=b"%PDF-1.4 fake",
        json_name="paper.json", json_data=json.dumps(translation_payload()).encode(),
    )
    return client, username, task_id


@contextmanager
def _unreadable_after_the_model(generate, suffix: str):
    """Answer 503 to reads of objects ending in ``suffix`` once a reply has been paid for."""
    original = BaseClient._make_api_call
    reached = []

    def call(client, operation, params):
        if generate.called and operation == "GetObject" and params.get("Key", "").endswith(suffix):
            reached.append(operation)
            raise ClientError({"Error": {"Code": "SlowDown"}, "ResponseMetadata": {"HTTPStatusCode": 503}}, operation)
        return original(client, operation, params)

    with patch.object(BaseClient, "_make_api_call", call):
        yield
    assert reached


@pytest.mark.parametrize(
    ("action", "unreadable", "reply"),
    [
        ("generate", "paper_reader_translations.json", "新译文"),
        ("generate", PAPER_READER_METADATA_FILE, "新译文"),
        ("retranslate", "paper_reader_translations.json", "新译文"),
        # A model may answer a fragment with the very text the block already shows.
        ("retranslate", "paper_reader_translations.json", "旧译文"),
    ],
)
def test_a_reply_bought_before_an_unreadable_store_is_reused(uploaded_paper, action, unreadable, reply):
    client, username, task_id = uploaded_paper
    _store_with_one_block(username, task_id)
    body = _retranslate_body() if action == "retranslate" else _generate_body("First paragraph.", "Second paragraph.")

    with patch(GENERATE, return_value=_reply(reply)) as generate:
        with _unreadable_after_the_model(generate, unreadable):
            response = client.post(_url(task_id, action), json=body)
        assert response.status_code == 503, response.text
        assert generate.call_count == 1

        recovered = client.post(_url(task_id, action), json=body)

    assert recovered.status_code == 200, recovered.text
    assert generate.call_count == 1
    saved = json.loads(UniversalFileHandler.read_file(get_translation_store_path(username, task_id), strict=True))
    replaced = "p0-b1" if action == "retranslate" else "p0-b2"
    assert saved["blocks"][replaced]["translated_text"] == reply
    assert "paid_blocks" not in saved


def test_two_sessions_generating_the_same_block_pay_once(learner, paper_route):
    task_id = f"task-concurrent-generate-{uuid.uuid4().hex[:8]}"
    paper_route(learner.username, task_id)
    started = threading.Event()
    release = threading.Event()
    calls: list[int] = []
    responses: list = []

    def generate(**_kwargs):
        calls.append(1)
        started.set()
        assert release.wait(timeout=10)
        return _reply("并发译文")

    def run() -> None:
        responses.append(learner.client().post(_url(task_id), json=_generate_body()))

    with translation_lock_waiter() as waiter, patch(GENERATE, side_effect=generate):
        first = threading.Thread(target=run, daemon=True)
        second = threading.Thread(target=run, daemon=True)
        first.start()
        try:
            assert started.wait(timeout=10)
            second.start()
            assert waiter.wait(timeout=10)
            assert calls == [1]
        finally:
            release.set()
            first.join(timeout=10)
            second.join(timeout=10)

    assert not first.is_alive() and not second.is_alive()
    assert calls == [1]
    assert [response.status_code for response in responses] == [200, 200]
    for response in responses:
        assert response.json()["translations"] == {"p0-b1": "并发译文"}


def test_two_sessions_retranslating_the_same_block_pay_once(learner, paper_route):
    task_id = f"task-concurrent-retranslate-{uuid.uuid4().hex[:8]}"
    paper_route(learner.username, task_id)
    _store_with_one_block(learner.username, task_id)
    started = threading.Event()
    release = threading.Event()
    calls: list[int] = []
    responses: list = []

    def generate(**_kwargs):
        calls.append(1)
        started.set()
        assert release.wait(timeout=10)
        return _reply("并发新译")

    def run() -> None:
        responses.append(
            learner.client().post(_url(task_id, "retranslate"), json=_retranslate_body())
        )

    with translation_lock_waiter() as waiter, patch(GENERATE, side_effect=generate):
        first = threading.Thread(target=run, daemon=True)
        second = threading.Thread(target=run, daemon=True)
        first.start()
        try:
            assert started.wait(timeout=10)
            second.start()
            assert waiter.wait(timeout=10)
            assert calls == [1]
        finally:
            release.set()
            first.join(timeout=10)
            second.join(timeout=10)

    assert not first.is_alive() and not second.is_alive()
    assert calls == [1]
    assert [response.status_code for response in responses] == [200, 200]
    for response in responses:
        assert response.json()["translations"] == {"p0-b1": "并发新译"}
    assert _translations(learner.username, task_id) == {"p0-b1": "并发新译"}


def test_two_multi_block_requests_in_reverse_order_pay_each_block_once(learner, paper_route):
    task_id = f"task-reversed-blocks-{uuid.uuid4().hex[:8]}"
    paper_route(learner.username, task_id)
    first_body = _generate_body("First paragraph.", "Second paragraph.")
    second_body = {
        **first_body,
        "blocks": list(reversed(first_body["blocks"])),
    }
    together = threading.Barrier(2, timeout=10)
    calls: list[str] = []
    calls_lock = threading.Lock()
    translations = {
        "First paragraph.": "第一段译文",
        "Second paragraph.": "第二段译文",
    }
    responses: list = []

    def generate(**kwargs):
        content = kwargs["messages"][1]["content"]
        source = "First paragraph." if "First paragraph." in content else "Second paragraph."
        with calls_lock:
            calls.append(source)
        together.wait(timeout=10)
        return _reply(translations[source])

    def run(body: dict) -> None:
        responses.append(learner.client().post(_url(task_id), json=body))

    with patch(GENERATE, side_effect=generate):
        first = threading.Thread(target=run, args=(first_body,), daemon=True)
        second = threading.Thread(target=run, args=(second_body,), daemon=True)
        first.start()
        second.start()
        first.join(timeout=15)
        second.join(timeout=15)

    assert not first.is_alive() and not second.is_alive()
    assert sorted(calls) == ["First paragraph.", "Second paragraph."]
    assert [response.status_code for response in responses] == [200, 200]
    for response in responses:
        assert response.json()["translations"] == {
            "p0-b1": "第一段译文",
            "p0-b2": "第二段译文",
        }


def test_a_waiter_pays_when_the_holders_model_call_fails(learner, paper_route):
    task_id = f"task-holder-fails-{uuid.uuid4().hex[:8]}"
    paper_route(learner.username, task_id)
    started = threading.Event()
    release = threading.Event()
    calls: list[int] = []
    first_response: list = []
    second_response: list = []

    def generate(**_kwargs):
        calls.append(1)
        if len(calls) == 1:
            started.set()
            assert release.wait(timeout=10)
            raise RuntimeError("provider down")
        return _reply("等待者译文")

    def run_first() -> None:
        first_response.append(learner.client().post(_url(task_id), json=_generate_body()))

    def run_second() -> None:
        second_response.append(learner.client().post(_url(task_id), json=_generate_body()))

    with translation_lock_waiter() as waiter, patch(GENERATE, side_effect=generate):
        first = threading.Thread(target=run_first, daemon=True)
        second = threading.Thread(target=run_second, daemon=True)
        first.start()
        try:
            assert started.wait(timeout=10)
            second.start()
            assert waiter.wait(timeout=10)
            assert calls == [1]
        finally:
            release.set()
            first.join(timeout=10)
            second.join(timeout=10)

    assert not first.is_alive() and not second.is_alive()
    assert calls == [1, 1]
    assert first_response[0].status_code == 502, first_response[0].text
    assert second_response[0].status_code == 200, second_response[0].text
    assert second_response[0].json()["translations"] == {"p0-b1": "等待者译文"}


def test_a_waiter_and_a_later_retry_reuse_a_reply_whose_save_failed(
    learner, paper_route, failing_storage
):
    task_id = f"task-save-fails-waiter-{uuid.uuid4().hex[:8]}"
    paper_route(learner.username, task_id)
    store = get_translation_store_path(learner.username, task_id)
    started = threading.Event()
    release = threading.Event()
    calls: list[int] = []
    responses: list = []

    def generate(**_kwargs):
        calls.append(1)
        started.set()
        assert release.wait(timeout=10)
        return _reply("译文")

    def run() -> None:
        responses.append(learner.client().post(_url(task_id), json=_generate_body()))

    with patch(GENERATE, side_effect=generate):
        with failing_storage("PutObject", f"{task_id}/{Path(store).name}"):
            with translation_lock_waiter() as waiter:
                first = threading.Thread(target=run, daemon=True)
                second = threading.Thread(target=run, daemon=True)
                first.start()
                try:
                    assert started.wait(timeout=10)
                    second.start()
                    assert waiter.wait(timeout=10)
                    assert calls == [1]
                finally:
                    release.set()
                    first.join(timeout=10)
                    second.join(timeout=10)
            assert not first.is_alive() and not second.is_alive()
            assert calls == [1]
            assert [response.status_code for response in responses] == [502, 502]

        recovered = learner.client().post(_url(task_id), json=_generate_body())

    assert recovered.status_code == 200, recovered.text
    assert calls == [1]
    assert recovered.json()["translations"] == {"p0-b1": "译文"}


def test_top_up_retries_the_block_refused_by_the_gateway(
    learner, paper_route, gateway_http, configured_platform_provider, monkeypatch,  # noqa: F811
):
    monkeypatch.setattr(gateway_endpoints, "validate_provider_base_url", lambda base_url, **_: base_url)
    task_id = f"task-top-up-{uuid.uuid4().hex[:8]}"
    paper_route(learner.username, task_id)
    client = learner.client()
    body = _generate_body("First paragraph.", "Second paragraph.")
    upstream = Mock(side_effect=_paper_success)
    gateway_http["handler"] = upstream
    set_balance(learner.clerk_user_id, 0)

    response = client.post(_url(task_id), json=body)

    assert response.status_code == 402, response.text
    assert response.json()["error"]["code"] == "insufficient_balance"
    assert response.json()["error"]["message"] == "Insufficient token balance for this request"
    upstream.assert_called_once()
    assert _translations(learner.username, task_id) == {"p0-b1": "新译文"}

    set_balance(learner.clerk_user_id, 100)
    retry = client.post(_url(task_id), json={**body, "blocks": body["blocks"][1:]})

    assert retry.status_code == 200, retry.text
    assert retry.json()["translations"] == {"p0-b1": "新译文", "p0-b2": "新译文"}
    assert upstream.call_count == 2
    assert len(_paper_metered_events(learner)) == 2


def test_concurrent_generations_record_one_usage_event(
    learner, paper_route, gateway_http, configured_platform_provider, monkeypatch  # noqa: F811
):
    monkeypatch.setattr(
        gateway_endpoints, "validate_provider_base_url", lambda base_url, **_: base_url
    )
    task_id = f"task-concurrent-billing-{uuid.uuid4().hex[:8]}"
    paper_route(learner.username, task_id)
    started = threading.Event()
    release = threading.Event()
    requests: list[int] = []
    responses: list = []
    usage = {"prompt_tokens": 1_000, "completion_tokens": 100, "total_tokens": 1_100}

    def handle(request):
        requests.append(1)
        if len(requests) == 1:
            started.set()
            assert release.wait(timeout=10)
        return httpx.Response(
            200,
            json={
                "choices": [{"message": {"content": "译文"}, "finish_reason": "stop"}],
                "usage": usage,
            },
            request=request,
        )

    gateway_http["handler"] = handle

    def run() -> None:
        responses.append(learner.client().post(_url(task_id), json=_generate_body()))

    first = threading.Thread(target=run, daemon=True)
    second = threading.Thread(target=run, daemon=True)
    with translation_lock_waiter() as waiter:
        first.start()
        try:
            assert started.wait(timeout=10)
            second.start()
            assert waiter.wait(timeout=10)
            assert requests == [1]
        finally:
            release.set()
            first.join(timeout=15)
            second.join(timeout=15)

    assert not first.is_alive() and not second.is_alive()
    assert len(requests) == 1
    assert [response.status_code for response in responses] == [200, 200]
    with Session(engine) as session:
        events = session.exec(
            select(UsageEvent).where(UsageEvent.clerk_user_id == learner.clerk_user_id)
        ).all()
    assert len(events) == 1
    assert (events[0].purpose, events[0].task_id, events[0].status) == (
        "translation",
        task_id,
        "success",
    )

def _usage_events(learner):
    with Session(engine) as session:
        return session.exec(
            select(UsageEvent).where(UsageEvent.clerk_user_id == learner.clerk_user_id)
        ).all()


def test_waiting_generations_share_a_billed_truncated_reply_and_retry_pays_once(
    learner, paper_route, gateway_http, configured_platform_provider, monkeypatch  # noqa: F811
):
    monkeypatch.setattr(gateway_endpoints, "validate_provider_base_url", lambda base_url, **_: base_url)
    task_id = f"task-truncated-{uuid.uuid4().hex[:8]}"
    paper_route(learner.username, task_id)
    usage = {"prompt_tokens": 1_000, "completion_tokens": 100, "total_tokens": 1_100}
    request_lock = threading.Lock()
    requests: list[httpx.Request] = []
    model_entered = threading.Event()
    release_model = threading.Event()

    def handle(request: httpx.Request) -> httpx.Response:
        with request_lock:
            index = len(requests)
            requests.append(request)
        if index == 0:
            model_entered.set()
            assert release_model.wait(10)
            return httpx.Response(
                200,
                json={
                    "choices": [{"message": {"content": "半截译文"}, "finish_reason": "length"}],
                    "usage": usage,
                },
                request=request,
            )
        return httpx.Response(
            200,
            json={"choices": [{"message": {"content": "新译文"}, "finish_reason": "stop"}], "usage": usage},
            request=request,
        )

    gateway_http["handler"] = handle
    responses: list = []

    def run() -> None:
        responses.append(learner.client().post(_url(task_id), json=_generate_body()))

    with translation_lock_waiter() as waiter:
        first = threading.Thread(target=run, daemon=True)
        second = threading.Thread(target=run, daemon=True)
        first.start()
        try:
            assert model_entered.wait(10)
            second.start()
            assert waiter.wait(10)
            release_model.set()
            first.join(30)
            second.join(30)
        finally:
            release_model.set()
            first.join(10)
            if second.ident is not None:
                second.join(10)

    assert len(responses) == 2
    for response in responses:
        assert response.status_code == 200, response.text
        assert response.json()["translations"] == {}
        assert response.json()["failures"] == {"p0-b1": "Translation model truncated the reply"}
    assert len(requests) == 1
    events = _usage_events(learner)
    assert len(events) == 1
    assert (events[0].purpose, events[0].task_id, events[0].status) == ("translation", task_id, "success")

    retried = learner.client().post(_url(task_id), json=_generate_body())
    assert retried.status_code == 200, retried.text
    assert retried.json()["translations"] == {"p0-b1": "新译文"}
    assert retried.json()["failures"] == {}
    assert len(requests) == 2
    assert len(_usage_events(learner)) == 2


# --- shared outcomes of one paid call ---

PAPER_USAGE = {"prompt_tokens": 1_000, "completion_tokens": 100, "total_tokens": 1_100}


def _paper_success(request: httpx.Request, content: str = "新译文") -> httpx.Response:
    return httpx.Response(
        200,
        json={"choices": [{"message": {"content": content}, "finish_reason": "stop"}], "usage": PAPER_USAGE},
        request=request,
    )


def _paper_failure_reply(kind: str, request: httpx.Request) -> httpx.Response:
    if kind == "error-usage":
        payload = {"error": {"type": "server_error", "message": "Generation failed"}, "usage": PAPER_USAGE}
        return httpx.Response(200, json=payload, request=request)
    if kind == "read-timeout":
        raise httpx.ReadTimeout("slow upstream", request=request)
    if kind == "http-503":
        return httpx.Response(503, json={"error": {"message": "upstream down"}}, request=request)
    raise AssertionError(f"unknown outcome {kind}")


def _paper_metered_events(learner) -> list[UsageEvent]:
    return [event for event in _usage_events(learner) if float(event.quantity) > 0]


def _run_paper_outcome(learner, paper_route, gateway_http, configured_platform_provider, monkeypatch, kind: str):  # noqa: F811
    monkeypatch.setattr(gateway_endpoints, "validate_provider_base_url", lambda base_url, **_: base_url)
    task_id = f"task-outcome-{kind}-{uuid.uuid4().hex[:8]}"
    paper_route(learner.username, task_id)
    first_started = threading.Event()
    release_first = threading.Event()
    requests: list[httpx.Request] = []
    lock = threading.Lock()

    def handler(request: httpx.Request) -> httpx.Response:
        with lock:
            index = len(requests)
            requests.append(request)
        if index == 0:
            first_started.set()
            assert release_first.wait(15)
            return _paper_failure_reply(kind, request)
        return _paper_success(request)

    gateway_http["handler"] = handler
    responses: dict[str, httpx.Response] = {}

    def call(label: str) -> None:
        responses[label] = learner.client().post(_url(task_id), json=_generate_body())

    with translation_lock_waiter() as waiter:
        first = threading.Thread(target=call, args=("first",))
        second = threading.Thread(target=call, args=("second",))
        first.start()
        try:
            assert first_started.wait(15)
            second.start()
            assert waiter.wait(15)
            release_first.set()
            first.join(30)
            second.join(30)
        finally:
            release_first.set()
            first.join(10)
            if second.ident is not None:
                second.join(10)
    assert not first.is_alive() and not second.is_alive()
    return responses, requests


@pytest.mark.parametrize(
    ("kind", "detail"),
    [
        ("error-usage", "Upstream returned an error"),
        ("read-timeout", "Upstream request timed out"),
    ],
)
def test_a_metered_upstream_failure_is_shared_with_a_paper_waiter(
    learner, paper_route, gateway_http, configured_platform_provider, monkeypatch, kind, detail  # noqa: F811
):
    responses, requests = _run_paper_outcome(
        learner, paper_route, gateway_http, configured_platform_provider, monkeypatch, kind
    )

    assert len(requests) == 1
    for label in ("first", "second"):
        assert responses[label].status_code == 502, responses[label].text
        assert responses[label].json()["detail"] == detail
    assert len(_paper_metered_events(learner)) == 1


def test_a_zero_usage_upstream_failure_lets_the_paper_waiter_translate(
    learner, paper_route, gateway_http, configured_platform_provider, monkeypatch  # noqa: F811
):
    responses, requests = _run_paper_outcome(
        learner, paper_route, gateway_http, configured_platform_provider, monkeypatch, "http-503"
    )

    assert len(requests) == 2
    assert responses["first"].status_code == 502, responses["first"].text
    assert responses["first"].json()["detail"] == "Upstream returned HTTP 503"
    assert responses["second"].status_code == 200, responses["second"].text
    assert responses["second"].json()["translations"] == {"p0-b1": "新译文"}
    assert len(_paper_metered_events(learner)) == 1


def test_a_long_paper_block_whose_second_chunk_fails_lets_the_waiter_reuse_the_first_chunk(
    learner, paper_route, gateway_http, configured_platform_provider, monkeypatch  # noqa: F811
):
    monkeypatch.setattr(gateway_endpoints, "validate_provider_base_url", lambda base_url, **_: base_url)
    task_id = f"task-long-paper-{uuid.uuid4().hex[:8]}"
    long_text = " ".join(f"Passage sentence {index:04d} carries several words." for index in range(400))
    paper_route(learner.username, task_id, long_text)
    first_chunk_marker = long_text[:40]
    first_started = threading.Event()
    release_first = threading.Event()
    requests: list[httpx.Request] = []
    lock = threading.Lock()

    def handler(request: httpx.Request) -> httpx.Response:
        with lock:
            index = len(requests)
            requests.append(request)
        if index == 0:
            first_started.set()
            assert release_first.wait(15)
            return _paper_success(request, "第一片译文")
        if index == 1:
            return httpx.Response(503, json={"error": {"message": "upstream down"}}, request=request)
        return _paper_success(request)

    gateway_http["handler"] = handler
    responses: dict[str, httpx.Response] = {}

    def call(label: str) -> None:
        responses[label] = learner.client().post(_url(task_id), json=_generate_body(long_text))

    with translation_lock_waiter() as waiter:
        first = threading.Thread(target=call, args=("first",))
        second = threading.Thread(target=call, args=("second",))
        first.start()
        try:
            assert first_started.wait(15)
            second.start()
            assert waiter.wait(15)
            release_first.set()
            first.join(30)
            second.join(30)
        finally:
            release_first.set()
            first.join(10)
            if second.ident is not None:
                second.join(10)

    assert len(requests) == 3
    first_chunk_requests = [
        1 for request in requests if first_chunk_marker in json.loads(request.content)["messages"][1]["content"]
    ]
    assert len(first_chunk_requests) == 1
    assert responses["first"].status_code == 502, responses["first"].text
    assert responses["first"].json()["detail"] == "Upstream returned HTTP 503"
    assert responses["second"].status_code == 200, responses["second"].text
    assert responses["second"].json()["translations"] == {"p0-b1": "第一片译文\n\n新译文"}
    assert len(_paper_metered_events(learner)) == 2


def test_retranslation_arriving_during_save_bills_one_call(
    learner, paper_route, gateway_http, configured_platform_provider, monkeypatch  # noqa: F811
):
    monkeypatch.setattr(gateway_endpoints, "validate_provider_base_url", lambda base_url, **_: base_url)
    task_id = f"task-save-overlap-{uuid.uuid4().hex[:8]}"
    paper_route(learner.username, task_id)
    _store_with_one_block(learner.username, task_id)
    gateway_http["handler"] = _paper_success
    saving = threading.Event()
    reading = threading.Event()
    checkpoint = UniversalFileHandler.write_checkpoint
    original_lock = translation_service.locked_translation

    def save(*args, **kwargs):
        saving.set()
        assert reading.wait(15)
        return checkpoint(*args, **kwargs)

    def document_lock(*args, **kwargs):
        if saving.is_set():
            reading.set()
        return original_lock(*args, **kwargs)

    def call():
        return learner.client().post(_url(task_id, "retranslate"), json=_retranslate_body())

    monkeypatch.setattr(UniversalFileHandler, "write_checkpoint", save)
    monkeypatch.setattr(translation_service, "locked_translation", document_lock)
    with ThreadPoolExecutor(max_workers=2) as pool:
        first = pool.submit(call)
        assert saving.wait(15)
        second = pool.submit(call)
        response = first.result(timeout=30)
        assert response.status_code == 200, response.text
        assert response.json()["translations"]["p0-b1"] == "新译文"
        waiter = second.result(timeout=30)
    assert len({event.call_id for event in _paper_metered_events(learner) if event.amount > 0}) == 1
    assert waiter.status_code == 200, waiter.text
    assert waiter.json()["translations"]["p0-b1"] == "新译文"


def test_model_error_stops_six_blocks_after_one_billed_call(
    learner, paper_route, gateway_http, configured_platform_provider, monkeypatch  # noqa: F811
):
    monkeypatch.setattr(gateway_endpoints, "validate_provider_base_url", lambda base_url, **_: base_url)
    task_id = f"task-outage-{uuid.uuid4().hex[:8]}"
    texts = [f"Paragraph {i}" for i in range(6)]
    paper_route(learner.username, task_id, *texts)
    payload = {
        "error": {"type": "server_error", "code": "internal_server_error"},
        "usage": PAPER_USAGE,
        "choices": [],
    }
    gateway_http["handler"] = lambda request: httpx.Response(200, json=payload, request=request)
    body = _generate_body(*texts)
    response = learner.client().post(_url(task_id), json=body)
    assert len([event for event in _paper_metered_events(learner) if event.amount > 0]) == 1
    assert response.status_code == 502, response.text
    assert response.json() == {"detail": "Upstream returned an error"}

    gateway_http["handler"] = _paper_success
    retry = learner.client().post(_url(task_id), json=_generate_body(texts[0]))
    assert retry.status_code == 200, retry.text
    assert retry.json()["translations"] == {"p0-b1": "新译文"}
    assert len([event for event in _paper_metered_events(learner) if event.amount > 0]) == 2


def test_attempt_storage_outage_prevents_model_call(learner, paper_route, configured_platform_provider):
    task_id = f"task-storage-{uuid.uuid4().hex[:8]}"
    paper_route(learner.username, task_id)
    with (
        patch.object(paid_attempts, "start_attempt", side_effect=paid_attempts.PaidAttemptError("db")),
        patch(GENERATE) as model,
    ):
        response = learner.client().post(_url(task_id), json=_generate_body())
    assert response.status_code == 503, response.text
    assert response.json() == {"detail": "Translation storage is temporarily unavailable"}
    model.assert_not_called()
    assert not _usage_events(learner)
