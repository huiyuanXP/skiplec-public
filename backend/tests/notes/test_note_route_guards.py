"""Every note document route passes through the shared notes ownership guard."""

from __future__ import annotations

from collections.abc import Iterator
from typing import Any

from app.main import app
from app.notes.trash import require_live_note, require_note_owned

NOTES_PREFIX = "/api/html_notes/"
NOTE_PATH_MARKERS = ("{task_id}", "{task_id:", "{task_folder}", "{task_folder:")

# Read-only static assets resolve only within the notes task directory; uploaded paper
# files live under PaperReader/<id>, so this route skips the per-request paper-id scan.
STATIC_ASSET_ROUTES = {("GET", "/api/html_notes/task/{task_id}/file/{file_path:path}")}


def _effective_routes(routes: list[Any]) -> Iterator[Any]:
    for route in routes:
        candidates = getattr(route, "effective_candidates", None)
        if callable(candidates):
            yield from _effective_routes(candidates())
        elif hasattr(route, "path") and hasattr(route, "dependant"):
            yield route


def _dependency_calls(route: Any) -> set[Any]:
    calls: set[Any] = set()
    stack = [route.dependant]
    while stack:
        dependant = stack.pop()
        if dependant.call is not None:
            calls.add(dependant.call)
        stack.extend(dependant.dependencies)
    return calls


def _note_document_routes() -> list[Any]:
    return [
        route
        for route in _effective_routes(app.routes)
        if str(route.path).startswith(NOTES_PREFIX) and any(marker in route.path for marker in NOTE_PATH_MARKERS)
    ]


def test_every_note_document_route_uses_the_ownership_guard():
    routes = _note_document_routes()
    assert routes, "expected note document routes under /api/html_notes"
    missing: list[str] = []
    for route in routes:
        for method in sorted(getattr(route, "methods", set()) or set()):
            if (method, route.path) in STATIC_ASSET_ROUTES:
                continue
            if require_note_owned not in _dependency_calls(route):
                missing.append(f"{method} {route.path}")

    assert missing == []


def test_static_asset_exemption_is_get_only():
    for route in _effective_routes(app.routes):
        path = getattr(route, "path", "")
        if path != "/api/html_notes/task/{task_id}/file/{file_path:path}":
            continue
        assert set(getattr(route, "methods", set()) or set()) == {"GET"}
        calls = _dependency_calls(route)
        assert require_note_owned not in calls
        assert require_live_note in calls
        return
    raise AssertionError("static asset route not found")
