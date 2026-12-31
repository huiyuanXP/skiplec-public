# agents

[English](README.md) · 简体中文

共享 pi Agent 基础设施（`@mariozechner/pi-agent-core` 0.73.1）。`core/` 与运行时无关；`runtime/browser/` 服务浏览器 bundle；`runtime/node/` 提供后端子进程入口。[Chat 回合](../backend/app/agent_sessions/README.zh-CN.md)用会话 CLI 运行 `pi`，笔记任务用 Node CLI。Vibe Study 的讲解和分支使用[浏览器运行时](../frontend/agents/chat/README.zh-CN.md)。

## 文件

| 文件                                    | 职责                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| --------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `core/createAgent.ts`                   | `createAgent(options)`：按 `model`、`systemPrompt`、`messages`、`tools`、`thinkingLevel` 构造 `Agent`，工具串行执行；`streamFn` 缺省为 pi-ai `streamSimple`；Node worker 用 `GATEWAY_BASE_URL` / `GATEWAY_API_KEY` 指向进程内模型网关回环地址，浏览器传 `streamProxy`。`maxProviderTurns` 限制单次 prompt 的 provider 调用数，超出时 run 以 `providerTurnLimitMessage(N)` 失败（写入 `agent.state.errorMessage`；`isProviderTurnLimitError()` 判断该失败）。`budget` 接入 `afterToolCall`（裁剪每个工具结果）与 `transformContext`（每次 provider 调用前做上下文检测）。`toAgentMessages(history, model)` 把纯文本 user/assistant 历史转为 Agent 消息。                                                                                                                                                                                                               |
| `core/contextBudget.ts`                 | Context 检测的唯一实现。`ContextBudget { maxToolResultChars, maxContextChars }`；`truncateText` 保留开头并追加 `…[truncated N chars]`（标记放不下时直接截断到上限）；`clipToolResultContent` 让工具结果文本总长不超过 `maxToolResultChars`；`measureContextChars` 统计 system prompt、消息文本、thinking 与 tool-call 参数的字符数；`fitContextToBudget` 超预算时从最早的 tool result 起替换为 `[tool result omitted: N chars over context budget]`，仍超预算抛 `ContextBudgetError`。结果只取决于输入，可复现。                                                                                                                                                                                                                                                                        |
| `core/registry.ts`                      | `createToolRegistry<Context>(factories)` 按名称与调用方上下文构造工具，遇到未知名称或名称不匹配时抛错。`createOperationTool(client, definition, options)` 从生成的定义取得描述与参数 schema，隐藏 `bound` 字段和失去引用的定义。执行时绑定值覆盖同名参数，`signal` 传给客户端，`toResult` 将成功响应转为 pi 工具结果。 |
| `core/steps.ts`                         | 步骤类型 `AgentToolStep`、`AgentStep`（含 note 步骤）（前端以 `ChatAgentToolStep` 等别名引用）。`subscribeAgentSteps(agent, { onTextDelta, onStep })`：`tool_execution_start`/`tool_execution_end` 产出同一 id（toolCallId）的 tool 步骤（`running` → `done`/`error`，参数里的 `query`/`sources`/`scope`/`pages` 原样带上；结果 `details.items[{ label, page }]` 汇总为 `found { count, labels, truncated }`，`labels` 取 `p.<页码>` 或 label，去重后最多 5 个）；带 tool call 的 assistant 消息若有文字，在 `message_end` 产出 `note-<n>` 步骤。`summarizeRun(messages)` 返回最后一条 assistant 文本、`stopReason`（最后一条 assistant 的结束原因，含 `length`）与 `usage { input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, cost }`（各 assistant 消息之和）。                                                                |
| `core/index.ts`                         | `core` 公共出口。                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `runtime/browser/piAiBrowserRuntime.ts` | 只导出 pi-agent-core 需要的 pi-ai 运行时辅助（`EventStream`、`parseStreamingJson`、`validateToolArguments`），`streamSimple` 抛错以禁用浏览器直连 provider；`vite.config.ts` 把 `@mariozechner/pi-ai` 别名到此文件，浏览器 bundle 与 vitest 都走它。                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `runtime/node/sessionCli.ts` | 会话子进程入口，读取第一行 JSON、监听 stdin 关闭、排空 NDJSON 输出并设置退出码。 |
| `runtime/node/sessionRun.ts` | `runSession(input, write, options)` 通过网关执行一轮会话，把 `SessionEvent` 交给 `write`，返回退出码。测试可注入 `streamFn`、MCP `fetch` 和 `signal`。 |
| `runtime/node/mcpClient.ts` | 用 Bearer 令牌经无状态 HTTP JSON-RPC 调用 Skiplec MCP 的 `tools/call`。 |
| `runtime/node/cli.ts`                   | 入口：读 stdin，交给 `runCli(raw, process.env, write)`，设置退出码。                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `runtime/node/cliRun.ts`                | `runCli(raw, env, write, streamFn?)`：解析输入并调用 `runNodeAgent`，返回退出码。默认 stdout 写结果 JSON；失败写 `{"error": "<message>"}` 并以 1 退出，run 本身失败（`AgentRunError`，如超出 turn 上限）时同时带上已产生的 `final_text`、`steps`、`usage`。`"stream": true` 时写 NDJSON（`draft` 行 + `result` 行），见[流式模式](#node-cli-契约)。                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `runtime/node/runNodeAgent.ts`          | `runNodeAgent(input, env, streamFn?, hooks?)`：`gatewayModel(id, baseUrl)` 构造 OpenAI-compatible 模型（`openai-completions`，`reasoning: true`，`supportsDeveloperRole: false`，`max_tokens`），凭据取 `env.GATEWAY_BASE_URL` / `env.GATEWAY_API_KEY`，工具经 `nodeTools.resolve(input.tools, input.tool_context)` 构造，以 `agent.continue()` 回答历史中最后一条 user 消息，输出带回运行后的 `tool_context`。`hooks.onDraft(text, final)` 接收流式草稿：当前 assistant 消息的正文快照（`text_delta`，`text_end` 为 final）与 `check_length` 的 `markdown` 参数（`toolcall_delta`，`toolcall_end` 为 final）。每条 assistant 消息结束时把正文写入 `tool_context.latest_assistant_text` 供 `check_length` 读取，输出前移除。 |
| `runtime/node/tools/index.ts`           | `nodeTools` 注册表与 `NodeToolContext`（CLI 输入 `tool_context`）。                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `runtime/node/tools/echo.ts`            | `echo(text)`：原样返回文本；Node 运行时 smoke 工具，也是新工具的参照形状。                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `runtime/node/tools/checkLength.ts`     | `check_length(markdown?)`：送检稿为 `markdown` 参数，缺省为发起本次调用的 assistant 消息正文（去首尾空白；`runNodeAgent` 在工具执行前写入 `tool_context.latest_assistant_text`，运行结束后移除），两者都为空时报错要求先写出整章；按码点计数（与 Python `len` 一致）对照 `tool_context.max_chars`；超限时抛出含超出字数与建议压缩比例的错误（步骤状态为 `error`，Agent 据此改写），未超限返回 `OK: n/max`；`tool_context.draft_path` 存在时每次把送检稿写入该文件。章节写手的长度自检工具，见 [chaptered](../backend/app/note_generation/chaptered/README.zh-CN.md)。                                                                                                                                                                                                                         |
| `runtime/node/markdownRender.ts`        | 笔记 Markdown 的渲染检查。`splitBlocks(markdown)` 按空行切块（id `b1`、`b2`…，`text + gap` 拼回原文），fence 与跨空行闭合的 `$$` 留在同一块；`checkBlockText(text)` 用前端 `frontend/utils/markdownConverter.ts` 的定界规则取公式，`katex.renderToString(..., { throwOnError: true, displayMode })` 判定能否渲染，并检查未闭合 fence、多行 `$$`、未配对 `$`/`$$`、残留 `\(`/`\[`、表格列数不一致；`checkMarkdown`、`checkBlocks`、`checkFormulas`（返回 KaTeX MathML）。                                                                                                                                                                                                                                                                                                                |
| `runtime/node/renderCheckCli.ts`        | 不调用模型的检查 CLI，契约见[渲染检查 CLI](#渲染检查-cli)。                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `runtime/node/tools/workingDocument.ts` | `tool_context.document = { blocks: [{ id, text }], editable? }`：修复工具共享的工作文档。                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `runtime/node/tools/renderCheck.ts`     | `render_check(block_id?)`：检查工作文档全部块或单个块，返回带 `block_id` 的问题。                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `runtime/node/tools/editBlock.ts`       | `edit_block(block_id, text)`：整块替换 `editable` 中的块（其余块只读）并复查该块，返回剩余问题。                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `package.json`、`package-lock.json`     | Node CLI 的运行时依赖（版本与根 `package-lock.json` 一致），backend 镜像据此 `npm ci`；本地开发沿用根目录 `node_modules`。                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |

## Node CLI 契约

运行：`node agents/runtime/node/cli.ts`（Node ≥ 22.18 原生剥离 TypeScript 类型，无需构建；`agents/` 下的 TypeScript 只用可擦除语法，相对导入带 `.ts` 后缀）。Python 侧用 [`app.shared.agents_bridge.run_agent_stream`](../backend/app/shared/README.zh-CN.md)。

输入（stdin）：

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

- `messages`：纯文本 user/assistant 历史，最后一条必须是 `user`。
- `tools`：注册名列表，缺省为空；`tool_context` 原样传给每个工具工厂，工具可就地修改它。
- 调用方通过 `GATEWAY_BASE_URL` 和 `GATEWAY_API_KEY` 传入网关回环地址和临时令牌。令牌绑定账户、Endpoint 选择和调用归属。Node 输入的 `model` 指定模型，上游协议和 Key 由网关管理。
- `effort`：pi `ThinkingLevel`（`off`/`minimal`/`low`/`medium`/`high`/`xhigh`），缺省 `off`，经 OpenAI `reasoning_effort` 发送。
- `max_turns` 缺省 8；`budget` 缺省 20000 / 600000 字符。
- `stream`：`true` 时 stdout 改为 NDJSON，见下文「流式模式」。

输出（stdout）：

```json
{
  "final_text": "...",
  "steps": [{ "kind": "tool", "id": "toolu_...", "tool": "echo", "status": "done" }],
  "usage": { "input_tokens": 4, "output_tokens": 70, "cache_read_tokens": 1207, "cache_write_tokens": 0, "cost": 0 },
  "tool_context": {}
}
```

- `steps`：每个步骤的最终状态，按首次出现排序（`AgentStep`）。
- 失败输出：`{"error": "..."}`；run 本身失败时还带 `final_text`、`steps`、`usage`（失败前已发生的部分）。
- `tool_context`：运行结束时的 `tool_context`，`edit_block` 的修改从这里取回。

流式模式（`"stream": true`，`cliRun.ts`）：stdout 每行一个 JSON 对象。

- `{"event": "draft", "text": "..."}`：当前草稿快照——当前 assistant 消息到此为止的正文（`text_delta`；每条新消息从头开始，改写稿可能更短），或 `check_length` 调用的 `markdown` 参数（`toolcall_delta` 的部分解析参数）；至多每 200 ms 一行，正文结束（`text_end`）或调用完成（`toolcall_end`）时总会发出，相同文本不重复发送。部分代理对正文逐 token 推送、tool-call 参数整块到达，所以章节写手把草稿写成正文。
- 最后一行 `{"result": <上面的输出对象>}`；失败时最后一行为上面的失败输出（`{"error", ...}`），退出码 1。
- 不带 `stream` 时输出与上面完全一致（单个 JSON 对象，无换行）。

backend 镜像（`deploy/Dockerfile.backend`）带 Node 24 与 `/app/agents`（含 `node_modules`），`AGENTS_CLI_PATH=/app/agents/runtime/node/cli.ts`。

## 会话 CLI

Python 启动 `node agents/runtime/node/sessionCli.ts` 后，子进程在等待输入时用本地 `data:` URL 预热 `fetch`。每个进程处理一条以换行结尾的 UTF-8 JSON，字段见 [SessionInput](runtime/node/sessionRun.ts)。父进程在会话期间保持 stdin 打开。关闭 stdin 会中止进行中的请求，空闲进程收到 EOF 后以 0 安静退出。

- `system` 和 `messages` 提供提示词与历史，最后一条是 user。用户消息可以附带 `images: [{ data, mime_type }]`，其中 data 为 base64。
- `gateway` 提供 OpenAI 兼容的 `/v1` 地址和令牌。每次模型调用使用 `model.max_tokens` 和 `model.temperature`（默认 0.7），SDK 重试次数为 0。`max_turns` 限制模型调用次数，`budget` 与 Node CLI 共用字符预算。达到输出长度上限时，保留正文和用量，跳过该条消息里的工具调用。
- `tools` 中每项含 `name`、`label`、`operation`、`bound`、`description`、`input_schema` 和可选的 `empty_text`。Python 从内核注册表读取说明和输入 schema。CLI 以 `name` 向模型公开工具，从 schema 中移除 `bound` 固定的字段。
- `tools` 非空时提供 `mcp` 的地址和会话令牌。模型调用工具时，CLI 补回固定参数，通过 MCP `tools/call` 执行 `operation`。工具错误返回给模型，模型可继续回答。

stdout 每行一个 JSON。`text` 事件携带 `delta`，`step` 事件携带 `step`（`AgentStep`）。最后一行是 `result`（`final_text`、`stop_reason`、`usage`，退出码 0）或 `error`（`message`、`kind`、`final_text`，退出码 1）。超出调用次数时 `kind` 为 `turn_limit`，其他错误为 `failed`。

## 渲染检查 CLI

`node agents/runtime/node/renderCheckCli.ts` 读 stdin JSON，不调用模型，Python 侧用 `app.shared.agents_bridge.run_render_check(payload)`：

- `{"markdown": "..."}` → `{"blocks": [{id, text, gap}], "issues": [{block_id, kind, message, source}]}`
- `{"blocks": [{id, text}]}` → `{"issues": [...]}`（逐块独立检查，保留调用方 id）
- `{"formulas": [{latex, display}]}` → `{"formulas": [{ok, error, mathml}]}`

`source` 是问题对应的原文；`katex` 与 `multiline_display_math` 为带定界符的整个公式。失败写 `{"error": ...}` 并以 1 退出。

## 新增工具

1. 按工具处理的数据选择实现方式，工厂都返回 pi 的 `AgentTool`。
   - **读写 Skiplec 数据**时先在所属领域[登记 Operation](../backend/app/kernel/README.zh-CN.md#登记一个-operation)，运行 `pnpm sdk:generate`。Chat 在 [turn_prompt.py](../backend/app/chat/turn_prompt.py) 绑定文档范围，会话 CLI 根据 stdin 中的声明构造工具，通过 MCP 调用。Vibe Study 参照 [documentTools.ts](../frontend/agents/chat/documentTools.ts)，将客户端、生成的定义和 `{ name, label, bound, toResult }` 交给 `createOperationTool`。用 `bound` 固定调用方提供的文档范围等字段，模型只填写其余参数。
   - **处理进程内数据**时在 `runtime/node/tools/` 里手写工厂，用 `typebox` 定义 `parameters`。参照 [echo.ts](runtime/node/tools/echo.ts) 实现 `execute(toolCallId, params, signal)`，返回 `{ content, details }`。路径等固定值从 `NodeToolContext` 取得。
2. 在该运行时的注册表登记：Node CLI 为 `runtime/node/tools/index.ts` 的 `nodeTools`，会话 CLI 读取 `TurnPlan.tools`，Vibe Study 为 `frontend/agents/chat/runChatAgent.ts` 的 `chatTools`。
3. 调用方按名字启用（CLI 输入 `tools`，或 `chatTools.resolve([...], scope)`），并在 system prompt 写明用途；返回 `details.items[{ label, page }]` 的工具自动得到 `found` 摘要。
4. 执行失败时直接抛错，Agent 将错误文本写入工具步骤。工具结果超过 `maxToolResultChars` 时由 `core` 统一裁剪，工具内部只按自身参数控制返回量。

## 验证

```bash
pnpm exec vitest --run agents frontend/agents
pnpm run typecheck
pnpm run build   # 升级 pi 包版本后确认 piAiBrowserRuntime.ts 的导出仍满足 pi-agent-core
echo '{"system":"Use echo once, then reply with the echoed text.","messages":[{"role":"user","content":"Echo kiwi"}],"tools":["echo"],"model":"claude-opus-5-5","effort":"medium"}' | node agents/runtime/node/cli.ts   # 需要 GATEWAY_BASE_URL / GATEWAY_API_KEY
```

会话测试见 `runtime/node/sessionRun.test.ts` 和 `runtime/node/mcpClient.test.ts`，使用本地 HTTP 服务验证网关 SSE、工具往返、错误与进程生命周期。

测试：`runtime/node/tools/checkLength.test.ts`（码点计数、超限报错、草稿落盘、无参数时读取回复正文）、`core/contextBudget.test.ts`（裁剪、最早工具结果优先省略、超预算报错）、`core/registry.test.ts`（按名构造、未知与错名工具、绑定字段隐藏与覆盖、信号传递、结果转换与 Operation 错误）、[documentTools.test.ts](../frontend/agents/chat/documentTools.test.ts)（五个工具的 pi 参数校验、文档范围绑定、续读和图片结果）、`runtime/node/cliRun.test.ts`（流式模式的 `draft`/`result` 行、正文增长快照与改写后的新快照、失败行与退出码、非流式输出不变）、`runtime/node/runNodeAgent.test.ts`（真实 pi 工具循环、工具结果预算、步骤与 usage、turn 上限、`tool_context` 回传、读取网关凭据）、`runtime/node/markdownRender.test.ts`（切块、KaTeX 与 Markdown 检查、MathML）、`runtime/node/tools/repairTools.test.ts`（`render_check`/`edit_block` 共享工作文档与只读邻块）。
