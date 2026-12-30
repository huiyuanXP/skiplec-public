"""Cached auth runtime composition seam."""

import os
from decimal import Decimal
from functools import cache

import boto3  # type: ignore[import-untyped]
import httpx
from botocore.config import Config
from botocore.exceptions import ClientError, ConnectTimeoutError, ReadTimeoutError
from jwt import PyJWKClient
from sqlmodel import Session

from app.auth.account_store import AccountStore, DataApiAccountStore, SqlAlchemyAccountStore
from app.auth.clerk_identity import AuthoritativeClerkVerifier, ClerkIdentityDeleter
from app.core.config import settings
from app.core.db import engine
from app.persistence.data_api import DataApiDatabase, DataApiError


class AuthRuntimeConfigurationError(RuntimeError):
    """The selected auth runtime is missing required configuration."""


def _required_environment(name: str) -> str:
    value = os.getenv(name, "").strip()
    if not value:
        raise AuthRuntimeConfigurationError(f"{name} is required")
    return value


def warm_account_database() -> bool:
    """Issue one fixed probe to start Aurora resume without waiting for readiness."""
    if os.getenv("PERSISTENCE_BACKEND", "sqlalchemy").strip().lower() != "data_api":
        return True
    context = {
        "resourceArn": _required_environment("DATABASE_CLUSTER_ARN"),
        "secretArn": _required_environment("DATABASE_SECRET_ARN"),
        "database": _required_environment("DATABASE_NAME"),
    }
    client = boto3.client(
        "rds-data",
        config=Config(connect_timeout=2, read_timeout=3, retries={"total_max_attempts": 1}),
    )
    try:
        client.execute_statement(**context, sql="SELECT 1")
    except (ConnectTimeoutError, ReadTimeoutError):
        return False
    except ClientError as error:
        if error.response.get("Error", {}).get("Code") in {
            "DatabaseResumingException", "DatabaseUnavailableException",
        }:
            return False
        raise DataApiError("Account database warmup failed") from None
    return True


def _build_account_store() -> AccountStore:
    backend = os.getenv("PERSISTENCE_BACKEND", "sqlalchemy").strip().lower()
    if backend == "sqlalchemy":
        if not settings.CLERK_ISSUER.strip():
            raise AuthRuntimeConfigurationError("CLERK_ISSUER is required")
        return SqlAlchemyAccountStore(
            lambda: Session(engine),
            configured_issuer=settings.CLERK_ISSUER,
            initial_token_balance=Decimal(settings.INITIAL_TOKEN_BALANCE),
        )
    if backend == "data_api":
        resource_arn = _required_environment("DATABASE_CLUSTER_ARN")
        secret_arn = _required_environment("DATABASE_SECRET_ARN")
        database_name = _required_environment("DATABASE_NAME")
        database = DataApiDatabase(
            boto3.client("rds-data"),
            resource_arn=resource_arn,
            secret_arn=secret_arn,
            database=database_name,
        )
        return DataApiAccountStore(
            database,
            initial_token_balance=Decimal(settings.INITIAL_TOKEN_BALANCE),
        )
    raise AuthRuntimeConfigurationError("PERSISTENCE_BACKEND is invalid")


def _build_clerk_verifier() -> AuthoritativeClerkVerifier:
    if not all(
        value.strip()
        for value in (
            settings.CLERK_ISSUER,
            settings.CLERK_JWKS_URL,
            settings.CLERK_SECRET_KEY,
        )
    ):
        raise AuthRuntimeConfigurationError("Clerk verification is not configured")
    return AuthoritativeClerkVerifier(
        issuer=settings.CLERK_ISSUER,
        clerk_secret_key=settings.CLERK_SECRET_KEY,
        jwks_client=PyJWKClient(settings.CLERK_JWKS_URL, cache_keys=True, timeout=5),
        client=httpx,
    )


def _build_clerk_identity_deleter() -> ClerkIdentityDeleter:
    if not settings.CLERK_SECRET_KEY.strip():
        raise AuthRuntimeConfigurationError("Clerk identity deletion is not configured")
    return ClerkIdentityDeleter(
        clerk_secret_key=settings.CLERK_SECRET_KEY,
        client=httpx,
    )


@cache
def get_account_store() -> AccountStore:
    return _build_account_store()


@cache
def get_clerk_verifier() -> AuthoritativeClerkVerifier:
    return _build_clerk_verifier()


@cache
def get_clerk_identity_deleter() -> ClerkIdentityDeleter:
    return _build_clerk_identity_deleter()


def reset_auth_runtime_factories() -> None:
    """Drop warm-process objects; persisted account state must survive."""
    get_account_store.cache_clear()
    get_clerk_verifier.cache_clear()
    get_clerk_identity_deleter.cache_clear()
