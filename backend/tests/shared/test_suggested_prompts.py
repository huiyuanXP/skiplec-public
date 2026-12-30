"""Suggested prompts: storage, validation and failure paths."""

from __future__ import annotations

import json
from concurrent.futures import ThreadPoolExecutor
from threading import Barrier

import pytest
from fastapi.testclient import TestClient

from app.core.config import settings

pytestmark = pytest.mark.usefixtures("self_hosted_edition")


@pytest.fixture
def prompts_dir(tmp_path, monkeypatch):
    monkeypatch.setattr("app.shared.path_helper.use_object_storage", lambda: False)
    monkeypatch.setattr("app.shared.suggested_prompts.use_object_storage", lambda: False)
    monkeypatch.setattr(
        "app.shared.suggested_prompts.get_suggested_prompts_path",
        lambda username: str(tmp_path / f"{username}-suggested-prompts.json"),
    )
    return tmp_path


def _path(prompts_dir):
    return prompts_dir / f"{settings.LOCAL_USER_USERNAME}-suggested-prompts.json"


def test_get_returns_no_preferences_when_none_are_stored(authenticated_client, prompts_dir):
    response = authenticated_client.get("/api/settings/suggested-prompts")

    assert response.status_code == 200
    assert response.json() == {"preferences": None, "base_version": 0}


def test_save_and_read_round_trip_suggested_prompts(authenticated_client, prompts_dir):
    payload = {
        "base_version": 0,
        "version": 1,
        "from_chapters": False,
        "prompts": [
            {"id": "explain-simply", "text": "  Explain this simply.  "},
            {"id": "give-example", "text": "Give an example."},
        ],
    }

    saved = authenticated_client.put("/api/settings/suggested-prompts", json=payload)
    read_back = authenticated_client.get("/api/settings/suggested-prompts")

    expected = {
        "version": 1,
        "from_chapters": False,
        "prompts": [
            {"id": "explain-simply", "text": "Explain this simply."},
            {"id": "give-example", "text": "Give an example."},
        ],
    }
    assert saved.status_code == 200, saved.text
    assert saved.json() == {"preferences": expected, "base_version": 1}
    assert read_back.status_code == 200
    assert read_back.json() == {"preferences": expected, "base_version": 1}
    assert json.loads(_path(prompts_dir).read_text(encoding="utf-8")) == {**expected, "revision": 1}


def test_prompts_default_to_version_one_and_from_chapters(authenticated_client, prompts_dir):
    response = authenticated_client.put(
        "/api/settings/suggested-prompts",
        json={"base_version": 0, "prompts": [{"id": "one", "text": "First"}]},
    )

    assert response.status_code == 200, response.text
    assert response.json()["preferences"] == {
        "version": 1,
        "from_chapters": True,
        "prompts": [{"id": "one", "text": "First"}],
    }


@pytest.mark.parametrize(
    "payload",
    [
        {"version": 0, "prompts": []},
        {"version": 1001, "prompts": []},
        {"prompts": [{"id": f"p{i}", "text": "x"} for i in range(21)]},
        {"prompts": [{"id": "one", "text": "   "}]},
        {"prompts": [{"id": "one", "text": ""}]},
        {"prompts": [{"id": "one", "text": "x" * 301}]},
        {"prompts": [{"id": "one", "text": "a"}, {"id": "one", "text": "b"}]},
        {"prompts": [{"id": "One", "text": "a"}]},
        {"prompts": [{"id": "bad id", "text": "a"}]},
        {"prompts": [{"id": "x" * 65, "text": "a"}]},
    ],
)
def test_invalid_suggested_prompts_are_rejected(authenticated_client, prompts_dir, payload):
    response = authenticated_client.put("/api/settings/suggested-prompts", json={"base_version": 0, **payload})

    assert response.status_code == 422
    assert list(prompts_dir.iterdir()) == []


def test_prompt_limits_accept_twenty_prompts_and_three_hundred_characters(authenticated_client, prompts_dir):
    payload = {
        "base_version": 0,
        "prompts": [{"id": f"p{i}", "text": "x" * 300} for i in range(20)],
    }

    response = authenticated_client.put("/api/settings/suggested-prompts", json=payload)

    assert response.status_code == 200, response.text
    assert len(response.json()["preferences"]["prompts"]) == 20


def test_corrupt_stored_prompts_report_storage_failure(authenticated_client, prompts_dir):
    _path(prompts_dir).write_text("{not json", encoding="utf-8")

    response = authenticated_client.get("/api/settings/suggested-prompts")

    assert response.status_code == 503
    assert response.headers["Retry-After"] == "1"


def test_storage_write_failure_keeps_old_prompts_and_reports_failure(
    authenticated_client, prompts_dir, monkeypatch
):
    first = authenticated_client.put(
        "/api/settings/suggested-prompts",
        json={"base_version": 0, "prompts": [{"id": "keep", "text": "Old"}]},
    )
    assert first.status_code == 200

    monkeypatch.setattr("app.shared.user_documents.UniversalFileHandler.write_file", lambda *a, **k: False)

    response = authenticated_client.put(
        "/api/settings/suggested-prompts",
        json={"base_version": 1, "prompts": [{"id": "new", "text": "New"}]},
    )

    assert response.status_code == 503
    stored = json.loads(_path(prompts_dir).read_text(encoding="utf-8"))
    assert stored["revision"] == 1
    assert stored["prompts"] == [{"id": "keep", "text": "Old"}]


def test_requires_authentication(monkeypatch):
    from app.main import app

    monkeypatch.setattr(settings, "APP_MODE", "clerk")
    with TestClient(app) as anonymous:
        assert anonymous.get("/api/settings/suggested-prompts").status_code == 401
        assert (
            anonymous.put("/api/settings/suggested-prompts", json={"base_version": 0, "prompts": []}).status_code == 401
        )


def test_two_clients_must_refresh_before_saving_over_a_new_revision(authenticated_client, prompts_dir):
    url = "/api/settings/suggested-prompts"
    first = authenticated_client
    second = TestClient(first.app, cookies=first.cookies)
    assert first.get(url).json() == second.get(url).json()
    prompts = [{"id": "a", "text": "Saved in A"}]
    saved = first.put(url, json={"base_version": 0, "prompts": prompts})
    assert saved.status_code == 200
    before = _path(prompts_dir).read_bytes()

    stale = second.put(url, json={"base_version": 0, "from_chapters": False, "prompts": []})

    assert stale.status_code == 409
    assert _path(prompts_dir).read_bytes() == before
    latest = second.get(url).json()
    assert latest == saved.json()
    assert latest["base_version"] == 1
    retry = second.put(url, json={**latest["preferences"], "from_chapters": False, "base_version": 1})
    assert retry.status_code == 200
    assert first.get(url).json() == retry.json() == {
        "preferences": {"version": 1, "from_chapters": False, "prompts": prompts},
        "base_version": 2,
    }


@pytest.mark.parametrize("payload", [{}, {"base_version": -1}, {"base_version": True}, {"base_version": "0"}])
def test_save_requires_a_nonnegative_integer_revision(authenticated_client, prompts_dir, payload):
    assert authenticated_client.put("/api/settings/suggested-prompts", json=payload).status_code == 422
    assert not _path(prompts_dir).exists()


def test_legacy_file_starts_at_zero_and_operations_share_rest_revision(authenticated_client, prompts_dir):
    preferences = {"version": 5, "from_chapters": False, "prompts": []}
    path = _path(prompts_dir)
    path.write_text(json.dumps(preferences), encoding="utf-8")
    get = "/api/operations/settings.get_suggested_prompts"
    save = "/api/operations/settings.save_suggested_prompts"
    assert authenticated_client.post(get, json={}).json() == {"preferences": preferences, "base_version": 0}
    payload = {**preferences, "base_version": 0}
    saved = authenticated_client.post(save, json=payload)
    assert saved.json() == {"preferences": preferences, "base_version": 1}
    assert authenticated_client.get("/api/settings/suggested-prompts").json() == saved.json()
    stale = authenticated_client.post(save, json=payload)
    assert stale.status_code == 409
    assert stale.json()["code"] == "conflict"
    assert json.loads(path.read_text(encoding="utf-8")) == {**preferences, "revision": 1}


def test_save_fails_closed_when_stored_revision_is_invalid(authenticated_client, prompts_dir):
    path = _path(prompts_dir)
    path.write_text('{"revision": "bad"}', encoding="utf-8")
    response = authenticated_client.put("/api/settings/suggested-prompts", json={"base_version": 0})
    assert response.status_code == 503
    assert response.headers["Retry-After"] == "1"
    assert path.read_text(encoding="utf-8") == '{"revision": "bad"}'


def test_concurrent_saves_from_one_revision_have_one_winner(authenticated_client, prompts_dir):
    url = "/api/settings/suggested-prompts"
    ready = Barrier(2)

    def save(prompt_id):
        client = TestClient(authenticated_client.app, cookies=authenticated_client.cookies)
        ready.wait(timeout=10)
        return client.put(url, json={"base_version": 0, "prompts": [{"id": prompt_id, "text": prompt_id}]})

    with ThreadPoolExecutor(max_workers=2) as pool:
        responses = list(pool.map(save, ("a", "b")))
    assert sorted(response.status_code for response in responses) == [200, 409]
    winner = next(response.json() for response in responses if response.status_code == 200)
    assert winner["base_version"] == 1
    assert authenticated_client.get(url).json() == winner
