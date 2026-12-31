# agents

English · [简体中文](README.zh-CN.md)

Shared pi agent infrastructure (`@mariozechner/pi-agent-core` 0.73.1). `core/` is runtime-independent; `runtime/browser/` serves the browser bundle; `runtime/node/` provides the backend subprocess entry point. [Chat turns](../backend/app/agent_sessions/README.md) run `pi` through the session CLI, and note tasks use the Node CLI. Vibe Study explanations and branches use the [browser runtime](../frontend/agents/chat/README.md).

## Files

| File | Responsibility |
| --- | --- |
| `core/createAgent.ts` | `createAgent(options)`: builds an `Agent` from `model`, `systemPrompt`, `messages`, `tools` and `thinkingLevel`, and runs tools serially. `streamFn` defaults to pi-ai `streamSimple`. Node workers point `GATEWAY_BASE_URL` / `GATEWAY_API_KEY` at the in-process model gateway loopback address; the browser passes `streamProxy`. `maxProviderTurns` limits the number of provider calls per prompt; when it is exceeded, the run fails with `providerTurnLimitMessage(N)` (written to `agent.state.errorMessage`; `isProviderTurnLimitError()` detects that failure). `budget` hooks into `afterToolCall` (trims each tool result) and `transformContext` (checks the context before each provider call). `toAgentMessages(history, model)` turns a plain-text user/assistant history into agent messages. |
| `core/contextBudget.ts` | The single implementation of context detection. `ContextBudget { maxToolResultChars, maxContextChars }`; `truncateText` keeps the start and appends `…[truncated N chars]` (when the marker does not fit, it truncates directly to the limit); `clipToolResultContent` keeps the total length of tool result text within `maxToolResultChars`; `measureContextChars` counts characters in the system prompt, message text, thinking and tool-call arguments; when over budget, `fitContextToBudget` replaces tool results starting from the earliest with `[tool result omitted: N chars over context budget]`, and throws `ContextBudgetError` if still over budget. The result depends only on the input and is reproducible. |
| `core/registry.ts` | `createToolRegistry<Context>(factories)` builds tools by name and caller context, and throws on an unknown name or a name mismatch. `createOperationTool(client, definition, options)` takes the description and argument schema from a generated definition, hiding the `bound` fields and unreferenced definitions. At execution, bound values override same-named arguments, `signal` is passed to the client, and `toResult` turns a successful response into a pi tool result. |
| `core/steps.ts` | Step types `AgentToolStep` and `AgentStep`, including note steps; the frontend refers to them through aliases such as `ChatAgentToolStep`. `subscribeAgentSteps(agent, { onTextDelta, onStep })`: `tool_execution_start`/`tool_execution_end` produce a tool step with the same id (toolCallId) (`running` → `done`/`error`; `query`/`sources`/`scope`/`pages` in the arguments are passed through unchanged; result `details.items[{ label, page }]` is summarized as `found { count, labels, truncated }`, where `labels` takes `p.<page number>` or the label, deduplicated, at most 5). If an assistant message with a tool call also has text, `message_end` produces a `note-<n>` step. `summarizeRun(messages)` returns the last assistant text, `stopReason` (the stop reason of the last assistant, including `length`) and `usage { input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, cost }` (the sum across assistant messages). |
| `core/index.ts` | Public entry point of `core`. |
| `runtime/browser/piAiBrowserRuntime.ts` | Exports only the pi-ai runtime helpers that pi-agent-core needs (`EventStream`, `parseStreamingJson`, `validateToolArguments`); `streamSimple` throws to disable direct browser-to-provider calls. `vite.config.ts` aliases `@mariozechner/pi-ai` to this file, so both the browser bundle and vitest use it. |
| `runtime/node/sessionCli.ts` | Session subprocess entry: reads the first line of JSON, watches for stdin close, drains NDJSON output and sets the exit code. |
| `runtime/node/sessionRun.ts` | `runSession(input, write, options)` runs one round of a session through the gateway, passes `SessionEvent` to `write` and returns the exit code. Tests can inject `streamFn`, the MCP `fetch` and `signal`. |
| `runtime/node/mcpClient.ts` | Calls Skiplec MCP `tools/call` over stateless HTTP JSON-RPC with a Bearer token. |
| `runtime/node/cli.ts` | Entry: reads stdin, hands it to `runCli(raw, process.env, write)` and sets the exit code. |
| `runtime/node/cliRun.ts` | `runCli(raw, env, write, streamFn?)`: parses the input, calls `runNodeAgent` and returns the exit code. By default it writes the result JSON to stdout. On failure it writes `{"error": "<message>"}` and exits with 1; when the run itself fails (`AgentRunError`, such as exceeding the turn limit), it also includes the `final_text`, `steps` and `usage` produced so far. With `"stream": true` it writes NDJSON (`draft` lines + a `result` line); see [streaming mode](#node-cli-contract). |
| `runtime/node/runNodeAgent.ts` | `runNodeAgent(input, env, streamFn?, hooks?)`: `gatewayModel(id, baseUrl)` builds an OpenAI-compatible model (`openai-completions`, `reasoning: true`, `supportsDeveloperRole: false`, `max_tokens`), credentials come from `env.GATEWAY_BASE_URL` / `env.GATEWAY_API_KEY`, tools are built through `nodeTools.resolve(input.tools, input.tool_context)`, and `agent.continue()` answers the last user message in the history; the output carries the `tool_context` after the run. `hooks.onDraft(text, final)` receives streaming drafts: a snapshot of the current assistant message text (`text_delta`, with `text_end` as final) and the `markdown` argument of `check_length` (`toolcall_delta`, with `toolcall_end` as final). When each assistant message ends, its text is written to `tool_context.latest_assistant_text` for `check_length` to read and removed before output. |
| `runtime/node/tools/index.ts` | The `nodeTools` registry and `NodeToolContext` (the CLI input `tool_context`). |
| `runtime/node/tools/echo.ts`            | `echo(text)`: returns the text unchanged; the Node runtime smoke tool, and the reference pattern for new tools.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `runtime/node/tools/checkLength.ts`     | `check_length(markdown?)`: the text to check comes from the `markdown` argument, or by default from the body of the assistant message that made this call (with leading and trailing whitespace trimmed; `runNodeAgent` writes it to `tool_context.latest_assistant_text` before the tool runs and removes it after the run). When both are empty, it raises an error asking for the whole chapter to be written first. It counts code points (matching Python `len`) against `tool_context.max_chars`; when over the limit it throws an error carrying the overage and a suggested compression ratio (the step status is `error`, and the agent rewrites accordingly); within the limit it returns `OK: n/max`. When `tool_context.draft_path` exists, it writes the text to check to that file on every call. The length self-check tool for chapter writers; see [chaptered](../backend/app/note_generation/chaptered/README.md). |
| `runtime/node/markdownRender.ts`        | Rendering checks for note Markdown. `splitBlocks(markdown)` splits by blank lines (ids `b1`, `b2`, …, `text + gap` joins back to the original); fences and `$$` blocks that close across blank lines stay in the same block. `checkBlockText(text)` extracts formulas with the delimiter rules of the frontend `frontend/utils/markdownConverter.ts`, uses `katex.renderToString(..., { throwOnError: true, displayMode })` to decide whether they render, and checks for unclosed fences, multi-line `$$`, unpaired `$`/`$$`, leftover `\(`/`\[`, and mismatched table column counts. `checkMarkdown`, `checkBlocks`, and `checkFormulas` (returns KaTeX MathML).                                                                                                                                                                                                                                                                                                                |
| `runtime/node/renderCheckCli.ts`        | A check CLI that calls no model; the contract is in [render check CLI](#render-check-cli).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `runtime/node/tools/workingDocument.ts` | `tool_context.document = { blocks: [{ id, text }], editable? }`: the working document shared by the repair tools.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `runtime/node/tools/renderCheck.ts`     | `render_check(block_id?)`: checks every block or a single block of the working document and returns the issues with their `block_id`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `runtime/node/tools/editBlock.ts`       | `edit_block(block_id, text)`: replaces a block in `editable` as a whole (the other blocks are read-only), rechecks that block, and returns the remaining issues.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `package.json`, `package-lock.json`     | Runtime dependencies of the Node CLI (versions match the root `package-lock.json`); the backend image runs `npm ci` from them, and local development uses the root `node_modules`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |

## Node CLI contract

Run: `node agents/runtime/node/cli.ts` (Node ≥ 22.18 strips TypeScript types natively, so no build is needed; TypeScript under `agents/` uses erasable syntax only, and relative imports carry the `.ts` suffix). The Python side uses [`app.shared.agents_bridge.run_agent_stream`](../backend/app/shared/README.md).

Input (stdin):

```json
{
  "system": "system prompt",
  "messages": [{ "role": "user", "content": "..." }],
  "tools": ["echo"],
  "model": "claude-opus-5-5",
  "effort": "medium",
  "max_turns": 8,
  "budget": { "max_tool_result_chars": 20000, "max_context_chars": 600000 },
  "tool_context": {}
}
```

- `messages`: plain-text user/assistant history; the last message must be `user`.
- `tools`: list of registered tool names, empty by default; `tool_context` is passed as-is to each tool factory, and tools may modify it in place.
- The caller passes the gateway loopback address and a temporary token through `GATEWAY_BASE_URL` and `GATEWAY_API_KEY`. The token binds the account, the endpoint choice, and the call attribution. The `model` field of the Node input selects the model; the gateway manages the upstream protocol and key.
- `effort`: pi `ThinkingLevel` (`off`/`minimal`/`low`/`medium`/`high`/`xhigh`), default `off`, sent through OpenAI `reasoning_effort`.
- `max_turns` defaults to 8; `budget` defaults to 20000 / 600000 characters.
- `stream`: when `true`, stdout becomes NDJSON; see "Streaming mode" below.

Output (stdout):

```json
{
  "final_text": "...",
  "steps": [{ "kind": "tool", "id": "toolu_...", "tool": "echo", "status": "done" }],
  "usage": { "input_tokens": 4, "output_tokens": 70, "cache_read_tokens": 1207, "cache_write_tokens": 0, "cost": 0 },
  "tool_context": {}
}
```

- `steps`: the final state of each step, ordered by first appearance (`AgentStep`).
- Failure output: `{"error": "..."}`; when the run itself fails, it also carries `final_text`, `steps`, and `usage` (the part that happened before the failure).
- `tool_context`: the `tool_context` at the end of the run; changes made by `edit_block` are read back from it.

Streaming mode (`"stream": true`, `cliRun.ts`): stdout carries one JSON object per line.

- `{"event": "draft", "text": "..."}`: a snapshot of the current draft, either the body of the current assistant message so far (`text_delta`; each new message starts from the beginning, and a rewritten draft may be shorter) or the `markdown` argument of a `check_length` call (the partially parsed `toolcall_delta` arguments). At most one line every 200 ms; it is always emitted when the text ends (`text_end`) or the call completes (`toolcall_end`), and identical text is not sent twice. Some providers stream the body token by token and deliver tool-call arguments in one piece, so chapter writers put the draft in the message body.
- The last line is `{"result": <the output object above>}`; on failure the last line is the failure output above (`{"error", ...}`), with exit code 1.
- Without `stream`, the output is exactly as above (a single JSON object, no newline).

The backend image (`deploy/Dockerfile.backend`) ships Node 24 and `/app/agents` (including `node_modules`), with `AGENTS_CLI_PATH=/app/agents/runtime/node/cli.ts`.

## Session CLI

After Python starts `node agents/runtime/node/sessionCli.ts`, the child process warms up `fetch` with a local `data:` URL while it waits for input. Each process handles one newline-terminated UTF-8 JSON document; fields are described in [SessionInput](runtime/node/sessionRun.ts). The parent keeps stdin open for the duration of the session. Closing stdin aborts requests in flight, and an idle process that receives EOF exits quietly with code 0.

- `system` and `messages` provide the prompt and the history; the last message is a user message. A user message may carry `images: [{ data, mime_type }]`, where data is base64.
- `gateway` provides the OpenAI-compatible `/v1` address and token. Each model call uses `model.max_tokens` and `model.temperature` (default 0.7), and the SDK retry count is 0. `max_turns` limits the number of model calls; `budget` shares the character budget with the Node CLI. When the output length limit is reached, the text and usage are kept and the tool calls in that message are skipped.
- Each entry in `tools` has `name`, `label`, `operation`, `bound`, `description`, `input_schema`, and an optional `empty_text`. Python reads the description and input schema from the kernel registry. The CLI exposes the tool to the model under `name` and removes the fields fixed by `bound` from the schema.
- When `tools` is not empty, the input provides the `mcp` address and session token. When the model calls a tool, the CLI fills in the fixed arguments and runs `operation` through MCP `tools/call`. Tool errors go back to the model, and the model can continue answering.

stdout carries one JSON object per line. `text` events carry `delta`, and `step` events carry `step` (`AgentStep`). The last line is `result` (`final_text`, `stop_reason`, `usage`, exit code 0) or `error` (`message`, `kind`, `final_text`, exit code 1). When the call count is exceeded, `kind` is `turn_limit`; other errors have `failed`.

## Render check CLI

`node agents/runtime/node/renderCheckCli.ts` reads JSON from stdin and calls no model. On the Python side, use `app.shared.agents_bridge.run_render_check(payload)`:

- `{"markdown": "..."}` → `{"blocks": [{id, text, gap}], "issues": [{block_id, kind, message, source}]}`
- `{"blocks": [{id, text}]}` → `{"issues": [...]}` (checks each block independently and keeps the caller's ids)
- `{"formulas": [{latex, display}]}` → `{"formulas": [{ok, error, mathml}]}`

`source` is the original text an issue refers to. For `katex` and `multiline_display_math`, it is the whole formula with its delimiters. On failure, the CLI writes `{"error": ...}` and exits with code 1.

## Adding tools

1. Choose the implementation based on the data the tool handles. Every factory returns a pi `AgentTool`.
   - When a tool **reads or writes Skiplec data**, first [register an operation](../backend/app/kernel/README.md#registering-an-operation) in the owning domain and run `pnpm sdk:generate`. Chat binds the document scope in [turn_prompt.py](../backend/app/chat/turn_prompt.py). The session CLI builds tools from the declarations in stdin and calls them over MCP. Vibe Study follows [documentTools.ts](../frontend/agents/chat/documentTools.ts): pass the client, the generated definition and `{ name, label, bound, toResult }` to `createOperationTool`. Use `bound` to fix fields the caller provides, such as the document scope, so the model fills in only the remaining parameters.
   - For **in-process data**, write the factory by hand under `runtime/node/tools/` and define `parameters` with `typebox`. Follow [echo.ts](runtime/node/tools/echo.ts) to implement `execute(toolCallId, params, signal)` returning `{ content, details }`. Read fixed values such as paths from `NodeToolContext`.
2. Register the tool in that runtime's registry: `nodeTools` in `runtime/node/tools/index.ts` for the Node CLI, `TurnPlan.tools` read by the session CLI, and `chatTools` in `frontend/agents/chat/runChatAgent.ts` for Vibe Study.
3. Callers enable the tool by name (`tools` in the CLI input, or `chatTools.resolve([...], scope)`) and describe its purpose in the system prompt. A tool that returns `details.items[{ label, page }]` automatically gets a `found` summary.
4. On execution failure, throw directly and the agent writes the error text into the tool step. When a tool result exceeds `maxToolResultChars`, `core` truncates it uniformly; a tool controls its output size only through its own parameters.

## Verification

```bash
pnpm exec vitest --run agents frontend/agents
pnpm run typecheck
pnpm run build   # after upgrading the pi package, confirm piAiBrowserRuntime.ts exports still satisfy pi-agent-core
echo '{"system":"Use echo once, then reply with the echoed text.","messages":[{"role":"user","content":"Echo kiwi"}],"tools":["echo"],"model":"claude-opus-5-5","effort":"medium"}' | node agents/runtime/node/cli.ts   # requires GATEWAY_BASE_URL / GATEWAY_API_KEY
```

Session tests are in `runtime/node/sessionRun.test.ts` and `runtime/node/mcpClient.test.ts`; they use a local HTTP server to verify gateway SSE, tool round trips, errors and the process lifecycle.

Tests: `runtime/node/tools/checkLength.test.ts` (code point counting, error over the limit, draft written to disk, reading the reply text when the argument is omitted), `core/contextBudget.test.ts` (truncation, omitting the earliest tool results first, error over budget), `core/registry.test.ts` (construction by name, unknown and mismatched tool names, hiding and overriding bound fields, signal passing, result conversion and operation errors), [documentTools.test.ts](../frontend/agents/chat/documentTools.test.ts) (pi parameter validation for the five tools, document scope binding, continued reading and image results), `runtime/node/cliRun.test.ts` (streaming `draft`/`result` lines, the growing text snapshot and the new snapshot after a rewrite, failure lines and exit codes, unchanged non-streaming output), `runtime/node/runNodeAgent.test.ts` (the real pi tool loop, tool result budget, steps and usage, turn limit, `tool_context` pass-through, reading gateway credentials), `runtime/node/markdownRender.test.ts` (block splitting, KaTeX and Markdown checks, MathML) and `runtime/node/tools/repairTools.test.ts` (`render_check`/`edit_block` sharing the working document and read-only neighboring blocks).
