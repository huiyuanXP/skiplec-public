"""Account settings and delivery status for installed plugins."""

from collections.abc import Mapping
from datetime import datetime

from pydantic import BaseModel, StrictBool

from app.kernel import operations as ops
from app.kernel import plugin_events, plugin_registry
from app.kernel.plugin_registry import PluginInfo, PluginStatus
from app.llm.purpose_registry import list_purposes
from app.notes.trash_store import _transaction
from app.persistence import plugin_documents, plugin_state
from app.plugin_host import agents, tasks


class PluginPurpose(BaseModel):
    id: str
    usage_label: Mapping[str, str]


class PluginView(BaseModel):
    id: str
    version: str
    text: Mapping[str, Mapping[str, str]]
    status: PluginStatus
    error: str | None
    enabled: bool
    default_enabled: bool
    permissions: list[str]
    operations: list[str]
    purposes: list[PluginPurpose]
    document_count: int
    failed_events: int
    last_event_error: str | None


class UninstalledPlugin(BaseModel):
    id: str
    titles: Mapping[str, str]
    document_count: int
    updated_at: datetime


class PluginList(BaseModel):
    plugins: list[PluginView]
    uninstalled: list[UninstalledPlugin]


class ListPlugins(ops.OperationInput):
    pass


class PluginRequest(ops.OperationInput):
    plugin_id: str


class SetEnabled(PluginRequest):
    enabled: StrictBool


class RetriedEvents(BaseModel):
    retried: int


def _views(user_id: str, plugins: list[PluginInfo]) -> tuple[list[PluginView], list[UninstalledPlugin]]:
    with _transaction() as tx:
        settings = plugin_state.saved_settings(tx, user_id)
        failures = plugin_state.failed_events(tx, user_id)
        summaries = plugin_documents.summaries(tx, user_id)
    operations = list(ops._registry.values())
    purposes = list_purposes()
    views = []
    for info in plugins:
        failure = failures.get(info.id)
        summary = summaries.get(info.id)
        views.append(
            PluginView(
                id=info.id,
                version=info.version,
                text=info.text,
                status=info.status,
                error=info.error,
                enabled=settings.get(info.id, info.default_enabled),
                default_enabled=info.default_enabled,
                permissions=sorted(info.permissions),
                operations=sorted(op.name for op in operations if op.plugin == info.id),
                purposes=[
                    PluginPurpose(id=p.purpose_id, usage_label=p.usage_label) for p in purposes if p.plugin == info.id
                ],
                document_count=summary["count"] if summary else 0,
                failed_events=failure[0] if failure else 0,
                last_event_error=failure[1] if failure else None,
            )
        )
    installed = {info.id for info in plugins}
    uninstalled = [
        UninstalledPlugin(
            id=plugin_id,
            titles=summary["titles"],
            document_count=summary["count"],
            updated_at=summary["updated_at"],
        )
        for plugin_id, summary in sorted(
            ((plugin_id, summary) for plugin_id, summary in summaries.items() if plugin_id not in installed),
            key=lambda item: (item[1]["updated_at"], item[0]),
            reverse=True,
        )
    ]
    return views, uninstalled


@ops.operation(
    "plugin.list",
    description=(
        "List installed plugins, their contributions and this account's settings and delivery errors, "
        "the document count of each plugin, and uninstalled plugins that still hold this account's documents."
    ),
    input=ListPlugins,
    output=PluginList,
    scope="plugins:read",
    side_effect="read",
    idempotent=True,
    undo="none",
    mode="sync",
    resolve=ops.own_account,
)
def list_plugins(request: ListPlugins, call: ops.OperationCall) -> PluginList:
    views, uninstalled = _views(call.caller.user.clerk_user_id, plugin_registry.list_plugins())
    return PluginList(plugins=views, uninstalled=uninstalled)


def _managed_plugin(request: PluginRequest, caller: ops.OperationCaller) -> PluginInfo:
    if caller.plugin_id:
        raise ops.OperationError("forbidden", 403, "Plugins cannot manage plugins")
    info = plugin_registry.get_plugin(request.plugin_id)
    if info is None or not plugin_registry.valid_id(info.id):
        raise ops.not_found("Plugin not found")
    return info


def _save(user_id: str, info: PluginInfo, enabled: bool) -> None:
    with _transaction(independent=True) as tx:
        # The first two writers also need a common row to lock.
        key = {"user_id": user_id, "plugin_id": info.id}
        tx.execute(
            """INSERT INTO plugin_settings (clerk_user_id, plugin_id, enabled)
               VALUES (:user_id, :plugin_id, :enabled)
               ON CONFLICT (clerk_user_id, plugin_id) DO NOTHING""",
            {**key, "enabled": info.default_enabled},
        )
        previous = tx.query(
            """SELECT enabled FROM plugin_settings
               WHERE clerk_user_id = :user_id AND plugin_id = :plugin_id FOR UPDATE""",
            key,
        )[0]["enabled"]
        plugin_state.save_setting(tx, user_id, info.id, enabled)
        if previous != enabled:
            event = "plugin.enabled" if enabled else "plugin.disabled"
            plugin_events.publish(tx, user_id, event, {}, plugin_id=info.id)


@ops.operation(
    "plugin.set_enabled",
    description=(
        "Enable or disable a plugin for this account. Disabling stops its turns and jobs. "
        "A failed plugin must be fixed and the server restarted before its state can change."
    ),
    input=SetEnabled,
    output=PluginView,
    scope="plugins:write",
    side_effect="write",
    idempotent=True,
    undo="none",
    mode="sync",
    resolve=_managed_plugin,
)
def set_enabled(request: SetEnabled, call: ops.OperationCall) -> PluginView:
    info = call.target
    if info.status == "failed":
        raise ops.OperationError(
            "conflict", 409,
            "Fix the plugin package and restart the server before changing this plugin's enabled state.",
        )
    user_id = call.caller.user.clerk_user_id
    _save(user_id, info, request.enabled)
    if not request.enabled:
        # Repeating a disable retries cleanup after an interruption.
        agents.stop_plugin_turns(user_id, request.plugin_id)
        tasks.stop_plugin_tasks(user_id, request.plugin_id)
    views, _ = _views(user_id, [info])
    return views[0]


@ops.operation(
    "plugin.retry_events",
    description="Requeue failed events for a plugin on this account.",
    input=PluginRequest,
    output=RetriedEvents,
    scope="plugins:write",
    side_effect="write",
    idempotent=True,
    undo="none",
    mode="sync",
    resolve=_managed_plugin,
)
def retry_events(request: PluginRequest, call: ops.OperationCall) -> RetriedEvents:
    with _transaction(independent=True) as tx:
        count = plugin_state.retry_failed(tx, call.caller.user.clerk_user_id, request.plugin_id)
    if count:
        plugin_events.wake_monitor()
    return RetriedEvents(retried=count)
