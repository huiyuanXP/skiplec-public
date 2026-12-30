"""One-time upload session persistence seam."""

import os
import time
from typing import Any, Protocol

import boto3
from botocore.exceptions import ClientError

from app.shared.s3_service.presign import PresignSessionStore


class UploadSessionStore(Protocol):
    """Store an upload grant and atomically consume it once."""

    def create(
        self,
        *,
        s3_key: str,
        owner: str,
        namespace: str,
        file_size: int,
        ttl_seconds: int,
    ) -> None: ...

    def consume(self, *, s3_key: str, owner: str, namespace: str) -> int | None: ...


def _matches_scope(s3_key: str, owner: str, namespace: str) -> bool:
    return namespace.startswith(f"users/{owner}/tasks/") and s3_key.startswith(f"{namespace}/")


class RedisUploadSessionStore:
    """Railway adapter over the existing Redis GETDEL store."""

    def __init__(self, store: PresignSessionStore | None = None) -> None:
        self._store = store or PresignSessionStore()

    def create(
        self,
        *,
        s3_key: str,
        owner: str,
        namespace: str,
        file_size: int,
        ttl_seconds: int,
    ) -> None:
        if not _matches_scope(s3_key, owner, namespace):
            raise ValueError("Upload session key is outside its owner namespace")
        self._store.set(s3_key, file_size, ttl_seconds)
        self._store.cleanup_expired()

    def consume(self, *, s3_key: str, owner: str, namespace: str) -> int | None:
        if not _matches_scope(s3_key, owner, namespace):
            return None
        return self._store.pop(s3_key)


class DynamoDBUploadSessionStore:
    """AWS adapter selected only by an explicit table configuration."""

    def __init__(self, table_name: str, client: Any) -> None:
        self._table_name = table_name
        self._client = client

    def create(
        self,
        *,
        s3_key: str,
        owner: str,
        namespace: str,
        file_size: int,
        ttl_seconds: int,
    ) -> None:
        if not _matches_scope(s3_key, owner, namespace):
            raise ValueError("Upload session key is outside its owner namespace")
        if ttl_seconds <= 0:
            raise ValueError("Upload session TTL must be positive")
        self._client.put_item(
            TableName=self._table_name,
            Item={
                "sessionId": {"S": s3_key},
                "owner": {"S": owner},
                "namespace": {"S": namespace},
                "fileSize": {"N": str(file_size)},
                "expiresAt": {"N": str(int(time.time()) + ttl_seconds)},
            },
        )

    def consume(self, *, s3_key: str, owner: str, namespace: str) -> int | None:
        if not _matches_scope(s3_key, owner, namespace):
            return None
        try:
            response = self._client.delete_item(
                TableName=self._table_name,
                Key={"sessionId": {"S": s3_key}},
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
                    ":owner": {"S": owner},
                    ":namespace": {"S": namespace},
                    ":now": {"N": str(int(time.time()))},
                },
                ReturnValues="ALL_OLD",
            )
        except ClientError as error:
            if error.response.get("Error", {}).get("Code") == "ConditionalCheckFailedException":
                return None
            raise
        attributes = response.get("Attributes")
        if not attributes:
            return None
        return int(attributes["fileSize"]["N"])


def _configured_store() -> UploadSessionStore:
    table_name = os.getenv("UPLOAD_SESSION_TABLE")
    if not table_name:
        return RedisUploadSessionStore()
    region = os.getenv("AWS_REGION") or os.getenv("AWS_DEFAULT_REGION")
    client_kwargs = {"region_name": region} if region else {}
    return DynamoDBUploadSessionStore(table_name, boto3.client("dynamodb", **client_kwargs))


# Missing UPLOAD_SESSION_TABLE intentionally preserves Railway Redis behavior.
upload_sessions = _configured_store()
