"""Search ranking: title matches first, then the most recently modified note."""

import uuid
from unittest.mock import Mock

from app.notes import search_index


def _search(owner: str, q: str, offset: int = 0, limit: int = 20) -> dict:
    return search_index.search(owner, "clerk_rank", q, "all", None, None, offset, limit)


def test_title_matches_rank_before_body_matches_then_most_recent_first():
    owner = f"rank-{uuid.uuid4().hex[:8]}"
    search_index.upsert_note(owner, "body-new", "Aardvark.md", "entropy appears in the body", modified_at=300)
    search_index.upsert_note(owner, "title-old", "Entropy basics.md", "an introduction", modified_at=100)
    search_index.upsert_note(owner, "title-new", "Zeta Entropy.md", "a later chapter", modified_at=200)
    search_index.upsert_note(owner, "body-old", "Bravo.md", "entropy again", modified_at=50)
    try:
        full = _search(owner, "ENTROPY")
        expected = ["title-new", "title-old", "body-new", "body-old"]
        assert [r["task_id"] for r in full["results"]] == expected

        first = _search(owner, "entropy", offset=0, limit=2)
        second = _search(owner, "entropy", offset=2, limit=2)
        assert first["has_more"] is True
        assert second["has_more"] is False
        assert [r["task_id"] for r in first["results"] + second["results"]] == expected
    finally:
        search_index.delete_user(owner)


def test_a_new_write_moves_the_note_ahead_of_older_equal_matches():
    owner = f"rank-{uuid.uuid4().hex[:8]}"
    search_index.upsert_note(owner, "stale", "Stale.md", "shared keyword", modified_at=10)
    search_index.upsert_note(owner, "fresh", "Fresh.md", "shared keyword")
    try:
        assert [r["task_id"] for r in _search(owner, "keyword")["results"]] == ["fresh", "stale"]
        search_index.upsert_note(owner, "stale", "Stale.md", "shared keyword edited", modified_at=2_000_000_000)
        assert [r["task_id"] for r in _search(owner, "keyword")["results"]] == ["stale", "fresh"]
    finally:
        search_index.delete_user(owner)


def test_historical_backfill_keeps_the_storage_mtime(authenticated_client, created_test_user, monkeypatch):
    from app.notes import note_helpers, routes
    from app.notes.note_helpers import NoteItem

    notes = [
        NoteItem(task_id="hist-old", file_name="Old.md", mtime=1_000, size=5),
        NoteItem(task_id="hist-new", file_name="New.md", mtime=2_000, size=5),
    ]
    monkeypatch.setattr(routes, "list_user_notes", Mock(return_value=notes))
    monkeypatch.setattr(note_helpers, "_read_file_content", lambda *args, **kwargs: "marker text")
    response = authenticated_client.get("/api/html_notes/search", params={"q": "marker", "scope": "all"})
    assert response.status_code == 200
    assert [r["task_id"] for r in response.json()["results"]] == ["hist-new", "hist-old"]
