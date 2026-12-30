"""
Authentication service for user management and JWT token handling.

Provides:
- Role lookup and admin account deletion through the runtime AccountStore
- JWT token creation and validation
"""

from datetime import datetime, timedelta, timezone
from typing import Any

from jose import JWTError, jwt

from app.core.config import settings


def _get_utc_now() -> datetime:
    """Get current UTC time without timezone info for database storage."""
    return datetime.now(timezone.utc).replace(tzinfo=None)


def delete_user(username: str) -> bool:
    """
    Delete the account that owns ``username``, its storage, search projection and database rows.

    Shares the hard-purge body with the scheduled self-service deletion purge. Returns True if
    deleted, False if no account owns the storage key. Raises ``AccountDeletionBlockedError``
    for an account holding a legacy recovery claim before storage or rows are removed.
    """
    from app.auth.account_deletion import purge_account

    return purge_account(username)


_VALID_ROLES = frozenset({"user", "admin"})


def create_access_token(
    clerk_user_id: str,
    username: str,
    role: str = "user",
    expires_delta: timedelta | None = None,
    session_version: int = 0,
) -> str:
    """
    Create a JWT access token for a user.

    Args:
        clerk_user_id: The Clerk user ID to encode in the token
        username: The user's short username
        role: The user's role ("user" or "admin")
        expires_delta: Optional custom expiration time
        session_version: The account's session version at login; requests reject stale values

    Returns:
        Encoded JWT token string
    """
    if role not in _VALID_ROLES:
        raise ValueError(f"Invalid role: {role}")

    now = datetime.now(timezone.utc)
    expiration = now + (expires_delta or timedelta(minutes=settings.ACCESS_TOKEN_EXPIRE_MINUTES))

    payload = {
        "sub": clerk_user_id,
        "username": username,
        "role": role,
        "sv": int(session_version),
        "iat": int(now.timestamp()),
        "exp": int(expiration.timestamp()),
    }
    return jwt.encode(payload, settings.SECRET_KEY, algorithm=settings.AUTH_ALGORITHM)


def decode_access_token(token: str) -> dict[str, Any]:
    """
    Decode and validate a JWT access token.

    Args:
        token: The JWT token string

    Returns:
        Dict with 'clerk_user_id', 'username', 'role', and 'session_version' keys

    Raises:
        ValueError: If token is invalid or expired
    """
    try:
        payload = jwt.decode(
            token,
            settings.SECRET_KEY,
            algorithms=[settings.AUTH_ALGORITHM],
        )
        clerk_user_id = payload.get("sub")
        if not clerk_user_id:
            raise ValueError("Invalid token: missing subject (clerk_user_id)")

        try:
            session_version = int(payload.get("sv", 0))
        except (TypeError, ValueError):
            raise ValueError("Invalid token: session version") from None
        return {
            "clerk_user_id": clerk_user_id,
            "username": payload.get("username", ""),
            "role": payload.get("role", "user"),
            "session_version": session_version,
        }
    except JWTError as e:
        raise ValueError("Invalid token") from e
