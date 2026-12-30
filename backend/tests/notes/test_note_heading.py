"""The sidebar can distinguish notes that share the default filename."""

from unittest.mock import Mock

import pytest
from sqlalchemy import text

from app.core.db import engine
from app.notes import note_helpers, note_store, routes, search_index
from app.notes.heading import extract_heading


@pytest.mark.parametrize(
    ("markdown", "expected"),
    [
        ("\ufeff---\r\n# YAML\r\n---\r\n## Intro\r\n  # First ###\n# Second", "First"),
        ("````md\n# Code\n```\n# Still code\n````\n~~~\n# More code\n~~~\n# Text", "Text"),
        ("# **力学**  _示例_ `x_y` [链接](https://example.com) $a_b*c*$", "力学 示例 x_y 链接 a_b*c*"),
        ("# ![**图**](picture.png) [C#][ref] <em>入门</em>\n\n[ref]: /course", "图 C# 入门"),
        ("No heading\n===\n> # Quote\n    # Indent\n## H2\n#no-space\n~~~\n# Code", ""),
        ("# " + "长" * 205, "长" * 200),
    ],
)
def test_extract_heading(markdown, expected):
    assert extract_heading(markdown) == expected


@pytest.fixture
def tasks(tmp_path, monkeypatch):
    monkeypatch.setattr(routes, "_use_object_storage", lambda: False)
    monkeypatch.setattr(routes, "get_user_tasks_dir", lambda username: str(tmp_path))
    monkeypatch.setattr(note_helpers, "_use_object_storage", lambda: False)
    monkeypatch.setattr(note_helpers, "resolve_user_task_folder", lambda username, task_id: str(tmp_path / task_id))
    return tmp_path


def _list(client):
    response = client.get("/api/html_notes/list")
    assert response.status_code == 200
    return {item["task_id"]: item for item in response.json()}


def test_save_and_edit_refresh_heading_without_changing_display_name(
    authenticated_client, created_test_user, tasks, monkeypatch
):
    task = "heading-save"
    (tasks / task).mkdir()
    for source, heading in [("import", "初稿"), ("edit", "终稿")]:
        content = f"## 引言\n\n# **{heading}**\n\n正文"
        note_store.save_note(created_test_user, task, content, source=source, file_name="lesson.md")
        with monkeypatch.context() as patch:
            read = Mock()
            patch.setattr(note_helpers, "_read_file_content", read)
            item = _list(authenticated_client)[task]
            read.assert_not_called()
        assert item["heading"] == heading
        assert item["display_name"] == "lesson"
        assert (tasks / task / "lesson.md").read_text() == content


def test_historical_headings_are_cached_including_absence(authenticated_client, created_test_user, tasks, monkeypatch):
    for task, content in {
        "missing": "# New",
        "dirty": "# Repaired",
        "legacy": "# Existing",
        "empty": "## Section",
        "named": "# Named",
    }.items():
        (tasks / task).mkdir()
        (tasks / task / ("named.md" if task == "named" else "note.md")).write_text(content)
    search_index.upsert_note(created_test_user, "dirty", "note.md", "# Stale")
    search_index.begin_update(created_test_user, "dirty", "note.md")
    search_index.upsert_note(created_test_user, "legacy", "note.md", "# Existing", modified_at=123)
    with engine.begin() as connection:
        connection.execute(
            text("UPDATE note_search_documents SET heading=NULL WHERE username=:user AND task_id='legacy'"),
            {"user": created_test_user},
        )
    read = Mock(wraps=note_helpers._read_file_content)
    monkeypatch.setattr(note_helpers, "_read_file_content", read)
    for _ in range(2):
        listing = _list(authenticated_client)
        assert {task: item["heading"] for task, item in listing.items()} == {
            "missing": "New",
            "dirty": "Repaired",
            "legacy": "Existing",
            "empty": None,
            "named": None,
        }
        assert read.call_count == 4
    with engine.begin() as connection:
        rows = connection.execute(
            text("SELECT task_id, modified_at, heading FROM note_search_documents WHERE username=:user"),
            {"user": created_test_user},
        )
        cached = {task: (mtime, heading) for task, mtime, heading in rows}
    assert cached["legacy"] == (123, "Existing")
    assert cached["missing"] == (int(listing["missing"]["mtime"]), "New")
    assert cached["empty"][1] == ""


def test_read_failure_counts_toward_the_limit_and_preserves_the_list(authenticated_client, tasks, monkeypatch):
    for i in range(21):
        task = tasks / f"heading-{i}"
        task.mkdir()
        (task / "note.md").write_text("# Pending")
    read = Mock(side_effect=OSError("unavailable"))
    monkeypatch.setattr(note_helpers, "_read_file_content", read)
    items = _list(authenticated_client)
    assert len(items) == 21
    assert all(item["heading"] is None for item in items.values())
    assert read.call_count == 20


def test_same_task_id_has_private_headings(client, tasks):
    from app.auth.service import create_access_token
    from app.core.config import settings
    from tests.conftest import create_user, delete_user

    task = tasks / "shared-id"
    task.mkdir()
    (task / "note.md").write_text("# Unused")
    users = {"heading-alice": "Alice", "heading-bob": "Bob"}
    try:
        for username, heading in users.items():
            create_user(username)
            search_index.upsert_note(username, task.name, "note.md", f"# {heading}")
        for username, heading in users.items():
            token = create_access_token(clerk_user_id=f"clerk_{username}", username=username)
            client.cookies.set(settings.AUTH_COOKIE_NAME, token)
            assert _list(client)[task.name]["heading"] == heading
    finally:
        for username in users:
            search_index.delete_user(username)
            delete_user(username)


def test_heading_query_failure_preserves_the_list(authenticated_client, tasks, monkeypatch):
    task = tasks / "heading-outage"
    task.mkdir()
    (task / "note.md").write_text("# Pending")
    monkeypatch.setattr(search_index, "indexed_headings", Mock(side_effect=RuntimeError("database unavailable")))
    read = Mock()
    monkeypatch.setattr(note_helpers, "_read_file_content", read)
    assert _list(authenticated_client)[task.name]["heading"] is None
    read.assert_not_called()


def test_tombstones_and_html_have_no_heading(authenticated_client, created_test_user, tasks, monkeypatch):
    for task, name in [("deleted", "note.md"), ("html", "note.html")]:
        (tasks / task).mkdir()
        (tasks / task / name).write_text("# Hidden")
        search_index.upsert_note(created_test_user, task, name, "# Hidden")
    search_index.delete_note(created_test_user, "deleted")
    read = Mock()
    monkeypatch.setattr(note_helpers, "_read_file_content", read)
    items = _list(authenticated_client)
    assert items["deleted"]["heading"] is None
    assert items["html"]["heading"] is None
    read.assert_not_called()
