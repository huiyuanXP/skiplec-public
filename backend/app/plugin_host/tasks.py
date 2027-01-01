"""Dispatch and execute plugin tools and recipes as user-owned jobs."""

from __future__ import annotations

import asyncio
from time import monotonic
from typing import Any

from app.auth.dependencies import account_role_scope, current_user_for_id
from app.core.config import settings
from app.document_parsing.execution import dispatch_plugin_task, job_write_context
from app.document_parsing.job_operations import cancel_task
from app.document_parsing.task_config import task_registry
from app.document_parsing.task_service import ACTIVE_STATUSES, Task, TaskStatus, TaskType, task_manager
from app.kernel import plugin_registry
from app.kernel.operations import JobHandle, OperationCall, OperationCaller, OperationError
from app.kernel.recipe_runner import RunOptions, recipe_run
from app.plugin_host import host
from app.plugin_host.runtime import Progress
from app.shared.logger import get_logger

logger = get_logger(__name__)


def start_task(plugin_id: str, task_name: str, arguments: dict[str, Any], call: OperationCall) -> JobHandle:
    info = plugin_registry.get_plugin(plugin_id)
    if info is None:
        raise OperationError("unavailable", 503, f"Plugin unavailable: {plugin_id}")
    caller = call.caller
    workflow = {
        "plugin_id": plugin_id,
        "task": task_name,
        "input": arguments,
        "scopes": sorted(scope for scope in info.permissions if caller.allows(scope)),
        "workspaces": sorted(caller.workspaces) if caller.workspaces is not None else None,
    }
    task = task_manager.create_task(
        task_type=TaskType.PLUGIN,
        model="",
        original_filename=f"{plugin_id}.{task_name}"[:200],
        clerk_user_id=caller.user.clerk_user_id,
        result={"workflow": workflow},
    )
    try:
        dispatch_plugin_task(task_id=task.id)
    except Exception as exc:
        logger.exception("Failed to dispatch plugin task %s", task.id)
        message = f"Could not dispatch plugin task {plugin_id}.{task_name}"
        task_manager.update_task_status(task.id, TaskStatus.FAILED, error_message=message)
        raise OperationError("unavailable", 503, message) from exc
    return JobHandle(job_id=task.id, status=task.status.value)


def _progress_writer(task_id: str) -> Progress:
    last = -1.0

    def progress(done: float, total: float | None, message: str | None) -> None:
        nonlocal last
        now = monotonic()
        if now - last < 1:
            return
        last = now
        percent = done * 100 / total if total and total > 0 else done
        task_manager.update_task_status(
            task_id,
            TaskStatus.PROCESSING,
            progress=max(1, min(99, int(percent))),
            current_step=message[:64] if message else None,
        )

    return progress


def _deadline(task: Task) -> float:
    config = task_registry.get_config("run_plugin_task")
    assert config is not None
    timeout = config.timeout
    if (task.result or {}).get("execution", {}).get("backend") in ("lambda", "ecs_oneoff"):
        timeout = min(timeout, settings.ONEOFF_TASK_TIMEOUT_SECONDS)
    return monotonic() + timeout


def _execute(task: Task) -> dict[str, Any]:
    deadline = _deadline(task)
    workflow = (task.result or {})["workflow"]
    plugin_id, name = workflow["plugin_id"], workflow["task"]
    user = current_user_for_id(task.clerk_user_id)
    if user is None:
        raise RuntimeError("Plugin task owner not found")
    host.ensure_ready(plugin_id)
    if not plugin_registry.enabled(task.clerk_user_id, plugin_id):
        raise RuntimeError(f"Plugin is disabled: {plugin_id}")
    declaration = next((item for item in host.contributions(plugin_id).tasks if item.name == name), None)
    if declaration is None:
        raise RuntimeError(f"Plugin task is no longer declared: {plugin_id}.{name}")

    write = job_write_context(task)
    workspaces = workflow["workspaces"]
    caller = OperationCaller(
        user,
        frozenset(workflow["scopes"]),
        workspaces=frozenset(workspaces) if workspaces is not None else None,
        staged_only=write.staged_only if write else False,
        plugin_id=plugin_id,
    )
    progress = _progress_writer(task.id)

    def should_stop() -> bool:
        return task_manager.should_stop(task.id)

    def invoke(tool: str, arguments: dict[str, Any]) -> dict[str, Any]:
        remaining = deadline - monotonic()
        if remaining <= 0:
            raise TimeoutError("Plugin task timed out")
        return host.invoke(
            plugin_id,
            tool,
            arguments,
            caller,
            read_only=False,
            group_id=write.group_id if write else None,
            timeout=remaining,
            should_stop=should_stop,
            on_progress=progress if declaration.tool else None,
            meta={"skiplec/job_id": task.id},
        )

    payload = workflow["input"]
    if declaration.tool:
        return invoke(declaration.tool, payload)

    def step_progress(step: str, done: int, total: int) -> None:
        if done == total:
            progress(len(run.outcomes), len(run.recipe.steps), step)

    options = RunOptions(
        clerk_user_id=user.clerk_user_id,
        task_id=task.id,
        deadline=deadline,
        should_stop=should_stop,
        on_progress=step_progress,
    )
    with recipe_run(f"{plugin_id}.{declaration.recipe}", task.id, options) as run:
        return run.execute(host.RecipeInputs(payload, invoke))


def run_plugin_task(task_id: str) -> None:
    task = task_manager.get_task(task_id, strict=True)
    if task is None or task.type is not TaskType.PLUGIN:
        raise RuntimeError(f"Task {task_id} is not a plugin task")
    if task.status is not TaskStatus.PENDING:
        return
    if not task_manager.transition_task(task_id, TaskStatus.PENDING, TaskStatus.PROCESSING, progress=1):
        return
    try:
        with account_role_scope():
            output = _execute(task)
    except asyncio.CancelledError:
        logger.info("Plugin task %s stopped", task_id)
    except Exception as exc:
        message = str(exc.detail) if isinstance(exc, OperationError) else str(exc)
        logger.warning("Plugin task %s failed: %s", task_id, message)
        task_manager.update_task_status(task_id, TaskStatus.FAILED, error_message=message or type(exc).__name__)
    else:
        task_manager.update_task_status(task_id, TaskStatus.COMPLETED, progress=100, result={"output": output})


def stop_plugin_tasks(user_id: str, plugin_id: str) -> None:
    # Queued work can outlive the recovery window of the active-tasks view.
    for task in task_manager.get_all_tasks(user_id).values():
        if task.type is not TaskType.PLUGIN or task.status not in ACTIVE_STATUSES:
            continue
        if (task.result or {}).get("workflow", {}).get("plugin_id") == plugin_id:
            cancel_task(task)
