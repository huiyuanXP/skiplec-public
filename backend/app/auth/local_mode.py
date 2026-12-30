from sqlmodel import Session, select

from app.core.config import settings
from app.core.db import engine
from app.core.db_models import AuthUser


def update_local_display_name(display_name: str) -> None:
    """Store the display name of the local-mode account (1-64 characters after trimming)."""
    normalized = display_name.strip()
    if not 1 <= len(normalized) <= 64:
        raise ValueError("Display name must be 1-64 characters")
    ensure_local_user()
    with Session(engine) as session:
        user = session.exec(select(AuthUser).where(AuthUser.clerk_user_id == settings.LOCAL_USER_CLERK_ID)).one()
        user.display_name = normalized
        session.add(user)
        session.commit()


def ensure_local_user() -> AuthUser:
    """Create or update the synthetic single-user account for local mode."""
    with Session(engine) as session:
        user = session.exec(
            select(AuthUser).where(AuthUser.clerk_user_id == settings.LOCAL_USER_CLERK_ID)
        ).first()
        if user is None:
            user = session.exec(
                select(AuthUser).where(AuthUser.username == settings.LOCAL_USER_USERNAME)
            ).first()

        if user is None:
            user = AuthUser(
                clerk_user_id=settings.LOCAL_USER_CLERK_ID,
                username=settings.LOCAL_USER_USERNAME,
                role=settings.LOCAL_USER_ROLE,
                email=None,
                display_name=settings.LOCAL_USER_DISPLAY_NAME,
                token_balance=settings.LOCAL_USER_TOKEN_BALANCE,
            )
        else:
            user.username = settings.LOCAL_USER_USERNAME
            user.role = settings.LOCAL_USER_ROLE
            # LOCAL_USER_DISPLAY_NAME seeds the name; a name the user saved in Settings stays.
            user.display_name = user.display_name or settings.LOCAL_USER_DISPLAY_NAME
            user.email = None
            user.token_balance = settings.LOCAL_USER_TOKEN_BALANCE

        session.add(user)
        session.commit()
        session.refresh(user)
        return user
