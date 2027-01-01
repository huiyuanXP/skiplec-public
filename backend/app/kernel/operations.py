"""Operation declarations and the shared execution path for synchronous calls and jobs."""

from __future__ import annotations

import re
from collections.abc import Callable, Iterator, Mapping
from contextlib import contextmanager
from dataclasses import dataclass, replace
from inspect import iscoroutinefunction
from typing import Any, Literal, TypeVar
from uuid import uuid4

from fastapi import HTTPException
from pydantic import BaseModel, ConfigDict, ValidationError
from starlette.exceptions import HTTPException as StarletteHTTPException

from app.auth.dependencies import CurrentUser
from app.kernel import plugin_registry
from app.kernel.artifacts import ArtifactWriteForbidden, OpContext, write_context
from app.persistence.locking import NamedLockTimeout
from app.shared.path_helper import StorageReadError, StorageWriteError

OPERATION_NAME = r"[a-z][a-z_]*(\.[a-z][a-z_]*)+"
ALL_SCOPES = frozenset({"*"})
_HTTP_CODES = {
    400: "invalid_input",
    422: "invalid_input",
    403: "forbidden",
    404: "not_found",
    409: "conflict",
    503: "unavailable",
}


class OperationDeclarationError(ValueError):
    """A declaration cannot be exposed to callers."""


class OperationError(HTTPException):
    """Structured failure shared by REST and other operation clients."""

    def __init__(
        self, code: str, status_code: int, detail: Any, *, headers: Mapping[str, str] | None = None, details: Any = None
    ):
        super().__init__(status_code=status_code, detail=detail, headers=headers)
        self.code = code
        self.details = details


def not_found(message: str) -> OperationError:
    return OperationError("not_found", 404, message)


def conflict(message: str) -> OperationError:
    return OperationError("conflict", 409, message)


class OperationInput(BaseModel):
    model_config = ConfigDict(extra="forbid")


class JobHandle(BaseModel):
    job_id: str
    status: str


@dataclass(frozen=True)
class OperationCaller:
    user: CurrentUser
    scopes: frozenset[str]
    writer_type: str = "user"
    writer_id: str | None = None
    run_id: str | None = None
    write_tier: Literal["read", "propose", "auto"] = "auto"
    workspaces: frozenset[str] | None = None
    staged_only: bool = False
    token_id: str | None = None
    writer_label: str | None = None
    plugin_id: str | None = None

    def __post_init__(self) -> None:
        if self.plugin_id:
            object.__setattr__(self, "writer_type", "plugin")
            object.__setattr__(self, "writer_id", self.plugin_id)

    @classmethod
    def session(cls, user: CurrentUser) -> OperationCaller:
        return cls(user, ALL_SCOPES)

    def allows(self, scope: str) -> bool:
        return "*" in self.scopes or scope in self.scopes


@dataclass(frozen=True)
class OperationCall:
    caller: OperationCaller
    target: Any
    write: OpContext | None


def own_account(request: OperationInput, caller: OperationCaller) -> CurrentUser:
    return caller.user


PLUGIN_OWNED = object()
_Locator = Callable[[Any, OperationCaller], object]
_LocatorFn = TypeVar("_LocatorFn", bound=_Locator)
_workspace_locators: dict[str, _Locator] = {}


def workspace_locator(field: str) -> Callable[[_LocatorFn], _LocatorFn]:
    def register(locator: _LocatorFn) -> _LocatorFn:
        if field in _workspace_locators:
            raise OperationDeclarationError(f"{field}: workspace locator already registered")
        _workspace_locators[field] = locator
        return locator

    return register


@workspace_locator("workspace")
def _workspace(value: str, caller: OperationCaller) -> str:
    return value


def _locate_workspace(request: OperationInput, caller: OperationCaller) -> object:
    workspaces = {
        _workspace_locators[field](value, caller)
        for field, value in request
        if field in _workspace_locators and value is not None and value != ""
    }
    return workspaces.pop() if len(workspaces) == 1 else None


def operation_workspace(request: OperationInput, caller: OperationCaller) -> str | None:
    workspace = _locate_workspace(request, caller)
    return workspace if isinstance(workspace, str) else None


_Resolver = Callable[[Any, OperationCaller], Any]
_Handler = TypeVar("_Handler", bound=Callable[[Any, OperationCall], BaseModel])
_Payload = Mapping[str, Any] | BaseModel


def valid_name(name: str, plugin: str) -> bool:
    if not isinstance(name, str):
        return False
    if plugin == "":
        return bool(re.fullmatch(OPERATION_NAME, name))
    owner, _, tool = name.partition(".")
    return owner == plugin and plugin_registry.valid_id(plugin) and bool(re.fullmatch(r"[a-z][a-z0-9_]*", tool))


@dataclass(frozen=True)
class Operation:
    name: str
    description: str
    input: type[OperationInput]
    output: type[BaseModel]
    scope: str
    side_effect: str
    idempotent: bool
    undo: str
    mode: str
    resolve: _Resolver
    handler: Callable[[Any, OperationCall], BaseModel]
    plugin_only: bool = False
    plugin: str = ""

    def __post_init__(self) -> None:
        def require(valid: bool, message: str) -> None:
            if not valid:
                raise OperationDeclarationError(f"{self.name}: {message}")

        require(valid_name(self.name, self.plugin), "invalid name")
        require(isinstance(self.description, str) and bool(self.description.strip()), "missing description")
        require(isinstance(self.scope, str) and bool(re.fullmatch(r"[a-z_]+:[a-z]+", self.scope)), "invalid scope")
        require(self.side_effect in ("read", "write", "destructive"), "invalid side_effect")
        require(isinstance(self.idempotent, bool), "idempotent must be a bool")
        require(isinstance(self.plugin_only, bool), "plugin_only must be a bool")
        require(self.undo in ("head", "trash", "void", "change", "none"), "invalid undo")
        require(self.side_effect != "read" or self.undo == "none", "read requires undo=none")
        require(self.mode in ("sync", "job"), "invalid mode")
        require(self.mode != "job" or self.output is JobHandle, "jobs must return JobHandle")
        for field, fn in (("resolve", self.resolve), ("handler", self.handler)):
            require(callable(fn) and not iscoroutinefunction(fn), f"{field} must be synchronous and callable")
        for field, model, base in (("input", self.input, OperationInput), ("output", self.output, BaseModel)):
            require(isinstance(model, type) and issubclass(model, base), f"{field} must derive from {base.__name__}")
            try:
                model.model_json_schema()
            except Exception as exc:
                raise OperationDeclarationError(f"{self.name}: invalid {field} schema") from exc


_registry: dict[str, Operation] = {}


def add_operation(op: Operation) -> None:
    if op.name in _registry:
        raise OperationDeclarationError(f"{op.name}: already registered")
    _registry[op.name] = op


def remove_plugin(plugin_id: str) -> None:
    for op in list(_registry.values()):
        if plugin_id and op.plugin == plugin_id:
            _registry.pop(op.name, None)


def operation(
    name: str,
    *,
    description: str,
    input: type[OperationInput],
    output: type[BaseModel],
    scope: str,
    side_effect: str,
    idempotent: bool,
    undo: str,
    mode: str,
    resolve: _Resolver,
    plugin_only: bool = False,
    plugin: str = "",
) -> Callable[[_Handler], _Handler]:
    def register(handler: _Handler) -> _Handler:
        op = Operation(
            name, description, input, output, scope, side_effect, idempotent, undo, mode, resolve, handler,
            plugin_only=plugin_only, plugin=plugin,
        )
        add_operation(op)
        return handler

    return register


def operation_names() -> set[str]:
    return set(list(_registry))


def operation_scopes() -> set[str]:
    return {op.scope for op in list(_registry.values())}


def describe_operations() -> list[dict[str, Any]]:
    return [
        {
            "name": op.name,
            "description": op.description,
            "scope": op.scope,
            "side_effect": op.side_effect,
            "idempotent": op.idempotent,
            "plugin_only": op.plugin_only,
            "plugin": op.plugin,
            "undo": op.undo,
            "mode": op.mode,
            "input_schema": op.input.model_json_schema(),
            "output_schema": op.output.model_json_schema(),
        }
        for op in sorted(list(_registry.values()), key=lambda op: op.name)
    ]


def execute_operation(name: str, payload: _Payload, caller: OperationCaller, *, group_id: str | None = None) -> Any:
    return _run(name, payload, caller, job=False, group_id=group_id)


def start_job(name: str, payload: _Payload, call: OperationCall) -> JobHandle:
    return _run(name, payload, call.caller, job=True, write=call.write)


@contextmanager
def _operation_errors() -> Iterator[None]:
    try:
        yield
    except OperationError:
        raise
    except ArtifactWriteForbidden as exc:
        raise OperationError("forbidden", 403, str(exc)) from exc
    except StarletteHTTPException as exc:
        code = _HTTP_CODES.get(exc.status_code, "failed")
        raise OperationError(code, exc.status_code, exc.detail, headers=exc.headers) from exc
    except NamedLockTimeout as exc:
        raise OperationError(
            "unavailable",
            503,
            "Another operation is in progress for this artifact; retry shortly",
            headers={"Retry-After": "1"},
        ) from exc
    except (StorageReadError, StorageWriteError) as exc:
        raise OperationError("unavailable", 503, str(exc)) from exc


def _check(
    name: str, payload: _Payload, caller: OperationCaller, *, job: bool
) -> tuple[Operation, OperationInput, Any]:
    op = _registry.get(name)
    if op is None:
        raise OperationError("unknown_operation", 404, f"Unknown operation: {name}")
    if op.plugin and not plugin_registry.enabled(caller.user.clerk_user_id, op.plugin):
        raise OperationError("plugin_disabled", 403, f"Plugin is disabled: {op.plugin}")
    if job and op.mode != "job":
        raise OperationError("not_a_job", 400, f"{name} is not a job")
    if not job and op.mode == "job":
        raise OperationError("job_required", 400, f"Use job.start to run {name}")
    if not caller.allows(op.scope):
        raise OperationError("forbidden", 403, f"Missing scope: {op.scope}")
    if op.plugin_only and not caller.plugin_id:
        raise OperationError("forbidden", 403, f"Only a plugin can call {name}")
    try:
        request = payload if isinstance(payload, op.input) else op.input.model_validate(dict(payload))
    except ValidationError as exc:
        raise OperationError(
            "invalid_input",
            422,
            f"Invalid input for {name}",
            details=exc.errors(include_url=False, include_context=False, include_input=False),
        ) from exc

    own = caller.plugin_id and (
        op.plugin_only or op.plugin == caller.plugin_id or op.scope.startswith("plugin_documents:")
    )
    # Both dispatch and proposal preview check the nested job with this caller.
    if caller.workspaces is not None and not own and name != "job.start":
        workspace = _locate_workspace(request, caller)
        # A different plugin's tool can also declare inputs named job_id or turn_id.
        owned_target = workspace is PLUGIN_OWNED and not op.plugin
        if not owned_target and workspace not in caller.workspaces:
            raise OperationError("forbidden", 403, "Operation outside the token workspace")
    if op.side_effect != "read" and caller.write_tier == "read":
        raise OperationError("forbidden", 403, "This token is read-only")
    target = op.resolve(request, caller)
    if target is None:
        raise not_found("Target not found")
    return op, request, target


def check_job(name: str, payload: _Payload, caller: OperationCaller) -> tuple[Operation, OperationInput, Any]:
    with _operation_errors():
        return _check(name, payload, caller, job=True)


def _run(
    name: str,
    payload: _Payload,
    caller: OperationCaller,
    *,
    job: bool,
    write: OpContext | None = None,
    group_id: str | None = None,
) -> Any:
    with _operation_errors():
        op, request, target = _check(name, payload, caller, job=job)
        if op.side_effect == "read":
            write = None
        elif caller.write_tier == "propose":
            from app.kernel.proposals import propose

            return propose(op, request, target, caller)
        elif write is None:
            write = OpContext(
                caller.writer_type,
                caller.writer_id or caller.user.username,
                caller.run_id,
                group_id=group_id or str(uuid4()),
                staged_only=caller.staged_only,
            )
        elif caller.staged_only and not write.staged_only:
            write = replace(write, staged_only=True)

        with write_context(write):
            result = op.handler(request, OperationCall(caller, target, write))
    if not isinstance(result, op.output):
        raise TypeError(f"{name} must return {op.output.__name__}, got {type(result).__name__}")
    return result
