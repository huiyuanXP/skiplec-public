from __future__ import annotations

from collections.abc import Iterator
from contextlib import contextmanager

from sqlalchemy.engine import Engine
from sqlmodel import Session, SQLModel, create_engine

from app.core.config import settings


def _is_sqlite(database_url: str) -> bool:
    return database_url.strip().lower().startswith("sqlite")


def create_db_engine(database_url: str | None = None) -> Engine:
    """
    Create a SQLModel/SQLAlchemy engine for the configured DATABASE_URL.

    Notes:
    - SQLite needs `check_same_thread=False` for FastAPI concurrency.
    - Prefer Alembic migrations in production; `init_db()` is for local/dev bootstrap only.
    """
    url = (database_url or settings.DATABASE_URL).strip()

    connect_args = {}
    if _is_sqlite(url):
        connect_args = {"check_same_thread": False}

    # For multi-worker deployments (gunicorn -w 4), each worker gets its own pool.
    # Keep per-worker pool small to avoid exhausting Railway PostgreSQL connection limits.
    pool_kwargs = {}
    if not _is_sqlite(url):
        pool_kwargs = {
            "pool_size": 3,
            "max_overflow": 5,
            "pool_recycle": 1800,
        }

    return create_engine(
        url,
        echo=False,
        hide_parameters=True,
        connect_args=connect_args,
        pool_pre_ping=True,
        **pool_kwargs,
    )


# Global engine used by the application.
engine: Engine = create_db_engine()


@contextmanager
def joined_session(session: Session | None, bind: Engine) -> Iterator[Session]:
    """`session` itself, whose owner commits, or a new one on `bind` that commits when the block ends."""
    if session is not None:
        yield session
        session.flush()
        return
    with Session(bind) as own:
        yield own
        own.commit()


def init_db() -> None:
    """
    Create tables for all registered SQLModel models.

    This is convenient for local/dev, but in production you should run Alembic migrations instead.
    """
    SQLModel.metadata.create_all(engine)
