"""Model call counts of the CLI paper translation protocol: retries and a full rerun."""

from __future__ import annotations

import threading
from unittest.mock import patch

import httpx

from app.gateway import endpoints as gateway_endpoints
from app.llm.gpt_handler import gpt_handler
from tests.gateway.conftest import gateway_http  # noqa: F401
from tests.paper_reader.conftest import translation_payload, upload_paper
from tests.paper_reader.test_translation_billing import (
    GENERATE,
    _paper_failure_reply,
    _paper_metered_events,
    _paper_success,
    _reply,
)

TRANSLATE = "/api/operations/paper.translate_blocks"
TRANSLATIONS = "/api/paper_reader/task/{task_id}/translations"
FILE_NAME = "paper.md"


def _upload_paper(client, name: str, *texts: str):
    return upload_paper(
        client,
        name,
        payload=translation_payload(*(texts or ("First paragraph.", "Second paragraph."))),
    )


def _translate(client, task_id: str, block_id: str):
    return client.post(
        TRANSLATE,
        json={
            "task_id": task_id,
            "file_name": FILE_NAME,
            "model": "gpt-4o-mini",
            "provider": "dmxapi",
            "target_language": "zh-CN",
            "block_ids": [block_id],
        },
    )


def _translations(client, task_id: str) -> dict[str, str]:
    response = client.get(TRANSLATIONS.format(task_id=task_id), params={"file_name": FILE_NAME})
    assert response.status_code == 200, response.text
    return response.json()["translations"]


def _counted_model():
    """Count gateway calls while keeping metering active."""
    return patch(GENERATE, side_effect=gpt_handler.generate_response)


def test_an_unmetered_upstream_failure_retries_once_per_request_and_stops_after_success(
    learner, gateway_http, configured_platform_provider, monkeypatch  # noqa: F811
):
    monkeypatch.setattr(gateway_endpoints, "validate_provider_base_url", lambda base_url, **_: base_url)
    client = learner.client()
    task_id = _upload_paper(client, "CLI Unmetered Failure Paper")
    requests: list[httpx.Request] = []
    lock = threading.Lock()

    def handle(request: httpx.Request) -> httpx.Response:
        with lock:
            requests.append(request)
        if len(requests) == 1:
            return _paper_failure_reply("http-503", request)
        return _paper_success(request, "第一段译文")

    gateway_http["handler"] = handle
    with _counted_model() as generate:
        failed = _translate(client, task_id, "p0-b1")
        assert failed.status_code == 502, failed.text
        assert failed.json()["detail"] == "Upstream returned HTTP 503"
        assert generate.call_count == 1
        assert len(_paper_metered_events(learner)) == 0
        retried = _translate(client, task_id, "p0-b1")
        assert retried.status_code == 200, retried.text
        assert retried.json()["translations"] == {"p0-b1": "第一段译文"}
        assert generate.call_count == 2
        again = _translate(client, task_id, "p0-b1")
        assert again.status_code == 200, again.text
        assert again.json()["translations"] == {"p0-b1": "第一段译文"}
        assert generate.call_count == 2

    assert len(requests) == 2
    assert len(_paper_metered_events(learner)) == 1


def test_a_read_timeout_after_metering_is_reported_as_paid_without_a_retry(
    learner, gateway_http, configured_platform_provider, monkeypatch  # noqa: F811
):
    monkeypatch.setattr(gateway_endpoints, "validate_provider_base_url", lambda base_url, **_: base_url)
    client = learner.client()
    task_id = _upload_paper(client, "CLI Paid Timeout Paper", "Short paragraph.")
    requests: list[httpx.Request] = []

    def handle(request: httpx.Request) -> httpx.Response:
        requests.append(request)
        return _paper_failure_reply("read-timeout", request)

    gateway_http["handler"] = handle
    with _counted_model() as generate:
        response = _translate(client, task_id, "p0-b1")

    assert response.status_code == 502, response.text
    assert response.json()["detail"] == "Upstream request timed out"
    assert response.json()["details"] == {"paid": True}
    assert generate.call_count == 1
    assert len(requests) == 1
    assert len(_paper_metered_events(learner)) == 1


def test_rerunning_the_command_reuploads_to_the_same_paper_and_translates_only_the_missing_block(learner):
    client = learner.client()
    name = "CLI Rerun Paper"
    payload = translation_payload("First paragraph.", "Second paragraph.")
    task_id = upload_paper(client, name, payload=payload)

    with patch(GENERATE, return_value=_reply("第一段译文")) as generate:
        first = _translate(client, task_id, "p0-b1")
        assert first.status_code == 200, first.text
        assert generate.call_count == 1

    rerun_id = upload_paper(client, name, payload=payload)
    assert rerun_id == task_id
    assert _translations(client, rerun_id) == {"p0-b1": "第一段译文"}

    with patch(GENERATE, return_value=_reply("第二段译文")) as generate:
        second = _translate(client, rerun_id, "p0-b2")
        assert second.status_code == 200, second.text
        assert generate.call_count == 1

    assert second.json()["translations"] == {"p0-b1": "第一段译文", "p0-b2": "第二段译文"}
    assert _translations(client, task_id) == {"p0-b1": "第一段译文", "p0-b2": "第二段译文"}
