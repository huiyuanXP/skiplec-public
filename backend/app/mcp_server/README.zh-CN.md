# Skiplec MCP server

[English](README.md) · 简体中文

FastAPI 在 `POST /api/mcp` 和 `POST /api/mcp/` 提供无状态 Streamable HTTP，响应为 JSON。官方 Python SDK 的低层 `Server` 允许在每次发现工具时按调用者生成 schema，在调用时直接取得 JSON-RPC 请求 id、返回结构化结果和资源链接。工具声明和业务校验共用[内核注册表](../kernel/README.zh-CN.md#operation)。

## 自部署版接入

1. 打开「设置 → 外部 Agent → 访问令牌」（`/setting?section=agents#access-tokens`），填写名称，选择写入档位和有效期，点「创建令牌」。可选只读、提案（默认）和自动，默认有效期 90 天。令牌只显示一次，离开前复制所用客户端的命令。
2. 在客户端所在的终端运行对应命令。设置页自动填入当前站点地址。下例使用本地默认端口，`skp_…` 代表刚创建的令牌。

   Claude Code

   ```sh
   claude mcp add --transport http --scope user skiplec http://localhost:8088/api/mcp --header "Authorization: Bearer skp_…"
   ```

   Codex（启动 Codex 的环境中需保留该变量）

   ```sh
   export SKIPLEC_MCP_TOKEN=skp_…
   codex mcp add skiplec --url http://localhost:8088/api/mcp --bearer-token-env-var SKIPLEC_MCP_TOKEN
   ```

3. 开启新会话，让 Agent 列出 `skiplec` 的工具并以 `{}` 调用 `source.list`。能读到 `courses` 列表即已连接，空列表也表示成功。Claude Code 把工具名里的点显示为下划线（`source_list`），Codex 显示原名。重新进入设置可查看最近使用时间。
4. 停用时在同一列表选择「撤销」并确认。下一次使用该令牌的请求返回 HTTP 401。

## 文件与请求顺序

| 文件 | 职责 |
| --- | --- |
| `__init__.py` | MCP 适配包入口 |
| `endpoint.py` | `run_endpoint` 随应用启动和关闭 `StreamableHTTPSessionManager`，`MCPEndpoint` 转交请求 |
| `auth.py` | SDK Bearer 中间件与 `SkiplecVerifier`，将已验证的调用者和令牌 id 放入 `VerifiedToken` |
| `server.py` | 工具发现、调用、账户上下文、结果与错误映射 |
| `replay.py` | 串行处理重复写请求，保存和清理认领记录与结果 |
| `resources.py` | 产物 URI 模板、分页发现、读取与结果链接 |

1. 每次 POST 先校验 `Authorization: Bearer skp_…`。[令牌服务](../auth/README.zh-CN.md)按摘要查记录，检查撤销、过期与账户状态，Session 令牌还复核回合归属、活动或失联状态与工作区集合，Run 令牌复核任务当前的执行 ID 和绑定的工作区。凭据缺失或失效返回 HTTP 401 与 `WWW-Authenticate: Bearer` 挑战。校验存储故障返回 HTTP 503 与 `Retry-After: 1`。
2. SDK 校验请求携带的 Origin（`ALLOWED_ORIGINS`，拒绝时 HTTP 403），请求体上限 32 MiB。单人版由 web 的 Nginx [校验 `Host`](../../../docs/local-mode.zh-CN.md#从其他地址访问)。GET 返回 405。
3. 工具调用和资源读在线程池内进入账户角色上下文。读请求通过 [内核](../kernel/README.zh-CN.md#http-调用)的 `read_faults` 捕获文档存储故障并报告 503。写请求先检查重发记录，首次执行时生成 `group_id`。调用经 `execute_operation` 执行权限与归属检查。工具日志记录名称、令牌 id、耗时和结果码。

## 工具与结果

`tools/list` 遍历 `describe_operations()`，跳过当前账户停用的插件，再按 scope 过滤。只读令牌只列读操作。`plugin_only` 操作要求调用方带有插件身份。名称、说明和输入输出 schema 取自声明，提案档写工具的 `outputSchema` 为 `PendingProposal`。执行时再校验具体目标。

| MCP 字段 | 取值 |
| --- | --- |
| `readOnlyHint` | `side_effect == "read"` |
| `destructiveHint` | `side_effect == "destructive"` |
| `idempotentHint` | `idempotent` |
| `openWorldHint` | `false` |
| `_meta` | `skiplec/scope`、`skiplec/mode`、`skiplec/undo` 对应同名声明 |

`mode=job` 的工具同时要求目标 scope 和 `jobs:run`。客户端直接传目标参数，服务端包装为 `job.start({operation, input})`。自动档返回 `job_id` 与 `status`。提案档返回 `proposal_id`，用户确认后用 `proposal.get` 读取 `result.job_id`。之后用 `job.get` 轮询，取消用 `job.cancel`。任务对账与[提案](../kernel/README.zh-CN.md#提案)由内核处理。

成功结果同时提供 `structuredContent` 和 JSON 文本。时间值带时区偏移，符合 schema 的 `date-time` 格式，供校验输出的客户端使用。`artifact.get` 对大小已知且至多 5 MiB 的二进制产物直接交付字节。图片用 `ImageContent`，PDF、音频等用 `EmbeddedResource`，其中 `resource` 包含指定版本的产物 URI、媒体类型和 base64 编码的 `blob`。交付后，JSON 中标记 `content: null`、`content_omitted: true`。大小未知或超过上限时，JSON 也标记省略，客户端可查看产物元数据。

`source.page_images` 与 `source.video_frames` 将每张图按标签文本、`ImageContent` 的顺序附在 JSON 之后。JSON 和 `structuredContent` 都保留 `images: []`，图像数据只在图片块中传输。[SDK](../../../sdk/README.zh-CN.md) 通过通用 HTTP 入口读取的图像数据保留在 `images[].data`。

工具执行失败返回 `isError: true`，`content[0].text` 是含 `code`、`status`、`detail` 的 JSON 字符串，可附 `details` 和 `retry_after`。其中 `status` 是业务状态码。未知异常返回 `internal_error`（500）。资源请求失败使用 JSON-RPC 错误，URI 或游标格式错误为 `INVALID_PARAMS`，无权访问、找不到资源或超过内联上限为 `-32002`，其余执行错误为 `INTERNAL_ERROR`。Operation 错误信息放在 `error.data`。

## 产物资源

`resources/templates/list` 提供 `skiplec://artifacts/{workspace}/{kind}/{key}/{version}`。前三段分别做百分号编码（路径中的斜线写成 `%2F`），版本取 `head` 或正整数。`resources/read` 经 `artifact.get` 读取，文本和 JSON 用 `text`，二进制用 base64 `blob`，内联上限为 5 MiB。

`resources/list` 要求 `artifacts:read`，每页最多 100 项，凭 `nextCursor` 续读。限定工作区的令牌按 workspace 排序，依次列出各自 `artifact.list` 返回的 head，游标跨工作区分页。资源链接也仅指向授权集合内的产物。个人令牌还需 `sources:read`，目录列出 `source.list` 可见笔记的 `note.final/note` 当前版本。权限不足时目录为空。

有 `artifacts:read` 时，工具从返回值和同组检查点提取指定版本的 `resource_link`，按账户与 workspace 过滤、去重后最多附 100 条。写入后查询检查点失败会记录异常并保留执行结果。

## 重发去重

写请求按令牌 id、JSON-RPC 请求 id、工具名和键排序后的参数计算摘要。同一摘要共用命名锁，等待上限 60 秒。取得锁后先读取用户目录 `.mcp_requests/` 的记录，首次执行前写入带开始时间的认领记录。等锁超时、读取失败或认领写入失败时，本次请求在执行前返回 503 与 `retry_after`。

从认领开始算 10 分钟内，同一请求按以下规则处理。

- 成功、确定的 4xx 和网关已计量的失败都保存结果，重发直接返回原结果。例如模型回复被截断且已计量时，重发得到同一个 502。
- 零用量的可重试失败会释放认领，同一请求 id 可重试。此类错误包括带 `retry_after` 的错误、408、423、425、429、服务端错误及 `details` 缺少 `server_version` 的 409。
- 结果保存失败时记录警告，本次调用照常返回原结果。若保存失败或执行中断后只留下认领记录，重发返回 `result_unknown`（409），省略 `retry_after`。先读取目标当前状态或用 `job.get` 查询任务，再决定是否用新请求 id 执行。

每次执行结束后尝试清理过期的认领记录与结果。主动再次执行用新的请求 id，重译会重新计量。同一写入者提交相同的待确认提案时，内核仍会复用原提案。读请求每次执行。

## 验证

在仓库根目录运行 `scripts/backend-test.sh tests/mcp_server -q --no-cov`。[协议测试](../../tests/mcp_server/test_server.py)覆盖两代握手、工具与注册表一致性、权限、提案、资源、故障与并发重发。令牌和提案分别见 [auth 测试](../../tests/auth/test_access_tokens.py)与[内核测试](../../tests/kernel/test_proposals.py)。
