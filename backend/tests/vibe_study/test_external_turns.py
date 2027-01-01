"""Vibe Study on external Agent Providers: profiles, modes, effort, images, rewrites and failures."""

from __future__ import annotations

from types import SimpleNamespace

import pytest

from app.agent_sessions import node_process, runtime, store
from app.agent_sessions.store import Turn
from app.auth.local_mode import ensure_local_user
from app.chat.attachments import model_accepts_images
from app.core.config import settings
from app.gateway import agent_provider as gateway_agent_provider
from app.gateway import protocols
from app.llm import agent_provider_registry, profile_service
from app.llm.daemon_client import AgentProviderError as DaemonProviderError
from app.llm.profile_store import Profile
from app.vibe_study import retell_judge
from app.vibe_study.schemas import StudyTurnRequest
from app.vibe_study.turns import KIND, VibeStudyTurnKind, request_payload
from tests.vibe_study import conftest, turn_runner
from tests.vibe_study.conftest import TASK
from tests.vibe_study.turn_runner import (
    BASE,
    branch_reply,
    create_note,
    steps_reply,
    submit,
    wait_for_turn,
    wait_until,
)

_THINKING = [
    {"id": "minimal", "label": "Minimal"},
    {"id": "low", "label": "Low"},
    {"id": "high", "label": "High"},
]
_CATALOG = [
    {
        "id": "claude",
        "label": "Claude Code",
        "extends": "claude",
        "models": [
            {
                "id": "claude-opus-5-6",
                "label": "Opus 5.6",
                "thinking_options": _THINKING,
            }
        ],
        "modes": [{"id": "default", "label": "Default"}, {"id": "plan", "label": "Plan"}],
        "thinking_options": _THINKING,
        "status": {"available": True, "code": "", "reason": ""},
        "capabilities": {
            "images": True,
            "structured_output": "native",
            "streaming": True,
            "sessions": True,
        },
    },
    {
        "id": "plain",
        "label": "Plain Agent",
        "extends": "acp",
        "description": "",
        "models": [{"id": "plain-model", "label": "Plain", "thinking_options": _THINKING}],
        "modes": [{"id": "default", "label": "Default"}],
        "thinking_options": _THINKING,
        "status": {"available": True, "code": "", "reason": ""},
        "capabilities": {
            "images": False,
            "structured_output": "prompted",
            "streaming": False,
            "sessions": True,
        },
    },
]
_PROFILE_PROMPT = "Always answer briefly."


@pytest.fixture
def catalog_loads(monkeypatch):
    loads: list[int] = []

    def load():
        loads.append(1)
        return _CATALOG

    monkeypatch.setattr(agent_provider_registry, "_load_daemon_catalog", load)
    return loads


@pytest.fixture
def profile_slot(monkeypatch):
    state: dict[str, Profile | None] = {"profile": None}
    calls: list[tuple[str, str, str, str]] = []

    def session_profile(uid, purpose, source, model):
        calls.append((uid, purpose, source, model))
        return state["profile"]

    monkeypatch.setattr(profile_service, "session_profile", session_profile, raising=False)
    return SimpleNamespace(set=lambda profile: state.update(profile=profile), calls=calls)


@pytest.fixture
def account(learner, self_hosted_edition, monkeypatch):
    monkeypatch.setattr(settings, "LOCAL_USER_CLERK_ID", learner.clerk_user_id)
    monkeypatch.setattr(settings, "LOCAL_USER_USERNAME", learner.username)
    monkeypatch.setattr(settings, "LOCAL_USER_DISPLAY_NAME", learner.username)
    monkeypatch.setattr(settings, "LOCAL_USER_ROLE", "user")
    monkeypatch.setattr(settings, "LOCAL_USER_TOKEN_BALANCE", 1_000_000.0)
    ensure_local_user()
    return learner


class FakeDaemon:
    def __init__(self):
        self.calls: list[dict] = []
        self.replies: list[str | BaseException] = []

    def queue(self, *replies: str | BaseException) -> None:
        self.replies.extend(replies)

    def __enter__(self):
        return self

    def __exit__(self, *_):
        return None

    def close(self) -> None:
        return None

    def stream(self, **kwargs):
        self.calls.append(kwargs)
        reply = self.replies.pop(0) if self.replies else ""
        if isinstance(reply, BaseException):
            raise reply
        yield {"type": "result", "text": reply, "usage": {"input_tokens": 5, "output_tokens": 2}}

    def status(self, run_id, **kwargs):
        return {"status": "completed"}

    def tool_result(self, run_id, call_id, content, *, is_error, provider=None):
        return True

    def cancel(self, run_id, *, provider=None):
        return {"run_id": run_id, "cancelled": True, "status": "cancelled"}


@pytest.fixture
def external(monkeypatch, tmp_path, account, profile_slot, catalog_loads):
    del account
    daemon = FakeDaemon()
    monkeypatch.setattr(gateway_agent_provider, "DaemonClient", lambda *args, **kwargs: daemon)
    forbidden = {"pi_acquire": 0, "chat": 0, "responses": 0}

    def no_pi(*args, **kwargs):
        forbidden["pi_acquire"] += 1
        raise AssertionError("pi must not run for an external Agent source")

    def no_protocol(name):
        def call(*args, **kwargs):
            forbidden[name] += 1
            raise AssertionError(f"{name} must not run for an external Agent source")

        return call

    with turn_runner.serve_turns(None, monkeypatch, tmp_path) as runner:
        monkeypatch.setattr(runtime, "TURN_SECONDS", 60)
        monkeypatch.setattr(node_process, "acquire", no_pi)
        for name in (
            "openai_chat_complete",
            "openai_responses_complete",
            "stream_openai_chat",
            "stream_openai_responses",
        ):
            monkeypatch.setattr(protocols, name, no_protocol(name))
        yield SimpleNamespace(daemon=daemon, runner=runner, forbidden=forbidden)


def explanation_of(client, task_id: str = TASK):
    response = client.get(f"{BASE}/notes/{task_id}/explanation")
    return response.json() if response.status_code == 200 else None


def _action(kind: str, created_at: str | None = None) -> dict:
    if kind == "explain":
        return {"kind": "explain"}
    if kind == "branch":
        return {
            "kind": "branch",
            "point_id": None,
            "reply_id": "card0001",
            "parent_id": None,
            "anchor": {"text": "address translation", "source": "note", "start": 0},
            "question": "What is a TLB?",
        }
    if kind == "follow":
        return {
            "kind": "follow",
            "point_id": None,
            "reply_id": "turn0001",
            "card_id": "card0001",
            "question": "Why is it fast?",
        }
    assert created_at is not None
    return {
        "kind": "retell",
        "mode": "retell",
        "target": {"kind": "explanation", "created_at": created_at},
        "retelling": conftest.RETELLING,
        "language": "en",
    }


def _direct_turn(
    account,
    action: dict,
    *,
    provider: str | None = "agent:claude",
    model: str = "claude-opus-5-6",
    thinking: str | None = "high",
) -> Turn:
    body = turn_runner.turn_body(
        TASK, action, turn_id="turn0001", provider=provider, model=model, thinking=thinking
    )
    request = request_payload(TASK, StudyTurnRequest.model_validate(body))
    return Turn(
        id="turn0001",
        session_id="vibe:test",
        conversation_id=None,
        clerk_user_id=account.clerk_user_id,
        kind=KIND,
        provider="claude",
        status="queued",
        owner=None,
        lost=False,
        request=request,
        result=None,
        stale=False,
    )


def _prepare_action(account, action_kind: str):
    if action_kind == "follow":
        conftest.put_tree(
            account,
            f"notes/{TASK}",
            [conftest.card(card_id="card0001", follow_ups=[])],
        )
    created_at = conftest.put_explanation(account) if action_kind == "retell" else None
    return _action(action_kind, created_at)


def _profile(**fields) -> Profile:
    values = {
        "profile_id": "profile-1",
        "name": "Plan",
        "provider_id": "claude",
        "endpoint_id": "",
        "model": "claude-opus-5-6",
        "mode": "plan",
        "thinking": "",
        "system_prompt": _PROFILE_PROMPT,
    }
    values.update(fields)
    return Profile(**values)


@pytest.mark.parametrize("action_kind", ["explain", "branch", "follow", "retell"])
def test_external_plan_uses_profile_mode_prompt_effort_and_no_session(
    account, catalog_loads, profile_slot, action_kind
):
    create_note(account)
    action = _prepare_action(account, action_kind)
    profile_slot.set(_profile())

    plan = VibeStudyTurnKind().prepare(_direct_turn(account, action, thinking="high"))

    assert plan.endpoint_id == "agent:claude"
    assert plan.model == "claude-opus-5-6"
    assert plan.mode == "plan"
    assert plan.effort == "high"
    assert plan.session_id is None and plan.resume is None
    assert profile_slot.calls == [
        (account.clerk_user_id, "vibe_study", "agent:claude", "claude-opus-5-6")
    ]
    assert len(catalog_loads) == 1
    if action_kind == "retell":
        assert plan.tools == []
        assert plan.max_turns == 1
        assert plan.accepts_images is False
        assert plan.system == retell_judge.SYSTEM_PROMPT
    else:
        assert plan.max_turns == 12
        assert plan.accepts_images is True
        assert [tool.name for tool in plan.tools] == [
            "read_current_document",
            "get_page_image",
            "get_page_text",
            "get_video_frames",
            "get_transcript",
        ]
        assert plan.system.startswith(f"{_PROFILE_PROMPT}\n\nYou are Skiplec's study assistant.")
        format_marker = (
            "Reply with these tags and nothing outside them:"
            if action_kind == "explain"
            else "<answer>Markdown."
        )
        assert plan.system.index(_PROFILE_PROMPT) < plan.system.index(format_marker)


@pytest.mark.parametrize("action_kind", ["explain", "branch", "follow", "retell"])
def test_external_uses_only_the_requested_thinking_level(
    account, catalog_loads, profile_slot, action_kind
):
    create_note(account)
    action = _prepare_action(account, action_kind)
    profile_slot.set(_profile(thinking="high"))

    plan = VibeStudyTurnKind().prepare(_direct_turn(account, action, thinking=None))

    assert plan.effort is None


def test_external_profile_mode_not_offered_by_the_provider_is_ignored(
    account, catalog_loads, profile_slot
):
    create_note(account)
    profile_slot.set(_profile(mode="removed"))

    plan = VibeStudyTurnKind().prepare(_direct_turn(account, _action("explain")))

    assert plan.mode is None


def test_external_accepts_images_only_when_the_provider_does(
    account, catalog_loads, profile_slot
):
    create_note(account)
    profile_slot.set(None)
    assert model_accepts_images("plain-model")

    plan = VibeStudyTurnKind().prepare(
        _direct_turn(
            account,
            _action("explain"),
            provider="agent:plain",
            model="plain-model",
            thinking=None,
        )
    )

    assert plan.endpoint_id == "agent:plain"
    assert plan.accepts_images is False


def test_pi_uses_the_profile_prompt_and_its_own_mode_and_effort_rules(
    learner, configured_platform_provider, profile_slot
):
    create_note(learner)
    profile_slot.set(
        Profile(
            profile_id="profile-pi",
            name="Pi",
            provider_id="pi",
            endpoint_id="builtin",
            model="gpt-4o-mini",
            mode="plan",
            system_prompt="Be concise.",
        )
    )

    explain = VibeStudyTurnKind().prepare(
        _direct_turn(
            learner,
            _action("explain"),
            provider=None,
            model="gpt-4o-mini",
            thinking="high",
        )
    )

    assert explain.endpoint_id == "builtin"
    assert explain.mode is None
    assert explain.effort == "high"
    assert explain.system.startswith("Be concise.\n\nYou are Skiplec's study assistant.")
    assert profile_slot.calls[-1] == (
        learner.clerk_user_id,
        "vibe_study",
        "builtin",
        "gpt-4o-mini",
    )

    created_at = conftest.put_explanation(learner)
    retell = VibeStudyTurnKind().prepare(
        _direct_turn(
            learner,
            _action("retell", created_at),
            provider=None,
            model="claude-opus-5-5",
            thinking="high",
        )
    )

    assert retell.mode is None
    assert retell.effort == "low"
    assert retell.system == retell_judge.SYSTEM_PROMPT


def test_external_explanation_rewrite_keeps_the_source_and_has_no_session(
    account, external, profile_slot
):
    create_note(account)
    profile_slot.set(_profile())
    external.daemon.queue(
        steps_reply("First draft.", 8),
        steps_reply("Second draft.", 7, prefix="Final"),
    )
    client = account.client()

    response = submit(
        client,
        TASK,
        {"kind": "explain"},
        turn_id="turn0001",
        provider="agent:claude",
        model="claude-opus-5-6",
        thinking="high",
    )

    assert response.status_code == 201, response.text
    explanation = wait_until(lambda: explanation_of(client), message="rewritten explanation")
    assert explanation["summary"] == "Second draft."
    calls = external.daemon.calls
    assert len(calls) == 2
    for call in calls:
        assert call["provider"] == "claude"
        assert call["model"] == "claude-opus-5-6"
        assert call["session"] is None
        assert call["mode"] == "plan"
        assert call["effort"] == "high"
        assert call["system_prompt"].startswith(f"{_PROFILE_PROMPT}\n\n")
    assert "had 8 <step>" in calls[1]["prompt"]
    assert store.get("turn0001", account.clerk_user_id).provider == "claude"
    assert external.runner.records() == []
    assert external.runner.model.calls == []
    assert all(value == 0 for value in external.forbidden.values())


def test_external_accepts_a_catalog_thinking_level_outside_the_static_table(
    account, external
):
    create_note(account)
    external.daemon.queue(steps_reply("Answer.", 4))
    client = account.client()

    response = submit(
        client,
        TASK,
        {"kind": "explain"},
        turn_id="turn0001",
        provider="agent:claude",
        model="claude-opus-5-6",
        thinking="minimal",
    )

    assert response.status_code == 201, response.text
    wait_until(lambda: explanation_of(client), message="saved explanation")
    assert external.daemon.calls[0]["provider"] == "claude"
    assert external.daemon.calls[0]["model"] == "claude-opus-5-6"
    assert external.daemon.calls[0]["effort"] == "minimal"


def test_external_failure_keeps_its_reason_and_calls_no_pi_or_endpoint(
    account, external, profile_slot
):
    create_note(account)
    error = DaemonProviderError(
        "not_signed_in",
        "Claude Code is not signed in. Run `claude login`.",
        provider="claude",
    )
    external.daemon.queue(error)
    client = account.client()

    response = submit(
        client,
        TASK,
        {"kind": "explain"},
        turn_id="turn0001",
        provider="agent:claude",
        model="claude-opus-5-6",
    )

    assert response.status_code == 201, response.text
    turn = wait_for_turn(client, "turn0001", status="failed")
    assert turn["error"] == error.message
    assert len(external.daemon.calls) == 1
    assert store.get("turn0001", account.clerk_user_id).provider == "claude"
    assert external.runner.records() == []
    assert external.runner.model.calls == []
    assert all(value == 0 for value in external.forbidden.values())


def test_external_branch_failure_lists_its_source_for_retry(account, external):
    create_note(account)
    error = DaemonProviderError("not_signed_in", "Claude Code is not signed in.", provider="claude")
    external.daemon.queue(error, branch_reply("The TLB caches translations."))
    client = account.client()

    response = submit(
        client,
        TASK,
        _action("branch"),
        turn_id="turn0001",
        provider="agent:claude",
        model="claude-opus-5-6",
        thinking="high",
    )

    assert response.status_code == 201, response.text
    failed = wait_for_turn(client, "turn0001", status="failed")
    assert failed["provider"] == "agent:claude"
    assert failed["model"] == "claude-opus-5-6"
    assert failed["thinking"] == "high"
    assert failed["scope"]["kind"] == "html_note"
    assert failed["scope"]["task_id"] == TASK
    assert failed["scope"]["file_name"] == turn_runner.NOTE_FILE

    retry = client.post(
        f"{BASE}/notes/{TASK}/turns",
        json={
            "turn_id": "turn0002",
            "scope": failed["scope"],
            "provider": failed["provider"],
            "model": failed["model"],
            "thinking": failed["thinking"],
            "input": failed["input"],
        },
    )

    assert retry.status_code == 201, retry.text
    wait_until(lambda: len(external.daemon.calls) >= 2, message="second daemon call")
    wait_until(
        lambda: client.get(f"{BASE}/notes/{TASK}/tree").json()["nodes"],
        message="stored branch card",
    )
    first, second = external.daemon.calls
    assert len(external.daemon.calls) == 2
    assert first["provider"] == second["provider"] == "claude"
    assert first["model"] == second["model"] == "claude-opus-5-6"
    assert first["effort"] == second["effort"] == "high"
    assert all(value == 0 for value in external.forbidden.values())


def test_self_hosted_endpoint_without_the_model_rejects_before_any_turn(account, external, store_endpoint):
    create_note(account)
    store_endpoint(account.clerk_user_id, "endpoint-b", model_ids=["only-a"], is_active=True)
    client = account.client()

    response = submit(
        client,
        TASK,
        {"kind": "explain"},
        turn_id="turn0001",
        provider="endpoint-b",
        model="deepseek-v4.1-flash",
    )

    assert response.status_code == 422, response.text
    detail = response.json()["detail"]
    assert (detail["code"], detail["endpoint_id"], detail["model"]) == (
        "model_unavailable",
        "endpoint-b",
        "deepseek-v4.1-flash",
    )
    assert store.get("turn0001", account.clerk_user_id) is None
    assert external.runner.records() == []
    assert external.runner.model.calls == []
