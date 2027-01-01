# sdk

English · [简体中文](README.zh-CN.md)

The TypeScript and Python clients share the contract of the [kernel operation registry](../backend/app/kernel/README.md#operation). Both clients use `call(name, input)` and infer the input and return types from the name. External clients use the current session identity through `POST /api/operations/{name}`. Personal tokens and run tokens are used for the `/api/mcp` entry point of the [Skiplec MCP server](../backend/app/mcp_server/README.md).

The [TypeScript client](ts/client/LICENSE) and [Python client](python/LICENSE) ship with the [project license](../LICENSE) (`LicenseRef-MITNC-1.1-CommonsClause`). `ui-slots` and `ui-renderer` keep the DeepSeek Harness [MIT license](ts/LICENSE).

## Regeneration

With Node dependencies installed at the repository root and Docker running, run `pnpm sdk:generate`. The [generation script](../scripts/generate-sdk.sh) exports the contract from the static kernel registry and generates the Python code in the `backend-test` container, then generates the TypeScript code from the same contract with vite-node. Inputs use the validation schema, and fields with defaults can be omitted. Outputs use the serialization schema and include the defaults the server returns.

| Directory or file | Generated content | Handwritten content |
| --- | --- | --- |
| `sdk/operations.json` | Operation catalog, input schemas and type definitions shared by both clients | Declarations live in the backend domain modules; export logic is in [export_sdk.py](../backend/scripts/export_sdk.py) |
| `sdk/ts/client/src/` | `operations.gen.ts` provides types and the background job set; `definitions.gen.ts` provides names, descriptions and tool argument schemas | `client.ts` handles requests and errors; `index.ts` re-exports. The in-repo alias is `@skiplec/client` |
| `sdk/ts/plugin/` | — | `@skiplec/plugin` holds the registration functions, types and `ctx.skiplec` declaration; `@skiplec/plugin/components` holds the shared components that lazily loaded panels import; `client.ts` provides the per-plugin browser client. The in-repo alias is `@skiplec/plugin` |
| `sdk/python/skiplec_sdk/` | `operations_gen.py` provides TypedDicts, the background job set and `call` overloads | `client.py` handles requests and errors; `__init__.py` exports `OperationClient` and `OperationError`. `contributions.py` and `plugin.py` provide plugin declarations and helpers for calling operations |

After changing declarations or the generator, regenerate and commit the changes to all four generated files in the table together. The [test map](../docs/testing.md#ci-ladder) explains how CI checks the generated output.

## Examples

Run the following examples from the repository root to query the current account's knowledge point total in [local mode](../docs/local-mode.md). The examples use the default address `http://localhost:8088`. The caller provides the HTTP transport, which handles the service address, authentication and timeouts.

### TypeScript

Node.js 22.18+ can load the TypeScript sources in the repository directly. The client passes `/operations/{name}` and the request options to the transport; the caller adds `/api` and returns the raw `Response`. To abort a call, pass `{ signal }` as the third argument to `call`.

```bash
node --input-type=module <<'JS'
import { createOperationClient } from './sdk/ts/client/src/index.ts'

const client = createOperationClient((path, init) => fetch(`http://localhost:8088/api${path}`, init))
const result = await client.call('knowledge.list', { limit: 1 })
console.log(result.total)
JS
```

### Python

Python 3.12+ uses the synchronous `httpx.Client`. The client appends `/api` to `base_url` by default; use `OperationClient(http, api_root="/custom")` to set another prefix.

```bash
PYTHONPATH=sdk/python uv run --no-project --python 3.12 --with 'httpx>=0.27' python - <<'PYTHON'
import httpx
from skiplec_sdk import OperationClient

with httpx.Client(base_url="http://localhost:8088") as http:
    result = OperationClient(http).call("knowledge.list", {"limit": 1})
    print(result["total"])
PYTHON
```

## First-party plugins

The [example plugin](../plugins/README.md) uses `client(ctx).call(name, input)` inside an MCP tool. The host supplies the Python client with an in-process transport and a plugin token for the current call. In [plugin.py](python/skiplec_sdk/plugin.py), `operation_meta(scope, undo)` builds tool metadata and `contribute(server, contributions)` publishes [contributions](python/skiplec_sdk/contributions.py). A failed kernel call raises `PluginOperationError`, a subclass of both `OperationError` and MCP `ToolError`.

The host registers public tools and tasks at process startup. Generated types and job lists cover only `operations.json`. To start a dynamic job, call `job.start` explicitly with the plugin-prefixed `operation` and its `input`. See [Background jobs](../backend/app/plugin_host/README.md#background-jobs).

## Browser plugins

A browser plugin is the `plugins/<id>/client.tsx` entry of a plugin. Its two entry points split what loads with the first screen from what a panel loads on demand:

- `@skiplec/plugin` enters the first screen and holds the registration helpers and types the first screen needs.
- `@skiplec/plugin/components` holds the shared components that lazily loaded panels import, so they load with the panel chunk.

Each optional client plugin loads in its own isolated Cordis context with its own `ctx.skiplec` client ([pluginHost.ts](../frontend/platform/pluginHost.ts)). Writing documents, calling models and starting Agent sessions run in the plugin's server tools; the browser triggers them with `call`, so the gateway records their usage under the plugin.

| Member | Use |
| --- | --- |
| `id` | The plugin ID |
| `call(tool, input?, options?)` | Calls the server tool at `/operations/<id>.<tool>`; `options.signal` aborts the request |
| `startJob(task, input?)` | Starts one of the plugin's background tasks through `job.start` |
| `documents` | `list`, `get`, `history`, `export` and `delete` on this plugin's documents |
| `agent` | `get`, `cancel` and `follow` on this plugin's Agent turns; `follow` polls until the turn ends and passes each batch of new events to `onEvents` |
| `operations` | Calls kernel Operations with the signed-in user's permissions |

`registerMessages(ctx, messages)` adds a plugin's own strings as `{ en: {...}, zh: {...} }` to the default namespace used by the interface. Unloading the plugin removes the keys it added; a key the kernel already provides keeps the kernel text.

A failed operation throws `OperationError` and an aborted call or `follow` throws `AbortError`.

This `client.tsx` for a plugin with ID `example` registers one panel and calls `example.suggest_questions` from the panel:

```tsx
import type { Context } from '@deepseek-ai/cordis'
import { ListChecks } from 'lucide-react'
import { registerWorkbenchPanel, type PluginClient, type WorkbenchPanelOwner } from '@skiplec/plugin'

export const inject = ['slots']

function QuestionsPanel({ note, skiplec }: WorkbenchPanelOwner & { skiplec: PluginClient }) {
  const suggest = () =>
    skiplec.call('suggest_questions', {
      note_id: note.taskId,
      note_title: note.title,
      note_file: note.resourceScope?.file_name,
    })
  return <button type="button" onClick={() => void suggest()}>Suggest questions</button>
}

export function apply(ctx: Context): void {
  registerWorkbenchPanel(ctx, {
    id: 'example-questions', labelKey: 'Example', icon: ListChecks, defaultSlot: 'right', order: 1,
    component: QuestionsPanel as never,
    inject: () => ({ skiplec: ctx.skiplec }),
  })
}
```

## Background jobs and errors

For an operation in the generated list with `mode=job`, both clients turn the call into `job.start` with the request body `{"operation": name, "input": input}`. For example, calling `note.enrich` returns a `JobHandle` (`job_id`, `status`) immediately. Call `job.get` with the `job_id` to query progress and the result, or `job.cancel` to cancel.

When the client receives an HTTP error response, it throws `OperationError`. Exceptions thrown by the transport itself pass through unchanged, including network timeouts and the `ApiError` thrown by the browser's [authFetch](../frontend/services/README.md).

| Field | Meaning |
| --- | --- |
| `operation` | The name used in the call; background jobs also keep the original name |
| `code`, `status` | The server error code and HTTP status code |
| `detail`, `details` | The original message (a string or structured content) and optional extra information, such as field errors from input validation |
| TypeScript `retryAfter`, Python `retry_after` | Optional retry hint string, taken from the response body `retry_after` or the `Retry-After` response header |

Common errors are `invalid_input` (400 or 422), `forbidden` (403), `unknown_operation` or `not_found` (404), `conflict` (409) and `unavailable` (503). When a response lacks the standard error structure, the client maps 502, 503 and 504 to `unavailable` and all other statuses to `failed`. See the [kernel documentation](../backend/app/kernel/README.md#http-calls) for the full HTTP contract.

## sdk/ts slots and rendering

The SDK includes two client foundations from DeepSeek Harness (`deepseek-ai/deepseek-harness`, MIT):

- `sdk/ts/ui-slots/` ← upstream `packages/client/ui-slots` (0.3.0-rc.4): slot types and the pure core registry (single/list/keyed/chain/hoc, root/session scopes).
- `sdk/ts/ui-renderer/` ← upstream `packages/client/ui-renderer` (0.3.0-rc.4): React slot rendering.

Both source trees come from commit `9e7a0955611d0ce6ad198b8b750cbb90ee1d120b` (`master` cloned on 2026-12-18). Each directory keeps the upstream `LICENSE` and `SOURCE.md` (source links, commit and local adaptations); `sdk/ts/LICENSE` is the upstream root LICENSE. The frontend imports the sources through the `@deepseek-ai/dsh-client-ui-slots/client` and `@deepseek-ai/dsh-client-ui-renderer` aliases in `vite.config.ts` and `tsconfig.json`, and publishes no npm packages.

Local adaptations:

- The type contract of `@deepseek-ai/dsh-client-store` is copied to `sdk/ts/ui-slots/src/client/store-contract.ts`; ui-slots references it for types only.
- The ui-renderer type references to `@deepseek-ai/dsh-package-manifest` and `@deepseek-ai/dsh-client-modules/client` are consolidated in `src/client/styles/module-types.ts`; `src/client/index.ts` declares a minimal `modules` service on the Cordis `Context`.
- Upstream tests and build configuration stay in the upstream repository. `@deepseek-ai/cordis` 4.2.1 and `use-sync-external-store` 1.6.0 are pinned in the repository root `package.json`.
