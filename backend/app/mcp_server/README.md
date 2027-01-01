# Skiplec MCP server

English · [简体中文](README.zh-CN.md)

FastAPI serves stateless Streamable HTTP with JSON responses at `POST /api/mcp` and `POST /api/mcp/`. The official Python SDK's low-level `Server` builds schemas per caller on every tool discovery, and on each call gives the handler the JSON-RPC request id and lets it return structured results and resource links. Tool declarations and business validation share the [kernel registry](../kernel/README.md#operation).

## Self-hosted edition integration

1. Open Settings → External agents → Access tokens (`/setting?section=agents#access-tokens`), enter a name, choose the write tier and validity period, then click "Create token". The choices are Read-only, Propose (default) and Automatic, and the default validity period is 90 days. The token is shown only once, so copy the commands for your client before you leave.
2. Run the matching command in a terminal where your client runs. The settings page fills in the current site address for you. The examples use the local default port, and `skp_…` stands for the token you just created.

   Claude Code

   ```sh
   claude mcp add --transport http --scope user skiplec http://localhost:8088/api/mcp --header "Authorization: Bearer skp_…"
   ```

   Codex (keep the variable in the environment that starts Codex)

   ```sh
   export SKIPLEC_MCP_TOKEN=skp_…
   codex mcp add skiplec --url http://localhost:8088/api/mcp --bearer-token-env-var SKIPLEC_MCP_TOKEN
   ```

3. Start a new session, ask the agent to list the `skiplec` tools and call `source.list` with `{}`. If you get the `courses` list, you are connected; an empty list counts as success too. Claude Code shows the dot in tool names as an underscore (`source_list`), while Codex shows the original name. Return to Settings to see the last used time.
4. To disable a token, choose "Revoke" in the same list and confirm. The next request using that token returns HTTP 401.

## Files and request flow

| File | Responsibility |
| --- | --- |
| `__init__.py` | Entry point of the MCP adapter package |
| `endpoint.py` | `run_endpoint` starts and stops `StreamableHTTPSessionManager` with the application; `MCPEndpoint` forwards requests |
| `auth.py` | SDK Bearer middleware and `SkiplecVerifier`; puts the verified caller and token id into `VerifiedToken` |
| `server.py` | Tool discovery, tool calls, account context, result and error mapping |
| `replay.py` | Serializes retried write requests, saves and purges claim records and results |
| `resources.py` | Artifact URI template, paginated discovery, reading and result links |

1. Each POST first checks `Authorization: Bearer skp_…`. The [token service](../auth/README.md) looks up the record by digest and checks revocation, expiry and account status. Session tokens also verify the turn owner, that the turn is active or lost, and the workspace set; run tokens verify the task's current execution ID and bound workspace. Missing or invalid credentials return HTTP 401 with a `WWW-Authenticate: Bearer` challenge. A storage failure during verification returns HTTP 503 with `Retry-After: 1`.
2. The SDK validates the request Origin (`ALLOWED_ORIGINS`, HTTP 403 when rejected), and request bodies are capped at 32 MiB. In the single-user edition, the web Nginx [validates `Host`](../../../docs/local-mode.md#accessing-from-other-addresses). GET returns 405.
3. Tool calls and resource reads enter the account role context in a worker thread. Read requests use the [kernel](../kernel/README.md#http-calls) `read_faults` to catch document storage failures and report 503. Write requests check the replay record first and generate a `group_id` on the first execution. The call runs permission and ownership checks through `execute_operation`. Tool logs record the name, token id, duration and result code.

## Tools and results

`tools/list` walks `describe_operations()`, skips plugins disabled for the current account and filters by scope. Read-only tokens list read operations only. Operations marked `plugin_only` require a plugin identity. Names, descriptions and input and output schemas come from the declarations. For propose-tier write tools, `outputSchema` is `PendingProposal`. The kernel checks specific targets at execution time.

| MCP field | Value |
| --- | --- |
| `readOnlyHint` | `side_effect == "read"` |
| `destructiveHint` | `side_effect == "destructive"` |
| `idempotentHint` | `idempotent` |
| `openWorldHint` | `false` |
| `_meta` | `skiplec/scope`, `skiplec/mode` and `skiplec/undo` mirror the declarations of the same names |

A tool with `mode=job` requires both the target scope and `jobs:run`. The client passes the target parameters directly, and the server wraps them as `job.start({operation, input})`. The auto tier returns `job_id` and `status`. The propose tier returns `proposal_id`; after the user confirms, read `result.job_id` with `proposal.get`. Poll with `job.get` and cancel with `job.cancel`. The kernel handles job reconciliation and [proposals](../kernel/README.md#proposals).

A successful result provides both `structuredContent` and JSON text. Time values carry a timezone offset and match the schema's `date-time` format, for clients that validate output. For a binary artifact whose size is known and at most 5 MiB, `artifact.get` delivers the bytes directly. Images use `ImageContent`; PDFs, audio and other files use `EmbeddedResource`, whose `resource` holds the artifact URI for the requested version, the media type and the base64-encoded `blob`. After delivery, the JSON marks `content: null` and `content_omitted: true`. When the size is unknown or above the limit, the JSON also marks content as omitted, and the client can inspect the artifact metadata.

`source.page_images` and `source.video_frames` attach each image after the JSON as a label text block followed by `ImageContent`. The JSON and `structuredContent` both keep `images: []`, and image data travels only in image blocks. Image data read by the [SDK](../../../sdk/README.md) through the generic HTTP entry stays in `images[].data`.

A failed tool call returns `isError: true`, and `content[0].text` is a JSON string containing `code`, `status` and `detail`, optionally with `details` and `retry_after`. Here `status` is the business status code. Unknown exceptions return `internal_error` (500). Failed resource requests use JSON-RPC errors: a malformed URI or cursor gives `INVALID_PARAMS`, no access, a missing resource or an artifact over the inline limit gives `-32002`, and other execution errors give `INTERNAL_ERROR`. Operation error details go in `error.data`.

## Artifact resources

`resources/templates/list` offers `skiplec://artifacts/{workspace}/{kind}/{key}/{version}`. The first three segments are percent-encoded (a slash in a path becomes `%2F`), and version is `head` or a positive integer. `resources/read` reads through `artifact.get`; text and JSON use `text`, binary data uses base64 `blob`, and the inline limit is 5 MiB.

`resources/list` requires `artifacts:read`, returns at most 100 items per page and continues with `nextCursor`. A token restricted to workspaces lists them in sorted order, showing the head returned by `artifact.list` for each workspace, and the cursor pages across workspaces. Resource links also point only to artifacts within the authorized set. A personal token also needs `sources:read`; the catalog lists the current version of `note.final/note` for notes visible in `source.list`. Without sufficient permission the catalog is empty.

With `artifacts:read`, a tool call extracts `resource_link` entries for specific versions from the return value and from the checkpoints of the same group, filters them by account and workspace, removes duplicates and attaches at most 100. If the checkpoint lookup fails after a write, the error is logged and the execution result is kept.

## Retry deduplication

A write request hashes the token id, the JSON-RPC request id, the tool name and the arguments sorted by key. Requests with the same digest share a named lock with a 60-second wait limit. After taking the lock, the server reads the record in the user's `.mcp_requests/` directory and writes a claim record with its start time before the first execution. If waiting for the lock times out, reading fails or the claim cannot be written, the request returns 503 with `retry_after` before execution.

Within 10 minutes of the claim, the same request is handled by these rules.

- Successful calls, definitive 4xx failures and failures the gateway already metered all save their result, and a retry returns the original result. For example, when a model reply is truncated and already metered, a retry gets the same 502.
- A retryable failure with zero usage releases the claim, so the same request id can be retried. Such errors include errors with `retry_after`, 408, 423, 425, 429, server errors, and a 409 whose `details` lacks `server_version`.
- If saving the result fails, the server logs a warning and this call still returns its result. If only a claim record remains after a failed save or an interrupted execution, a retry returns `result_unknown` (409) without `retry_after`. Check the target's current state or the job with `job.get` first, then decide whether to run again with a new request id.

After each execution, the server tries to purge expired claim records and results. To run again on purpose, use a new request id; a retranslation is metered again. When the same writer submits the same pending proposal, the kernel still reuses the original proposal. Read requests run every time.

## Verification

Run `scripts/backend-test.sh tests/mcp_server -q --no-cov` from the repository root. The [protocol tests](../../tests/mcp_server/test_server.py) cover both handshake versions, tool and registry consistency, permissions, proposals, resources, failures and concurrent retries. Tokens and proposals are covered in the [auth tests](../../tests/auth/test_access_tokens.py) and the [kernel tests](../../tests/kernel/test_proposals.py).
