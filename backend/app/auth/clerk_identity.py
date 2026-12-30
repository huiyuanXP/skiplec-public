"""Authoritative Clerk identity verification boundary."""

import time
from collections.abc import Callable
from typing import Any
from urllib.parse import quote

import jwt as pyjwt

from app.auth.account_store import VerifiedClerkIdentity

_RETRYABLE_STATUSES = frozenset({429, 502, 503, 504})
_RETRY_DELAYS = (0.1, 0.2)


class ClerkIdentityVerificationError(ValueError):
    """A token or Clerk user response could not prove an identity."""


class ClerkIdentityDeletionError(RuntimeError):
    """Clerk Backend API could not delete the identity; the account stays retryable."""

    def __init__(self, message: str, *, status_code: int | None = None) -> None:
        super().__init__(message)
        self.status_code = status_code


class ClerkIdentityDeleter:
    """Idempotent Clerk Backend API user deletion behind one seam."""

    def __init__(
        self,
        *,
        clerk_secret_key: str,
        client: Any,
        sleep: Callable[[float], None] = time.sleep,
    ) -> None:
        self._clerk_secret_key = clerk_secret_key
        self._client = client
        self._sleep = sleep

    def delete_user(self, subject: str) -> None:
        if not isinstance(subject, str) or not subject.strip():
            raise ClerkIdentityDeletionError("Clerk identity deletion failed")
        url = f"https://api.clerk.com/v1/users/{quote(subject, safe='')}"
        headers = {"Authorization": f"Bearer {self._clerk_secret_key}"}
        response = None
        for attempt in range(3):
            try:
                response = self._client.delete(url, headers=headers, timeout=5.0)
            except Exception:
                if attempt == 2:
                    raise ClerkIdentityDeletionError("Clerk identity deletion request failed") from None
                self._sleep(_RETRY_DELAYS[attempt])
                continue
            if response.status_code in (200, 204, 404):
                return
            if response.status_code not in _RETRYABLE_STATUSES or attempt == 2:
                break
            self._sleep(_RETRY_DELAYS[attempt])
        status_code = response.status_code if response is not None else None
        raise ClerkIdentityDeletionError(
            "Clerk identity deletion failed",
            status_code=status_code,
        )


class AuthoritativeClerkVerifier:
    def __init__(
        self,
        *,
        issuer: str,
        clerk_secret_key: str,
        jwks_client: Any,
        client: Any,
        sleep: Callable[[float], None] = time.sleep,
    ) -> None:
        self._issuer = issuer
        self._clerk_secret_key = clerk_secret_key
        self._jwks_client = jwks_client
        self._client = client
        self._sleep = sleep

    def verify(self, token: str) -> VerifiedClerkIdentity:
        try:
            signing_key = self._jwks_client.get_signing_key_from_jwt(token)
            claims = pyjwt.decode(
                token,
                signing_key.key,
                algorithms=["RS256"],
                issuer=self._issuer,
                options={"verify_aud": False},
            )
        except Exception:
            raise ClerkIdentityVerificationError(
                "Authoritative identity verification failed"
            ) from None
        subject = claims.get("sub")
        if claims.get("iss") != self._issuer or not isinstance(subject, str) or not subject:
            raise ClerkIdentityVerificationError("Authoritative identity verification failed")

        for attempt in range(3):
            try:
                response = self._client.get(
                    f"https://api.clerk.com/v1/users/{quote(subject, safe='')}",
                    headers={"Authorization": f"Bearer {self._clerk_secret_key}"},
                    timeout=5.0,
                )
            except Exception:
                raise ClerkIdentityVerificationError(
                    "Authoritative identity verification failed"
                ) from None
            if response.status_code not in _RETRYABLE_STATUSES or attempt == 2:
                break
            self._sleep(_RETRY_DELAYS[attempt])
        if response.status_code != 200:
            raise ClerkIdentityVerificationError("Authoritative identity verification failed")
        try:
            payload = response.json()
            if not isinstance(payload, dict):
                raise TypeError
            primary_email_id = payload.get("primary_email_address_id")
            email_addresses = payload.get("email_addresses")
            if not isinstance(email_addresses, list):
                raise TypeError
            primary_email = next(
                (
                    email
                    for email in email_addresses
                    if isinstance(email, dict) and email.get("id") == primary_email_id
                ),
                None,
            )
            verification = (
                primary_email.get("verification") if isinstance(primary_email, dict) else None
            )
            email_address = (
                primary_email.get("email_address") if isinstance(primary_email, dict) else None
            )
        except Exception:
            raise ClerkIdentityVerificationError(
                "Authoritative identity verification failed"
            ) from None
        valid = (
            payload.get("id") == subject
            and isinstance(primary_email_id, str)
            and bool(primary_email_id)
            and isinstance(primary_email, dict)
            and isinstance(verification, dict)
            and verification.get("status") == "verified"
            and isinstance(email_address, str)
            and bool(email_address.strip())
        )
        if not valid:
            raise ClerkIdentityVerificationError("Authoritative identity verification failed")
        assert isinstance(email_address, str)
        return VerifiedClerkIdentity._from_authoritative_verifier(
            issuer=self._issuer,
            subject=subject,
            verified_primary_email=email_address,
        )
