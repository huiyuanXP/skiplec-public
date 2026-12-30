"""
Authentication utilities for FastAPI dependency injection.

Provides JWT token extraction and user validation dependencies.
"""

from collections.abc import AsyncIterator, Iterator
from contextlib import contextmanager
from contextvars import ContextVar
from dataclasses import dataclass
from datetime import datetime

from fastapi import Depends, HTTPException, Request, status
from fastapi.security import OAuth2PasswordBearer
from sqlmodel import Session, select

from app.auth import runtime as auth_runtime
from app.auth.account_store import deletion_due
from app.auth.database_errors import account_database_error
from app.auth.local_mode import ensure_local_user
from app.auth.service import decode_access_token
from app.core.config import settings
from app.core.db import engine
from app.core.db_models import AuthUser

# OAuth2 scheme for bearer token authentication
oauth2_scheme = OAuth2PasswordBearer(tokenUrl="/api/auth/clerk-sync", auto_error=False)


@dataclass(frozen=True, slots=True)
class CurrentUser:
    """Authenticated user with role information."""

    clerk_user_id: str
    username: str
    role: str
    issuer: str = ""
    email: str | None = None
    display_name: str | None = None
    deletion_purge_after: datetime | None = None

    @property
    def effective_role(self) -> str:
        return "admin" if has_admin_access(self.clerk_user_id, self.role) else "user"


def has_admin_access(clerk_user_id: str, role: str) -> bool:
    admin_ids = {uid.strip() for uid in settings.ADMIN_CLERK_USER_IDS.split(",") if uid.strip()}
    return clerk_user_id in admin_ids if admin_ids else role == "admin"


_roles: ContextVar[dict[str, str] | None] = ContextVar("account_roles", default=None)


@contextmanager
def account_role_scope(user: CurrentUser | None = None) -> Iterator[None]:
    """Keep one role snapshot per request or worker invocation, including nested async calls."""
    token = _roles.set({user.clerk_user_id: user.role} if user else {})
    try:
        yield
    finally:
        _roles.reset(token)


def _set_sentry_user(username: str) -> None:
    """Attach the validated account name to Sentry events for this request only."""
    if not settings.SENTRY_DSN:
        return
    try:
        import sentry_sdk

        sentry_sdk.set_user({"username": username})
    except Exception:
        pass


def account_role(clerk_user_id: str) -> str:
    roles = _roles.get()
    if roles is not None and clerk_user_id in roles:
        return roles[clerk_user_id]
    if settings.is_local_mode:
        role = settings.LOCAL_USER_ROLE if clerk_user_id == settings.LOCAL_USER_CLERK_ID else "user"
    else:
        account = auth_runtime.get_account_store().get(settings.CLERK_ISSUER, clerk_user_id)
        role = account.role if account else "user"
    if roles is not None:
        roles[clerk_user_id] = role
    return role


MCP_TOKEN_PREFIX = "skp_"


def current_user_for_id(clerk_user_id: str, *, session_version: int | None = None) -> CurrentUser | None:
    if settings.is_local_mode:
        user = ensure_local_user()
        if user.clerk_user_id != clerk_user_id:
            return None
        return CurrentUser(
            clerk_user_id=user.clerk_user_id,
            username=user.username,
            role=user.role or "user",
            issuer="local",
            email=user.email,
            display_name=user.display_name,
            deletion_purge_after=user.deletion_purge_after,
        )

    account = auth_runtime.get_account_store().get(settings.CLERK_ISSUER, clerk_user_id)
    if account is None or (session_version is not None and session_version != int(account.session_version)):
        return None
    return CurrentUser(
        clerk_user_id=account.subject,
        username=account.storage_owner_key,
        role=account.role,
        issuer=account.issuer,
        email=account.verified_email_normalized,
        display_name=account.display_name,
        deletion_purge_after=account.deletion_purge_after,
    )


def _authenticate_user(
    request: Request,
    token: str | None = Depends(oauth2_scheme),
) -> CurrentUser:
    if token and token.lstrip().startswith(MCP_TOKEN_PREFIX):
        raise HTTPException(status.HTTP_401_UNAUTHORIZED, "MCP credentials require the MCP endpoint")

    if settings.is_local_mode:
        user = current_user_for_id(settings.LOCAL_USER_CLERK_ID)
    else:
        raw_token = token or request.cookies.get(settings.AUTH_COOKIE_NAME)
        if not raw_token:
            raise HTTPException(status.HTTP_401_UNAUTHORIZED, "Not authenticated")
        try:
            token_data = decode_access_token(raw_token)
        except ValueError as err:
            raise HTTPException(status.HTTP_401_UNAUTHORIZED, "Invalid authentication credentials") from err

        try:
            user = current_user_for_id(
                token_data["clerk_user_id"], session_version=int(token_data.get("session_version", 0))
            )
        except Exception as err:
            raise account_database_error(err) from err

    if user is None:
        raise HTTPException(status.HTTP_401_UNAUTHORIZED, "Invalid authentication credentials")
    if deletion_due(user.deletion_purge_after):
        raise HTTPException(status.HTTP_401_UNAUTHORIZED, "Account deletion grace period has ended")
    _set_sentry_user(user.username)
    return user


async def get_current_user(user: CurrentUser = Depends(_authenticate_user)) -> AsyncIterator[CurrentUser]:
    with account_role_scope(user):
        yield user


def get_current_user_id(
    current_user: CurrentUser = Depends(get_current_user),
) -> str:
    """
    FastAPI dependency to get the current authenticated clerk_user_id.
    """
    return current_user.clerk_user_id


def get_current_username(
    current_user: CurrentUser = Depends(get_current_user),
) -> str:
    """
    FastAPI dependency to get the current authenticated user's short username (for S3 paths).
    """
    return current_user.username


def require_admin(
    current_user: CurrentUser = Depends(get_current_user),
) -> CurrentUser:
    """
    FastAPI dependency that requires admin access.

    Checks against ADMIN_CLERK_USER_IDS env var (comma-separated Clerk user IDs) when set.
    Falls back to role == "admin" check when the env var is empty.

    Raises:
        HTTPException 403: If user is not an admin
    """
    if current_user.effective_role != "admin":
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Admin access required",
        )
    return current_user


@dataclass(frozen=True, slots=True)
class ClerkBillingUser:
    """Billing-scoped user identity. clerk_id is the sole identifier."""

    clerk_id: str
    email: str | None
    display_name: str | None


def get_current_clerk_user(
    current_user: CurrentUser = Depends(get_current_user),
) -> ClerkBillingUser:
    """
    Require Clerk-linked user for billing operations.

    Raises:
        HTTPException 403: If user has no Clerk ID linked
    """
    if not current_user.clerk_user_id or current_user.clerk_user_id == "clerk_missing":
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Clerk account required for purchases",
        )

    persistence_backend = settings.PERSISTENCE_BACKEND.strip().lower()

    # Try looking up in the account store (works with Data API persistence)
    try:
        account = auth_runtime.get_account_store().get(
            current_user.issuer or settings.CLERK_ISSUER,
            current_user.clerk_user_id,
        )
        if account:
            return ClerkBillingUser(
                clerk_id=account.subject,
                email=account.verified_email_normalized or None,
                display_name=account.display_name,
            )
    except Exception as err:
        if persistence_backend == "data_api":
            raise account_database_error(err) from err

    # Fallback to local SQLModel database only for explicit SQLAlchemy/local runtimes.
    if persistence_backend == "sqlalchemy" or settings.is_local_mode:
        try:
            with Session(engine) as session:
                user = session.exec(
                    select(AuthUser).where(AuthUser.clerk_user_id == current_user.clerk_user_id)
                ).first()
                if user:
                    return ClerkBillingUser(
                        clerk_id=user.clerk_user_id,
                        email=user.email,
                        display_name=user.display_name,
                    )
        except Exception:
            pass

    raise HTTPException(
        status_code=status.HTTP_403_FORBIDDEN,
        detail="Clerk account required for purchases",
    )
