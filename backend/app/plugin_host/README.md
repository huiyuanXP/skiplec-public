# First-party plugin host

English · [简体中文](README.zh-CN.md)

The host registers tools, purposes, document types, Recipes, tasks and event subscriptions from Python MCP servers. Start with the [example plugin](../../../plugins/README.md), then use the table below to find the code you need. The kernel depends only on registries. Plugins call the kernel through the [SDK](../../../sdk/README.md#first-party-plugins).

| File | Responsibilities and entry points |
| --- | --- |
| `packages.py` | `scan` finds subdirectories with a `package.json`. `load_package` reads the manifest and locale files and checks paths, modules and versions |
| `host.py` | `start` activates plugins, `invoke` calls tools and `stop` removes registrations. Each plugin has its own activation lock |
| `runtime.py`, `schemas.py` | List tools, read resources and call tools over in-process MCP. Adapt JSON Schema to Pydantic input and output models for operations |
| `tokens.py` | `plugin_token` issues a token for the call. `KernelTransport` forwards SDK requests to `execute_operation` |
| `lifecycle_operations.py`, `events.py` | Manage account settings and failed deliveries, claim committed events and deliver them |
| `model_operations.py`, `agent_operations.py`, `agents.py` | Single model calls, turn operations and `PluginTurnKind` |
| `tasks.py` | `start_task` creates a job. `run_plugin_task` claims it and runs a tool or Recipe |

## Startup, outages and recovery

Three entry points read the same packages from `settings.PLUGINS_DIR`, which defaults to `plugins/` at the repository root. Each process has its own registry.

| Entry point | Startup |
| --- | --- |
| [API](../main.py) | The lifespan calls `host.start(monitor=True)` for health checks, reactivation and event delivery. It calls `host.stop()` on shutdown |
| [Celery](../core/celery_app.py) | `worker_init` calls `host.start(monitor=False)`. Prefork children inherit the registry |
| [One-off runner](../document_parsing/oneoff_runner.py) | For `kind="plugin"`, the runner calls `host.start(monitor=False)` before running the job |

The self-hosted [image](../../../deploy/Dockerfile.backend) includes plugins and the Python SDK. The [development overlay](../../../deploy/docker-compose.local-dev.yml) mounts both directories read-only for the API and workers.


1. The host loads kernel operations first. Each package needs a `name`, a SemVer `version` and an npm range in `engines.skiplec` compatible with the current [Skiplec version](../core/version.py). Set `skiplec.manifestVersion` to 1 and provide at least one of `client.entry` and `server.module`. Include a `title` in `locale/en.json`. The plugin root cannot be a symlink. Keep the Python entry point, locales and manifest inside the plugin. Permissions use kernel scopes. A conflict with a kernel operation prefix or a package validation error sets the status to `failed`.
2. Frontend-only packages register metadata. For a server, the host imports `server: MCPServer` from `server/<module>.py` or `server/<module>/__init__.py` and lists tools over an in-memory transport. Once per activation, it reads the `skiplec://contributions` text resource, treating a missing resource as an empty set. The host checks declarations, tool references and schemas. Successful registration sets the status to `ready`. On failure the host rolls back these registrations, sets the status to `offline` and records the reason. Other plugins continue to start.
3. MCP `isError` or a timeout returns `plugin_error` (502) for that call. The server stays online. Public synchronous tools default to 120 seconds. A lost connection returns `unavailable` (503). The host removes the plugin's operations, purposes, Recipes, Goals, document types and validators, keeping its status and known subscriptions. Calling a removed operation by name returns `unknown_operation` (404).
4. The API monitor checks servers when woken or after 30 seconds. Listing tools and reading resources each have a 10-second limit. A failed health check also takes the plugin offline. Successful reactivation restores its registrations. Workers try to reactivate offline servers before running jobs. Restart each process after changing the manifest, module or installation directory so it scans and imports the code again.

## Contributions and handler tools

Declare contributions in the five lists of [Contributions](../../../sdk/python/skiplec_sdk/contributions.py). Names must be unique within each category. Subscribe at most once per event. Tool names and local Task and Recipe names match `[a-z][a-z0-9_]*`. Public synchronous tools and Tasks share the `<plugin ID>.<name>` namespace. Purpose IDs are globally unique. Include the plugin name and separate words with underscores.

| List and type | Declaration | Handler arguments and results |
| --- | --- | --- |
| `purposes: Purpose` | Provide `id` and `usage_label` with an `en` label. List the operations available to turns in `tools`. You can set `system_prompt`, `on_finish` and [model requirements](../llm/README.md#purposes-and-profiles) | `on_finish(turn_id, session_id, content, context, output_truncated)` runs when a turn succeeds and is still valid. The tool saves the result. A tool failure fails the turn |
| `documents: DocumentType` | `collection` forms `plugin.<id>.<collection>`. Use `data_schema` to constrain `data` and `validator` to select a validation tool | `validator(kind, key, title, markdown, data)` returns a [ValidationReport](../kernel/validation.py) object such as `{"passed":true}`. `data` can be null. The validator uses only its arguments and receives no plugin token |
| `recipes: Recipe` | `name`, `description`, `purpose`, `steps`, `target`, `sources` and `budget`. The host also registers a Goal of the same name | Each `RecipeStep.tool(input, results)` receives the original job input and earlier results keyed by `produces`. It returns the result object for this step |
| `tasks: Task` | `name`, `description`, `scope` and `undo` (default `change`). Choose either `tool` or `recipe` | A `tool` receives the job input fields directly and returns a result object. The tool's input schema is the default. For `recipe`, supply a local Recipe name and the required `input_schema` |
| `events: EventSubscription` | `event` and `tool` | `tool(event_id, event, payload)` receives an integer ID, an event name and an object. Returning successfully acknowledges delivery. Raise an exception on failure |

Register each handler with `@server.tool()` and refer to it by local name. The host calls handlers only through their callbacks. Handlers can omit the permission and undo metadata required for public tools. Declare any scope you do supply in the manifest. `Purpose.tools` and `RecipeStep.tools` refer to registered operations. Use full names for kernel operations. The host prefixes short names for this plugin. To expose the same logic publicly, add a separate public tool that calls the same function.

Use the plugin ID prefix for both `Recipe` and Goal names when querying `recipe.get` or `goal.get`. Each `RecipeStep` also requires `name`, `description`, `prompt`, `inputs` and `produces`. Inputs come from `sources` or earlier outputs. The final output must match `target`. The `Budget` fields `tokens`, `minutes` and `submissions` take positive integers. See [sample-kit](../../tests/plugin_host/plugins/sample-kit/server/skiplec_plugin_sample_kit.py) for a complete example and [Recipes and Goals](../kernel/README.md#recipes-and-goals) for the rules.

## Accounts and tokens

`plugin.list` (`plugins:read`) shows installation status, tools, purposes, the current user's `enabled` flag, each plugin's `document_count` and delivery errors, plus `uninstalled`: plugins with this account's visible documents that are no longer in the registry, with their recorded `titles`, `document_count` and latest `updated_at`, newest first. The host stores settings per user and plugin in `plugin_settings` and falls back to `defaultEnabled`. Both `plugin.set_enabled` and `plugin.retry_events` require `plugins:write`. Plugin identities cannot change settings or retry events. `plugin.set_enabled` returns 409 `conflict` for a `failed` plugin until its package is fixed and the server restarts; `plugin.retry_events` still works for it. Disabling a plugin hides its MCP tools, model catalog purposes, Recipes and Goals. It blocks calls and stops that user's active turns and jobs. Disable it again to retry cleanup. Saved [documents](../kernel/README.md#plugin-documents) still belong to the user.

For each tool call with a caller, the host puts a short-lived token in MCP `_meta["skiplec/token"]`. `client(ctx)` uses it over the in-process transport. The token binds the plugin, user and caller's workspaces. Its scopes are the intersection of the manifest permissions and the caller's scopes. It inherits the caller's write tier. Public read-only tools always run at `read` and cannot write or call `model.invoke`. The kernel checks [permissions and ownership](../kernel/README.md#operation) on every call. The host revokes the token when the call ends. Expiry, disabling the plugin or stopping the job also ends authorization.

## Models and sessions

Only plugins can call `model.invoke` (`models:invoke`) and `agent.start` (`agents:run`). The `purpose` must belong to the calling plugin. Pass 1 to 200 plain-text entries in `messages`. Each has a `role` of `system`, `user` or `assistant` and a string `content`. You can specify `model` and `provider`. The gateway records usage by plugin ID and purpose.

- A single call returns `text`, `data`, the model, source and token counts. With `output_schema`, the response must be a matching JSON object. An invalid reply returns `model_reply_invalid`. Use `task_id` to link a task owned by the current user.
- Each `agent.start` submits the full message list for one turn. The final role must be `user`. You can reuse a `session_id`. An active turn in that session returns 409. Use `system` to replace the purpose's system prompt. The host passes up to 16 KiB of `context` to `on_finish`. The default `workspaces` list is empty. The `write_tier` defaults to `read` and also accepts `propose` or `auto`. The caller's authorization limits both workspaces and tier.
- `agent.start` returns `turn_id`, `session_id` and `status="queued"`. The API dispatches turns started in its process directly. Turns started in Celery or one-off jobs stay queued until an API process claims and runs them, even if the API is offline when the job submits them.
- `write_tier` limits the model's tools. The `on_finish` handler inherits the initiating caller's write tier, so even a read-only turn can save its result. Declare `plugin_documents:write` in the manifest to save documents. The callback has a 60-second limit. Declare `output_truncated: bool` to check whether the model reached its output limit. Handlers can omit this parameter.
- Pass the returned `turn_id` to `agent.get` (`agents:read`). It returns `status`, `content`, `output_truncated`, `error`, `error_kind`, `events` and `next`. The truncation flag defaults to `false` until a result is available. Start with `after=0` and use `next` as the next `after` to read more `{seq, event}` entries. `agent.cancel` (`agents:run`) stops the turn and keeps the partial answer. The [turn runtime](../agent_sessions/README.md) handles events, leases and settlement.

## Background jobs

For the test plugin, call `job.start` with `{"operation":"sample-kit.digest","input":{"words":["recall"]}}`. The caller needs `jobs:run` and the scope declared by the Task. The job stores its input, plugin, intersected permissions and workspaces. A dispatch failure returns 503 and marks the job failed. A worker claims a `pending` job and checks the user, plugin enablement and declaration again before execution. Tools and steps can read the job ID from `_meta["skiplec/job_id"]`.

Tools report progress with `await ctx.report_progress(done, total, message)`. For Recipes, the Runner reports progress by step. Pass `job_id` to `job.get` (`jobs:read`) to see `progress`, `current_step`, `result.output` or `error_message`. Call `job.cancel` (`jobs:run`) to cancel. Jobs have a limit of 1800 seconds. One-off execution is also subject to `ONEOFF_TASK_TIMEOUT_SECONDS`. On cancellation or timeout the host stops waiting and revokes the token. Python code already running may continue.

## Event delivery

The [kernel](../kernel/plugin_events.py) writes events to `plugin_events` in the business transaction. The API monitor claims committed rows in a separate transaction. Account cleanup follows the sequence below. The queue retries handler failures independently of the user action.

| Event | `payload` fields | Timing |
| --- | --- | --- |
| `note.trashed`, `note.restored` | `note_id` | A note enters or leaves the Trash. Papers have a separate deletion flow without `note.*` events |
| `note.purged` | `note_id` | After a 24-hour wait from the cleanup claim, the sweep confirms that no content remains and deletes the row |
| `knowledge.merged` | `source_id`, `target_id` | Knowledge points merge |
| `knowledge.deleted`, `course.deleted` | `point_ids` array and `course_id`, respectively | The item enters the Trash and can still be restored |
| `account.purged` | `user_id`, `username` | Once cleanup checks pass, the event commits separately before account storage deletion. The account may already be gone at delivery |
| `plugin.enabled`, `plugin.disabled` | `{}` | The account setting changes. Only the affected plugin receives the event |

- If initial activation fails before subscriptions are known, the kernel holds events for the offline plugin. The host claims events only for `ready` plugins and skips removed subscriptions. It checks enablement at delivery for ordinary business events and skips them if disabled. Settings and account cleanup events bypass this check. `plugin.disabled` has no token. Account cleanup handlers should also work without one.
- The [queue](../persistence/plugin_state.py) groups events by plugin and user and preserves event ID order within each group. A lease or retry delay on an earlier event blocks later ones. Each lease lasts 120 seconds. Handlers have 60 seconds. A process interruption or failed acknowledgement can cause redelivery. Use `event_id` to make handlers idempotent.
- Retries use exponential backoff starting at 30 seconds and capped at 1 hour. After the eighth failure, automatic retries stop and later events can proceed. `plugin.list` returns `failed_events` and `last_event_error`. Users can pass `plugin_id` to `plugin.retry_events` to requeue failures for that account and plugin. Failed records stay for 7 days from `failed_at`. The monitor clears expired records hourly.

## Verification

Run `scripts/backend-test.sh -q tests/plugin_host` from the repository root. Tests use the [sample-kit package](../../tests/plugin_host/plugins/sample-kit/package.json) and isolate the registry with `host.start(directory, monitor=False)`.

| Test file | Coverage |
| --- | --- |
| [`test_packages.py`](../../tests/plugin_host/test_packages.py) | Checks manifests, paths and version ranges and verifies that a broken package leaves other packages discoverable. |
| [`test_host.py`](../../tests/plugin_host/test_host.py) | Checks registration in the API and workers, rollback on activation failure, tool timeouts and recovery after an outage. |
| [`test_access.py`](../../tests/plugin_host/test_access.py) | Covers scope intersection, write tiers, document and workspace isolation, and token revocation. |
| [`test_enablement.py`](../../tests/plugin_host/test_enablement.py) | Checks manifest defaults, per-account visibility, repeated settings changes and import boundaries. |
| [`test_events.py`](../../tests/plugin_host/test_events.py) | Checks delivery after commit, rollback, ordering, retries and redelivery after interruption. |
| [`test_jobs.py`](../../tests/plugin_host/test_jobs.py) | Covers tool and Recipe execution, failed dispatch, cancellation and writes after cancellation. |
| [`test_agents.py`](../../tests/plugin_host/test_agents.py) | Checks gateway usage, purpose ownership, reply validation, saving results and stopping turns. |
