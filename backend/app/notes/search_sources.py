"""One source function per result type behind `GET /api/search`.

Every source reuses the query its own domain already exposes, so the search never
re-implements ownership, trash rules or ranking:

- notes: `notes.search_index`, the persistent keyword projection
- folders and courses: the note folder and course list routes plus `paper_reader.folder_store`
- knowledge points: `learning.store.search_points`
- conversations: `chat.service.search_conversations` (title only, never message bodies)
- papers: `paper_reader.storage_service.list_paper_reader_documents` (title only, no PDF read)

Each source takes `(user, query, filters, cursor, limit)`, fetches `limit + 1` rows from
`cursor`, and returns one `SearchGroup`.
"""

from collections.abc import Callable
from dataclasses import dataclass, field
from datetime import UTC, datetime
from typing import Any, Literal

from app.auth.dependencies import CurrentUser
from app.notes import search_backfill, search_index
from app.notes.chat_identity import migrate_chat_note_ids, paper_chat_key
from app.notes.search_filters import DateRange, as_naive_utc
from app.shared.document_ownership import paper_document_ids

#: The groups the search can return, in the order the panel shows them.
GROUP_ORDER: tuple[str, ...] = ("note", "folder", "knowledge", "conversation", "paper", "course")

#: The filters each group can honour. An active filter outside that set leaves the group out of
#: the response instead of returning hits the filter never touched, so a filter never lies.
FILTER_APPLICABILITY: dict[str, frozenset[str]] = {
    "note": frozenset({"course", "folder", "note", "date"}),
    "folder": frozenset({"course", "date"}),
    "knowledge": frozenset({"date"}),
    "conversation": frozenset({"course", "folder", "note", "date"}),
    "paper": frozenset({"course", "folder", "date"}),
    "course": frozenset({"course", "date"}),
}


@dataclass(frozen=True)
class SearchFilters:
    """The unified filter set: containers narrow the search, `dates` narrows the modification time."""

    course_id: str | None = None
    folder_id: str | None = None
    note_id: str | None = None
    dates: DateRange = field(default_factory=DateRange)

    def active(self) -> set[str]:
        applied = set()
        if self.course_id is not None:
            applied.add("course")
        if self.folder_id is not None:
            applied.add("folder")
        if self.note_id is not None:
            applied.add("note")
        if self.dates.active:
            applied.add("date")
        return applied

    def unsupported_by(self, group: str) -> set[str]:
        """The active filters this group cannot honour; a non-empty set skips the group."""
        return self.active() - FILTER_APPLICABILITY[group]


@dataclass
class SearchGroup:
    """One type's page of hits, or the reason the type is absent."""

    type: str
    items: list[dict[str, Any]] = field(default_factory=list)
    next_cursor: int | None = None
    status: Literal["ok", "failed", "skipped"] = "ok"
    #: Only the note group reports this: its keyword projection can still be filling up.
    index_status: str | None = None

    def as_dict(self) -> dict[str, Any]:
        payload: dict[str, Any] = {"type": self.type, "status": self.status, "items": self.items}
        if self.status == "ok":
            payload["next_cursor"] = self.next_cursor
        if self.index_status is not None:
            payload["index_status"] = self.index_status
        return payload


def _page(
    group_type: str,
    fetched: list[Any],
    cursor: int,
    limit: int,
    project: Callable[[Any], dict[str, Any]],
) -> SearchGroup:
    """Turn `limit + 1` fetched rows into one page and the cursor the next page starts at."""
    shown = fetched[:limit]
    return SearchGroup(
        group_type,
        [project(row) for row in shown],
        cursor + len(shown) if len(fetched) > limit and shown else None,
    )


def resolve_note_scope(user: CurrentUser, raw_id: str) -> tuple[str, str | None] | None:
    """Resolve the workbench's note reference, filling the index until it can answer.

    A cold index must never answer a known real anchor with a fake empty page: each round
    indexes another slice of the library, prioritising a pure-id anchor, until the reference
    resolves or everything is indexed.
    """
    resolved = search_index.resolve_note_reference(user.username, user.clerk_user_id, raw_id)
    while resolved is None:
        ready, remaining, _ = search_backfill.backfill(user, raw_id)
        resolved = search_index.resolve_note_reference(user.username, user.clerk_user_id, raw_id)
        if resolved is not None or ready or remaining == 0:
            break
    return resolved


def search_notes(
    user: CurrentUser, q: str, filters: SearchFilters, cursor: int, limit: int, knowledge_service: Any = None
) -> SearchGroup:
    """Keyword hits in the caller's notes, each carrying the course and folder it lives in."""
    from fastapi import HTTPException

    scoped = filters.note_id is not None
    anchor_task_id: str | None = filters.note_id
    anchor_file_name = None
    if anchor_task_id is not None:
        # A composite `<task_id>-<file_name>` reference resolves against the user's real notes
        # so a shared prefix cannot scope the search to another note.
        resolved = resolve_note_scope(user, anchor_task_id)
        if resolved is None:
            raise HTTPException(404, "Note not found")
        anchor_task_id, anchor_file_name = resolved
    ready, _, anchor_pending = search_backfill.backfill(user, anchor_task_id)
    if scoped and anchor_pending:
        # The note the search is scoped to is not in the projection yet, so it has no hits to show.
        return SearchGroup("note", [], None, index_status="building")
    # An index that is still filling cannot honor a page offset earned against an earlier
    # ranking, so while it builds the group pages from the start and issues no cursor.
    offset = cursor if ready else 0
    found = search_index.search(
        user.username,
        user.clerk_user_id,
        q,
        "file" if scoped else "all",
        anchor_task_id,
        anchor_file_name if scoped else None,
        offset,
        limit,
        course_id=filters.course_id,
        folder_id=filters.folder_id,
        modified_after=filters.dates.after,
        modified_before=filters.dates.before,
        include_labels=True,
    )
    # The projection pages internally: `results` holds at most `limit` rows and `has_more`
    # says a next page exists, so the cursor advances by what this page actually shows.
    shown = found["results"][:limit]
    next_cursor = offset + len(shown) if ready and found["has_more"] and shown else None
    return SearchGroup(
        "note",
        [
            {
                "type": "note",
                "id": f"{row['task_id']}/{row['file_name']}",
                "title": row["title"],
                "snippet": row["snippet"],
                "task_id": row["task_id"],
                "file_name": row["file_name"],
                "note_type": row["note_type"],
                "course_id": row.get("course_id"),
                "course_name": row.get("course_name"),
                "folder_id": row.get("folder_id"),
                "folder_name": row.get("folder_name"),
                "updated_at": _epoch_iso(row.get("modified_at")),
            }
            for row in shown
        ],
        next_cursor,
        index_status="ready" if ready else "building",
    )


@dataclass
class _FolderHit:
    """One searchable folder from either subsystem, in the shape the folder group projects."""

    id: str
    name: str
    kind: Literal["note", "paper"]
    course_id: str | None
    updated_at: str | datetime | None


def _naive_utc(value: str | datetime | None) -> datetime | None:
    """Read a folder timestamp from either backend as naive UTC, for sorting and date bounds."""
    if isinstance(value, datetime):
        return value.astimezone(UTC).replace(tzinfo=None) if value.tzinfo else value
    return as_naive_utc(value)


def _iso_timestamp(value: str | datetime | None) -> str:
    """Serialize a folder timestamp of either backend as ISO 8601."""
    if isinstance(value, datetime):
        return value.isoformat()
    return str(value or "")


def search_folders(
    user: CurrentUser, q: str, filters: SearchFilters, cursor: int, limit: int, knowledge_service: Any = None
) -> SearchGroup:
    """Note and paper folders whose own name matches, including the empty ones.

    A folder is a place the reader can go, so it is a hit of its own: one name in two courses
    yields two hits, each labelled with its kind and course. A note folder carries its note
    count, a paper folder its paper count.
    """
    from app.notes import course_routes, folder_routes, trash
    from app.paper_reader import folder_store

    term = q.casefold()
    courses = {course.id: course.name for course in course_routes.list_courses(user)}

    def matches(folder: _FolderHit) -> bool:
        return (
            term in folder.name.casefold()
            and (filters.course_id is None or (filters.course_id or None) == folder.course_id)
            and filters.dates.contains_naive(_naive_utc(folder.updated_at))
        )

    note_folders = [
        _FolderHit(folder.id, folder.name, "note", folder.course_id, folder.updated_at)
        for folder in folder_routes.list_folders(user)
    ]
    paper_folders = [
        _FolderHit(folder.id, folder.name, "paper", folder.course_id, folder.updated_at)
        for folder in folder_store.list_folders(user.clerk_user_id)
    ]
    matched = [folder for folder in note_folders if matches(folder)] + [
        folder for folder in trash.visible_folders(user, paper_folders) if matches(folder)
    ]
    matched.sort(key=lambda folder: _naive_utc(folder.updated_at) or datetime.min, reverse=True)
    # The note count reads the keyword projection, so it appears only once that index is complete.
    index_ready = search_index.indexed_tasks(user.username)[0]
    note_counts = search_index.folder_note_counts(
        user.username,
        user.clerk_user_id,
        [folder.id for folder in matched if folder.kind == "note"],
    )
    paper_counts: dict[str, int] = {}
    if any(folder.kind == "paper" for folder in matched):
        from app.paper_reader.document_routes import collect_paper_items

        for paper in collect_paper_items(user):
            if paper.folder_id:
                paper_counts[paper.folder_id] = paper_counts.get(paper.folder_id, 0) + 1

    def project(folder: _FolderHit) -> dict[str, Any]:
        item: dict[str, Any] = {
            "type": "folder",
            "id": folder.id,
            "title": folder.name,
            "folder_kind": folder.kind,
            "course_id": folder.course_id,
            "course_name": courses.get(str(folder.course_id)) if folder.course_id else None,
            "updated_at": _iso_timestamp(folder.updated_at),
        }
        if folder.kind == "note":
            # Zero is a real answer: an empty folder is still a place the reader can go to.
            item["note_count"] = note_counts.get(folder.id, 0) if index_ready else None
        else:
            item["paper_count"] = paper_counts.get(folder.id, 0)
        return item

    return _page(
        "folder",
        matched[cursor : cursor + limit + 1],
        cursor,
        limit,
        project,
    )


def search_courses(
    user: CurrentUser, q: str, filters: SearchFilters, cursor: int, limit: int, knowledge_service: Any = None
) -> SearchGroup:
    """Courses whose name matches; a hit opens the course page.

    The course filter is the course group's own: filtering by a course narrows the group to
    that course, so a search for its name with the filter on still reaches it.
    """
    from app.notes import course_routes

    term = q.casefold()
    matched = [
        course
        for course in course_routes.list_courses(user)
        if term in course.name.casefold()
        and (filters.course_id is None or (filters.course_id or None) == course.id)
        and filters.dates.contains_naive(as_naive_utc(course.updated_at))
    ]
    matched.sort(key=lambda course: as_naive_utc(course.updated_at) or datetime.min, reverse=True)
    return _page(
        "course",
        matched[cursor : cursor + limit + 1],
        cursor,
        limit,
        lambda course: {"type": "course", "id": course.id, "title": course.name, "updated_at": course.updated_at},
    )


def search_knowledge(
    user: CurrentUser,
    q: str,
    filters: SearchFilters,
    cursor: int,
    limit: int,
    knowledge_service: Any = None,
) -> SearchGroup:
    """Knowledge points whose term or definition matches, in the term order of `/knowledge`."""
    from app.learning.knowledge_backend import get_knowledge_service
    from app.learning.store import PointQuery

    service = knowledge_service or get_knowledge_service()
    page = service.search_points(
        user.clerk_user_id,
        PointQuery(
            text=q,
            updated_after=filters.dates.lower_utc(),
            updated_before=filters.dates.upper_utc(),
            limit=limit + 1,
            offset=cursor,
        ),
    )
    return _page(
        "knowledge",
        page.items,
        cursor,
        limit,
        lambda view: {
            "type": "knowledge",
            "id": view.summary.id,
            "title": view.summary.term,
            "snippet": view.summary.definition_excerpt,
            "kind": view.summary.kind.value,
            "mastery": view.summary.mastery,
            "updated_at": view.summary.updated_at.isoformat(),
        },
    )


def _register_storage_only_chat_notes(user: CurrentUser) -> None:
    """Supply navigation for unindexed chats before applying filters and pagination."""
    from app.notes.routes import list_user_notes

    with search_index._transaction() as tx:
        rows = tx.query(
            """SELECT DISTINCT c.note_id FROM chat_conversations c
               WHERE c.clerk_user_id=:subject AND c.deleted_at IS NULL AND c.legacy_note_state IS NULL
                 AND c.note_id IS NOT NULL AND c.note_id NOT LIKE '%/%'
                 AND NOT EXISTS (SELECT 1 FROM note_search_documents d
                                 WHERE d.username=:username AND d.task_id=c.note_id)
                 AND NOT EXISTS (SELECT 1 FROM task_jobs t WHERE t.clerk_user_id=:subject
                                 AND (t.id=c.note_id OR t.short_id=c.note_id))
                 AND NOT EXISTS (SELECT 1 FROM note_trash n
                                 WHERE n.clerk_user_id=:subject AND n.task_id=c.note_id)""",
            {"subject": user.clerk_user_id, "username": user.username},
        )
    missing = {row["note_id"] for row in rows}
    if missing:
        search_index.begin_updates(
            user.username,
            [(note.task_id, note.file_name) for note in list_user_notes(user) if note.task_id in missing],
            only_missing=True,
        )


def search_conversations(
    user: CurrentUser, q: str, filters: SearchFilters, cursor: int, limit: int, knowledge_service: Any = None
) -> SearchGroup:
    """Conversations whose title matches, newest activity first."""
    from app.chat.service import conversation_service
    from app.persistence.chat import ContainerPapers, ConversationSearch, title_pattern

    migrate_chat_note_ids(user.username, user.clerk_user_id)
    _register_storage_only_chat_notes(user)
    # Every query needs the paper ids to tell a paper's conversation from a note's one.
    papers = paper_document_ids(user.username)
    paper_keys = {paper_chat_key(task_id): task_id for task_id in papers}
    anchor_task_id: str | None = None
    note_paper_forms: tuple[str, ...] = ()
    if filters.note_id is not None:
        raw = filters.note_id
        if raw in papers:
            raw = paper_chat_key(raw)
        if raw not in paper_keys:
            resolved = search_index.resolve_note_reference(user.username, user.clerk_user_id, raw)
            if resolved is None:
                return SearchGroup("conversation", [], None)
            raw = resolved[0]
        if raw in paper_keys:
            note_paper_forms = (raw,)
        else:
            anchor_task_id = raw
    paper_courses = ContainerPapers()
    paper_folders = ContainerPapers()
    if filters.course_id is not None or filters.folder_id is not None:
        from app.paper_reader.document_routes import collect_paper_items

        # A paper chat shares its paper's course and folder visibility.
        items = collect_paper_items(user)
        if filters.course_id is not None:
            paper_courses = ContainerPapers(
                matching=tuple(
                    paper_chat_key(paper.task_id)
                    for paper in items
                    if filters.course_id and paper.course_id == filters.course_id
                ),
                contained=tuple(
                    paper_chat_key(paper.task_id) for paper in items if paper.course_id
                ),
            )
        if filters.folder_id is not None:
            paper_folders = ContainerPapers(
                matching=tuple(
                    paper_chat_key(paper.task_id)
                    for paper in items
                    if filters.folder_id and paper.folder_id == filters.folder_id
                ),
                contained=tuple(
                    paper_chat_key(paper.task_id) for paper in items if paper.folder_id
                ),
            )
    summaries = conversation_service.search_conversations(
        user.clerk_user_id,
        ConversationSearch(
            pattern=title_pattern(q),
            username=user.username,
            anchor_task_id=anchor_task_id,
            note_paper_forms=note_paper_forms,
            paper_courses=paper_courses,
            paper_folders=paper_folders,
            course_id=filters.course_id,
            folder_id=filters.folder_id,
            updated_after=filters.dates.lower_naive(),
            updated_before=filters.dates.upper_naive(),
            limit=limit,
            offset=cursor,
        ),
    )

    def navigation(summary: Any) -> tuple[str | None, str | None]:
        """The (note_id, note_kind) to return: a pure task or paper id the client can open, else null."""
        stored = summary.conversation.note_id
        if stored is not None and stored in paper_keys:
            return paper_keys[stored], "paper"
        resolved = summary.note_task_id
        if summary.note_task_exists and resolved is not None:
            return resolved, "note"
        # The linked document is gone, so the conversation has no place to open.
        return None, None

    def project(summary: Any) -> dict[str, Any]:
        note_id, note_kind = navigation(summary)
        return {
            "type": "conversation",
            "id": summary.conversation.id,
            "title": summary.conversation.title,
            "note_id": note_id,
            # A paper's conversation opens in the paper reader; every other one opens in the workbench.
            "note_kind": note_kind,
            "message_count": summary.message_count,
            "updated_at": summary.conversation.updated_at.isoformat(),
        }

    return _page("conversation", summaries, cursor, limit, project)


def search_papers(
    user: CurrentUser, q: str, filters: SearchFilters, cursor: int, limit: int, knowledge_service: Any = None
) -> SearchGroup:
    """Uploaded papers whose display name matches, newest first; the body stays in storage.

    Course and folder visibility is the paper list's own: a course or folder that is gone
    leaves its papers uncategorized and unfiled, so they stay findable and a filter on the
    deleted container keeps nothing.
    """
    from app.notes import course_routes
    from app.paper_reader import folder_store
    from app.paper_reader.document_routes import collect_paper_items

    term = q.casefold()
    dates = filters.dates
    courses = {course.id: course.name for course in course_routes.list_courses(user)}
    # A paper whose folder is not a live paper folder reads as unfiled.
    folders = {folder.id: folder.name for folder in folder_store.list_folders(user.clerk_user_id)}

    def live_folder_id(document: Any) -> str | None:
        return document.folder_id if document.folder_id in folders else None

    matched = sorted(
        (
            document
            for document in collect_paper_items(user)
            if term in document.display_name.casefold()
            and (filters.course_id is None or (filters.course_id or None) == document.course_id)
            and (filters.folder_id is None or (filters.folder_id or None) == live_folder_id(document))
            and (dates.after is None or document.mtime >= dates.after)
            and (dates.before is None or document.mtime < dates.before)
        ),
        key=lambda document: document.mtime,
        reverse=True,
    )

    def project(document: Any) -> dict[str, Any]:
        folder_id = live_folder_id(document)
        return {
            "type": "paper",
            "id": document.task_id,
            "title": document.display_name,
            "course_id": document.course_id,
            "course_name": courses.get(str(document.course_id)) if document.course_id else None,
            "folder_id": folder_id,
            "folder_name": folders.get(folder_id) if folder_id else None,
            "updated_at": _epoch_iso(document.mtime),
        }

    return _page(
        "paper",
        matched[cursor : cursor + limit + 1],
        cursor,
        limit,
        project,
    )


def _epoch_iso(value: float | int | str | None) -> str | None:
    if value is None:
        return None
    return datetime.fromtimestamp(int(float(value)), tz=UTC).isoformat()


SOURCES: dict[str, Callable[..., SearchGroup]] = {
    "note": search_notes,
    "folder": search_folders,
    "knowledge": search_knowledge,
    "conversation": search_conversations,
    "paper": search_papers,
    "course": search_courses,
}
