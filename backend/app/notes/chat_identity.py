"""Resolve browser-era Chat keys against the account's files, including recoverable notes."""

import json
from collections import defaultdict
from hashlib import sha256
from typing import Literal

from app.core.config import settings
from app.notes import search_index
from app.notes.note_helpers import NOTE_EXTENSIONS, _is_note_file, _sanitize_note_filename
from app.notes.note_history import (
    LEGACY_HISTORY_DIR,
    LegacySnapshot,
    fit_legacy_note_file,
    parse_legacy_snapshot,
)
from app.shared.document_ownership import (
    PAPER_CHAT_KEY_PREFIX,
    PAPER_READER_MARKDOWN_FILE,
    paper_document_ids,
)
from app.shared.user_paths import is_task_folder_name, task_storage_prefixes

NoteIdFormat = Literal["canonical", "stable"]


def paper_chat_key(task_id: str) -> str:
    """A task folder is one path segment, so this key cannot be a literal note task."""
    return f"{PAPER_CHAT_KEY_PREFIX}{task_id}"


def resolve_chat_key(
    username: str, clerk_user_id: str, key: str, key_format: NoteIdFormat | None
) -> str | None:
    """Interpret earlier clients' filename keys only when ownership is unique."""
    if key_format == "canonical":
        return key
    if not key.lower().endswith(NOTE_EXTENSIONS):
        return paper_chat_key(key) if key in paper_document_ids(username) else key
    aliases = chat_note_ids(username, clerk_user_id, requested_key=key)
    target = aliases.get(key, key)
    # A stable client already sent a literal task id or a PaperReader document key.
    if key_format == "stable" and target not in (key, paper_chat_key(key.removesuffix(f"-{PAPER_READER_MARKDOWN_FILE}"))):
        return None
    return target


def _fingerprint(key: str) -> str:
    return sha256(key.encode()).hexdigest()


def _claim_keys(tx, clerk_user_id: str, claims: dict[str, str | None]) -> list[dict]:
    """Record the owner of each key fingerprint in one statement; a null owner blocks the key.

    Ownership is monotone: a key keeps the first document that claims it, a second
    claimant makes it null for good, and a retry never reopens it. Returns the rows
    this statement wrote, in their stored state.
    """
    return tx.query(
        # A stable row order keeps concurrent scans from deadlocking.
        """INSERT INTO chat_note_conflicts (clerk_user_id, fingerprint, owner)
           SELECT CAST(:user AS text), claim.key, claim.value
           FROM jsonb_each_text(CAST(:claims AS jsonb)) AS claim
           ORDER BY claim.key
           ON CONFLICT (clerk_user_id, fingerprint) DO UPDATE SET owner=NULL
           WHERE chat_note_conflicts.owner IS NOT NULL
             AND chat_note_conflicts.owner IS DISTINCT FROM EXCLUDED.owner
           RETURNING fingerprint, owner""",
        {"user": clerk_user_id, "claims": json.dumps(claims)},
    )


def _remember_owners(
    clerk_user_id: str, owners: dict[str, set[str]], requested_key: str | None
) -> dict[str, str | None]:
    """Persist what this scan proved about each key, because the proof itself can expire.

    Version retention, edits and purges remove file names, so a surviving neighbor
    must not inherit a key that another document already claimed. The transaction
    is independent of the caller's, so a later cleanup failure keeps the record.
    """
    with search_index._transaction(independent=True) as tx:
        params = {"user": clerk_user_id}
        recorded = {
            row["fingerprint"]: row["owner"]
            for row in tx.query(
                "SELECT fingerprint, owner FROM chat_note_conflicts WHERE clerk_user_id=:user", params
            )
        }
        # An earlier scan may already have isolated a key before a neighbor disappeared.
        isolated = tx.query(
            """SELECT DISTINCT note_id FROM chat_conversations
               WHERE clerk_user_id=:user AND legacy_note_state='unresolved' AND note_id IS NOT NULL""",
            params,
        )
        for row in isolated:
            owners[row["note_id"]] = set()
        result: dict[str, str | None] = {}
        # A removed file can be absent from the inventory during a partial purge.
        # Its old key must not fall back to a literal id in resolve_chat_key.
        if requested_key and _fingerprint(requested_key) in recorded:
            result[requested_key] = None
        claims: dict[str, str | None] = {}
        claimed_keys: dict[str, str] = {}
        for key, ids in owners.items():
            digest = _fingerprint(key)
            owner = next(iter(ids)) if len(ids) == 1 else None
            claim = _fingerprint(owner) if owner is not None else None
            blocked = digest in recorded and recorded[digest] is None
            unique = claim is not None and not blocked and recorded.get(digest, claim) == claim
            result[key] = owner if unique else None
            if not blocked and (digest not in recorded or not unique):
                claims[digest] = claim if unique else None
                claimed_keys[digest] = key
        if claims:
            # A concurrent scan can claim a key after the read above.
            for row in _claim_keys(tx, clerk_user_id, claims):
                if row["owner"] is None:
                    result[claimed_keys[row["fingerprint"]]] = None
        return result


def chat_note_ids(
    username: str, clerk_user_id: str, *, requested_key: str | None = None
) -> dict[str, str | None]:
    """Map complete historical keys to stable IDs. A null value records a real collision."""
    from app.document_parsing.unfinished_folders import task_folder_inventory

    papers = paper_document_ids(username)
    owners: dict[str, set[str]] = defaultdict(set)
    for paper in papers:
        key = f"{paper}-{PAPER_READER_MARKDOWN_FILE}"
        owners[key].add(paper_chat_key(paper))

    def add(task_id: str, file_name: str) -> None:
        if task_id not in papers and _is_note_file(file_name):
            owners[f"{task_id}-{file_name}"].add(task_id)

    # The search projection can be cold, partially backfilled or tombstoned. Inventory
    # covers all three task layouts and retains trash until the files are actually purged.
    inventory = task_folder_inventory(username, include_note_history=True)
    if settings.PERSISTENCE_BACKEND.strip().lower() == "data_api" and settings.S3_LEGACY_BUCKET_NAME:
        from app.notes.routes import find_claimed_legacy_namespace

        claim = find_claimed_legacy_namespace(clerk_user_id)
        if claim:
            claimed = task_folder_inventory(
                claim.owner_key, bucket_name=settings.S3_LEGACY_BUCKET_NAME, region_name=settings.S3_LEGACY_REGION
            )
            for task_id, files in claimed.items():
                inventory.setdefault(task_id, set()).update(files)

    snapshots: dict[str, list[LegacySnapshot]] = defaultdict(list)
    for task_id, files in inventory.items():
        if task_id in papers:
            continue
        for name in files:
            if "/" not in name:
                add(task_id, name)
            elif name.startswith(LEGACY_HISTORY_DIR + "/"):
                snapshot = parse_legacy_snapshot(name.partition("/")[2])
                if snapshot:
                    snapshots[task_id].append(snapshot)

    # note.final retains the basename of each version, including name-only changes and
    # migrated legacy snapshots. Read the distinct metadata in one account-scoped query.
    roots = {f"root{i}": root for i, root in enumerate(task_storage_prefixes(username))}
    version_queries = [
        f"""SELECT substr(workspace, length(:{param}) + 1) AS task_id,
                   validation_report->>'file_name' AS file_name,
                   validation_report->>'migrated_from' AS migrated_from
            FROM artifacts WHERE kind='note.final' AND key='note'
            AND status IN ('accepted', 'superseded')
            AND substr(workspace, 1, length(:{param}))=:{param}
            AND validation_report->>'file_name' IS NOT NULL"""
        for param in roots
    ]
    with search_index._transaction() as tx:
        versions = tx.query(" UNION ".join(version_queries), roots)
        documents = tx.query(
            """SELECT task_id, file_name FROM note_search_documents
               WHERE username=:username AND deleted=FALSE AND dirty=FALSE""",
            {"username": username},
        )
        tasks = tx.query(
            """SELECT id AS task_id, short_id,
                      CASE WHEN result->>'exported_from_conversation' IS NOT NULL THEN display_name END AS export_title
               FROM task_jobs WHERE clerk_user_id=:user
               UNION ALL SELECT task_id, NULL, NULL FROM note_trash WHERE clerk_user_id=:user""",
            {"user": clerk_user_id},
        )
    task_ids = set(inventory)
    artifact_names: dict[str, set[str]] = defaultdict(set)
    for version in versions:
        task_id = version["task_id"]
        if is_task_folder_name(task_id):
            task_ids.add(task_id)
            artifact_names[task_id].add(version["file_name"])
            # A migrated version carries its snapshot's spelling, which may be shortened.
            migrated = parse_legacy_snapshot((version["migrated_from"] or "").rpartition("/")[2])
            if migrated:
                snapshots[task_id].append(migrated)
            else:
                add(task_id, version["file_name"])
    for task_id, history in snapshots.items():
        for snapshot in history:
            # A shortened snapshot basename is a storage detail, not a second file alias.
            prefix_bytes = len(snapshot.filename.removesuffix(snapshot.note_file).encode())
            if any(
                name != snapshot.note_file and fit_legacy_note_file(name, prefix_bytes) == snapshot.note_file
                for name in artifact_names[task_id]
            ):
                continue
            add(task_id, snapshot.note_file)
    for doc in documents:
        task_ids.add(doc["task_id"])
        add(doc["task_id"], doc["file_name"])
    for task in tasks:
        task_ids.add(task["task_id"])
        if task["short_id"]:
            task_ids.add(task["short_id"])
        # The export job records the title used by create_markdown_note, even after
        # the first filename has aged out of the bounded snapshot history.
        if task["export_title"]:
            add(task["task_id"], _sanitize_note_filename(task["export_title"]))
    # A literal task id can itself have a Markdown or HTML suffix.
    for task_id in task_ids:
        if task_id.lower().endswith(NOTE_EXTENSIONS):
            owners[task_id].add(task_id)
    return _remember_owners(clerk_user_id, owners, requested_key)


def migrate_chat_note_ids(
    username: str, clerk_user_id: str, *, retiring_key: str | None = None
) -> None:
    """Finish the schema migration once per account, while storage is available.

    A failed scan leaves every key pending. A purge scans first, which records the
    owner of every alias while the document's files still prove it.
    """
    params = {"user": clerk_user_id}
    with search_index._transaction() as tx:
        pending = tx.query(
            """SELECT DISTINCT note_id FROM chat_conversations
               WHERE clerk_user_id=:user AND legacy_note_state='pending'""",
            params,
        )
    if not pending and retiring_key is None:
        return

    # A browser may first connect after the purge, without any server-side history.
    file_keys = {row["note_id"] for row in pending if row["note_id"].lower().endswith(NOTE_EXTENSIONS)}
    ids = chat_note_ids(username, clerk_user_id) if file_keys or retiring_key is not None else {}
    papers = paper_document_ids(username) if len(file_keys) < len(pending) else set()
    with search_index._transaction(independent=retiring_key is not None) as tx:
        for row in pending:
            original = row["note_id"]
            if original in file_keys:
                target = ids.get(original)
            else:
                target = paper_chat_key(original) if original in papers else original
            tx.execute(
                """UPDATE chat_conversations
                   SET note_id=CAST(:target AS text), legacy_note_state=:state
                   WHERE clerk_user_id=:user AND note_id=CAST(:original AS text) AND legacy_note_state='pending'""",
                {**params, "original": original, "target": target or original, "state": None if target else "unresolved"},
            )


def retire_chat_aliases(clerk_user_id: str, retiring_key: str) -> None:
    """Block every key of a purged document, including names that storage no longer holds.

    Paper deletion calls this inside its lock transaction, and bulk cleanup can still
    fail there, so the block commits on its own.
    """
    with search_index._transaction(independent=True) as tx:
        tx.execute(
            """UPDATE chat_note_conflicts SET owner=NULL
               WHERE clerk_user_id=:user AND owner=:owner""",
            {"user": clerk_user_id, "owner": _fingerprint(retiring_key)},
        )
