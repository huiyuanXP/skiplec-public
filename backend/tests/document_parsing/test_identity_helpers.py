from types import SimpleNamespace
from unittest.mock import MagicMock

from app.auth import runtime as auth_runtime
from app.core.config import settings
from app.document_parsing import helpers


def _forbid_sqlalchemy_session(*_args, **_kwargs):
    raise AssertionError("Data API parsing identity lookup must not open a SQLAlchemy session")


def test_data_api_get_username_by_clerk_id_uses_account_store_without_sqlmodel(
    monkeypatch,
) -> None:
    store = MagicMock()
    store.get.return_value = SimpleNamespace(storage_owner_key="acct_storage_owner")
    monkeypatch.setattr(settings, "PERSISTENCE_BACKEND", "data_api")
    monkeypatch.setattr(settings, "CLERK_ISSUER", "https://clerk.staging.test")
    monkeypatch.setattr(auth_runtime, "get_account_store", lambda: store)
    monkeypatch.setattr(helpers, "Session", _forbid_sqlalchemy_session)

    username = helpers.get_username_by_clerk_id("user_clerk_subject")

    assert username == "acct_storage_owner"
    store.get.assert_called_once_with(
        "https://clerk.staging.test",
        "user_clerk_subject",
    )


def test_data_api_get_user_id_by_username_uses_account_store_without_sqlmodel(
    monkeypatch,
) -> None:
    store = MagicMock()
    store.get_by_storage_owner_key.return_value = SimpleNamespace(subject="user_clerk_subject")
    monkeypatch.setattr(settings, "PERSISTENCE_BACKEND", "data_api")
    monkeypatch.setattr(settings, "CLERK_ISSUER", "https://clerk.staging.test")
    monkeypatch.setattr(auth_runtime, "get_account_store", lambda: store)
    monkeypatch.setattr(helpers, "Session", _forbid_sqlalchemy_session)

    clerk_user_id = helpers.get_user_id_by_username("acct_storage_owner")

    assert clerk_user_id == "user_clerk_subject"
    store.get_by_storage_owner_key.assert_called_once_with(
        "https://clerk.staging.test",
        "acct_storage_owner",
    )
