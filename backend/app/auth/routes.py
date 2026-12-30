from datetime import datetime

from fastapi import APIRouter, Depends, HTTPException, Response, status
from pydantic import BaseModel, Field

from app.auth import runtime as auth_runtime
from app.auth.account_store import (
    AccountNotFoundError,
    AccountSetupConflictError,
    AccountSetupRequiredError,
)
from app.auth.clerk_identity import ClerkIdentityVerificationError
from app.auth.clerk_service import repair_welcome_note
from app.auth.database_errors import account_database_error
from app.auth.dependencies import CurrentUser, get_current_user
from app.auth.local_mode import update_local_display_name
from app.auth.service import create_access_token
from app.core.config import settings
from app.shared.logger import get_logger

logger = get_logger(__name__)

router = APIRouter()


# ---------------------------------------------------------------------------
# Request / Response models
# ---------------------------------------------------------------------------


class ClerkSyncRequest(BaseModel):
    clerk_token: str


class ClerkSyncResponse(BaseModel):
    access_token: str
    needs_setup: bool


class ClerkSetupRequest(BaseModel):
    clerk_token: str
    display_name: str = Field(..., min_length=1, max_length=64)


class ClerkSetupResponse(BaseModel):
    access_token: str


class DisplayNameRequest(BaseModel):
    display_name: str = Field(..., min_length=1, max_length=64)


class MeResponse(BaseModel):
    username: str
    role: str = "user"
    email: str | None = None
    display_name: str | None = None
    deletion_purge_after: str | None = None


def _iso_z(value: datetime | None) -> str | None:
    return value.isoformat() + "Z" if value is not None else None


# ---------------------------------------------------------------------------
# Clerk auth endpoints
# ---------------------------------------------------------------------------


def _verified_identity(clerk_token: str):
    try:
        return auth_runtime.get_clerk_verifier().verify(clerk_token)
    except ClerkIdentityVerificationError as error:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Authentication failed",
        ) from error


def _account_store():
    try:
        return auth_runtime.get_account_store()
    except Exception as error:
        raise account_database_error(error) from error


def _set_auth_cookie(response: Response, token: str) -> None:
    """Set the httpOnly auth cookie on the response."""
    response.set_cookie(
        key=settings.AUTH_COOKIE_NAME,
        value=token,
        httponly=True,
        max_age=settings.AUTH_COOKIE_MAX_AGE_SECONDS,
        samesite=settings.AUTH_COOKIE_SAMESITE,
        secure=settings.AUTH_COOKIE_SECURE,
        path="/",
    )


@router.post("/clerk-sync", response_model=ClerkSyncResponse)
def clerk_sync(req: ClerkSyncRequest, response: Response):
    """
    Verify a Clerk token and sync the user to our database.

    Returns a local JWT + whether first-time setup is needed.
    If needs_setup=True, no JWT is issued (user must complete setup first).
    """
    identity = _verified_identity(req.clerk_token)
    try:
        account = _account_store().sync_verified(identity)
    except Exception as e:
        logger.error(
            "Clerk user synchronization failed",
            exc_info=True,
            extra={
                "event_domain": "authentication",
                "event_action": "user_sync",
                "event_outcome": "failure",
            },
        )
        raise account_database_error(e) from e

    if account.deletion_due():
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Account deletion grace period has ended",
        )

    if not account.setup_complete:
        # Don't issue JWT for temp users — they must complete setup first
        return ClerkSyncResponse(access_token="", needs_setup=True)

    token = create_access_token(
        clerk_user_id=account.subject,
        username=account.storage_owner_key,
        role=account.role,
        session_version=account.session_version,
    )
    _set_auth_cookie(response, token)

    return ClerkSyncResponse(access_token=token, needs_setup=False)


@router.post("/clerk-setup", response_model=ClerkSetupResponse)
def clerk_setup(req: ClerkSetupRequest, response: Response):
    """
    Complete first-login setup: set display name, generate permanent username,
    create user directory and welcome note.
    """
    identity = _verified_identity(req.clerk_token)
    try:
        account = _account_store().complete_setup(
            identity.issuer,
            identity.subject,
            req.display_name,
        )
    except AccountSetupConflictError as error:
        raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail=str(error)) from error
    except (AccountNotFoundError, ValueError) as error:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=str(error)) from error
    except Exception as error:
        raise account_database_error(error) from error

    if account.deletion_due():
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Account deletion grace period has ended",
        )

    repair_welcome_note(account.storage_owner_key)

    token = create_access_token(
        clerk_user_id=account.subject,
        username=account.storage_owner_key,
        role=account.role,
        session_version=account.session_version,
    )
    _set_auth_cookie(response, token)

    return ClerkSetupResponse(access_token=token)


@router.put("/display-name")
def change_display_name(
    req: DisplayNameRequest,
    current_user: CurrentUser = Depends(get_current_user),
):
    """Update display name (username stays the same)."""
    if settings.is_local_mode:
        try:
            update_local_display_name(req.display_name)
        except ValueError as error:
            raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=str(error)) from error
        return {"success": True}
    try:
        _account_store().update_display_name(
            current_user.issuer,
            current_user.clerk_user_id,
            req.display_name,
        )
    except (AccountNotFoundError, AccountSetupRequiredError, ValueError) as error:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=str(error)) from error
    except Exception as error:
        raise account_database_error(error) from error
    return {"success": True}


# ---------------------------------------------------------------------------
# Kept endpoints
# ---------------------------------------------------------------------------


@router.post("/logout")
def logout(response: Response):
    response.delete_cookie(
        key=settings.AUTH_COOKIE_NAME,
        path="/",
        samesite=settings.AUTH_COOKIE_SAMESITE,
        secure=settings.AUTH_COOKIE_SECURE,
    )
    return {"success": True}


@router.post("/warmup")
def warmup(response: Response):
    """Anonymous, fixed SELECT 1 probe; never reads or changes account data."""
    try:
        ready = auth_runtime.warm_account_database()
    except Exception as error:
        raise account_database_error(error) from error
    if not ready:
        response.status_code = status.HTTP_202_ACCEPTED
    return {"status": "ready" if ready else "warming"}


@router.get("/options")
def auth_options():
    """Frontend-facing feature flags and limits."""
    return {
        "auth_provider": "local" if settings.is_local_mode else "clerk",
    }


@router.get("/me", response_model=MeResponse)
def me(current_user: CurrentUser = Depends(get_current_user)):
    """Return current user info including email and display_name."""
    return MeResponse(
        username=current_user.username,
        role=current_user.effective_role,
        email=current_user.email,
        display_name=current_user.display_name,
        deletion_purge_after=_iso_z(current_user.deletion_purge_after),
    )
