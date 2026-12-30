"""Profile storage: profiles, provider settings and purpose defaults on the test database."""

from __future__ import annotations

import pytest
from sqlalchemy import text
from sqlalchemy.exc import IntegrityError
from sqlmodel import Session, select

from app.core.db import engine
from app.core.db_models import AgentProfileRow, AgentProviderSettingsRow, PurposeDefaultRow
from app.llm.profile_store import (
    Profile,
    ProviderSettings,
    delete_profile,
    get_profile,
    insert_profile,
    list_profiles,
    list_provider_settings,
    list_purpose_defaults,
    save_provider_settings,
    save_purpose_default,
    seed_purpose_default,
    update_profile,
)
from tests.conftest import UNIFIED_TEST_USER_CLERK_ID, create_user

USER = UNIFIED_TEST_USER_CLERK_ID
OTHER_USER = "clerk_profile_store_other"
OTHER_USERNAME = "profile_store_other"


def _clear_rows(clerk_user_id: str) -> None:
    with Session(engine) as session:
        for model in (PurposeDefaultRow, AgentProviderSettingsRow, AgentProfileRow):
            for row in session.exec(select(model).where(model.clerk_user_id == clerk_user_id)):
                session.delete(row)
        session.commit()


@pytest.fixture(autouse=True)
def clean_profile_tables():
    _clear_rows(USER)
    yield
    _clear_rows(USER)
    _clear_rows(OTHER_USER)
    with engine.begin() as connection:
        connection.execute(
            text("DELETE FROM auth_users WHERE clerk_user_id = :id"), {"id": OTHER_USER}
        )


def _profile(profile_id: str = "p1", name: str = "Daily", **overrides) -> Profile:
    values = {
        "profile_id": profile_id,
        "name": name,
        "provider_id": "claude",
        "endpoint_id": "",
        "model": "sonnet",
        "mode": "plan",
        "thinking": "high",
        "system_prompt": "Be concise",
    }
    values.update(overrides)
    return Profile(**values)


def test_profiles_round_trip_update_and_delete():
    insert_profile(USER, _profile("p_b", "Zeta"))
    insert_profile(USER, _profile("p_a2", "Alpha"))
    insert_profile(USER, _profile("p_a1", "Alpha", provider_id="pi", endpoint_id="ep1", model="gpt"))

    assert [profile.profile_id for profile in list_profiles(USER)] == ["p_a1", "p_a2", "p_b"]
    assert get_profile(USER, "p_a1") == _profile(
        "p_a1", "Alpha", provider_id="pi", endpoint_id="ep1", model="gpt"
    )

    updated = _profile("p_b", "Renamed", provider_id="codex", model="o3", mode="ask", thinking="", system_prompt="")
    assert update_profile(USER, updated) is True
    assert get_profile(USER, "p_b") == updated
    assert update_profile(USER, _profile("missing")) is False

    assert delete_profile(USER, "p_b") is True
    assert get_profile(USER, "p_b") is None
    assert delete_profile(USER, "p_b") is False


def test_profiles_are_isolated_between_users():
    create_user(OTHER_USERNAME)
    insert_profile(USER, _profile("p1"))
    insert_profile(OTHER_USER, _profile("p1", "Other"))

    assert [profile.name for profile in list_profiles(USER)] == ["Daily"]
    assert [profile.name for profile in list_profiles(OTHER_USER)] == ["Other"]
    insert_profile(OTHER_USER, _profile("other_only", "Hidden"))

    assert get_profile(USER, "other_only") is None
    assert update_profile(USER, _profile("other_only", "Hijacked")) is False
    assert delete_profile(USER, "other_only") is False
    assert get_profile(OTHER_USER, "other_only") is not None


def test_deleting_a_referenced_profile_clears_defaults_and_keeps_rows():
    insert_profile(USER, _profile("p1"))
    insert_profile(USER, _profile("p2"))
    save_purpose_default(USER, "chat", "p1")
    save_purpose_default(USER, "translation", "p2")
    save_purpose_default(USER, "vibe_study", None)

    assert delete_profile(USER, "p1") is True
    assert list_purpose_defaults(USER) == {
        "chat": None,
        "translation": "p2",
        "vibe_study": None,
    }

    assert delete_profile(USER, "p2") is True
    assert list_purpose_defaults(USER) == {
        "chat": None,
        "translation": None,
        "vibe_study": None,
    }


def test_seed_purpose_default_does_not_overwrite_existing_rows():
    insert_profile(USER, _profile("p1"))
    insert_profile(USER, _profile("p2"))
    save_purpose_default(USER, "chat", "p1")

    seed_purpose_default(USER, "chat", "p2")
    seed_purpose_default(USER, "translation", "p2")
    seed_purpose_default(USER, "translation", "p1")
    seed_purpose_default(USER, "vibe_study", None)

    assert list_purpose_defaults(USER) == {
        "chat": "p1",
        "translation": "p2",
        "vibe_study": None,
    }


def test_save_purpose_default_upserts_repeatedly():
    insert_profile(USER, _profile("p1"))
    insert_profile(USER, _profile("p2"))

    save_purpose_default(USER, "chat", "p1")
    save_purpose_default(USER, "chat", "p2")
    assert list_purpose_defaults(USER) == {"chat": "p2"}

    save_purpose_default(USER, "chat", None)
    assert list_purpose_defaults(USER) == {"chat": None}
    assert len(list_purpose_defaults(USER)) == 1


def test_save_purpose_default_cannot_reference_another_users_profile():
    create_user(OTHER_USERNAME)
    insert_profile(USER, _profile("p1"))

    with pytest.raises(IntegrityError):
        save_purpose_default(OTHER_USER, "chat", "p1")

    assert list_purpose_defaults(OTHER_USER) == {}


def test_provider_settings_round_trip_and_upsert():
    assert list_provider_settings(USER) == {}

    configured = ProviderSettings(
        enabled=False,
        hidden_models=("m1", "m2"),
        additional_models=("m3",),
    )
    save_provider_settings(USER, "claude", configured)
    assert list_provider_settings(USER) == {"claude": configured}

    save_provider_settings(USER, "claude", ProviderSettings())
    save_provider_settings(USER, "codex", ProviderSettings(additional_models=("o3",)))
    assert list_provider_settings(USER) == {
        "claude": ProviderSettings(),
        "codex": ProviderSettings(additional_models=("o3",)),
    }


def test_provider_settings_and_purpose_defaults_are_isolated_between_users():
    create_user(OTHER_USERNAME)
    insert_profile(OTHER_USER, _profile("other_p1"))
    save_provider_settings(OTHER_USER, "claude", ProviderSettings(enabled=False))
    save_purpose_default(OTHER_USER, "chat", "other_p1")

    assert list_provider_settings(USER) == {}
    assert list_purpose_defaults(USER) == {}

    save_provider_settings(USER, "claude", ProviderSettings())
    save_purpose_default(USER, "chat", None)

    assert list_provider_settings(OTHER_USER) == {
        "claude": ProviderSettings(enabled=False)
    }
    assert list_purpose_defaults(OTHER_USER) == {"chat": "other_p1"}
