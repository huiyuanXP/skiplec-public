"""Register and run source operations on the media workers."""

import asyncio
import os
from collections.abc import Callable, Sequence
from dataclasses import dataclass
from typing import Any, Literal

from app.core.errors import capture_error
from app.document_parsing.execution import dispatch_source_step, job_write_context
from app.document_parsing.helpers import check_negative_balance, get_username_by_clerk_id, validate_user_model_access
from app.document_parsing.task_service import Task, TaskStatus, TaskType, task_manager
from app.gateway.capabilities import Capability
from app.kernel import operations as ops
from app.kernel.artifact_legacy import ensure_task_artifacts, register_source_artifacts, uploaded_source_reference
from app.kernel.artifacts import Artifact, get_artifact_store, workspace_for_task_folder, write_context
from app.kernel.projection_locks import paid_stage_lock
from app.llm.endpoint_config_service import resolve_endpoint_for_dispatch
from app.note_generation.step_inputs import resolve_note_folder
from app.note_generation.step_jobs import _should_stop, start_step_job
from app.notes import source_materials_state as materials
from app.notes.trash_store import get_trash_store
from app.shared.path_helper import UniversalFileHandler
from app.shared.user_paths import resolve_user_task_folder


class SourceInput(ops.OperationInput):
    task_id: str


def resolve_source(request: SourceInput, caller: ops.OperationCaller) -> str:
    return resolve_note_folder(caller.user, request.task_id)


def check_paid_vision(call: ops.OperationCall, model: str, provider: str, purpose: str) -> str:
    user = call.caller.user
    endpoint = resolve_endpoint_for_dispatch(
        user.clerk_user_id, provider, model, needs=Capability.VISION
    )
    validate_user_model_access(user.effective_role, model, purpose, endpoint)
    check_negative_balance(user.clerk_user_id)
    return endpoint


@dataclass(frozen=True)
class SourceFile:
    path: str
    original_name: str
    artifact: Artifact


@dataclass(frozen=True)
class Sources:
    folder: str
    username: str
    user_id: str

    @classmethod
    def from_call(cls, call: ops.OperationCall) -> "Sources":
        return cls(call.target, call.caller.user.username, call.caller.user.clerk_user_id)

    def files(self, role: materials.MaterialRole) -> list[SourceFile]:
        """Resolve current materials in citation order and register missing references."""
        available = {os.path.basename(path) for path in UniversalFileHandler.list_files(self.folder, strict=True)}
        entries = materials.read_state(self.folder)
        if entries is None:
            entries = materials.ensure_state(
                username=self.username,
                task_folder=os.path.basename(self.folder),
                folder_path=self.folder,
                files=available,
                tasks=task_manager.get_all_tasks(self.user_id),
            )
        current = [
            entry for entry in materials.current_materials(entries, role, available) if entry.relative_path in available
        ]
        if not current:
            return []

        ensure_task_artifacts(self.folder)
        kind = {"slides": "source.slides", "media": "source.recording", "subtitle": "source.subtitle"}[role]
        workspace = workspace_for_task_folder(self.folder)
        heads = {
            ref["path"]: head
            for head in get_artifact_store().list_heads(workspace, kind=kind)
            if (ref := head.content_ref) and ref.get("type") == "reference"
        }
        missing = []
        for entry in current:
            name = entry.relative_path
            if not UniversalFileHandler.ensure_file(os.path.join(self.folder, name), strict=True):
                raise ops.conflict(f"Upload {entry.original_name} again before processing this source")
            if name not in heads:
                sha, size = uploaded_source_reference(self.folder, name)
                if sha is None or size is None:
                    raise ops.conflict(f"Could not read {entry.original_name} for registration")
                missing.append(
                    {"kind": kind, "key": name, "path": name, "filename": entry.original_name, "sha256": sha, "size": size}
                )
        if missing:
            heads.update((head.key, head) for head in register_source_artifacts(self.folder, missing))
        return [
            SourceFile(os.path.join(self.folder, entry.relative_path), entry.original_name, heads[entry.relative_path])
            for entry in current
        ]


@dataclass(frozen=True)
class SourceJob:
    task: Task
    sources: Sources
    params: dict

    def should_stop(self) -> bool:
        return _should_stop(self.task.id)

    def progress(self, name: str, percent: int) -> None:
        if self.should_stop() or not task_manager.update_task_status(
            self.task.id, TaskStatus.PROCESSING, progress=percent, current_step=name
        ):
            raise asyncio.CancelledError


def step_result(artifacts: Sequence[Artifact], reused: bool, total_tokens: int = 0, **details: Any) -> dict:
    return {
        "artifacts": [{"kind": a.kind, "key": a.key, "version": a.version} for a in artifacts],
        "reused": reused,
        "usage": {"total_tokens": total_tokens},
        **details,
    }


_Run = Callable[[SourceJob], dict]
_runners: dict[str, _Run] = {}


def source_job(
    name: str,
    *,
    description: str,
    input: type[SourceInput],
    family: Literal["slides", "frames", "transcript"],
    check: Callable[[Any, ops.OperationCall], dict[str, Any] | None],
) -> Callable[[_Run], _Run]:
    def register(run: _Run) -> _Run:
        @ops.operation(
            name,
            description=description,
            input=input,
            output=ops.JobHandle,
            scope="sources:write",
            side_effect="write",
            idempotent=True,
            undo="none",
            mode="job",
            resolve=resolve_source,
        )
        def start(request: SourceInput, call: ops.OperationCall) -> ops.JobHandle:
            def prepare_input() -> dict:
                extra = check(request, call)
                params = request.model_dump(mode="json", exclude={"task_id"})
                if isinstance(extra, dict):
                    params.update(extra)
                return params

            return start_step_job(
                request.task_id,
                call.caller.user.clerk_user_id,
                name,
                prepare_input,
                dispatch_source_step,
                family=family,
            )

        _runners[name] = run
        return run

    return register


def run_source_step(task_id: str) -> None:
    # Standalone workers load the same registrations as the API.
    import app.operation_catalog  # noqa: F401

    task = task_manager.get_task(task_id, strict=True)
    if task is None:
        return
    if task.type != TaskType.NOTE_STEP or not task.result:
        raise RuntimeError(f"Task {task_id} is not a source step")
    if _should_stop(task_id):
        return
    try:
        username = get_username_by_clerk_id(task.clerk_user_id)
        if not username or not task.short_id:
            raise RuntimeError("Task owner or folder not found")
        # Deletion can cancel existing tasks between source validation and this task's insertion.
        if get_trash_store().is_note_trashed(task.clerk_user_id, task.short_id):
            raise asyncio.CancelledError
        folder = resolve_user_task_folder(username, task.short_id)
        workflow = task.result["workflow"]
        job = SourceJob(task, Sources(folder, username, task.clerk_user_id), workflow["input"])
        with (
            write_context(job_write_context(task)),
            paid_stage_lock(f"source.step.{workflow['family']}", folder, should_stop=job.should_stop),
        ):
            job.progress("starting", 1)
            result = _runners[workflow["step"]](job)
            if job.should_stop():
                raise asyncio.CancelledError
            task_manager.update_task_status(
                task_id, TaskStatus.COMPLETED, progress=100, current_step="completed", result={"step": result}
            )
    except asyncio.CancelledError:
        task_manager.update_task_status(task_id, TaskStatus.CANCELLED)
    except Exception as exc:
        message = capture_error(exc, context="source-step")
        task_manager.update_task_status(task_id, TaskStatus.FAILED, error_message=message[:1000])
