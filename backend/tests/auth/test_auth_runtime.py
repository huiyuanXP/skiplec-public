"""Runtime composition contract for Railway and staging auth persistence."""

import httpx
import pytest

from app.auth import runtime as auth_runtime
from app.auth.account_store import DataApiAccountStore, SqlAlchemyAccountStore
from app.auth.clerk_identity import ClerkIdentityDeleter
from app.core.config import settings


@pytest.fixture(autouse=True)
def _isolate_auth_runtime_cache():
    auth_runtime.reset_auth_runtime_factories()
    yield
    auth_runtime.reset_auth_runtime_factories()


def test_data_api_selection_fails_closed_before_creating_an_aws_client(monkeypatch) -> None:
    monkeypatch.setenv("PERSISTENCE_BACKEND", "data_api")
    monkeypatch.delenv("DATABASE_CLUSTER_ARN", raising=False)
    monkeypatch.delenv("DATABASE_SECRET_ARN", raising=False)
    monkeypatch.delenv("DATABASE_NAME", raising=False)
    aws_client_calls: list[str] = []
    monkeypatch.setattr(
        auth_runtime.boto3,
        "client",
        lambda service: aws_client_calls.append(service),
    )
    with pytest.raises(auth_runtime.AuthRuntimeConfigurationError):
        auth_runtime.get_account_store()

    assert aws_client_calls == []


def test_data_api_selection_uses_only_the_configured_aurora_database(monkeypatch) -> None:
    client = object()
    monkeypatch.setenv("PERSISTENCE_BACKEND", "data_api")
    monkeypatch.setenv("DATABASE_CLUSTER_ARN", "arn:aws:rds:ap-southeast-1:123:cluster:test")
    monkeypatch.setenv("DATABASE_SECRET_ARN", "arn:aws:secretsmanager:ap-southeast-1:123:secret:db")
    monkeypatch.setenv("DATABASE_NAME", "skiplec")
    monkeypatch.setattr(auth_runtime.boto3, "client", lambda service: client if service == "rds-data" else None)

    store = auth_runtime.get_account_store()

    assert isinstance(store, DataApiAccountStore)
    assert store._database._client is client
    assert store._database._statement_context == {
        "resourceArn": "arn:aws:rds:ap-southeast-1:123:cluster:test",
        "secretArn": "arn:aws:secretsmanager:ap-southeast-1:123:secret:db",
        "database": "skiplec",
    }


def test_railway_default_uses_sqlalchemy_with_the_configured_issuer(monkeypatch) -> None:
    monkeypatch.delenv("PERSISTENCE_BACKEND", raising=False)
    monkeypatch.setattr(settings, "CLERK_ISSUER", "https://clerk.railway.test")

    store = auth_runtime.get_account_store()

    assert isinstance(store, SqlAlchemyAccountStore)
    assert store._configured_issuer == "https://clerk.railway.test"


def test_clerk_identity_deleter_reuses_configured_secret_and_httpx(monkeypatch) -> None:
    monkeypatch.setattr(settings, "CLERK_SECRET_KEY", "")
    with pytest.raises(auth_runtime.AuthRuntimeConfigurationError):
        auth_runtime._build_clerk_identity_deleter()

    monkeypatch.setattr(settings, "CLERK_SECRET_KEY", "sk_test_backend_secret")
    deleter = auth_runtime._build_clerk_identity_deleter()

    assert isinstance(deleter, ClerkIdentityDeleter)
    assert deleter._clerk_secret_key == "sk_test_backend_secret"
    assert deleter._client is httpx
