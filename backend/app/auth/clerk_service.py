"""
Clerk authentication service.

Handles:
- Verifying Clerk JWTs using JWKS (cached in-memory)
- Syncing Clerk users to local AuthUser records
- First-login setup (display name + username generation)
- Display name updates
"""

import re
from datetime import datetime, timezone
from uuid import uuid4

from jwt import PyJWKClient
from sqlalchemy.exc import IntegrityError
from sqlmodel import Session, select

from app.core.config import settings
from app.core.db import engine
from app.core.db_models import AuthUser
from app.shared.logger import get_logger
from app.shared.user_paths import get_user_base_dir

logger = get_logger(__name__)

# Cached JWKS client (re-fetches keys automatically on rotation)
_jwks_client: PyJWKClient | None = None


def _get_utc_now() -> datetime:
    """Get current UTC time without timezone info for database storage."""
    return datetime.now(timezone.utc).replace(tzinfo=None)


# Sanitize display name for username: keep only alphanumeric + underscore + hyphen
_SAFE_CHARS = re.compile(r"[^a-zA-Z0-9_-]")


def _generate_username(display_name: str, clerk_user_id: str) -> str:
    """
    Generate a unique username from display name + Clerk short ID.

    Max length budget: 64 chars (DB limit).
    Worst case with collision suffix: {name(18)}_{id(6)}_{suffix(6)} = 32.

    Example: 'Alice' + 'user_2abc123def456' -> 'alice_2abc12'
    """
    sanitized = _SAFE_CHARS.sub("", display_name).lower()[:18]
    # Ensure at least 1 char from display name
    if not sanitized:
        sanitized = "user"
    short_id = clerk_user_id.replace("user_", "")[:6].lower()
    return f"{sanitized}_{short_id}"


def sync_clerk_user(clerk_user_id: str, email: str | None) -> tuple[str, str, bool]:
    """
    Find or create a local user for a Clerk identity.

    Returns:
        Tuple of (username, role, needs_setup).
        needs_setup is True when the user has no display_name yet (first login).
    """
    now = _get_utc_now()

    with Session(engine) as session:
        # Look up by clerk_user_id
        user = session.exec(select(AuthUser).where(AuthUser.clerk_user_id == clerk_user_id)).first()

        if user:
            # Existing user — update email and updated_at
            if email and user.email != email:
                user.email = email
            user.updated_at = now
            session.add(user)
            session.commit()
            session.refresh(user)

            needs_setup = not user.display_name
            return (user.username, user.role or "user", needs_setup)

        # New user — create with temporary username (must be unique)
        short_id = clerk_user_id.replace("user_", "")[:6].lower()
        temp_username = f"tmp_{short_id}"
        # Ensure temp username uniqueness
        if session.exec(select(AuthUser).where(AuthUser.username == temp_username)).first():
            temp_username = f"tmp_{uuid4().hex[:8]}"

        new_user = AuthUser(
            clerk_user_id=clerk_user_id,
            username=temp_username,
            email=email,
            token_balance=settings.INITIAL_TOKEN_BALANCE,
            created_at=now,
            updated_at=now,
        )
        session.add(new_user)
        try:
            session.commit()
        except IntegrityError:
            # Concurrent request created this user — fetch and return it
            session.rollback()
            user = session.exec(select(AuthUser).where(AuthUser.clerk_user_id == clerk_user_id)).first()
            if user:
                return (user.username, user.role or "user", not user.display_name)
            raise
        session.refresh(new_user)

        logger.info(
            "Clerk user created",
            extra={
                "event_domain": "authentication",
                "event_action": "user_create",
                "event_outcome": "success",
                "fields": {"clerk_user_id": clerk_user_id, "username": temp_username},
            },
        )
        return (new_user.username, new_user.role or "user", True)


def setup_clerk_user(clerk_user_id: str, display_name: str) -> tuple[str, str]:
    """
    Complete first-login setup: set display name, generate final username,
    create user directory and welcome note.

    Returns:
        Tuple of (final_username, role).

    Raises:
        ValueError: If user not found, display_name invalid, or setup already complete.
    """
    display_name = display_name.strip()
    if not display_name or len(display_name) > 64:
        raise ValueError("Display name must be 1-64 characters")

    now = _get_utc_now()

    with Session(engine) as session:
        user = session.exec(select(AuthUser).where(AuthUser.clerk_user_id == clerk_user_id)).first()

        if not user:
            raise ValueError("User not found for Clerk ID")

        # Idempotency guard: do not allow re-setup (would orphan existing data)
        if user.display_name:
            raise ValueError("User setup already completed")

        final_username = _generate_username(display_name, clerk_user_id)

        # Retry loop for username collision
        for _ in range(5):
            existing = session.exec(
                select(AuthUser).where(
                    AuthUser.username == final_username,
                    AuthUser.clerk_user_id != user.clerk_user_id,
                )
            ).first()
            if not existing:
                break
            suffix = uuid4().hex[:6]
            final_username = f"{_generate_username(display_name, clerk_user_id)}_{suffix}"
        else:
            raise ValueError("Failed to generate unique username")

        user.username = final_username
        user.display_name = display_name
        user.updated_at = now
        session.add(user)
        session.commit()
        session.refresh(user)

        role = user.role or "user"

    # Create user directory + welcome note (outside DB session)
    get_user_base_dir(final_username)
    _create_welcome_note(final_username)

    logger.info(
        "Clerk user setup completed",
        extra={
            "event_domain": "authentication",
            "event_action": "user_setup",
            "event_outcome": "success",
            "fields": {"clerk_user_id": clerk_user_id, "username": final_username},
        },
    )
    return (final_username, role)


def update_display_name(clerk_user_id: str, display_name: str) -> None:
    """
    Update a user's display name. Does not change the username.

    Raises:
        ValueError: If user not found or display_name is invalid.
    """
    display_name = display_name.strip()
    if not display_name or len(display_name) > 64:
        raise ValueError("Display name must be 1-64 characters")

    with Session(engine) as session:
        user = session.exec(select(AuthUser).where(AuthUser.clerk_user_id == clerk_user_id)).first()
        if not user:
            raise ValueError("User not found")

        user.display_name = display_name
        user.updated_at = _get_utc_now()
        session.add(user)
        session.commit()


def _create_welcome_note(username: str) -> None:
    """Create welcome note for new user (best-effort, non-blocking)."""
    repair_welcome_note(username)


def repair_welcome_note(storage_owner_key: str) -> None:
    """Idempotently repair the deterministic welcome note (best effort)."""
    try:
        from app.auth.welcome_note_service import get_welcome_note_service

        get_welcome_note_service().create_welcome_note(storage_owner_key)
    except Exception:
        logger.warning(
            "Welcome note creation failed",
            exc_info=True,
            extra={
                "event_domain": "authentication",
                "event_action": "welcome_note_create",
                "event_outcome": "failure",
                "fields": {"username": storage_owner_key},
            },
        )
