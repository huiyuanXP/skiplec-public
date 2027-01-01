"""Activate first-party servers and expose their declarations to the kernel."""

from __future__ import annotations

import importlib
import sys
from collections.abc import Callable
from contextlib import nullcontext
from dataclasses import dataclass, field, replace
from pathlib import Path
from threading import Event, Lock, Thread
from typing import TYPE_CHECKING, Any

from jsonschema import Draft202012Validator
from pydantic import BaseModel

from app.core.config import settings
from app.kernel import operations as ops
from app.kernel import plugin_document_operations as documents
from app.kernel import plugin_events, plugin_registry, recipes, validation
from app.kernel.plugin_registry import PluginInfo
from app.llm import purpose_registry as purposes
from app.plugin_host import packages, runtime, schemas
from app.plugin_host.tokens import KernelTransport, plugin_token
from app.shared.logger import get_logger

if TYPE_CHECKING:
    from mcp.server.mcpserver import MCPServer
    from mcp.types import Tool
    from skiplec_sdk.contributions import Contributions, Recipe, RecipeStep, Task

    from app.kernel.recipe_runner import RecipeRun

logger = get_logger(__name__)
Payload = dict[str, Any]


@dataclass(frozen=True)
class RecipeInputs:
    payload: Payload
    step: Callable[[str, Payload], Payload]


@dataclass(frozen=True)
class _Active:
    server: MCPServer
    declarations: Contributions


@dataclass
class _Plugin:
    package: packages.PluginPackage
    info: PluginInfo
    activation: Lock = field(default_factory=Lock)
    active: _Active | None = None


_servers: dict[str, _Plugin] = {}
_kernel_operations: set[str] = set()
_registry_lock = Lock()
_monitor: Thread | None = None
_wake = Event()
_stopped = Event()


def _scope(info: PluginInfo, name: str, scope: Any) -> str:
    if not isinstance(scope, str) or scope not in info.permissions:
        raise ValueError(f"{name}: missing plugin permission for scope {scope!r}")
    return scope


def _operation(info: PluginInfo, tool: Tool) -> ops.Operation:
    hints = tool.annotations
    read = bool(hints and hints.read_only_hint)
    destructive = bool(hints and hints.destructive_hint)
    meta = tool.meta or {}
    if not read and "skiplec/undo" not in meta:
        raise ValueError(f"{tool.name}: write tools must declare skiplec/undo")
    output = schemas.output_model(tool.output_schema if tool.output_schema is not None else {"type": "object"})

    def handle(request: ops.OperationInput, call: ops.OperationCall) -> BaseModel:
        result = invoke(
            info.id,
            tool.name,
            request.model_dump(exclude_unset=True),
            call.caller,
            read_only=read,
            group_id=call.write.group_id if call.write else None,
        )
        return output.model_validate(result)

    return ops.Operation(
        name=f"{info.id}.{tool.name}",
        description=tool.description or tool.title or tool.name,
        input=schemas.input_model(tool.input_schema),
        output=output,
        scope=_scope(info, tool.name, meta.get("skiplec/scope")),
        side_effect="read" if read else "destructive" if destructive else "write",
        idempotent=bool(hints and hints.idempotent_hint),
        undo=meta.get("skiplec/undo", "none"),
        mode="sync",
        resolve=ops.own_account,
        handler=handle,
        plugin=info.id,
    )


def _job(info: PluginInfo, task: Task, tools: dict[str, Tool]) -> ops.Operation:
    def handle(request: ops.OperationInput, call: ops.OperationCall) -> ops.JobHandle:
        from app.plugin_host.tasks import start_task

        return start_task(info.id, task.name, request.model_dump(exclude_unset=True), call)

    schema = task.input_schema
    if schema is None:
        assert task.tool is not None
        schema = tools[task.tool].input_schema
    return ops.Operation(
        name=f"{info.id}.{task.name}",
        description=task.description,
        input=schemas.input_model(schema),
        output=ops.JobHandle,
        scope=_scope(info, task.name, task.scope),
        side_effect="write",
        idempotent=False,
        undo=task.undo,
        mode="job",
        resolve=ops.own_account,
        handler=handle,
        plugin=info.id,
    )


def _validator(plugin_id: str, tool: str) -> validation.Validator:
    def validate(candidate: validation.Candidate) -> validation.ValidationReport:
        arguments = {
            "kind": candidate.kind,
            "key": candidate.key,
            "title": candidate.content["title"],
            "markdown": candidate.content["markdown"],
            "data": candidate.content.get("data"),
        }
        result = invoke(plugin_id, tool, arguments, None, read_only=True)
        return validation.ValidationReport.model_validate(result)

    return validate


def _step(step: RecipeStep, tools: tuple[str, ...]) -> recipes.Step:
    def compute(run: RecipeRun) -> Payload:
        results = {s.produces: run.value(s.name) for s in run.recipe.steps if s.name in run.outcomes}
        return run.inputs.step(step.tool, {"input": run.inputs.payload, "results": results})

    return recipes.Step(
        name=step.name,
        description=step.description,
        prompt=step.prompt,
        inputs=tuple(step.inputs),
        produces=step.produces,
        tools=tools,
        output=schemas.output_model(step.output_schema) if step.output_schema is not None else None,
        compute=compute,
    )


def _recipe(plugin_id: str, spec: Recipe, operations: set[str]) -> tuple[recipes.Recipe, recipes.Goal]:
    name = f"{plugin_id}.{spec.name}"
    recipe = recipes.Recipe(
        name=name,
        description=spec.description,
        purpose=spec.purpose,
        steps=tuple(_step(step, _names(plugin_id, step.tools)) for step in spec.steps),
        exclusive=False,
        plugin=plugin_id,
    )
    goal = recipes.Goal(
        name=name,
        description=spec.description,
        target=spec.target,
        sources=tuple(spec.sources),
        budget=recipes.Budget(**spec.budget.model_dump()),
        recipe=name,
        plugin=plugin_id,
    )
    recipes.check_recipe(goal, recipe, operations)
    return recipe, goal


def _names(plugin_id: str, names: list[str]) -> tuple[str, ...]:
    return tuple(name if "." in name else f"{plugin_id}.{name}" for name in names)


def _operations(info: PluginInfo, spec: Contributions, listed: list[Tool]) -> list[ops.Operation]:
    tools = {tool.name: tool for tool in listed}
    if len(tools) != len(listed):
        raise ValueError("Duplicate MCP tool name")
    for tool in listed:
        if not ops.valid_name(f"{info.id}.{tool.name}", info.id):
            raise ValueError(f"Invalid tool name: {tool.name}")
    private = {item.tool for item in spec.events}
    private.update(item.validator for item in spec.documents if item.validator)
    private.update(item.on_finish for item in spec.purposes if item.on_finish)
    private.update(step.tool for recipe in spec.recipes for step in recipe.steps)
    private.update(task.tool for task in spec.tasks if task.tool)
    if missing := private.difference(tools):
        raise ValueError(f"Unknown MCP tools: {sorted(missing)}")
    for name in private:
        meta = tools[name].meta or {}
        if "skiplec/scope" in meta:
            _scope(info, name, meta["skiplec/scope"])
    operations = [_operation(info, tool) for tool in listed if tool.name not in private]
    recipes_available = {recipe.name for recipe in spec.recipes}
    for task in spec.tasks:
        if task.recipe and task.recipe not in recipes_available:
            raise ValueError(f"{task.name}: unknown recipe {task.recipe}")
        operations.append(_job(info, task, tools))
    if len({op.name for op in operations}) != len(operations):
        raise ValueError("Task and synchronous tool share an Operation name")
    return operations


@dataclass(frozen=True)
class _Entries:
    operations: list[ops.Operation]
    definitions: list[purposes.PurposeDefinition]
    recipes: list[tuple[recipes.Recipe, recipes.Goal]]
    schemas: dict[str, Payload | None]
    validators: dict[str, validation.Validator]


def _prepare(info: PluginInfo, spec: Contributions, tools: list[Tool]) -> _Entries:
    operations = _operations(info, spec, tools)
    names = _kernel_operations.union(op.name for op in operations)
    known = {item.purpose_id for item in purposes.list_purposes() if not item.plugin}
    local = {item.id for item in spec.purposes}
    if conflicts := known.intersection(local):
        raise ValueError(f"Purpose already registered: {sorted(conflicts)}")
    referenced = {recipe.purpose for recipe in spec.recipes}
    referenced.update(item.fallback_purpose for item in spec.purposes if item.fallback_purpose)
    if missing := referenced - known - local:
        raise ValueError(f"Unknown purposes: {sorted(missing)}")
    definitions = []
    for item in spec.purposes:
        allowed = _names(info.id, item.tools)
        if unknown := set(allowed) - names:
            raise ValueError(f"{item.id}: unknown operations {sorted(unknown)}")
        definitions.append(
            purposes.PurposeDefinition(
                purpose_id=item.id, plugin=info.id, tools=allowed, **item.model_dump(exclude={"id", "tools"})
            )
        )
    pairs = [_recipe(info.id, recipe, names) for recipe in spec.recipes]
    data_schemas = {}
    validators = {}
    for document in spec.documents:
        kind = f"plugin.{info.id}.{document.collection}"
        if document.data_schema is not None:
            Draft202012Validator.check_schema(document.data_schema)
        data_schemas[kind] = document.data_schema
        if document.validator:
            validators[kind] = _validator(info.id, document.validator)
    return _Entries(operations, definitions, pairs, data_schemas, validators)


def _remove(plugin_id: str, validators: list[str]) -> None:
    ops.remove_plugin(plugin_id)
    purposes.remove_plugin(plugin_id)
    recipes.remove_plugin(plugin_id)
    documents.remove_document_types(plugin_id)
    validation.remove_validators(validators)


def _register(plugin: _Plugin, active: _Active, entries: _Entries) -> None:
    events: dict[str, str] = {item.event: item.tool for item in active.declarations.events}
    info = replace(plugin.info, status="ready", error=None, events=events)
    validators = []
    with _registry_lock:
        if _servers.get(info.id) is not plugin:
            return
        try:
            for definition in entries.definitions:
                purposes.register_purpose(definition)
            for recipe, goal in entries.recipes:
                recipes.register_recipe(recipe)
                recipes.register_goal(goal)
            for kind, schema in entries.schemas.items():
                documents.register_document_type(kind, schema)
            for kind, check in entries.validators.items():
                validation.validator(kind)(check)
                validators.append(kind)
            for op in entries.operations:
                ops.add_operation(op)
            plugin_registry.put_plugin(info)
        except Exception:
            _remove(info.id, validators)
            raise
        plugin.info = info
        plugin.active = active


def _unregister(plugin: _Plugin) -> None:
    if plugin.active:
        validators = [
            f"plugin.{plugin.info.id}.{item.collection}"
            for item in plugin.active.declarations.documents
            if item.validator
        ]
        _remove(plugin.info.id, validators)
        plugin.active = None


def _offline(plugin: _Plugin, active: _Active | None, exc: BaseException) -> None:
    with _registry_lock:
        # A late failure from an earlier connection must leave its replacement intact.
        if _servers.get(plugin.info.id) is not plugin or plugin.active is not active:
            return
        _unregister(plugin)
        reason = str(exc) or type(exc).__name__
        if plugin.info.error != reason:
            logger.warning("Plugin %s offline: %s", plugin.info.id, reason)
        plugin.info = replace(plugin.info, status="offline", error=reason)
        plugin_registry.put_plugin(plugin.info)


def _load(package: packages.PluginPackage) -> MCPServer:
    from mcp.server.mcpserver import MCPServer
    from skiplec_sdk.plugin import use_transport

    assert package.module is not None
    root = (package.root / "server").resolve()
    if str(root) not in sys.path:
        sys.path.append(str(root))
    module = importlib.import_module(package.module)
    if not module.__file__ or not Path(module.__file__).resolve().is_relative_to(root):
        raise ValueError(f"{package.module} was imported from outside {root}")
    server = module.server
    if not isinstance(server, MCPServer):
        raise ValueError(f"{package.module}.server must be an MCPServer")
    use_transport(KernelTransport())
    return server


def _activate(plugin: _Plugin) -> None:
    # Keep imports and MCP exchanges outside the shared registry lock.
    with plugin.activation:
        if plugin.active:
            return
        try:
            from skiplec_sdk.contributions import Contributions
            from skiplec_sdk.plugin import CONTRIBUTIONS_URI

            server = _load(plugin.package)
            tools = runtime.list_tools(server)
            raw = runtime.read_resource(server, CONTRIBUTIONS_URI)
            spec = Contributions.model_validate_json(raw) if raw is not None else Contributions()
            _register(plugin, _Active(server, spec), _prepare(plugin.info, spec, tools))
        except (Exception, SystemExit) as exc:
            _offline(plugin, None, exc)


def _ready(plugin_id: str) -> tuple[_Plugin, _Active]:
    plugin = _servers.get(plugin_id)
    if plugin:
        if plugin.active is None:
            _activate(plugin)
        active = plugin.active
        if active:
            return plugin, active
    info = plugin_registry.get_plugin(plugin_id)
    reason = info.error if info and info.error else f"Plugin {plugin_id} is unavailable"
    raise ops.OperationError("unavailable", 503, reason)


def ensure_ready(plugin_id: str) -> None:
    info = plugin_registry.get_plugin(plugin_id)
    if info is None or info.status != "ready":
        _ready(plugin_id)


def contributions(plugin_id: str) -> Contributions:
    _, active = _ready(plugin_id)
    return active.declarations


def invoke(
    plugin_id: str,
    tool: str,
    arguments: Payload,
    caller: ops.OperationCaller | None,
    *,
    read_only: bool,
    group_id: str | None = None,
    timeout: float = 120.0,
    meta: Payload | None = None,
    should_stop: Callable[[], bool] | None = None,
    on_progress: runtime.Progress | None = None,
) -> Payload:
    plugin, active = _ready(plugin_id)
    grant = (
        plugin_token(
            plugin.info,
            caller,
            read_only=read_only,
            group_id=group_id,
            ttl=timeout,
            live=(lambda: not should_stop()) if should_stop else None,
        )
        if caller
        else nullcontext(None)
    )
    try:
        with grant as token:
            return runtime.call_tool(
                active.server,
                tool,
                arguments,
                token=token,
                timeout=timeout,
                meta=meta,
                should_stop=should_stop,
                on_progress=on_progress,
            )
    except runtime.ToolFailed as exc:
        raise ops.OperationError("plugin_error", 502, str(exc)) from exc
    except runtime.ServerUnavailable as exc:
        _offline(plugin, active, exc)
        raise ops.OperationError("unavailable", 503, str(exc)) from exc


def _watch(stopped: Event, wake: Event) -> None:
    while not stopped.is_set():
        wake.wait(30)
        wake.clear()
        if stopped.is_set():
            return
        try:
            for plugin in list(_servers.values()):
                if stopped.is_set():
                    return
                active = plugin.active
                if active is None:
                    _activate(plugin)
                else:
                    try:
                        runtime.list_tools(active.server)
                    except Exception as exc:
                        _offline(plugin, active, exc)
            if not stopped.is_set():
                from app.plugin_host import events

                events.deliver_due(should_stop=stopped.is_set)
        except Exception:
            logger.exception("Plugin monitor iteration failed")


def _install(plugin_id: str, package: packages.PluginPackage | packages.PackageError, scopes: set[str]) -> None:
    info = PluginInfo(id=plugin_id)
    if isinstance(package, packages.PackageError):
        reason = str(package)
    else:
        info = replace(
            info,
            version=package.version,
            permissions=package.permissions,
            default_enabled=package.default_enabled,
            text=package.text,
        )
        if unknown := package.permissions - scopes:
            reason = f"Unknown plugin permissions: {sorted(unknown)}"
        elif any(name.startswith(f"{plugin_id}.") for name in _kernel_operations):
            reason = f"Plugin id {plugin_id} conflicts with a kernel Operation"
        elif package.module:
            plugin = _Plugin(package, info)
            _servers[plugin_id] = plugin
            _activate(plugin)
            return
        else:
            plugin_registry.put_plugin(info)
            return
    logger.warning("Plugin %s failed: %s", plugin_id, reason)
    plugin_registry.put_plugin(replace(info, status="failed", error=reason))


def start(directory: Path | None = None, *, monitor: bool) -> None:
    global _monitor, _kernel_operations, _stopped, _wake
    try:
        stop()
        from app import operation_catalog  # noqa: F401

        _kernel_operations = ops.operation_names()
        scopes = ops.operation_scopes()
        for plugin_id, package in packages.scan(directory or Path(settings.PLUGINS_DIR)):
            _install(plugin_id, package, scopes)
        if monitor:
            # A monitor still unwinding after a timed join keeps its own stop signal.
            _stopped = Event()
            _wake = Event()
            plugin_events.on_published = _wake.set
            _monitor = Thread(target=_watch, args=(_stopped, _wake), name="plugin-monitor", daemon=True)
            _monitor.start()
    except Exception:
        logger.exception("Plugin host startup failed")


def stop() -> None:
    global _monitor
    plugin_events.on_published = None
    if _monitor:
        _stopped.set()
        _wake.set()
        _monitor.join(timeout=10)
        _monitor = None
    with _registry_lock:
        for plugin in _servers.values():
            _unregister(plugin)
        _servers.clear()
        plugin_registry.clear_plugins()
