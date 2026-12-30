"""The public warmup boundary can only issue one fixed, bounded database probe."""

from unittest.mock import MagicMock

import pytest
from botocore.exceptions import ClientError, ReadTimeoutError
from fastapi.testclient import TestClient

from app.auth import runtime
from app.main import app


@pytest.fixture
def warm_client(monkeypatch):
    monkeypatch.setenv("PERSISTENCE_BACKEND", "data_api")
    monkeypatch.setenv("DATABASE_CLUSTER_ARN", "cluster-test")
    monkeypatch.setenv("DATABASE_SECRET_ARN", "secret-test")
    monkeypatch.setenv("DATABASE_NAME", "skiplec")
    client = MagicMock()
    factory = MagicMock(return_value=client)
    monkeypatch.setattr(runtime.boto3, "client", factory)
    return client, factory


def test_anonymous_warmup_uses_only_a_fixed_query(warm_client):
    client, factory = warm_client
    response = TestClient(app).post("/api/auth/warmup", json={"sql": "DROP TABLE users"})

    assert response.status_code == 200
    assert response.json() == {"status": "ready"}
    client.execute_statement.assert_called_once_with(
        resourceArn="cluster-test", secretArn="secret-test", database="skiplec", sql="SELECT 1"
    )
    config = factory.call_args.kwargs["config"]
    assert config.connect_timeout == 2
    assert config.read_timeout == 3
    assert config.retries == {"total_max_attempts": 1}
    client.begin_transaction.assert_not_called()


@pytest.mark.parametrize("code", ["DatabaseResumingException", "DatabaseUnavailableException"])
def test_paused_database_is_accepted_without_server_side_retries(warm_client, code):
    client, _ = warm_client
    client.execute_statement.side_effect = ClientError(
        {"Error": {"Code": code, "Message": "sensitive-provider-message"}}, "ExecuteStatement"
    )
    response = TestClient(app).post("/api/auth/warmup")

    assert response.status_code == 202
    assert response.json() == {"status": "warming"}
    assert client.execute_statement.call_count == 1


def test_slow_probe_does_not_hold_the_browser_until_database_resume(warm_client):
    client, _ = warm_client
    client.execute_statement.side_effect = ReadTimeoutError(endpoint_url="https://rds.test")
    response = TestClient(app).post("/api/auth/warmup")
    assert response.status_code == 202
    assert response.json() == {"status": "warming"}
    assert client.execute_statement.call_count == 1


def test_non_transient_warmup_error_is_sanitized(warm_client):
    client, _ = warm_client
    client.execute_statement.side_effect = ClientError(
        {"Error": {"Code": "AccessDeniedException", "Message": "sensitive-provider-message"}},
        "ExecuteStatement",
    )
    response = TestClient(app).post("/api/auth/warmup")
    assert response.status_code == 503
    assert response.json() == {"detail": "Account database temporarily unavailable"}
    assert "sensitive-provider-message" not in response.text


def test_non_aurora_runtime_does_not_create_a_cloud_client(monkeypatch):
    monkeypatch.setenv("PERSISTENCE_BACKEND", "sqlalchemy")
    factory = MagicMock()
    monkeypatch.setattr(runtime.boto3, "client", factory)
    response = TestClient(app).post("/api/auth/warmup")
    assert response.status_code == 200
    assert response.json() == {"status": "ready"}
    factory.assert_not_called()
