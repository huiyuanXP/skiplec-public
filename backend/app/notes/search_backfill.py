"""Resumable historical indexing for the note search projection.

The projection fills up 20 notes per search request, so a large library becomes
searchable without a separate migration. Both note search routes call
`backfill` before they read the projection.
"""

import time

from app.auth.dependencies import CurrentUser
from app.notes import note_helpers, search_index
from app.notes.note_helpers import NoteItem
from app.shared.logger import get_logger

logger = get_logger(__name__)

# A historical note that stays transiently unreadable this long is tombstoned so indexing completes.
BACKFILL_RETRY_WINDOW_SECONDS = 15 * 60
NOTES_PER_REQUEST = 20


def _now() -> int:
    return int(time.time())


def _read_note(user: CurrentUser, note: NoteItem) -> str | None:
    content = note_helpers._read_file_content(user.username, note.task_id, note.file_name)
    if content is None and note_helpers._use_object_storage():
        return _read_storage_fallback(user, note.task_id, note.file_name)
    return content


def _index_note(user: CurrentUser, note: NoteItem, content: str) -> str | None:
    return search_index.upsert_note(
        user.username, note.task_id, note.file_name, content, historical=True, modified_at=int(note.mtime)
    )


def attach_headings(user: CurrentUser, notes: list[NoteItem]) -> None:
    """Enrich the visible list, spending the read budget only on unresolved default filenames."""
    if not notes:
        return
    try:
        headings = search_index.indexed_headings(user.username)
    except Exception:
        logger.warning(
            "Note heading lookup failed",
            exc_info=True,
            extra={"event_domain": "notes", "event_action": "heading_lookup", "event_outcome": "failure"},
        )
        return

    remaining = NOTES_PER_REQUEST
    for note in notes:
        heading = headings.get(note.task_id)
        if heading is None and note.file_name == "note.md" and remaining:
            remaining -= 1
            try:
                content = _read_note(user, note)
                if content is None:
                    raise FileNotFoundError(note.file_name)
                if note.task_id in headings:
                    heading = search_index.fill_heading(user.username, note.task_id, content)
                else:
                    heading = _index_note(user, note, content)
            except Exception:
                logger.warning(
                    "Note heading backfill deferred",
                    exc_info=True,
                    extra={
                        "event_domain": "notes",
                        "event_action": "heading_backfill",
                        "event_outcome": "retry",
                        "fields": {"task_id": note.task_id},
                    },
                )
        note.heading = heading or None


def backfill(current_user: CurrentUser, anchor_task_id: str | None = None) -> tuple[bool, int, bool]:
    """Index up to `NOTES_PER_REQUEST` unindexed notes of this user.

    Returns whether the index is complete, how many notes are still pending after this call, and
    whether the note the search is anchored on is still pending (its scoped search would be empty).
    """
    from app.notes import routes

    ready, indexed, failing = search_index.indexed_tasks(current_user.username)
    if ready:
        return True, 0, False
    notes = routes.list_user_notes(current_user)
    pending = [note for note in notes if note.task_id not in indexed]
    # Index the scope anchor first so the initial scoped search can execute immediately,
    # then untried notes, then failing notes oldest failure first so retries keep rotating.
    pending.sort(
        key=lambda note: (note.task_id != anchor_task_id, note.task_id in failing, failing.get(note.task_id, 0))
    )
    remaining = len(pending)
    anchor_pending = False
    for note in pending[:NOTES_PER_REQUEST]:
        try:
            content = _read_note(current_user, note)
        except UnicodeDecodeError:
            content = None
        except Exception:
            # Transient storage failures leave the note pending until the retry window closes.
            now = _now()
            failed_at = search_index.record_backfill_failure(current_user.username, note.task_id, note.file_name, now)
            if now - failed_at < BACKFILL_RETRY_WINDOW_SECONDS:
                logger.warning(
                    "Historical note index read deferred",
                    exc_info=True,
                    extra={"event_domain": "notes", "event_action": "search_backfill", "event_outcome": "retry"},
                )
                anchor_pending = anchor_pending or note.task_id == anchor_task_id
                continue
            content = None
        if content is None:
            search_index.mark_unreadable(current_user.username, note.task_id)
            logger.warning(
                "Historical note is unreadable; search index tombstoned it",
                extra={
                    "event_domain": "notes",
                    "event_action": "search_backfill",
                    "event_outcome": "skipped",
                    "fields": {"task_id": note.task_id},
                },
            )
        else:
            _index_note(current_user, note, content)
        remaining -= 1
    if remaining == 0:
        search_index.mark_ready(current_user.username)
        ready = True
    return ready, remaining, anchor_pending


# AccessDenied also covers missing keys without s3:ListBucket, so it stays retryable like other errors.
_MISSING_OBJECT_CODES = frozenset({"404", "NoSuchKey", "InvalidObjectState", "NoSuchBucket"})


def _read_storage_fallback(current_user: CurrentUser, task_id: str, file_name: str) -> str | None:
    """Read known historical namespaces under the authenticated account's claim.

    Returns None when every candidate is definitively absent and raises when a
    candidate fails otherwise, so the backfill retries it within its window.
    """
    from botocore.exceptions import ClientError

    from app.core.config import settings
    from app.notes.routes import _note_s3_prefix_candidates
    from app.persistence.legacy_namespace import find_claimed_legacy_namespace
    from app.shared.s3_service import S3Service

    sources = [(current_user.username, S3Service())]
    if settings.PERSISTENCE_BACKEND.strip().lower() == "data_api" and settings.S3_LEGACY_BUCKET_NAME:
        legacy = find_claimed_legacy_namespace(current_user.clerk_user_id)
        if legacy:
            sources.append(
                (
                    legacy.owner_key,
                    S3Service(bucket_name=settings.S3_LEGACY_BUCKET_NAME, region_name=settings.S3_LEGACY_REGION),
                )
            )
    transient = None
    for owner, storage in sources:
        for prefix in _note_s3_prefix_candidates(owner):
            try:
                response = storage.s3_client.get_object(
                    Bucket=storage.bucket_name, Key=f"{prefix}{task_id}/{file_name}"
                )
                return response["Body"].read().decode("utf-8", errors="replace")
            except ClientError as exc:
                if exc.response.get("Error", {}).get("Code", "") not in _MISSING_OBJECT_CODES:
                    transient = exc
            except Exception as exc:
                transient = exc
    if transient is not None:
        raise transient
    return None
