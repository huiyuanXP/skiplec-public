"""The Data API transaction surface on a SQLAlchemy connection.

PostgreSQL statements written once for both `PERSISTENCE_BACKEND` values run through it locally.
"""

from __future__ import annotations

from collections.abc import Mapping
from typing import Any

from sqlalchemy import text


class SqlTransaction:
    def __init__(self, connection: Any) -> None:
        self._connection = connection

    def query(self, sql: str, parameters: Mapping[str, Any] | None = None) -> list[dict[str, Any]]:
        return [dict(row) for row in self._connection.execute(text(sql), dict(parameters or {})).mappings()]

    def execute(self, sql: str, parameters: Mapping[str, Any] | None = None) -> int:
        return self._connection.execute(text(sql), dict(parameters or {})).rowcount
