"""FastAPI runs synchronous handlers in its worker pool."""

import ast
import inspect
from textwrap import dedent

from fastapi.routing import APIRoute, iter_route_contexts

from app.main import app, health_check, root


def _has_async_work(node: ast.AST) -> bool:
    if isinstance(node, (ast.Await, ast.AsyncFor, ast.AsyncWith)):
        return True
    # A nested coroutine may suspend later without yielding in the handler itself.
    if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
        return False
    return any(_has_async_work(child) for child in ast.iter_child_nodes(node))


def test_async_route_handlers_do_async_work():
    violations = []
    for context in iter_route_contexts(app.routes):
        route = context.original_route
        if not isinstance(route, APIRoute):
            continue
        endpoint = route.endpoint
        # These I/O-free probes must stay responsive even when the worker pool is full.
        if endpoint in (root, health_check) or not inspect.iscoroutinefunction(endpoint):
            continue
        handler = ast.parse(dedent(inspect.getsource(endpoint))).body[0]
        assert isinstance(handler, ast.AsyncFunctionDef)
        if not any(_has_async_work(statement) for statement in handler.body):
            violations.append(f"{endpoint.__module__}:{endpoint.__name__}")

    assert not violations, "Use def for synchronous handlers:\n" + "\n".join(sorted(violations))
