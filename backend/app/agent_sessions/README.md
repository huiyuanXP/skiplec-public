# Server-side agent turns

English · [简体中文](README.zh-CN.md)

One turn produces one answer. After submission, the server continues execution and keeps events even if subscribers disconnect. Each domain registers its turn kind and saves its answers.

- [Chat](../chat/README.md) uses `ChatTurnKind` (`chat`) to save the assistant message in the settlement transaction. Stopping preserves the text and steps already recorded.
- [Vibe Study](../vibe_study/README.md) uses `VibeStudyTurnKind` (`vibe_study`) to validate and save explanations, deep dives, follow-ups and retelling assessments in `finish`. A failed save can reuse the turn result. Stopping discards the draft.
- [Plugins](../plugin_host/README.md#models-and-sessions) use `PluginTurnKind` (`plugin`). Its `finish` method calls the plugin's optional `on_finish` tool to save the result.

| File | Responsibility and entry points |
| --- | --- |
| `store.py` | PostgreSQL state machine, leases, replay by sequence number and retention. SQLAlchemy and the Data API share the transaction interface. |
| `kinds.py` | Registers each `TurnKind` with `register_kind`. Domains implement `prepare`, `failure`, `finish` and `save`. In the self-hosted edition the `failure` hook can use `provider_rejection` to map upstream rejections, insufficient balance, agent provider errors, gateway errors, dispatch-selection errors and endpoint-not-found errors to the turn error; upstream failures keep `client_error=false` and `UpstreamError.detail` stays in the gateway log. The hosted edition keeps the generic failure message. |
| `runtime.py` | `dispatch_turn` dispatches a turn, `run_turn` claims and runs it, `stop_turn` stops it, and `settle_expired` handles lost turns. The process lifecycle manages the instance lock and shutdown signals. |
| `node_process.py` | Warms up one idle process and recycles it after 10 minutes idle. Each Node session has its own child process. Tool declarations and credentials travel in one line of stdin JSON. See [Node session CLI](../../../agents/README.md#session-cli) for the protocol. |
| `external.py` | `ExternalAgent`: runs a turn on an external Agent Provider for `TurnPlan.endpoint_id` and emits the same `text`, `step`, `meta` and `reset` events as `pi` through the gateway. The backend executes declared tools through MCP `tools/call` with the turn token; the token's scopes and write tier come from `TurnPlan`, and the token stays in the backend. `TurnPlan.mode`, `session_id` and `resume` carry the Profile Mode and saved session, and stopping cancels the daemon run. |
| `routes.py` | SSE, stop and warm-up routes for the current user. |

## States and failure boundaries

1. The API caller first checks `runtime.draining()` and returns 503 during shutdown. It calls `store.start(..., owner=runtime.owner_id())`, committed together with the business write. After the commit, it calls `dispatch_turn(turn)` when the turn is `queued`. A resend with the same id returns the existing record and dispatches again when it is still `queued`. Atomic claiming guarantees a single execution, and `SessionBusyError` is raised when the session already has an active turn.
2. `queued` turns wait for a slot in dispatch order. After claiming, a turn enters `running` and the business code returns a `TurnPlan`. The runtime chooses the executor from `TurnPlan.endpoint_id`: an external Agent Provider source uses `ExternalAgent`, and other sources use the Node session process. Each gateway authorization renews the lease and accumulates usage for the actual calls. `plan_tools` reads each operation's description and input schema from the kernel registry according to `TurnPlan.tools`; an unregistered name settles the turn as `failed`. Tools execute through MCP `tools/call` with the token bound to that turn and workspace: Node passes the token to its child process, while `ExternalAgent` calls MCP itself and keeps the token in the backend. When `TurnPlan.scopes` is `None`, the token uses the default scope `sources:read`. The default `write_tier` is `read`.
3. The writer writes meta first and the first text segment immediately; later segments are batched at about 80 ms, and steps trigger a write. During a brief database outage, a separate thread keeps reading the executor while the writer saves content and retries with backoff; the final batch and the settlement each retry for up to 10 minutes. Gateway authorization waits at most 45 seconds. The in-memory buffer is released when the process exits.
4. Terminal states are `completed`, `stopped` or `failed`. The result commits in the same transaction as `TurnKind.save`. A user stop settles the turn from persisted events and immediately aborts the local model stream and turn execution. The entire turn has a 30-minute deadline. SIGTERM / SIGINT starts a shutdown window of about 5 seconds for the executor to flush content and settle the turn as failed.
5. A process renews leases for queued and running turns every 5 seconds. When a lease goes 20 seconds without renewal, a subscriber waits at least 3 more seconds and checks again, and the hourly cleanup task also checks expired turns. A lost failure carries `lost=true`. The original executor can renew or submit a complete answer; when the user stops the turn or starts a new turn, the user's action takes precedence. At startup, a process file lock in the temporary directory identifies exited instances and directly settles their leftover turns.
6. Terminal events are kept for 1 hour and turn records for 7 days. Permanently deleting the owning session or account cascades the cleanup.

## Continuing a turn and recovering results

`prepare` runs once. `TurnPlan.context` carries domain-specific data to `finish` within the process. A `TurnOutcome` from `finish` settles the turn. A new `TurnPlan` makes the executor write `{"type":"reset"}`. Once that write succeeds, the executor starts another executor session (Node or external Agent) with the new plan and calls `finish` again. The domain controls the number of continuations. Sessions share the turn lease, deadline and cumulative usage. Each releases its own execution resources, gateway binding and session token.

`replay` concatenates text deltas and updates steps by id. A note step or `reset` event clears the text and keeps steps and metadata. Step ids in a new session include the sequence number of its `reset` event so updates stay distinct across sessions.

If generation succeeds but saving fails, `finish` can return a `completed` result with `save_error`. The turn stores the reason and answer in `agent_turns.result` so the domain can retry the save directly. `store.open_turns(user, kind)` selects the latest turn per session by `(created_at, id)` for that user and kind. It returns queued, running and failed turns and completed turns with a nonempty `save_error` in ascending creation order. `store.discard(turn_id, user)` returns true when it deletes a finished turn belonging to that user with `lost=false`. This also removes earlier turns in the same session and the associated events.

## Plugin turns

`runtime.serving()` is true while `runtime.lifespan()` serves the API. The API dispatches its own plugin turns directly. Celery and one-off jobs call `agent.start` with the same inputs. The host stores their turns as `queued` with `owner=NULL` and returns immediately. While the API is offline, these turns stay queued without a lease.

Each API process with registered plugins checks for unowned plugin turns about once a second in `created_at, id` order. A conditional update in `dispatch_turn` assigns each turn to one process and starts its lease. Shutdown leaves pending turns for the next API process.

[PluginTurnKind](../plugin_host/agents.py) registers as `plugin`. Its `prepare` method checks that the plugin is still enabled and the purpose is valid, then builds the tool list from `PurposeDefinition.tools`. With a single workspace, it binds that value to tools with a `workspace` field. The turn token uses the scopes and write tier saved in the request. Verification recovers the plugin ID from the turn and checks enablement again. Plugins can process their own data with an empty workspace set.

The save tool runs only if generation succeeds and the turn is still active. If the tool fails, the turn becomes `failed`. The tool commits its writes separately from turn settlement, so `save` does nothing. See the [plugin host](../plugin_host/README.md#models-and-sessions) for arguments and cancellation.

## HTTP endpoints

- `GET /api/agent/turns/{id}/events?after=0` streams over SSE, in order: activity status, `{seq,event}` records with a sequence number greater than after, and the terminal `{type:"settled",turn_id,status,lost,result}`. It sends a ping after 15 seconds idle. Reconnecting clients pass the last sequence number received.
- `POST /api/agent/turns/{id}/stop` returns `{turn_id,status}`; repeated calls return the current status. Looking up or stopping another user's turn returns 404.
- `POST /api/agent/turns/warm` triggers warm-up and returns 204. During database recovery, the first request returns 503 with Retry-After, and connected SSE streams wait for recovery.

## Settings and deployment

| Setting | Default | Purpose |
| --- | --- | --- |
| `AGENT_TURN_BACKEND` | `inprocess` | Dispatch from an API background thread. Unknown values raise an error. |
| `AGENT_MAX_PROCESSES` | `6` | Execution concurrency per API process, plus one warm-up slot. |
| `AGENT_RUNNER_NAME` | `api` | Workers in the same temporary directory share a stable name. Each host or standalone container uses its own name. |
| `AGENT_MCP_URL` | `http://127.0.0.1:8000/api/mcp` | MCP URL reachable by child processes. |


## Verification

From the repository root, run `scripts/backend-test.sh -q tests/agent_sessions tests/gateway/test_agent_server.py` and `python3 scripts/check_docs.py`. The tests cover PostgreSQL, the real Node CLI, the loopback gateway, stopping, recovery and resuming an SSE stream.
