"""Download of a stored cheat sheet: Markdown body, safe attachment file name, owner scoping."""

from __future__ import annotations

from urllib.parse import unquote

import pytest
from fastapi.testclient import TestClient

from app.cheatsheet.artifacts import SheetArtifacts, SheetMeta
from app.main import app

PREFIX = "/api/cheatsheets"
SHEET_ID = "20261215T120000-abcdef"


def seed_sheet(user: str, title: str, markdown: str = "# Sheet\n\nBody.\n", sheet_id: str = SHEET_ID) -> None:
    SheetArtifacts(user).save(
        SheetMeta(
            id=sheet_id,
            scope_type="note",
            scope_id="lecture",
            title=title,
            model="gpt-6-luna",
            created_at="2026-12-15T12:00:00Z",
            total_tokens=10,
            note_count=1,
            point_count=0,
            omitted_points=0,
            personalized=False,
            sources_truncated=False,
        ),
        markdown,
    )


@pytest.mark.parametrize(
    ("title", "expected_name", "expected_ascii"),
    [
        (
            '../TLB: "caches" / notes',
            "_TLB_ _caches_ _ notes.md",
            "_TLB_ _caches_ _ notes.md",
        ),
        ("量子笔记", "量子笔记.md", f"cheatsheet-{SHEET_ID}.md"),
    ],
)
def test_download_returns_markdown_and_a_safe_attachment_name(learner, title, expected_name, expected_ascii):
    markdown = "# TLB\n\n- caches translations\n"
    seed_sheet(learner.username, title, markdown)
    client = learner.client()

    response = client.get(f"{PREFIX}/{SHEET_ID}/download")

    assert response.status_code == 200
    assert response.text == markdown
    assert response.headers["content-type"].startswith("text/markdown")
    assert response.headers["x-content-type-options"] == "nosniff"
    header = response.headers["content-disposition"]
    header.encode("latin-1")
    assert header.startswith(f'attachment; filename="{expected_ascii}"; filename*=UTF-8\'\'')
    filename = unquote(header.split("filename*=UTF-8''", 1)[1])
    assert filename == expected_name


def test_another_user_and_anonymous_requests_cannot_download(learner, other_learner):
    seed_sheet(learner.username, "Private sheet")

    assert other_learner.client().get(f"{PREFIX}/{SHEET_ID}/download").status_code == 404
    assert TestClient(app).get(f"{PREFIX}/{SHEET_ID}/download").status_code == 401
