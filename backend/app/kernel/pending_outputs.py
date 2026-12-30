"""Keep completed outputs recoverable until their artifact heads are durable."""

import json
import os
from collections.abc import Iterable
from contextlib import ExitStack
from dataclasses import asdict, dataclass, field
from datetime import UTC, datetime, timedelta
from functools import partial
from typing import Any
from urllib.parse import quote, unquote

from pydantic import TypeAdapter

from app.kernel.artifact_legacy import _mark_stepwise, _record_json_if_changed, _record_text_if_changed
from app.kernel.artifacts import (
    ARTIFACTS_DIR,
    Artifact,
    _naive_utc_timestamp,
    best_effort_record,
    get_artifact_store,
    head_inputs,
    record_text_artifact,
    workspace_for_task_folder,
)
from app.kernel.projection_locks import folder_projection_lock
from app.shared.logger import get_logger
from app.shared.path_helper import StorageReadError, StorageWriteError, UniversalFileHandler

logger = get_logger(__name__)


@dataclass(frozen=True)
class Output:
    kind: str
    key: str
    content: Any
    media_type: str | None = None
    producer: str = field(kw_only=True)
    inputs: tuple[tuple[str, str], ...] = ()
    extra_inputs: tuple[dict[str, Any], ...] = ()
    params_hash: str | None = None
    group_id: str | None = None
    stepwise_regeneration: bool = False
    validation_report: dict[str, Any] | None = None


_OUTPUT = TypeAdapter(Output)
_NAMES = {
    "slides.page_analysis": "the page results",
    "recording.page_analysis": "the page results",
    "recording.transcript": "the transcript",
    "note.source_index": "the source index",
    "note.outline": "the outline",
    "note.chapter": "the chapter",
    "note.repair": "the repair",
}


_PENDING = f"{ARTIFACTS_DIR}/pending"


def _identity(name: str) -> tuple[str, str] | None:
    kind, _, file = name.partition("/")
    if kind in {"", ".", ".."} or "/" in file or not file.endswith(".json"):
        return None
    return kind, unquote(file[:-5])


def _pending_keys(names: Iterable[str]) -> set[tuple[str, str]]:
    """Reserve keys during a legacy scan so a projection cannot supersede a pending record."""
    prefix = _PENDING + "/"
    return {key for name in names if name.startswith(prefix) and (key := _identity(name[len(prefix) :]))}


def _path(folder: str, output: Output) -> str:
    if not output.kind or output.kind in {".", ".."} or "/" in output.kind or "\\" in output.kind:
        raise ValueError("Invalid output kind")
    return os.path.join(folder, _PENDING, output.kind, quote(output.key, safe="") + ".json")


def _paths(folder: str, kinds: tuple[str, ...] = ()) -> dict[str, tuple[str, str]]:
    root = os.path.join(folder, _PENDING)
    try:
        names = UniversalFileHandler.list_tree(root)
    except Exception as exc:
        raise StorageReadError("Could not list pending outputs; try again later") from exc
    paths = {}
    for name in names:
        identity = _identity(name)
        if identity is not None and (not kinds or identity[0] in kinds):
            paths[os.path.join(root, name)] = identity
    return paths


def _read(folder: str, path: str) -> tuple[datetime, Output] | None:
    try:
        # Temporary workspaces outside the data root have only a local copy.
        raw = (
            UniversalFileHandler.read_stored(path)
            if UniversalFileHandler._get_s3_key_from_path(path)
            else UniversalFileHandler.read_local_copy(path)
        )
        if raw is None:
            return None
        data = json.loads(raw)
        stamp = _naive_utc_timestamp(datetime.fromisoformat(data.pop("written_at")))
        output = _OUTPUT.validate_python(data)
        if stamp is None or _path(folder, output) != path:
            raise ValueError("Invalid pending output identity")
        return stamp, output
    except (KeyError, TypeError, ValueError, AttributeError) as exc:
        raise StorageReadError("Could not read pending output; try again later") from exc


def _expired(folder: str, stamp: datetime, output: Output) -> bool:
    head = get_artifact_store().head(workspace_for_task_folder(folder), output.kind, output.key)
    return head is not None and head.created_at > stamp


def _remove(path: str) -> None:
    strict = UniversalFileHandler._get_s3_key_from_path(path) is not None
    if not UniversalFileHandler.remove(path, strict=strict):
        raise StorageWriteError("Could not remove pending output; try again later")


def _cleanup(folder: str, output: Output) -> None:
    best_effort_record("pending.remove", partial(_remove, _path(folder, output)), task_folder=folder, kind=output.kind)


def _register(folder: str, output: Output) -> Artifact:
    lineage = head_inputs(folder, *output.inputs)
    lineage["inputs"].extend(output.extra_inputs)
    options: dict[str, Any] = {
        "producer": output.producer,
        "input_lineage": _mark_stepwise(lineage, output.stepwise_regeneration),
        "params_hash": output.params_hash,
        "group_id": output.group_id,
        "validation_report": output.validation_report,
    }
    if output.media_type is None:
        # A plan always publishes a fresh index and outline, even when the text is unchanged.
        return _record_json_if_changed(
            folder,
            output.kind,
            output.key,
            output.content,
            force_new=output.stepwise_regeneration or output.kind in {"note.source_index", "note.outline"},
            **options,
        )
    record = record_text_artifact if output.kind == "note.chapter.draft" else _record_text_if_changed
    return record(folder, output.kind, output.key, output.content, media_type=output.media_type, **options)


def register_outputs(task_folder: str, *outputs: Output) -> list[Artifact | None]:
    """Save pending records and register each output, failing only when neither succeeds.

    A pending record is the recovery path for a later ``settle_outputs``. When writing
    one fails, registration is still attempted now so a successful registration
    completes the output. ``StorageWriteError`` is raised after the rest of the batch
    is processed only for an output that has neither a pending record nor a registered
    head, with the original registration failure as its cause.
    """
    written_at = datetime.min.replace(tzinfo=UTC)
    write_errors: dict[int, BaseException] = {}
    for index, output in enumerate(outputs):
        path = _path(task_folder, output)
        try:
            # Preserve batch order even when the clock returns the same timestamp twice.
            written_at = max(datetime.now(UTC), written_at + timedelta(microseconds=1))
            data = json.dumps({**asdict(output), "written_at": written_at.isoformat()}, ensure_ascii=False)
            remote = UniversalFileHandler._get_s3_key_from_path(path) is not None
            if not UniversalFileHandler.write_file(path, data, require_s3_sync=remote):
                raise OSError("Pending output write failed")
        except Exception as exc:
            logger.warning(
                "Could not save pending output %s/%s under %s; registering directly",
                output.kind,
                output.key,
                task_folder,
                exc_info=True,
            )
            write_errors[index] = exc

    results: list[Artifact | None] = []
    failed: dict[tuple[str, str], BaseException] = {}
    unrecoverable: tuple[str, BaseException] | None = None
    for index, output in enumerate(outputs):
        saved = None
        error: BaseException | None = None
        blocking = next((failed[spec] for spec in output.inputs if spec in failed), None)
        if blocking is not None:
            error = blocking
        else:
            caught: list[Exception] = []

            def register(output: Output = output, caught: list[Exception] = caught) -> Artifact:
                try:
                    return _register(task_folder, output)
                except Exception as exc:
                    caught.append(exc)
                    raise

            saved = best_effort_record(output.kind, register, task_folder=task_folder)
            if saved is None:
                error = caught[0] if caught else RuntimeError("Artifact registration failed")
        if saved is None:
            assert error is not None
            failed[(output.kind, output.key)] = error
            failed[(output.kind, "*")] = error
            if index in write_errors and unrecoverable is None:
                unrecoverable = (output.kind, error)
        elif index not in write_errors:
            _cleanup(task_folder, output)
        results.append(saved)
    if unrecoverable is not None:
        kind, error = unrecoverable
        raise StorageWriteError(f"Could not save {_NAMES.get(kind, kind)}; try again later") from error
    return results


def settle_outputs(task_folder: str, *kinds: str) -> None:
    """Replay in write order, sharing projection locks with writers and rewind."""
    paths = _paths(task_folder)
    selected = {path for path, (kind, _) in paths.items() if not kinds or kind in kinds}
    if not selected:
        return
    try:
        with ExitStack() as locks:
            # Chapter writers also check the outline while holding its projection lock.
            available = {kind for kind, _ in paths.values()}
            for kind in sorted(available, key=lambda name: (name != "note.outline", name)):
                locks.enter_context(folder_projection_lock(kind, task_folder))
            records = []
            while selected:
                path = selected.pop()
                del paths[path]
                record = _read(task_folder, path)
                if record is None:
                    continue
                records.append(record)
                # A caller asking for just the outline still needs its pending index.
                inputs = record[1].inputs
                if kinds and inputs:
                    selected.update(name for name, ref in paths.items() if ref in inputs or (ref[0], "*") in inputs)
            for stamp, output in sorted(records, key=lambda item: item[0]):
                kind = output.kind
                if not _expired(task_folder, stamp, output):
                    _register(task_folder, output)
                _cleanup(task_folder, output)
    except StorageReadError:
        raise
    except Exception as exc:
        raise StorageWriteError(f"Could not save {_NAMES.get(kind, kind)}; try again later") from exc


def pending_outputs(task_folder: str, kind: str) -> dict[str, Output]:
    """Preview current pending content while leaving records and heads untouched."""
    outputs = {}
    for path in _paths(task_folder, (kind,)):
        record = _read(task_folder, path)
        if record is not None and not _expired(task_folder, *record):
            output = record[1]
            outputs[output.key] = output
    return outputs


def discard_outputs(task_folder: str, *kinds: str) -> None:
    """Remove pending records when rolling back a run, including damaged records."""
    for path in _paths(task_folder, kinds):
        _remove(path)
