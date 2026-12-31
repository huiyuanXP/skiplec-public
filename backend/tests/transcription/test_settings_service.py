"""Per-user transcription settings validation, persistence and timestamp recording."""

from __future__ import annotations

import pytest
from sqlalchemy import create_engine
from sqlalchemy.pool import StaticPool
from sqlmodel import Session, SQLModel

from app.core.config import settings
from app.core.db_models import AuthUser, LLMProviderConfig
from app.llm import endpoint_config_service
from app.llm.endpoint_config_service import EndpointNotFoundError
from app.transcription import settings_service
from app.transcription.settings_service import (
    TranscriptionSettings,
    read_settings,
    record_timestamps,
    save_settings,
)


@pytest.fixture
def engine(monkeypatch):
    scratch = create_engine(
        "sqlite://",
        connect_args={"check_same_thread": False},
        poolclass=StaticPool,
    )
    SQLModel.metadata.create_all(scratch)
    monkeypatch.setattr(settings_service, "engine", scratch)
    monkeypatch.setattr(endpoint_config_service, "engine", scratch)
    monkeypatch.setattr(settings, "APP_MODE", "local")
    try:
        yield scratch
    finally:
        scratch.dispose()


def _user(engine, user="u"):
    with Session(engine) as session:
        if session.get(AuthUser, user) is None:
            session.add(AuthUser(clerk_user_id=user, username=user, role="user", token_balance=0.0))
            session.commit()


def _endpoint(engine, endpoint_id="ep", user="u", **fields):
    _user(engine, user)
    values = dict(
        display_name=endpoint_id,
        driver="openai_chat",
        base_url="https://example.test/v1",
        models_url="",
        api_key="test-key",
        default_model="whisper-large-v3",
        model_ids=["whisper-large-v3"],
        is_active=False,
        enabled=True,
    )
    values.update(fields)
    with Session(engine) as session:
        session.add(
            LLMProviderConfig(
                id=f"{user}-{endpoint_id}",
                clerk_user_id=user,
                provider_id=endpoint_id,
                **values,
            )
        )
        session.commit()


def _value(**fields):
    values = dict(endpoint_id="ep", model="whisper-large-v3")
    values.update(fields)
    return TranscriptionSettings(**values)


def _save(user: str = "u", **fields):
    """Save against the version currently stored, like a client that just loaded it."""
    stored = read_settings(user)
    return save_settings(
        user,
        _value(**fields),
        base_updated_at=stored.updated_at if stored is not None else None,
    )


def test_read_settings_returns_none_before_save(engine):
    assert read_settings("missing") is None


def test_save_settings_stores_trimmed_values_and_clears_incoming_timestamps(engine):
    _endpoint(engine)

    saved = _save(model="  whisper-custom  ", language=" zh ", chunk_seconds=120, parallel=4, timestamps="segment")

    assert saved.updated_at is not None
    assert (
        saved.endpoint_id,
        saved.model,
        saved.language,
        saved.chunk_seconds,
        saved.parallel,
        saved.timestamps,
    ) == ("ep", "whisper-custom", "zh", 120, 4, None)
    assert read_settings("u") == saved


def test_save_settings_allows_automatic_chunking_and_detection(engine):
    _endpoint(engine)

    saved = _save(language="", chunk_seconds=None, parallel=None)

    assert saved.language == "" and saved.chunk_seconds is None and saved.parallel is None


def test_changing_model_or_endpoint_clears_timestamps_and_language_only_keeps_them(engine):
    _endpoint(engine, "ep")
    _endpoint(engine, "ep2")
    first = save_settings("u", _value(model="m1"), base_updated_at=None)
    record_timestamps("u", "ep", "m1", "segment")
    assert read_settings("u").timestamps == "segment"

    kept = save_settings(
        "u",
        _value(model="m1", language="en", chunk_seconds=90, parallel=2, timestamps="text"),
        base_updated_at=first.updated_at,
    )
    assert kept.timestamps == "segment"
    assert (kept.language, kept.chunk_seconds, kept.parallel) == ("en", 90, 2)

    changed_endpoint = save_settings("u", _value(endpoint_id="ep2", model="m1"), base_updated_at=kept.updated_at)
    assert changed_endpoint.timestamps is None
    assert read_settings("u").timestamps is None

    record_timestamps("u", "ep2", "m1", "segment")
    changed_model = save_settings(
        "u", _value(endpoint_id="ep2", model="m2"), base_updated_at=changed_endpoint.updated_at
    )
    assert changed_model.timestamps is None
    assert read_settings("u").timestamps is None


def test_record_timestamps_updates_only_the_matching_row(engine):
    _endpoint(engine)
    _save(model="m1")

    record_timestamps("u", "other-endpoint", "m1", "segment")
    record_timestamps("u", "ep", "other-model", "segment")
    record_timestamps("missing", "ep", "m1", "segment")
    assert read_settings("u").timestamps is None
    assert read_settings("missing") is None

    record_timestamps("u", "ep", "m1", "segment")
    assert read_settings("u").timestamps == "segment"
    record_timestamps("u", "ep", "m1", "text")
    assert read_settings("u").timestamps == "text"


def test_record_timestamps_rejects_unknown_modes(engine):
    _endpoint(engine)
    _save(model="m1")

    with pytest.raises(ValueError):
        record_timestamps("u", "ep", "m1", "word")

    assert read_settings("u").timestamps is None


def test_record_timestamps_keeps_the_saved_version(engine):
    _endpoint(engine)
    saved = save_settings("u", _value(model="m1"), base_updated_at=None)
    record_timestamps("u", "ep", "m1", "segment")

    assert read_settings("u").updated_at == saved.updated_at
    kept = save_settings("u", _value(model="m1", language="en"), base_updated_at=saved.updated_at)
    assert kept.timestamps == "segment"
    assert kept.language == "en"


@pytest.mark.parametrize(
    ("fields", "message"),
    [
        ({"model": ""}, "model is required"),
        ({"model": "   "}, "model is required"),
        ({"model": "m" * 257}, "model must be at most 256 characters"),
        ({"language": "EN"}, "language must be a lowercase language code"),
        ({"language": "english"}, "language must be a lowercase language code"),
        ({"language": "en_US"}, "language must be a lowercase language code"),
        ({"language": "e"}, "language must be a lowercase language code"),
        ({"language": "en-12345"}, "language must be a lowercase language code"),
        ({"chunk_seconds": 9}, "chunk_seconds must be between 10 and 1800"),
        ({"chunk_seconds": 1801}, "chunk_seconds must be between 10 and 1800"),
        ({"chunk_seconds": True}, "chunk_seconds must be an integer"),
        ({"parallel": 0}, "parallel must be between 1 and 8"),
        ({"parallel": 9}, "parallel must be between 1 and 8"),
        ({"parallel": True}, "parallel must be an integer"),
        ({"endpoint_id": "  "}, "endpoint_id is required"),
    ],
)
def test_save_settings_rejects_invalid_values(engine, fields, message):
    _endpoint(engine)

    with pytest.raises(ValueError, match=message):
        save_settings("u", _value(**fields), base_updated_at=None)

    assert read_settings("u") is None


def test_save_settings_accepts_valid_language_codes(engine):
    _endpoint(engine)
    for language in ("en", "yue", "zh-CN", "pt-BR", "es-MX"):
        saved = _save(language=language)
        assert saved.language == language


def test_save_settings_requires_an_enabled_endpoint_owned_by_the_user(engine):
    _endpoint(engine, "disabled", enabled=False)
    _endpoint(engine, "trashed", deleted_at=settings_service._utc_now())
    _endpoint(engine, "other-user", user="other")

    with pytest.raises(EndpointNotFoundError):
        save_settings("u", _value(endpoint_id="missing"), base_updated_at=None)
    with pytest.raises(EndpointNotFoundError):
        save_settings("u", _value(endpoint_id="disabled"), base_updated_at=None)
    with pytest.raises(EndpointNotFoundError):
        save_settings("u", _value(endpoint_id="trashed"), base_updated_at=None)
    with pytest.raises(EndpointNotFoundError):
        save_settings("u", _value(endpoint_id="other-user"), base_updated_at=None)

    assert read_settings("u") is None
    assert read_settings("other") is None
