"""Trash endpoints run their blocking database and storage work outside the event loop."""

from __future__ import annotations

import asyncio
from unittest.mock import patch

import pytest


@pytest.mark.parametrize(
    ("method", "path", "method_name", "result"),
    [
        ("GET", "/api/html_notes/trash/", "list_trash", []),
        ("POST", "/api/html_notes/trash/note/one/restore", "restore", True),
        ("DELETE", "/api/html_notes/trash/note/one", "purge_item", True),
        ("DELETE", "/api/html_notes/trash/", "empty_trash", (0, [])),
    ],
)
def test_trash_routes_run_blocking_work_outside_the_event_loop(
    authenticated_client, method, path, method_name, result
):
    seen: dict[str, bool] = {}

    def fake(*_args, **_kwargs):
        try:
            asyncio.get_running_loop()
            seen["inside_event_loop"] = True
        except RuntimeError:
            seen["inside_event_loop"] = False
        return result

    with (
        patch(f"app.notes.trash_routes.trash.{method_name}", side_effect=fake),
        patch("app.notes.trash_routes._purge_expired_in_background", return_value=None),
    ):
        response = authenticated_client.request(method, path)

    assert response.status_code == 200
    assert seen == {"inside_event_loop": False}
