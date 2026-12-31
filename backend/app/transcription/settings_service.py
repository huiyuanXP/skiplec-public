"""Read and write one user's self-hosted transcription settings."""

from __future__ import annotations

import re
from dataclasses import dataclass
from datetime import datetime, timezone

from sqlalchemy import update
from sqlalchemy.exc import IntegrityError
from sqlmodel import Session, col, select

from app.core.db import engine
from app.core.db_models import TranscriptionSettingsRow
from app.llm.endpoint_config_service import get_endpoint_config, validate_endpoint_id

DEFAULT_CHUNK_SECONDS = 60
MIN_CHUNK_SECONDS, MAX_CHUNK_SECONDS = 10, 1800
MAX_PARALLEL = 8
MAX_MODEL_LENGTH = 256
TIMESTAMPS_VALUES = ("segment", "text")

_LANGUAGE_RE = re.compile(r"^[a-z]{2,3}(-[A-Za-z]{2,4})?$")


class TranscriptionSettingsConflict(RuntimeError):
    """Another save changed the settings since the caller loaded them."""


@dataclass(frozen=True)
class TranscriptionSettings:
    endpoint_id: str
    model: str
    language: str = ""
    chunk_seconds: int | None = None
    parallel: int | None = None
    timestamps: str | None = None
    updated_at: datetime | None = None


@dataclass(frozen=True)
class TranscriptionSelection:
    """The transcription choice captured when a task is dispatched, without credentials."""

    endpoint_id: str
    model: str
    language: str = ""
    chunk_seconds: int | None = None
    parallel: int | None = None

    def to_dict(self) -> dict[str, object]:
        return {
            "endpoint_id": self.endpoint_id,
            "model": self.model,
            "language": self.language,
            "chunk_seconds": self.chunk_seconds,
            "parallel": self.parallel,
        }

    @classmethod
    def from_dict(cls, data: dict[str, object] | None) -> TranscriptionSelection | None:
        if not isinstance(data, dict):
            return None
        endpoint_id = data.get("endpoint_id")
        model = data.get("model")
        if not isinstance(endpoint_id, str) or not endpoint_id.strip():
            return None
        if not isinstance(model, str) or not model.strip():
            return None
        language = data.get("language")
        if language is None:
            language = ""
        chunk_seconds = data.get("chunk_seconds")
        parallel = data.get("parallel")
        if not isinstance(language, str):
            return None
        if chunk_seconds is not None and (
            isinstance(chunk_seconds, bool) or not isinstance(chunk_seconds, int)
        ):
            return None
        if parallel is not None and (isinstance(parallel, bool) or not isinstance(parallel, int)):
            return None
        return cls(
            endpoint_id=endpoint_id.strip(),
            model=model.strip(),
            language=language.strip(),
            chunk_seconds=chunk_seconds,
            parallel=parallel,
        )


def _utc_now() -> datetime:
    return datetime.now(timezone.utc).replace(tzinfo=None)


def _validate(value: TranscriptionSettings) -> TranscriptionSettings:
    endpoint_id = value.endpoint_id.strip()
    if not endpoint_id:
        raise ValueError("endpoint_id is required")
    # Agent sources ("agent:<id>") resolve as endpoints for chat work and have no audio API.
    validate_endpoint_id(endpoint_id)
    model = value.model.strip()
    if not model:
        raise ValueError("model is required")
    if len(model) > MAX_MODEL_LENGTH:
        raise ValueError(f"model must be at most {MAX_MODEL_LENGTH} characters")
    language = value.language.strip()
    if language and not _LANGUAGE_RE.fullmatch(language):
        raise ValueError("language must be a lowercase language code like en or zh-CN")
    chunk_seconds = value.chunk_seconds
    if chunk_seconds is not None:
        if isinstance(chunk_seconds, bool) or not isinstance(chunk_seconds, int):
            raise ValueError("chunk_seconds must be an integer")
        if not MIN_CHUNK_SECONDS <= chunk_seconds <= MAX_CHUNK_SECONDS:
            raise ValueError(f"chunk_seconds must be between {MIN_CHUNK_SECONDS} and {MAX_CHUNK_SECONDS}")
    parallel = value.parallel
    if parallel is not None:
        if isinstance(parallel, bool) or not isinstance(parallel, int):
            raise ValueError("parallel must be an integer")
        if not 1 <= parallel <= MAX_PARALLEL:
            raise ValueError(f"parallel must be between 1 and {MAX_PARALLEL}")
    return TranscriptionSettings(
        endpoint_id=endpoint_id,
        model=model,
        language=language,
        chunk_seconds=chunk_seconds,
        parallel=parallel,
        timestamps=value.timestamps,
    )


def _row_settings(row: TranscriptionSettingsRow) -> TranscriptionSettings:
    return TranscriptionSettings(
        endpoint_id=row.endpoint_id,
        model=row.model,
        language=row.language,
        chunk_seconds=row.chunk_seconds,
        parallel=row.parallel,
        timestamps=row.timestamps,
        updated_at=row.updated_at,
    )


def read_settings(clerk_user_id: str) -> TranscriptionSettings | None:
    with Session(engine) as session:
        row = session.get(TranscriptionSettingsRow, clerk_user_id)
        return _row_settings(row) if row is not None else None


def save_settings(
    clerk_user_id: str,
    value: TranscriptionSettings,
    *,
    base_updated_at: datetime | None,
) -> TranscriptionSettings:
    """Save against the loaded version, accepting retries of an already applied change."""
    if base_updated_at is not None and base_updated_at.tzinfo is not None:
        base_updated_at = base_updated_at.astimezone(timezone.utc).replace(tzinfo=None)
    cleaned = _validate(value)
    get_endpoint_config(clerk_user_id, cleaned.endpoint_id)
    for attempt in range(2):
        try:
            with Session(engine) as session:
                row = session.exec(
                    select(TranscriptionSettingsRow)
                    .where(TranscriptionSettingsRow.clerk_user_id == clerk_user_id)
                    .with_for_update()
                ).first()
                if row is None:
                    row = TranscriptionSettingsRow(
                        clerk_user_id=clerk_user_id,
                        endpoint_id=cleaned.endpoint_id,
                        model=cleaned.model,
                        language=cleaned.language,
                        chunk_seconds=cleaned.chunk_seconds,
                        parallel=cleaned.parallel,
                        timestamps=None,
                        updated_at=_utc_now(),
                    )
                    session.add(row)
                elif row.updated_at != base_updated_at:
                    if (
                        row.endpoint_id == cleaned.endpoint_id
                        and row.model == cleaned.model
                        and row.language == cleaned.language
                        and row.chunk_seconds == cleaned.chunk_seconds
                        and row.parallel == cleaned.parallel
                    ):
                        return _row_settings(row)
                    raise TranscriptionSettingsConflict(
                        "Transcription settings changed since they were loaded; load them again and retry"
                    )
                else:
                    if row.endpoint_id != cleaned.endpoint_id or row.model != cleaned.model:
                        row.timestamps = None
                    row.endpoint_id = cleaned.endpoint_id
                    row.model = cleaned.model
                    row.language = cleaned.language
                    row.chunk_seconds = cleaned.chunk_seconds
                    row.parallel = cleaned.parallel
                    row.updated_at = _utc_now()
                saved = _row_settings(row)
                session.commit()
                return saved
        except IntegrityError:
            # A concurrent first save can win the insert. Recheck its version under the row lock.
            if attempt == 1:
                raise
    raise AssertionError("unreachable")


def record_timestamps(clerk_user_id: str, endpoint_id: str, model: str, timestamps: str) -> None:
    """Store the measured timestamp mode only while the saved connection and model still match."""
    if timestamps not in TIMESTAMPS_VALUES:
        raise ValueError("timestamps must be segment or text")
    with Session(engine) as session:
        session.execute(
            update(TranscriptionSettingsRow)
            .where(
                col(TranscriptionSettingsRow.clerk_user_id) == clerk_user_id,
                col(TranscriptionSettingsRow.endpoint_id) == endpoint_id,
                col(TranscriptionSettingsRow.model) == model,
            )
            # A connection test in another tab must keep the user's loaded version valid.
            .values(timestamps=timestamps)
        )
        session.commit()
