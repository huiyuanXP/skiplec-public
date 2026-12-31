# Server-side agent turns

English · [简体中文](README.zh-CN.md)

One turn produces one answer. After the browser submits, the server keeps the turn running and preserves execution and events when subscribers disconnect. Business code prepares the input, processes the result and saves the answer in the settlement transaction.

| File | Responsibility and entry points |
| --- | --- |
| `store.py` | PostgreSQL state machine, leases, replay by sequence number and retention. SQLAlchemy and the Data API share the transaction interface. |
| `kinds.py` | Registers `TurnKind` values with `register_kind`. Business code hooks in through `prepare`, `failure`, `finish` and `save`. `replay` concatenates text deltas, overwrites steps by id, and clears the body when it sees a note step. |
| `runtime.py` | `dispatch_turn` dispatches a turn, `run_turn` claims and runs it, `stop_turn` stops it, and `settle_expired` handles lost turns. The process lifecycle manages the instance lock and shutdown signals. |
| `node_process.py` | Warms up one idle process and recycles it after 10 minutes idle. Each turn exclusively owns one child process; tool declarations and credentials travel in one line of stdin JSON. See [Node session CLI](../../../agents/README.md#session-cli) for the protocol. |
| `routes.py` | SSE, stop and warm-up routes for the current user. |

## States and failure boundaries

1. The caller first checks `runtime.draining()` and returns 503 during shutdown. It calls `store.start(..., owner=runtime.owner_id())`, committed together with the business write. After the commit, it calls `dispatch_turn(turn)` when the turn is `queued`. A resend with the same id returns the existing record and dispatches again when it is still `queued`. Atomic claiming guarantees a single execution, and `SessionBusyError` is raised when the session already has an active turn.
2. `queued` turns wait for a slot in dispatch order. After claiming, a turn enters `running` and the business code returns a `TurnPlan`. Each gateway authorization renews the lease and accumulates usage for the actual calls. `session_input` reads each operation's description and input schema from the kernel registry according to `TurnPlan.tools`; an unregistered name settles the turn as `failed`. When Node executes a tool, it submits arguments through MCP `tools/call` using a read-only access token bound to that turn and workspace.
3. The writer writes meta first and the first text segment immediately; later segments are batched at about 80 ms, and steps trigger a write. During a brief database outage, a separate thread keeps reading Node while the executor saves content and retries with backoff; the final batch and the settlement each retry for up to 10 minutes. Gateway authorization waits at most 45 seconds. The in-memory buffer is released when the process exits.
4. Terminal states are `completed`, `stopped` or `failed`. The result commits in the same transaction as `TurnKind.save`. A user stop keeps the steps and text already written to storage and immediately aborts the model stream and child process in this process. A single execution is limited to 30 minutes. SIGTERM / SIGINT starts a shutdown window of about 5 seconds, in which the executor writes out existing content and settles the turn as failed.
5. A process renews leases for queued and running turns every 5 seconds. When a lease goes 20 seconds without renewal, a subscriber waits at least 3 more seconds and checks again, and the hourly cleanup task also checks expired turns. A lost failure carries `lost=true`. The original executor can renew or submit a complete answer; when the user stops the turn or starts a new turn, the user's action takes precedence. At startup, a process file lock in the temporary directory identifies exited instances and directly settles their leftover turns.
6. Terminal events are kept for 1 hour and turn records for 7 days. Permanently deleting the owning session or account cascades the cleanup.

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
