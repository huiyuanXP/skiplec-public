"""Real users, notes, courses and knowledge points for the HTTP tests, shared with the cheat-sheet suite."""

from collections.abc import Iterator
from contextlib import contextmanager
from typing import Any

import pytest
from botocore.client import BaseClient
from botocore.exceptions import ReadTimeoutError

from tests.cheatsheet.conftest import (  # noqa: F401
    Learner,
    Teacher,
    knowledge,
    learner,
    learners,
    other_learner,
    teacher,
)


@pytest.fixture
def unreadable(monkeypatch):
    """Make one object-storage call fail for the keys that contain `part`, as in an outage."""
    call = BaseClient._make_api_call

    @contextmanager
    def fail(operation: str, part: str) -> Iterator[None]:
        def outage(self: Any, name: str, params: dict[str, Any], *args: Any, **kwargs: Any) -> Any:
            if name == operation and part in (params.get("Key") or params.get("Prefix") or ""):
                raise ReadTimeoutError(endpoint_url="http://object-storage")
            return call(self, name, params, *args, **kwargs)

        with monkeypatch.context() as patch:
            patch.setattr(BaseClient, "_make_api_call", outage)
            yield

    return fail
