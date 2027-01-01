# Write a first-party plugin

English · [简体中文](README.zh-CN.md)

Put an npm package in `plugins/<id>/` for the backend to discover at startup. This `study-cards` example exposes two Python tools. One lists cards for the current account, and the other saves versioned Markdown cards. It also registers a purpose for agent turns. You can try both tools with just the local service.

```text
plugins/study-cards/
├── package.json
├── locale/en.json
└── server/skiplec_plugin_study_cards.py
```

The directory name is the plugin ID. Start with a lowercase letter and use lowercase letters and digits in words separated by hyphens. The limit is 64 characters. The Python module name must be globally unique and start with `skiplec_plugin_`. A frontend entry point is optional. The existing `vibe-study/client.tsx` and `cheatsheet/client.tsx` entries are Cordis plugins.

## Declare entry points and permissions

In `package.json`, list the [operation scopes](../sdk/operations.json) the tools and their nested calls need in `permissions`. The default for `defaultEnabled` is `true`. Every package states its `license`. With `SEE LICENSE IN LICENSE`, place a copy of the root `LICENSE` beside `package.json`.

```json
{
  "name": "@skiplec/plugin-study-cards",
  "version": "1.0.0",
  "license": "SEE LICENSE IN LICENSE",
  "engines": { "skiplec": "^0.1" },
  "skiplec": {
    "manifestVersion": 1,
    "server": { "module": "skiplec_plugin_study_cards" },
    "permissions": ["plugin_documents:read", "plugin_documents:write"]
  }
}
```

Provide `locale/en.json`. You can add other files such as `locale/zh.json` in the same format. Both `description` and `details` are optional.

```json
{"title": "Study cards"}
```

## Define tools and contributions

Save this code as `server/skiplec_plugin_study_cards.py`. The module exports `server` for the host to connect to. The plugin calls the kernel through the [Python SDK](../sdk/README.md#first-party-plugins).

```python
from mcp.server.mcpserver import Context, MCPServer
from mcp.types import ToolAnnotations
from skiplec_sdk.contributions import Contributions, DocumentType, Purpose
from skiplec_sdk.plugin import client, contribute, operation_meta

server = MCPServer("study-cards")


@server.tool(
    annotations=ToolAnnotations(read_only_hint=True, idempotent_hint=True),
    meta=operation_meta("plugin_documents:read"),
)
def list_cards(ctx: Context) -> dict:
    """List my study cards."""
    return client(ctx).call("plugin_document.list", {"collection": "cards"})


@server.tool(
    annotations=ToolAnnotations(read_only_hint=False, destructive_hint=False),
    meta=operation_meta("plugin_documents:write", "head"),
)
def save_card(ctx: Context, key: str, markdown: str, base_version: int = 0) -> dict:
    """Create a card or replace the version I read."""
    return client(ctx).call("plugin_document.put", {
        "collection": "cards", "key": key, "title": key,
        "markdown": markdown, "links": [], "base_version": base_version,
    })


contribute(server, Contributions(
    documents=[DocumentType(collection="cards")],
    purposes=[Purpose(id="study_cards_review", usage_label={"en": "Card review"},
                      needs="tools", tools=["list_cards"])],
))
```

- Declare each public tool's permission and undo behavior with `operation_meta(scope, undo)`. Read tools use the default `none`. For writes, choose the [undo behavior](../backend/app/kernel/README.md#operation) that matches the change. With `head` you can restore a previous version. Pass `0` on creation and the `version` you read on update. Read again after a conflict.
- The host registers public tools with `read_only_hint=True` as `read`. Their read-only tokens block writes and model calls. Other public tools default to `write`. Set `destructive_hint=True` for `destructive`. Set `idempotent_hint=True` if repeating the call has the same effect.
- To start a review turn, add `agents:run` and `agents:read` to `permissions`. Call [`agent.start`](../backend/app/plugin_host/README.md#models-and-sessions) from a write tool with `purpose` set to `study_cards_review`. A single model call requires `models:invoke`.
- `contribute` publishes `skiplec://contributions`. Only the host calls event handlers, document validators, Recipe steps, `on_finish` and Task implementation tools. Each Task exposes a background job under its declared name.

## Try it locally

Run these commands from the repository root with a version of curl that supports `--json`. Replace the default port 8088 if you changed `SKIPLEC_PORT`. With the [development overlay](../deploy/README.md#switch-between-the-default-startup-and-the-development-overlay), restart `backend`, `worker-default` and `worker-video` after editing a mounted plugin.

```bash
docker compose -f deploy/docker-compose.local.yml up -d --build
api=http://localhost:8088/api/operations
curl -fsS --json '{}' "$api/plugin.list"
curl -fsS --json '{"key":"first","markdown":"# Recall"}' "$api/study-cards.save_card"
curl -fsS --json '{}' "$api/study-cards.list_cards"
```

Find `study-cards` in the `plugins` array. Check that `status` is `ready` and `enabled` is `true`. After the first save, the list should contain a card with `key` set to `first`. Include the current `base_version` when saving that card again. Tool names carry the plugin ID prefix. Purpose IDs stay as declared.

Send `{"plugin_id":"study-cards","enabled":false}` to `plugin.set_enabled` to disable the plugin. Set it to `true` to enable it again. Disabling affects only the current account and stops its plugin turns and jobs. Users can still read and export cards through [`plugin_document.*`](../backend/app/kernel/README.md#plugin-documents).

If startup fails, check `error` in `plugin.list`. For `failed`, fix the package and restart. For `offline`, the host retries activation. An individual tool error returns `plugin_error`. For delivery failures, check `last_event_error` and call `plugin.retry_events` with `{"plugin_id":"study-cards"}` to retry.

The [host contract](../backend/app/plugin_host/README.md#contributions-and-handler-tools) lists the parameters for models, sessions, jobs and events. The runnable [sample-kit](../backend/tests/plugin_host/plugins/sample-kit/server/skiplec_plugin_sample_kit.py) demonstrates all contributions and is for tests only.
