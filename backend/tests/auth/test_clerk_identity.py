from datetime import datetime, timedelta, timezone
from functools import cache
from types import SimpleNamespace

import jwt as pyjwt
import pytest
from cryptography.hazmat.primitives.asymmetric import rsa

from app.auth.clerk_identity import (
    AuthoritativeClerkVerifier,
    ClerkIdentityDeleter,
    ClerkIdentityDeletionError,
    ClerkIdentityVerificationError,
)

ISSUER = "https://clerk.test"
SUBJECT = "user_ada"
SECRET = "sk_test_backend_secret"


@cache
def _private_key() -> rsa.RSAPrivateKey:
    return rsa.generate_private_key(public_exponent=65537, key_size=2048)


def _token(**extra_claims: object) -> tuple[str, object]:
    private_key = _private_key()
    now = datetime.now(timezone.utc)
    claims = {
        "iss": ISSUER,
        "sub": SUBJECT,
        "iat": now,
        "exp": now + timedelta(minutes=5),
        **extra_claims,
    }
    return pyjwt.encode(claims, private_key, algorithm="RS256"), private_key.public_key()


def _verified_user() -> dict[str, object]:
    return {
        "id": SUBJECT,
        "primary_email_address_id": "email_primary",
        "email_addresses": [
            {
                "id": "email_primary",
                "email_address": "Verified.Primary@Example.test",
                "verification": {"status": "verified"},
            }
        ],
    }


def test_verifier_uses_signed_subject_and_authoritative_verified_primary_email():
    token, public_key = _token(email="untrusted-token@example.test")

    class JwksClient:
        def get_signing_key_from_jwt(self, encoded_token: str):
            assert encoded_token == token
            return SimpleNamespace(key=public_key)

    class Response:
        status_code = 200

        @staticmethod
        def json():
            return _verified_user()

    class Client:
        def get(self, url: str, *, headers: dict[str, str], timeout: float):
            assert url == f"https://api.clerk.com/v1/users/{SUBJECT}"
            assert headers == {"Authorization": f"Bearer {SECRET}"}
            assert timeout == 5.0
            return Response()

    identity = AuthoritativeClerkVerifier(
        issuer=ISSUER,
        clerk_secret_key=SECRET,
        jwks_client=JwksClient(),
        client=Client(),
        sleep=lambda _: None,
    ).verify(token)

    assert identity.issuer == ISSUER
    assert identity.subject == SUBJECT
    assert identity.verified_primary_email == "verified.primary@example.test"


def test_verifier_retries_only_transient_clerk_responses():
    token, public_key = _token()

    class JwksClient:
        @staticmethod
        def get_signing_key_from_jwt(_token: str):
            return SimpleNamespace(key=public_key)

    class Response:
        def __init__(self, status_code: int) -> None:
            self.status_code = status_code

        @staticmethod
        def json():
            return _verified_user()

    class Client:
        def __init__(self) -> None:
            self.responses = [Response(503), Response(503), Response(200)]
            self.calls = 0

        def get(self, *_args, **_kwargs):
            self.calls += 1
            return self.responses.pop(0)

    client = Client()
    sleeps: list[float] = []

    identity = AuthoritativeClerkVerifier(
        issuer=ISSUER,
        clerk_secret_key=SECRET,
        jwks_client=JwksClient(),
        client=client,
        sleep=sleeps.append,
    ).verify(token)

    assert identity.subject == SUBJECT
    assert client.calls == 3
    assert sleeps == [0.1, 0.2]


def test_verifier_rejects_wrong_issuer_without_leaking_or_calling_clerk(caplog):
    wrong_issuer = "https://attacker-issuer.example.test"
    token, public_key = _token(iss=wrong_issuer)

    class JwksClient:
        @staticmethod
        def get_signing_key_from_jwt(_token: str):
            return SimpleNamespace(key=public_key)

    class Client:
        calls = 0

        def get(self, *_args, **_kwargs):
            self.calls += 1
            raise AssertionError("Clerk API must not be called for an invalid JWT")

    client = Client()
    verifier = AuthoritativeClerkVerifier(
        issuer=ISSUER,
        clerk_secret_key=SECRET,
        jwks_client=JwksClient(),
        client=client,
        sleep=lambda _: None,
    )

    with pytest.raises(
        ClerkIdentityVerificationError,
        match="^Authoritative identity verification failed$",
    ) as caught:
        verifier.verify(token)

    disclosed = f"{caught.value} {caplog.text}"
    assert client.calls == 0
    assert token not in disclosed
    assert SUBJECT not in disclosed
    assert wrong_issuer not in disclosed
    assert SECRET not in disclosed


def test_verifier_sanitizes_clerk_client_exceptions_without_retry(caplog):
    token, public_key = _token()

    class JwksClient:
        @staticmethod
        def get_signing_key_from_jwt(_token: str):
            return SimpleNamespace(key=public_key)

    class Client:
        calls = 0

        def get(self, *_args, **_kwargs):
            self.calls += 1
            raise RuntimeError(f"upstream failure for {SUBJECT} using {SECRET}")

    client = Client()
    sleeps: list[float] = []
    verifier = AuthoritativeClerkVerifier(
        issuer=ISSUER,
        clerk_secret_key=SECRET,
        jwks_client=JwksClient(),
        client=client,
        sleep=sleeps.append,
    )

    with pytest.raises(
        ClerkIdentityVerificationError,
        match="^Authoritative identity verification failed$",
    ) as caught:
        verifier.verify(token)

    disclosed = f"{caught.value} {caplog.text}"
    assert client.calls == 1
    assert sleeps == []
    assert SUBJECT not in disclosed
    assert SECRET not in disclosed


def test_verifier_sanitizes_malformed_clerk_user_response(caplog):
    token, public_key = _token()
    private_response_detail = f"{SUBJECT} private@example.test"

    class JwksClient:
        @staticmethod
        def get_signing_key_from_jwt(_token: str):
            return SimpleNamespace(key=public_key)

    class Response:
        status_code = 200

        @staticmethod
        def json():
            raise RuntimeError(private_response_detail)

    class Client:
        @staticmethod
        def get(*_args, **_kwargs):
            return Response()

    verifier = AuthoritativeClerkVerifier(
        issuer=ISSUER,
        clerk_secret_key=SECRET,
        jwks_client=JwksClient(),
        client=Client(),
        sleep=lambda _: None,
    )

    with pytest.raises(
        ClerkIdentityVerificationError,
        match="^Authoritative identity verification failed$",
    ) as caught:
        verifier.verify(token)

    disclosed = f"{caught.value} {caplog.text}"
    assert private_response_detail not in disclosed
    assert SUBJECT not in disclosed


def test_verifier_does_not_retry_clerk_authorization_failures():
    token, public_key = _token()

    class JwksClient:
        @staticmethod
        def get_signing_key_from_jwt(_token: str):
            return SimpleNamespace(key=public_key)

    class Response:
        def __init__(self) -> None:
            self.status_code = 401

    class Client:
        calls = 0

        def get(self, *_args, **_kwargs):
            self.calls += 1
            return Response()

    client = Client()
    sleeps: list[float] = []
    verifier = AuthoritativeClerkVerifier(
        issuer=ISSUER,
        clerk_secret_key=SECRET,
        jwks_client=JwksClient(),
        client=client,
        sleep=sleeps.append,
    )

    with pytest.raises(ClerkIdentityVerificationError):
        verifier.verify(token)

    assert client.calls == 1
    assert sleeps == []


def test_verifier_stops_after_three_transient_failures():
    token, public_key = _token()

    class JwksClient:
        @staticmethod
        def get_signing_key_from_jwt(_token: str):
            return SimpleNamespace(key=public_key)

    class Client:
        calls = 0

        def get(self, *_args, **_kwargs):
            self.calls += 1
            return SimpleNamespace(status_code=503)

    client = Client()
    sleeps: list[float] = []
    verifier = AuthoritativeClerkVerifier(
        issuer=ISSUER,
        clerk_secret_key=SECRET,
        jwks_client=JwksClient(),
        client=client,
        sleep=sleeps.append,
    )

    with pytest.raises(ClerkIdentityVerificationError):
        verifier.verify(token)

    assert client.calls == 3
    assert sleeps == [0.1, 0.2]


@pytest.mark.parametrize("invalid_part", ["user_id", "primary_id", "verification"])
def test_verifier_requires_matching_user_and_verified_primary_email(invalid_part: str):
    token, public_key = _token(email="untrusted-token@example.test")
    payload = _verified_user()
    if invalid_part == "user_id":
        payload["id"] = "different_user"
    elif invalid_part == "primary_id":
        payload["primary_email_address_id"] = "different_email"
    else:
        payload["email_addresses"][0]["verification"]["status"] = "unverified"  # type: ignore[index]

    class JwksClient:
        @staticmethod
        def get_signing_key_from_jwt(_token: str):
            return SimpleNamespace(key=public_key)

    class Response:
        status_code = 200

        @staticmethod
        def json():
            return payload

    class Client:
        @staticmethod
        def get(*_args, **_kwargs):
            return Response()

    verifier = AuthoritativeClerkVerifier(
        issuer=ISSUER,
        clerk_secret_key=SECRET,
        jwks_client=JwksClient(),
        client=Client(),
        sleep=lambda _: None,
    )

    with pytest.raises(ClerkIdentityVerificationError):
        verifier.verify(token)


def test_deleter_calls_clerk_backend_api_with_bearer_secret():
    class Response:
        status_code = 204

    class Client:
        def __init__(self) -> None:
            self.calls: list[tuple[str, dict[str, str], float]] = []

        def delete(self, url: str, *, headers: dict[str, str], timeout: float):
            self.calls.append((url, headers, timeout))
            return Response()

    client = Client()
    ClerkIdentityDeleter(
        clerk_secret_key=SECRET,
        client=client,
        sleep=lambda _: None,
    ).delete_user(SUBJECT)

    assert client.calls == [
        (f"https://api.clerk.com/v1/users/{SUBJECT}", {"Authorization": f"Bearer {SECRET}"}, 5.0)
    ]


@pytest.mark.parametrize("retry_status", [429, 502, 503, 504])
def test_deleter_retries_transient_clerk_responses(retry_status: int):
    class Response:
        def __init__(self, status_code: int) -> None:
            self.status_code = status_code

    class Client:
        def __init__(self) -> None:
            self.responses = [Response(retry_status), Response(retry_status), Response(200)]
            self.calls = 0

        def delete(self, *_args, **_kwargs):
            self.calls += 1
            return self.responses.pop(0)

    client = Client()
    sleeps: list[float] = []
    ClerkIdentityDeleter(
        clerk_secret_key=SECRET,
        client=client,
        sleep=sleeps.append,
    ).delete_user(SUBJECT)

    assert client.calls == 3
    assert sleeps == [0.1, 0.2]


def test_deleter_treats_missing_clerk_user_as_idempotent_success():
    class Client:
        calls = 0

        def delete(self, *_args, **_kwargs):
            self.calls += 1
            return SimpleNamespace(status_code=404)

    client = Client()
    sleeps: list[float] = []
    ClerkIdentityDeleter(
        clerk_secret_key=SECRET,
        client=client,
        sleep=sleeps.append,
    ).delete_user(SUBJECT)

    assert client.calls == 1
    assert sleeps == []


def test_deleter_raises_after_non_retryable_or_network_failures():
    class Client:
        calls = 0

        def delete(self, *_args, **_kwargs):
            self.calls += 1
            return SimpleNamespace(status_code=500)

    client = Client()
    with pytest.raises(ClerkIdentityDeletionError) as exc:
        ClerkIdentityDeleter(
            clerk_secret_key=SECRET,
            client=client,
            sleep=lambda _: None,
        ).delete_user(SUBJECT)
    assert exc.value.status_code == 500
    assert client.calls == 1

    class DownClient:
        calls = 0

        def delete(self, *_args, **_kwargs):
            self.calls += 1
            raise OSError("network down")

    down = DownClient()
    sleeps: list[float] = []
    with pytest.raises(ClerkIdentityDeletionError):
        ClerkIdentityDeleter(
            clerk_secret_key=SECRET,
            client=down,
            sleep=sleeps.append,
        ).delete_user(SUBJECT)
    assert down.calls == 3
    assert sleeps == [0.1, 0.2]
