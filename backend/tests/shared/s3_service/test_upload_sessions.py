"""Contract tests for one-time upload session adapters."""

import importlib
from unittest.mock import MagicMock, patch

import pytest
from botocore.exceptions import ClientError

from app.shared.s3_service.upload_sessions import (
    DynamoDBUploadSessionStore,
    RedisUploadSessionStore,
)

S3_KEY = "users/alice/tasks/course-1/lecture.mp4"
NAMESPACE = "users/alice/tasks/course-1"


def test_explicit_table_selects_dynamodb_without_fallback(monkeypatch):
    module = importlib.import_module("app.shared.s3_service.upload_sessions")
    monkeypatch.setenv("UPLOAD_SESSION_TABLE", "fixture-upload-sessions")
    monkeypatch.setenv("AWS_REGION", "ap-southeast-1")

    try:
        with patch("boto3.client") as boto3_client:
            module = importlib.reload(module)

        assert type(module.upload_sessions).__name__ == "DynamoDBUploadSessionStore"
        boto3_client.assert_called_once_with("dynamodb", region_name="ap-southeast-1")
    finally:
        monkeypatch.delenv("UPLOAD_SESSION_TABLE")
        importlib.reload(module)


def test_missing_table_keeps_railway_redis_adapter(monkeypatch):
    module = importlib.import_module("app.shared.s3_service.upload_sessions")
    monkeypatch.delenv("UPLOAD_SESSION_TABLE", raising=False)

    module = importlib.reload(module)

    assert type(module.upload_sessions).__name__ == "RedisUploadSessionStore"


def test_dynamodb_create_writes_scoped_session_with_cleanup_ttl():
    client = MagicMock()
    store = DynamoDBUploadSessionStore("upload-sessions", client)

    with patch("time.time", return_value=1_000):
        store.create(
            s3_key=S3_KEY,
            owner="alice",
            namespace=NAMESPACE,
            file_size=42,
            ttl_seconds=300,
        )

    client.put_item.assert_called_once_with(
        TableName="upload-sessions",
        Item={
            "sessionId": {"S": S3_KEY},
            "owner": {"S": "alice"},
            "namespace": {"S": NAMESPACE},
            "fileSize": {"N": "42"},
            "expiresAt": {"N": "1300"},
        },
    )


def test_dynamodb_consume_atomically_checks_scope_and_expiry_then_deletes():
    client = MagicMock()
    client.delete_item.return_value = {"Attributes": {"fileSize": {"N": "42"}}}
    store = DynamoDBUploadSessionStore("upload-sessions", client)

    with patch("time.time", return_value=1_000):
        result = store.consume(s3_key=S3_KEY, owner="alice", namespace=NAMESPACE)

    assert result == 42
    client.delete_item.assert_called_once_with(
        TableName="upload-sessions",
        Key={"sessionId": {"S": S3_KEY}},
        ConditionExpression=(
            "attribute_exists(#session_id) AND #owner = :owner "
            "AND #namespace = :namespace AND #expires_at > :now"
        ),
        ExpressionAttributeNames={
            "#session_id": "sessionId",
            "#owner": "owner",
            "#namespace": "namespace",
            "#expires_at": "expiresAt",
        },
        ExpressionAttributeValues={
            ":owner": {"S": "alice"},
            ":namespace": {"S": NAMESPACE},
            ":now": {"N": "1000"},
        },
        ReturnValues="ALL_OLD",
    )


def test_dynamodb_conditional_failure_rejects_replay_wrong_scope_or_expiry():
    client = MagicMock()
    client.delete_item.side_effect = ClientError(
        {"Error": {"Code": "ConditionalCheckFailedException", "Message": "condition failed"}},
        "DeleteItem",
    )
    store = DynamoDBUploadSessionStore("upload-sessions", client)

    assert store.consume(s3_key=S3_KEY, owner="alice", namespace=NAMESPACE) is None


def test_dynamodb_failure_does_not_fallback_to_memory_or_redis():
    client = MagicMock()
    failure = ClientError(
        {"Error": {"Code": "ProvisionedThroughputExceededException", "Message": "throttled"}},
        "PutItem",
    )
    client.put_item.side_effect = failure
    store = DynamoDBUploadSessionStore("upload-sessions", client)

    with pytest.raises(ClientError) as caught:
        store.create(
            s3_key=S3_KEY,
            owner="alice",
            namespace=NAMESPACE,
            file_size=42,
            ttl_seconds=300,
        )

    assert caught.value is failure


def test_redis_adapter_preserves_existing_key_and_atomic_pop_behavior():
    legacy_store = MagicMock()
    legacy_store.pop.return_value = 42
    store = RedisUploadSessionStore(legacy_store)

    store.create(
        s3_key=S3_KEY,
        owner="alice",
        namespace=NAMESPACE,
        file_size=42,
        ttl_seconds=300,
    )
    result = store.consume(s3_key=S3_KEY, owner="alice", namespace=NAMESPACE)

    assert result == 42
    legacy_store.set.assert_called_once_with(S3_KEY, 42, 300)
    legacy_store.cleanup_expired.assert_called_once_with()
    legacy_store.pop.assert_called_once_with(S3_KEY)


@pytest.mark.parametrize(
    ("owner", "namespace"),
    [
        ("mallory", "users/mallory/tasks/course-1"),
        ("alice", "users/alice/tasks/other-course"),
    ],
)
def test_redis_wrong_owner_or_namespace_cannot_consume(owner, namespace):
    legacy_store = MagicMock()
    store = RedisUploadSessionStore(legacy_store)

    assert store.consume(s3_key=S3_KEY, owner=owner, namespace=namespace) is None
    legacy_store.pop.assert_not_called()
