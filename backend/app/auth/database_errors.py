"""The 503 answers for a request that cannot reach the account database.

`database_resuming` is the only answer the frontend repeats by itself, writes included
(`retryWhileDatabaseResumes` in `frontend/services/api/client.ts`). Raise it only where the request
has written nothing yet, or where all it does is one transaction that is safe to run again.
"""

from fastapi import HTTPException, status

from app.persistence.data_api import DataApiUnavailableError

# The frontend and the pi chat proxy recognise the answer by this text.
DATABASE_RESUMING_DETAIL = "Database is resuming"


def database_resuming() -> HTTPException:
    """Aurora is resuming from auto-pause: the client waits and sends the same request again."""
    return HTTPException(
        status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
        detail=DATABASE_RESUMING_DETAIL,
        headers={"Retry-After": "2", "Cache-Control": "no-store"},
    )


def account_database_unavailable() -> HTTPException:
    """The account database failed in a way that waiting does not fix, or after a write may have started."""
    return HTTPException(
        status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
        detail="Account database temporarily unavailable",
    )


def account_database_error(error: Exception) -> HTTPException:
    """The answer for a failure at a point where `database_resuming` is allowed."""
    if isinstance(error, DataApiUnavailableError):
        return database_resuming()
    return account_database_unavailable()
