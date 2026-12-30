"""Persistent keyword projection shared by local SQL and RDS Data API runtimes."""

import json
import re
import time
from contextlib import contextmanager
from html.parser import HTMLParser
from pathlib import PurePosixPath

from sqlalchemy import text

from app.core.config import settings
from app.core.db import engine
from app.notes.heading import extract_heading
from app.persistence.locking import active_transaction
from app.persistence.task_jobs import _database
from app.shared.document_ownership import paper_document_ids
from app.shared.logger import get_logger

logger = get_logger(__name__)

#: Filter value meaning "the note has no course / no folder"; `None` leaves the filter off.
UNCATEGORIZED = ""

# The candidate pass can overmatch literals. The map checks each original note with its Markdown parser.
_INLINE_MARKUP = re.compile(r"[*_~=`\\\[]|\]\([^()]*(?:\([^()]*\)[^()]*)*\)|<[^<>]+>")


def sync_projection(operation, *args, **kwargs) -> bool:
    """Apply a write-path projection update without failing the note storage write.

    Rows marked dirty by begin_update are rebuilt by the next search; a missing
    projection table makes search unavailable until migration, then fully rebuilds.
    """
    try:
        operation(*args, **kwargs)
        return True
    except Exception:
        logger.warning(
            "Note search projection update failed",
            exc_info=True,
            extra={
                "event_domain": "notes",
                "event_action": f"search_{operation.__name__}",
                "event_outcome": "failure",
            },
        )
        return False


class _SqlTransaction:
    """The Data API transaction surface on a SQLAlchemy connection."""

    def __init__(self, connection):
        self._connection = connection

    def query(self, sql, parameters=None):
        return [dict(row) for row in self._connection.execute(text(sql), parameters or {}).mappings()]

    def execute(self, sql, parameters=None):
        return self._connection.execute(text(sql), parameters or {}).rowcount

    def enable_inline_search(self):
        self._connection.connection.create_function("strip_inline_markup", 1, lambda s: _INLINE_MARKUP.sub("", s))


_PROJECTION_SAVEPOINT = "note_search_projection"


@contextmanager
def _transaction(*, independent: bool = False):
    active = None if independent else active_transaction()
    data_api = settings.PERSISTENCE_BACKEND.strip().lower() == "data_api"
    if active is not None:
        if data_api:
            active.execute(f"SAVEPOINT {_PROJECTION_SAVEPOINT}", {})
            try:
                yield active
            except BaseException:
                active.execute(f"ROLLBACK TO SAVEPOINT {_PROJECTION_SAVEPOINT}", {})
                active.execute(f"RELEASE SAVEPOINT {_PROJECTION_SAVEPOINT}", {})
                raise
            else:
                active.execute(f"RELEASE SAVEPOINT {_PROJECTION_SAVEPOINT}", {})
            return
        with active.begin_nested():
            yield _SqlTransaction(active)
        return
    if data_api:
        with _database().transaction() as tx:
            yield tx
    else:
        with engine.begin() as connection:
            yield _SqlTransaction(connection)


class _HTMLText(HTMLParser):
    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.parts = []
        self.hidden = 0

    def handle_starttag(self, tag, attrs):
        if tag in {"script", "style"}:
            self.hidden += 1

    def handle_endtag(self, tag):
        if tag in {"script", "style"} and self.hidden:
            self.hidden -= 1
        self.parts.append(" ")

    def handle_data(self, data):
        if not self.hidden:
            self.parts.append(data)


def upsert_note(
    username: str,
    task_id: str,
    file_name: str,
    content: str,
    *,
    historical: bool = False,
    modified_at: int | None = None,
) -> str | None:
    """Return the heading on replacement, or None when a newer write takes precedence.

    `modified_at` (epoch seconds) defaults to now; search ranks recently modified notes first.
    """
    if task_id in paper_document_ids(username):
        return None
    note_type = "markdown" if file_name.lower().endswith(".md") else "html"
    heading = extract_heading(content) if note_type == "markdown" else ""
    if note_type == "html":
        parser = _HTMLText()
        parser.feed(content)
        content = " ".join(parser.parts)
    content = re.sub(r"\s+", " ", content).strip()
    title = PurePosixPath(file_name).stem[:512]
    content = f"{title}\n{content}"
    params = dict(
        username=username,
        task_id=task_id,
        file_name=file_name,
        title=title,
        heading=heading,
        note_type=note_type,
        modified_at=int(time.time()) if modified_at is None else modified_at,
    )
    reset = "file_name=excluded.file_name, title=excluded.title, heading=excluded.heading, note_type=excluded.note_type, content='', search_text='', deleted=FALSE, dirty=FALSE, backfill_failed_at=NULL, modified_at=excluded.modified_at"
    conflict = (
        f"DO UPDATE SET {reset} WHERE note_search_documents.dirty=TRUE"
        if historical
        else f"DO UPDATE SET {reset} WHERE excluded.note_type='markdown' OR note_search_documents.note_type <> 'markdown' OR note_search_documents.deleted=TRUE"
    )
    with _transaction() as tx:
        changed = tx.execute(
            f"""INSERT INTO note_search_documents
            (username, task_id, file_name, title, heading, note_type, content, search_text, deleted, dirty, modified_at)
            VALUES (:username, CAST(:task_id AS text), :file_name, :title, :heading, :note_type, '', '', FALSE, FALSE, :modified_at)
            ON CONFLICT (username, task_id) {conflict}""",
            params,
        )
        if not changed:
            return None
        # Bound each request below the Data API payload limit, preserving the entire note.
        for start in range(0, len(content), 100_000):
            chunk = content[start : start + 100_000]
            tx.execute(
                """UPDATE note_search_documents SET content=content || :content,
                search_text=search_text || :search_text
                WHERE username=:username AND task_id=CAST(:task_id AS text)""",
                {"username": username, "task_id": task_id, "content": chunk, "search_text": chunk.casefold()},
            )
    return heading


def indexed_headings(username: str) -> dict[str, str | None]:
    """Missing keys need indexing, NULL needs extraction, tombstones stay hidden until rewritten."""
    with _transaction() as tx:
        rows = tx.query(
            """SELECT task_id, CASE WHEN deleted THEN '' ELSE heading END AS heading
            FROM note_search_documents WHERE username=:username AND dirty=FALSE""",
            {"username": username},
        )
    return {row["task_id"]: row["heading"] for row in rows}


def fill_heading(username: str, task_id: str, content: str) -> str | None:
    """Complete a legacy row only while it still describes the same clean note."""
    heading = extract_heading(content)
    with _transaction() as tx:
        changed = tx.execute(
            """UPDATE note_search_documents SET heading=:heading
            WHERE username=:username AND task_id=CAST(:task_id AS text)
            AND dirty=FALSE AND deleted=FALSE AND heading IS NULL""",
            {"username": username, "task_id": task_id, "heading": heading},
        )
    return heading if changed else None


def delete_note(username: str, task_id: str):
    if task_id in paper_document_ids(username):
        return
    with _transaction() as tx:
        tx.execute(
            """INSERT INTO note_search_documents
            (username, task_id, file_name, title, note_type, content, search_text, deleted, dirty)
            VALUES (:username, CAST(:task_id AS text), '', '', 'markdown', '', '', TRUE, FALSE)
            ON CONFLICT (username, task_id) DO UPDATE SET deleted=TRUE, content='', search_text='', dirty=FALSE, backfill_failed_at=NULL""",
            {"username": username, "task_id": task_id},
        )


def delete_notes(username: str, task_ids):
    """Tombstone several notes in one statement."""
    ids = [str(task_id) for task_id in dict.fromkeys(task_ids)]
    if not ids:
        return
    with _transaction() as tx:
        tx.execute(
            """INSERT INTO note_search_documents
            (username, task_id, file_name, title, note_type, content, search_text, deleted, dirty)
            SELECT :username, ids.id, '', '', 'markdown', '', '', TRUE, FALSE
            FROM jsonb_array_elements_text(CAST(:ids AS jsonb)) AS ids(id)
            ON CONFLICT (username, task_id) DO UPDATE SET deleted=TRUE, content='', search_text='', dirty=FALSE, backfill_failed_at=NULL""",
            {"username": username, "ids": json.dumps(ids)},
        )


def begin_updates(username: str, items, *, only_missing: bool = False):
    """Mark several notes for re-indexing in one statement; `items` is (task_id, file_name) pairs."""
    entries = []
    for task_id, file_name in items:
        name = file_name or "note.md"
        entries.append(
            {
                "task_id": str(task_id),
                "file_name": name,
                "note_type": "markdown" if name.lower().endswith(".md") else "html",
            }
        )
    if not entries:
        return
    conflict = "DO NOTHING" if only_missing else """DO UPDATE SET dirty=TRUE, backfill_failed_at=NULL
            WHERE excluded.note_type='markdown' OR note_search_documents.note_type <> 'markdown' OR note_search_documents.deleted=TRUE"""
    with _transaction() as tx:
        tx.execute(
            f"""INSERT INTO note_search_documents
            (username, task_id, file_name, title, note_type, content, search_text, deleted, dirty)
            SELECT :username, value->>'task_id', value->>'file_name', '', value->>'note_type', '', '', FALSE, TRUE
            FROM jsonb_array_elements(CAST(:items AS jsonb)) AS entry(value)
            ON CONFLICT (username, task_id) {conflict}""",
            {"username": username, "items": json.dumps(entries)},
        )


def mark_unreadable(username: str, task_id: str):
    """Tombstone a historical note that storage cannot provide; the next note write revives it."""
    if task_id in paper_document_ids(username):
        return
    with _transaction() as tx:
        tx.execute(
            """INSERT INTO note_search_documents
            (username, task_id, file_name, title, note_type, content, search_text, deleted, dirty)
            VALUES (:username, CAST(:task_id AS text), '', '', 'markdown', '', '', TRUE, FALSE)
            ON CONFLICT (username, task_id) DO UPDATE SET deleted=TRUE, content='', search_text='', dirty=FALSE, backfill_failed_at=NULL
            WHERE note_search_documents.dirty=TRUE""",
            {"username": username, "task_id": task_id},
        )


def delete_user(username: str):
    """Remove every projection row and readiness state owned by a deleted account."""
    with _transaction() as tx:
        tx.execute("DELETE FROM note_search_documents WHERE username=:username", {"username": username})
        tx.execute("DELETE FROM note_search_states WHERE username=:username", {"username": username})


def indexed_tasks(username: str) -> tuple[bool, set[str], dict[str, int]]:
    """Return readiness, the indexed task ids, and when each failing backfill note first failed."""
    with _transaction() as tx:
        states = tx.query("SELECT ready FROM note_search_states WHERE username=:username", {"username": username})
        dirty = tx.query(
            "SELECT task_id FROM note_search_documents WHERE username=:username AND dirty=TRUE LIMIT 1",
            {"username": username},
        )
        if states and states[0]["ready"] and not dirty:
            return True, set(), {}
        rows = tx.query(
            """SELECT task_id, dirty, backfill_failed_at FROM note_search_documents
            WHERE username=:username AND (dirty=FALSE OR backfill_failed_at IS NOT NULL)""",
            {"username": username},
        )
    indexed = {row["task_id"] for row in rows if not row["dirty"]}
    failing = {row["task_id"]: int(row["backfill_failed_at"]) for row in rows if row["dirty"]}
    return False, indexed, failing


def record_backfill_failure(username: str, task_id: str, file_name: str, now: int) -> int:
    """Keep a transiently unreadable historical note pending; return when it first failed."""
    note_type = "markdown" if file_name.lower().endswith(".md") else "html"
    with _transaction() as tx:
        tx.execute(
            """INSERT INTO note_search_documents
            (username, task_id, file_name, title, note_type, content, search_text, deleted, dirty, backfill_failed_at)
            VALUES (:username, CAST(:task_id AS text), :file_name, '', :note_type, '', '', FALSE, TRUE, :now)
            ON CONFLICT (username, task_id) DO UPDATE
            SET backfill_failed_at=COALESCE(note_search_documents.backfill_failed_at, excluded.backfill_failed_at)
            WHERE note_search_documents.dirty=TRUE""",
            {"username": username, "task_id": task_id, "file_name": file_name, "note_type": note_type, "now": now},
        )
        rows = tx.query(
            "SELECT backfill_failed_at FROM note_search_documents WHERE username=:username AND task_id=CAST(:task_id AS text)",
            {"username": username, "task_id": task_id},
        )
    failed_at = rows[0]["backfill_failed_at"] if rows else None
    return now if failed_at is None else int(failed_at)


def mark_ready(username: str):
    with _transaction() as tx:
        tx.execute(
            """INSERT INTO note_search_states (username, ready) VALUES (:username, TRUE)
            ON CONFLICT (username) DO UPDATE SET ready=TRUE""",
            {"username": username},
        )


def _json_each(param: str, sqlite: bool) -> str:
    """Read one JSON array parameter as a text column, so the parameter count stays constant."""
    if sqlite:
        return f"json_each(:{param})"
    return f"jsonb_array_elements_text(CAST(:{param} AS jsonb))"


def _names(tx, clerk_user_id: str, sqlite: bool, table: str, param: str, ids: list[str]) -> dict[str, str]:
    if not ids:
        return {}
    rows = tx.query(
        f"""SELECT CAST(e.id AS text) AS id, e.name FROM {table} e
        WHERE e.clerk_user_id=:clerk_user_id AND e.deleted_at IS NULL
        AND CAST(e.id AS text) IN (SELECT value FROM {_json_each(param, sqlite)})""",
        {"clerk_user_id": clerk_user_id, param: json.dumps(sorted(set(ids)))},
    )
    return {row["id"]: row["name"] for row in rows}


def resolve_note_reference(username: str, clerk_user_id: str, raw_id: str) -> tuple[str, str | None] | None:
    """Resolve literal task IDs and unambiguous full file keys for note search."""
    from app.notes.chat_identity import chat_note_ids
    from app.notes.note_helpers import NOTE_EXTENSIONS

    if raw_id.lower().endswith(NOTE_EXTENSIONS):
        target = chat_note_ids(username, clerk_user_id).get(raw_id)
        if target and target != raw_id:
            return target, None
    with _transaction() as tx:
        exact = tx.query(
            "SELECT task_id FROM note_search_documents WHERE username=:username AND deleted=FALSE AND task_id=CAST(:raw_id AS text) LIMIT 1",
            {"username": username, "raw_id": raw_id},
        )
        if exact:
            return raw_id, None
        task_rows = tx.query(
            """SELECT id FROM task_jobs WHERE clerk_user_id=:clerk_user_id
               AND (id=CAST(:raw_id AS text) OR short_id=CAST(:raw_id AS text)) LIMIT 1""",
            {"clerk_user_id": clerk_user_id, "raw_id": raw_id},
        )
        if task_rows:
            return raw_id, None
    return None


def folder_note_counts(username: str, clerk_user_id: str, folder_ids: list[str]) -> dict[str, int]:
    """How many searchable notes each of these folders holds; papers stay out, as everywhere else."""
    if not folder_ids:
        return {}
    sqlite = settings.PERSISTENCE_BACKEND.strip().lower() != "data_api" and engine.dialect.name == "sqlite"
    paper_ids = paper_document_ids(username)
    params: dict[str, object] = {
        "username": username,
        "clerk_user_id": clerk_user_id,
        "folder_ids": json.dumps(sorted(set(folder_ids))),
    }
    folder_selector = _json_each("folder_ids", sqlite)
    paper_selector = _json_each("paper_ids", sqlite)
    filters = [
        "d.username=:username",
        "d.deleted=FALSE",
        "d.dirty=FALSE",
        # Only a live, non-cancelled authoritative task row counts a note into its folder.
        "(t.id IS NULL OR t.status <> 'cancelled')",
        "NOT EXISTS (SELECT 1 FROM note_trash n WHERE n.clerk_user_id=:clerk_user_id AND n.task_id=d.task_id)",
        "EXISTS (SELECT 1 FROM note_folders f WHERE f.id=t.folder_id AND f.clerk_user_id=:clerk_user_id AND f.deleted_at IS NULL)",
        f"CAST(t.folder_id AS text) IN (SELECT value FROM {folder_selector})",
    ]
    if paper_ids:
        params["paper_ids"] = json.dumps(sorted(paper_ids))
        filters.append(f"CAST(d.task_id AS text) NOT IN (SELECT value FROM {paper_selector})")
    with _transaction() as tx:
        rows = tx.query(
            f"""SELECT CAST(t.folder_id AS text) AS folder_id, COUNT(DISTINCT d.task_id) AS total
            FROM note_search_documents d
            LEFT JOIN task_jobs t ON t.clerk_user_id=:clerk_user_id AND t.id=d.task_id
            WHERE {" AND ".join(filters)} GROUP BY CAST(t.folder_id AS text)""",
            params,
        )
    return {row["folder_id"]: int(row["total"]) for row in rows}


def search(
    username: str,
    clerk_user_id: str,
    q: str,
    scope: str,
    task_id: str | None,
    file_name: str | None,
    offset: int,
    limit: int,
    *,
    course_id: str | None = None,
    folder_id: str | None = None,
    modified_after: float | None = None,
    modified_before: float | None = None,
    include_labels: bool = False,
    ignore_inline_markup: bool = False,
):
    """Search the projection for one user.

    `course_id` and `folder_id` narrow the hits by the note's container; the empty string
    means uncategorized. A soft-deleted course or folder reads as uncategorized, the same way
    the note list shows it. `modified_after` is inclusive and `modified_before` exclusive, both
    epoch seconds with sub-second precision. `include_labels` adds the course and folder of
    every hit for grouping. Knowledge-map candidates use `ignore_inline_markup` before
    confirming whole words against each rendered note.
    """
    from fastapi import HTTPException

    paper_ids = paper_document_ids(username)
    params = {
        "username": username,
        "clerk_user_id": clerk_user_id,
        "q": q.casefold(),
        "limit": limit + 1,
        "offset": offset,
    }
    filters = [
        "d.username=:username",
        "d.deleted=FALSE",
        "d.dirty=FALSE",
        "NOT EXISTS (SELECT 1 FROM note_trash n WHERE n.clerk_user_id=:clerk_user_id AND n.task_id=d.task_id)",
        # The authoritative task row is the one whose id is the note id; a cancelled one
        # keeps the note out of search and out of folder counts alike.
        "(t.id IS NULL OR t.status <> 'cancelled')",
    ]
    sqlite = settings.PERSISTENCE_BACKEND.strip().lower() != "data_api" and engine.dialect.name == "sqlite"
    if paper_ids:
        # One JSON parameter keeps the Data API parameter count constant as the paper
        # library grows and still filters before LIMIT/OFFSET on both SQL dialects.
        params["paper_ids"] = json.dumps(sorted(paper_ids))
        if sqlite:
            filters.append("CAST(d.task_id AS text) NOT IN (SELECT value FROM json_each(:paper_ids))")
        else:
            filters.append(
                "CAST(d.task_id AS text) NOT IN (SELECT jsonb_array_elements_text(CAST(:paper_ids AS jsonb)))"
            )
    # A container only counts while it is live; a trashed one reads as uncategorized.
    live_container = {
        "course_id": "EXISTS (SELECT 1 FROM courses c WHERE c.id=t.course_id AND c.clerk_user_id=:clerk_user_id AND c.deleted_at IS NULL)",
        "folder_id": "EXISTS (SELECT 1 FROM note_folders f WHERE f.id=t.folder_id AND f.clerk_user_id=:clerk_user_id AND f.deleted_at IS NULL)",
    }
    with _transaction() as tx:
        if scope != "all":
            if (task_id or "") in paper_ids:
                raise HTTPException(404, "Note not found")
            params["task_id"] = task_id
            owned = tx.query(
                "SELECT task_id FROM note_search_documents WHERE username=:username AND task_id=CAST(:task_id AS text) AND deleted=FALSE",
                {"username": username, "task_id": task_id},
            )
            if not owned:
                raise HTTPException(404, "Note not found")
            if scope == "file":
                filters.append("d.task_id=CAST(:task_id AS text)")
                if file_name:
                    params["file_name"] = file_name
                    filters.append("d.file_name=:file_name")
            else:
                anchors = tx.query(
                    """SELECT CAST(t.folder_id AS text) AS folder_id FROM task_jobs t
                    WHERE t.clerk_user_id=:clerk_user_id AND t.id=CAST(:task_id AS text) LIMIT 1""",
                    {"clerk_user_id": clerk_user_id, "task_id": task_id},
                )
                anchor_folder_id = anchors[0]["folder_id"] if anchors else None
                if anchor_folder_id is None:
                    filters.append("t.folder_id IS NULL")
                else:
                    params["anchor_folder_id"] = anchor_folder_id
                    filters.append("CAST(t.folder_id AS text)=CAST(:anchor_folder_id AS text)")
        for column, param, value in (
            ("course_id", "filter_course_id", course_id),
            ("folder_id", "filter_folder_id", folder_id),
        ):
            if value is None:
                continue
            if value == UNCATEGORIZED:
                filters.append(f"(t.id IS NULL OR t.{column} IS NULL OR NOT {live_container[column]})")
            else:
                params[param] = value
                filters.append(f"CAST(t.{column} AS text)=CAST(:{param} AS text) AND {live_container[column]}")
        if modified_after is not None:
            params["modified_after"] = modified_after
            filters.append("d.modified_at>=:modified_after")
        if modified_before is not None:
            params["modified_before"] = modified_before
            filters.append("d.modified_at<:modified_before")
        position = "instr(d.search_text, :q)" if sqlite else "strpos(d.search_text, :q)"
        column = "d.search_text"
        needle = q.casefold()
        if ignore_inline_markup and (plain := _INLINE_MARKUP.sub("", needle)):
            needle = plain
            if sqlite:
                tx.enable_inline_search()
                column = "strip_inline_markup(d.search_text)"
            else:
                params["markup"] = _INLINE_MARKUP.pattern
                column = "regexp_replace(d.search_text, :markup, '', 'g')"
        params["pattern"] = "%" + needle.replace("!", "!!").replace("%", "!%").replace("_", "!_") + "%"
        match = f"{column} LIKE :pattern ESCAPE '!'"
        # Code and math may contain literal text that looks like tags or link destinations.
        filters.append(f"({position} > 0 OR {match})" if ignore_inline_markup else match)
        # The database returns only a bounded excerpt, including for multi-megabyte notes.
        start = f"CASE WHEN {position} > 70 THEN {position} - 70 ELSE 1 END"
        title_position = "instr(lower(d.title), :q)" if sqlite else "strpos(lower(d.title), :q)"
        rows = tx.query(
            f"""SELECT d.task_id, d.file_name, d.title, d.note_type, d.modified_at,
            substr(d.content, {start}, 240) AS snippet,
            CAST(t.course_id AS text) AS container_course_id,
            CAST(t.folder_id AS text) AS container_folder_id
            FROM note_search_documents d
            LEFT JOIN task_jobs t ON t.clerk_user_id=:clerk_user_id AND t.id=d.task_id
            WHERE {" AND ".join(filters)}
            ORDER BY CASE WHEN {title_position} > 0 THEN 0 ELSE 1 END, d.modified_at DESC, d.title, d.task_id
            LIMIT :limit OFFSET :offset""",
            params,
        )
        has_more = len(rows) > limit
        rows = rows[:limit]
        if include_labels:
            course_names = _names(
                tx,
                clerk_user_id,
                sqlite,
                "courses",
                "course_ids",
                [row["container_course_id"] for row in rows if row["container_course_id"]],
            )
            folder_names = _names(
                tx,
                clerk_user_id,
                sqlite,
                "note_folders",
                "folder_ids",
                [row["container_folder_id"] for row in rows if row["container_folder_id"]],
            )
            for row in rows:
                row_course, row_folder = row.pop("container_course_id"), row.pop("container_folder_id")
                # `_names` only holds live containers, so a missing name is a trashed one.
                row["course_id"] = row_course if row_course in course_names else None
                row["course_name"] = course_names.get(row_course)
                row["folder_id"] = row_folder if row_folder in folder_names else None
                row["folder_name"] = folder_names.get(row_folder)
        else:
            for row in rows:
                row.pop("container_course_id")
                row.pop("container_folder_id")
    return {"results": rows, "has_more": has_more}


def delete_file(username: str, task_id: str, file_name: str):
    """Retire a removed file while retaining a renamed or regenerated replacement."""
    if task_id in paper_document_ids(username):
        return
    with _transaction() as tx:
        tx.execute(
            """UPDATE note_search_documents SET deleted=TRUE, content='', search_text=''
            WHERE username=:username AND task_id=CAST(:task_id AS text) AND file_name=:file_name""",
            {"username": username, "task_id": task_id, "file_name": file_name},
        )


def begin_update(username: str, task_id: str, file_name: str, *, independent: bool = False):
    """Persist repair intent before the independent storage write begins.

    `independent=True` commits on its own connection so the marker survives if the
    surrounding save transaction rolls back after the note file has changed.
    """
    if task_id in paper_document_ids(username):
        return
    with _transaction(independent=independent) as tx:
        tx.execute(
            """INSERT INTO note_search_documents
            (username, task_id, file_name, title, note_type, content, search_text, deleted, dirty)
            VALUES (:username, CAST(:task_id AS text), :file_name, '', :note_type, '', '', FALSE, TRUE)
            ON CONFLICT (username, task_id) DO UPDATE SET dirty=TRUE, backfill_failed_at=NULL WHERE excluded.note_type='markdown' OR note_search_documents.note_type <> 'markdown' OR note_search_documents.deleted=TRUE""",
            {
                "username": username,
                "task_id": task_id,
                "file_name": file_name,
                "note_type": "markdown" if file_name.lower().endswith(".md") else "html",
            },
        )
