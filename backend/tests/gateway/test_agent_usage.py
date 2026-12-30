"""Agent Provider calls record reported token counts at zero amount on every outcome."""

from __future__ import annotations

import json
from decimal import Decimal

import pytest
from sqlmodel import Session, select

from app.core.db import engine
from app.core.db_models import AuthUser, TokenTransaction, UsageEvent
from app.gateway.billing import CallAttribution, CallMeter, agent_token_usage
from app.gateway.capabilities import Capability
from app.gateway.core import prepare_chat_from_config
from app.gateway.errors import AgentProviderError, UpstreamError
from app.gateway.service import GatewayChatService
from app.llm.daemon_client import AgentProviderError as DaemonAgentProviderError
from tests.gateway.test_agent_provider import FakeDaemon, _config, _install, _provider


def _events(clerk_id: str) -> list[UsageEvent]:
    with Session(engine) as session:
        return list(
            session.exec(
                select(UsageEvent).where(UsageEvent.clerk_user_id == clerk_id).order_by(UsageEvent.created_at)
            ).all()
        )


def _ledger(clerk_id: str) -> list[TokenTransaction]:
    with Session(engine) as session:
        return list(
            session.exec(select(TokenTransaction).where(TokenTransaction.clerk_user_id == clerk_id)).all()
        )


def _balance(clerk_id: str) -> float:
    with Session(engine) as session:
        return float(session.get(AuthUser, clerk_id).token_balance)


@pytest.fixture
def account(created_test_user):
    clerk_id = f"clerk_{created_test_user}"

    def clear() -> None:
        with Session(engine) as session:
            for model in (TokenTransaction, UsageEvent):
                for row in session.exec(select(model).where(model.clerk_user_id == clerk_id)).all():
                    session.delete(row)
            session.commit()

    clear()
    with Session(engine) as session:
        user = session.get(AuthUser, clerk_id)
        user.token_balance = 100.0
        session.add(user)
        session.commit()
    yield clerk_id
    clear()


def _prepared(clerk_id: str, *, model: str = "gpt-6"):
    provider = _provider()
    return prepare_chat_from_config(
        clerk_id,
        _config(provider, model=model),
        model,
        Capability.CHAT,
        attribution=CallAttribution("chat"),
    )


def _assert_null_row(event: UsageEvent, status: str) -> None:
    assert event.status == status
    assert (
        event.input_tokens,
        event.output_tokens,
        event.cache_read_tokens,
        event.cache_write_tokens,
    ) == (None, None, None, None)
    assert Decimal(str(event.quantity)) == 0
    assert Decimal(str(event.amount)) == 0
    assert event.estimated is False
    assert event.provider == "codex"
    assert event.endpoint == "agent:codex"


def test_agent_token_usage_ignores_unreported_and_invalid_values():
    assert agent_token_usage(None) == (None, None, None, None)
    assert agent_token_usage(
        {
            "input_tokens": 5,
            "output_tokens": 0,
            "cache_read_input_tokens": True,
            "cache_creation_input_tokens": -2,
        }
    ) == (5, 0, None, None)


def test_success_records_reported_counts_and_leaves_missing_null(monkeypatch, account):
    _install(
        monkeypatch,
        FakeDaemon(
            run_effects=[
                {
                    "text": "hello",
                    "usage": {
                        "input_tokens": 10,
                        "output_tokens": None,
                        "cache_read_tokens": 2,
                        "cache_write_tokens": None,
                        "total_tokens": 12,
                    },
                }
            ]
        ),
    )

    payload = _prepared(account).complete([{"role": "user", "content": "hi"}])

    events = _events(account)
    assert len(events) == 1
    event = events[0]
    assert event.call_id == payload["call_id"]
    assert event.status == "success"
    assert (event.input_tokens, event.output_tokens) == (10, None)
    assert (event.cache_read_tokens, event.cache_write_tokens) == (2, None)
    assert Decimal(str(event.quantity)) == 12
    assert Decimal(str(event.amount)) == 0
    assert event.estimated is False
    assert event.provider == "codex"
    assert event.endpoint == "agent:codex"
    assert event.capability == "chat"
    assert event.model == "gpt-6"
    assert event.purpose == "chat"
    assert _ledger(account) == []
    assert _balance(account) == 100.0


@pytest.mark.parametrize("total", [75, 0])
def test_agent_total_only_reaches_the_step_and_leaves_usage_columns_unknown(monkeypatch, account, total):
    result = {"text": "hello", "usage": {"total_tokens": total}}
    _install(monkeypatch, FakeDaemon(run_effects=[result], stream_effects=[[{"type": "result", **result}]]))
    service = GatewayChatService(_prepared(account))
    messages = [{"role": "user", "content": "hi"}]

    chunks = list(service.generate_response_stream(messages, model="gpt-6"))
    assert chunks[-1].startswith("[USAGE]:")
    assert json.loads(chunks[-1].removeprefix("[USAGE]:"))["total_tokens"] == total
    assert service.generate_response(messages, model="gpt-6")["usage"]["total_tokens"] == total

    rows = _events(account)
    assert len(rows) == 2
    for row in rows:
        _assert_null_row(row, "success")
    assert _ledger(account) == []
    assert _balance(account) == 100.0


def test_reported_zero_stays_zero_and_all_unknown_stays_null(monkeypatch, account):
    _install(
        monkeypatch,
        FakeDaemon(
            run_effects=[
                {"text": "zero", "usage": {"input_tokens": 0, "output_tokens": 0}},
                {"text": "unknown", "usage": {"input_tokens": None, "output_tokens": None}},
            ]
        ),
    )
    prepared = _prepared(account)

    zero_payload = prepared.complete([{"role": "user", "content": "hi"}])
    unknown_payload = prepared.complete([{"role": "user", "content": "hi"}])

    events = {event.call_id: event for event in _events(account)}
    assert set(events) == {zero_payload["call_id"], unknown_payload["call_id"]}
    zero = events[zero_payload["call_id"]]
    assert (zero.input_tokens, zero.output_tokens) == (0, 0)
    assert (zero.cache_read_tokens, zero.cache_write_tokens) == (None, None)
    assert Decimal(str(zero.quantity)) == 0
    assert Decimal(str(zero.amount)) == 0
    unknown = events[unknown_payload["call_id"]]
    assert (
        unknown.input_tokens,
        unknown.output_tokens,
        unknown.cache_read_tokens,
        unknown.cache_write_tokens,
    ) == (None, None, None, None)
    assert Decimal(str(unknown.quantity)) == 0
    assert Decimal(str(unknown.amount)) == 0
    assert _ledger(account) == []
    assert _balance(account) == 100.0


@pytest.mark.parametrize(
    ("effect", "raised", "status"),
    [
        (
            DaemonAgentProviderError("provider_unavailable", "The daemon is not running.", provider="codex"),
            AgentProviderError,
            "failed",
        ),
        (RuntimeError("connection closed"), UpstreamError, "interrupted"),
        (KeyboardInterrupt(), KeyboardInterrupt, "cancelled"),
    ],
    ids=["failed", "interrupted", "cancelled"],
)
def test_each_failed_outcome_records_one_null_row(monkeypatch, account, effect, raised, status):
    _install(monkeypatch, FakeDaemon(run_effects=[effect]))

    with pytest.raises(raised):
        _prepared(account).complete([{"role": "user", "content": "hi"}])

    events = _events(account)
    assert len(events) == 1
    _assert_null_row(events[0], status)
    assert _ledger(account) == []
    assert _balance(account) == 100.0


def test_stream_records_reported_usage_on_done(monkeypatch, account):
    _install(
        monkeypatch,
        FakeDaemon(
            stream_effects=[
                [
                    {"type": "text", "text": "Hi"},
                    {
                        "type": "result",
                        "text": "Hi",
                        "usage": {"input_tokens": 7, "output_tokens": None, "cache_read_tokens": 3},
                    },
                ]
            ]
        ),
    )

    events = list(_prepared(account).stream([{"role": "user", "content": "hi"}]))

    assert events[-1]["type"] == "done"
    assert events[-1]["amount"] == 0
    rows = _events(account)
    assert len(rows) == 1
    row = rows[0]
    assert row.call_id == events[-1]["call_id"]
    assert row.status == "success"
    assert (row.input_tokens, row.output_tokens, row.cache_read_tokens, row.cache_write_tokens) == (
        7,
        None,
        3,
        None,
    )
    assert Decimal(str(row.quantity)) == 10
    assert Decimal(str(row.amount)) == 0
    assert row.estimated is False
    assert _ledger(account) == []
    assert _balance(account) == 100.0


def test_call_meter_detects_an_agent_endpoint_without_an_explicit_protocol(account):
    meter = CallMeter(
        clerk_user_id=account,
        call_id="call_agent_fallback",
        attribution=CallAttribution("chat"),
        endpoint="agent:codex",
        capability="chat",
        model="gpt-6",
    )

    assert meter.finish("success", {"input_tokens": 3}) == Decimal(0)

    event = _events(account)[0]
    assert (event.input_tokens, event.output_tokens) == (3, None)
    assert Decimal(str(event.amount)) == 0
    assert event.estimated is False
    assert _ledger(account) == []
    assert _balance(account) == 100.0
