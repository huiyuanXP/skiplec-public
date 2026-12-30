import importlib
import json

import boto3
import pytest

from app.core import runtime_config
from app.core.config import Settings

SECRET_ARN = "arn:aws:secretsmanager:region:account:secret:private-runtime-config"
STRONG_ADMIN_API_KEY = "T7vQ2pL9xR4mN8kD5sW1zC6bH3jF0aY7uE9iG2oP"


def _valid_secret() -> dict[str, str]:
    return {
        "ADMIN_API_KEY": STRONG_ADMIN_API_KEY,
        "SECRET_KEY": "private-secret-key",
        "CLERK_ISSUER": "https://private.clerk.test",
        "CLERK_JWKS_URL": "https://private.clerk.test/.well-known/jwks.json",
        "CLERK_SECRET_KEY": "sk_test_private_backend_secret",
    }


def test_data_api_runtime_fails_closed_without_runtime_secret(monkeypatch):
    monkeypatch.setenv("DATABASE_CLUSTER_ARN", "arn:aws:rds:ap-southeast-1:123:cluster:test")
    monkeypatch.delenv("RUNTIME_CONFIG_SECRET_ARN", raising=False)

    with pytest.raises(ValueError, match="Runtime configuration secret is required"):
        Settings()


def test_runtime_secret_is_cached_below_init_and_environment_sources(monkeypatch):
    class SecretsManagerClient:
        def __init__(self) -> None:
            self.calls = 0

        def get_secret_value(self, *, SecretId: str):
            self.calls += 1
            return {
                "SecretString": json.dumps(
                    {
                        "ADMIN_API_KEY": STRONG_ADMIN_API_KEY,
                        "SECRET_KEY": "secret-value",
                        "CLERK_ISSUER": "https://secret.clerk.test",
                        "CLERK_JWKS_URL": "https://secret.clerk.test/.well-known/jwks.json",
                        "CLERK_SECRET_KEY": "sk_test_secret",
                    }
                )
            }

    client = SecretsManagerClient()
    factory_calls: list[str] = []

    def client_factory(service_name: str):
        factory_calls.append(service_name)
        return client

    monkeypatch.setattr(boto3, "client", client_factory)
    importlib.reload(runtime_config)
    monkeypatch.setenv("RUNTIME_CONFIG_SECRET_ARN", "arn:aws:secretsmanager:region:account:secret:test")
    monkeypatch.setenv("CLERK_ISSUER", "https://environment.clerk.test")
    monkeypatch.delenv("ADMIN_API_KEY", raising=False)
    monkeypatch.delenv("CLERK_JWKS_URL", raising=False)
    monkeypatch.delenv("CLERK_SECRET_KEY", raising=False)

    first = Settings(SECRET_KEY="explicit-test-value")
    second = Settings(SECRET_KEY="explicit-test-value")

    assert client.calls == 1
    assert factory_calls == ["secretsmanager"]
    assert first.SECRET_KEY == second.SECRET_KEY == "explicit-test-value"
    assert first.CLERK_ISSUER == "https://environment.clerk.test"
    assert first.CLERK_JWKS_URL == "https://secret.clerk.test/.well-known/jwks.json"
    assert first.CLERK_SECRET_KEY == "sk_test_secret"
    assert first.ADMIN_API_KEY == STRONG_ADMIN_API_KEY


def test_staging_runtime_fails_closed_without_runtime_secret(monkeypatch):
    monkeypatch.setenv("ENV", "staging")
    monkeypatch.delenv("DATABASE_CLUSTER_ARN", raising=False)
    monkeypatch.delenv("DATABASE_SECRET_ARN", raising=False)
    monkeypatch.delenv("RUNTIME_CONFIG_SECRET_ARN", raising=False)

    with pytest.raises(ValueError, match="Runtime configuration secret is required"):
        Settings()


def test_runtime_secret_requires_admin_api_key():
    secret = _valid_secret()
    del secret["ADMIN_API_KEY"]
    secret_without_admin_key = json.dumps(secret)

    class Client:
        @staticmethod
        def get_secret_value(*, SecretId: str):
            assert SecretId == SECRET_ARN
            return {"SecretString": secret_without_admin_key}

    with pytest.raises(
        runtime_config.RuntimeConfigError,
        match="^Runtime configuration is invalid$",
    ):
        runtime_config.load_runtime_config(SECRET_ARN, client=Client())


@pytest.mark.parametrize(
    "weak_admin_key",
    [
        "short-admin-key",
        "placeholder-xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx",
        "A" * 64,
    ],
)
def test_runtime_secret_rejects_weak_admin_key_without_disclosure(weak_admin_key, caplog):
    payload = _valid_secret()
    payload["ADMIN_API_KEY"] = weak_admin_key

    class Client:
        @staticmethod
        def get_secret_value(*, SecretId: str):
            assert SecretId == SECRET_ARN
            return {"SecretString": json.dumps(payload)}

    with pytest.raises(
        runtime_config.RuntimeConfigError,
        match="^Runtime configuration is invalid$",
    ) as caught:
        runtime_config.load_runtime_config(SECRET_ARN, client=Client())

    assert weak_admin_key not in f"{caught.value} {caplog.text}"


@pytest.mark.parametrize(
    "secret_string",
    [
        "private non-json content",
        json.dumps(["SECRET_KEY", "CLERK_ISSUER", "CLERK_JWKS_URL", "CLERK_SECRET_KEY"]),
        *[
            json.dumps({name: value for name, value in _valid_secret().items() if name != missing})
            for missing in _valid_secret()
        ],
    ],
)
def test_invalid_runtime_secret_fails_without_disclosure(secret_string: str, caplog):
    class Client:
        @staticmethod
        def get_secret_value(*, SecretId: str):
            assert SecretId == SECRET_ARN
            return {"SecretString": secret_string}

    with pytest.raises(runtime_config.RuntimeConfigError) as caught:
        runtime_config.load_runtime_config(SECRET_ARN, client=Client())

    disclosed = f"{caught.value} {caplog.text}"
    assert SECRET_ARN not in disclosed
    assert secret_string not in disclosed
    assert "private-secret-key" not in disclosed
    assert "sk_test_private_backend_secret" not in disclosed


def test_runtime_secret_client_failure_is_sanitized(caplog):
    private_detail = f"failed for {SECRET_ARN} with sk_test_private_backend_secret"

    class Client:
        @staticmethod
        def get_secret_value(*, SecretId: str):
            raise RuntimeError(private_detail)

    with pytest.raises(
        runtime_config.RuntimeConfigError,
        match="^Runtime configuration could not be loaded$",
    ) as caught:
        runtime_config.load_runtime_config(SECRET_ARN, client=Client())

    disclosed = f"{caught.value} {caplog.text}"
    assert private_detail not in disclosed
    assert SECRET_ARN not in disclosed


def test_local_and_railway_settings_do_not_call_secrets_manager(monkeypatch):
    def forbidden_client(_service_name: str):
        raise AssertionError("Secrets Manager must not be used without an AWS runtime marker")

    monkeypatch.setattr(boto3, "client", forbidden_client)
    importlib.reload(runtime_config)
    monkeypatch.setenv("ENV", "development")
    monkeypatch.setenv("APP_MODE", "clerk")
    monkeypatch.delenv("DATABASE_CLUSTER_ARN", raising=False)
    monkeypatch.delenv("DATABASE_SECRET_ARN", raising=False)
    monkeypatch.delenv("RUNTIME_CONFIG_SECRET_ARN", raising=False)
    monkeypatch.delenv("ADMIN_API_KEY", raising=False)

    settings = Settings(SECRET_KEY="railway-explicit-secret")
    explicit_settings = Settings(
        SECRET_KEY="railway-explicit-secret",
        ADMIN_API_KEY=STRONG_ADMIN_API_KEY,
    )

    assert settings.SECRET_KEY == "railway-explicit-secret"
    assert settings.ADMIN_API_KEY is None
    assert explicit_settings.ADMIN_API_KEY == STRONG_ADMIN_API_KEY
