# agent-connector

[English](README.md) · 简体中文

**作用**：宿主机上的 Skiplec daemon，供容器内的 Skiplec 后端调用本机 Agent CLI Provider（`claude`、`codex`、`antigravity` 与 `providers.json` 中的自定义 ACP）。内置 `pi` Provider 保持默认；选择外部 Provider 时，daemon 为每一回合在一次性运行沙箱中启动对应 Agent，并提供统一拒绝策略、结构化输出、图片与文本流、多轮会话、本回合声明工具的受控通路、取消/超时和进程树回收。

**维护规则**：新增或调整协议字段、端点、环境变量、Provider 隔离策略或沙箱边界时同步更新本文件与 `docs/README.md` 的模块索引；协议版本变化时提升 `src/protocol.ts` 的 `PROTOCOL_VERSION` 并在本文件写明差异。

## 目录与文件

| 文件 | 职责 |
| --- | --- |
| `src/cli.ts` | `npm run -s skiplec -- daemon <start\|stop\|status> [--port n]` 入口：启动/停止 supervisor、探测 Docker bridge gateway、等待握手、打印摘要；默认 17890 端口 |
| `src/supervisor.ts` | 监督进程：写 pid 文件，worker 崩溃后按退避重启并清理上次记录的 provider 进程组，SIGTERM/SIGINT 优雅停止 |
| `src/daemon.ts` | daemon worker：加载配置、创建/读取凭据、按目录顺序装配 Provider（`claude`、`codex`、`antigravity`、自定义 ACP）、RunManager 与 HTTP server，写 `daemon.state.json`，优雅关闭并中止 ACP 探测 |
| `src/config.ts` | 环境变量与默认路径解析（state dir、凭据目录、Provider 配置文件、端口、监听地址、并发、超时、二进制路径、沙箱覆盖、body 上限、写入上限） |
| `src/credentials.ts` | 在独立父目录（0700）中创建/读取 0600 凭据文件；缺失或过短显式报错，值不进入日志 |
| `src/migration.ts` | 一次性布局迁移：移动旧 `<stateDir>/daemon-credential` 到凭据目录、删除旧 `<stateDir>/empty-cwd`，并清理此前 daemon 管理的 harness home 目录；分别写迁移标记 |
| `src/state.ts` | pid、state、secret 文件的 0600 原子写入与读取 |
| `src/protocol.ts` | 协议版本 2 的请求/响应类型（`provider_catalog` 含 `status` 与 `capabilities`、`images`、`stream`、可空用量字段、`mode`、`tools`、`session` 与结果中的 `session` 及 `harness_session_id`）、错误码到 HTTP 状态映射（含 `session_not_found`）、握手版本校验、取消/超时错误映射、常量时间凭据比较 |
| `src/server.ts` | HTTP server：Host 白名单、凭据校验、未鉴权请求限流、路由 `/v1/health`、`/v1/handshake`、`/v1/runs`（JSON 或 NDJSON 流）、`/v1/runs/:id`、`/v1/runs/:id/tool-results`，body 限长与输入校验（含最多 20 张图片、最多 64 个名称唯一的工具、会话 id 与工具结果内容） |
| `src/run-manager.ts` | 运行管理：并发上限、run 状态与最近记录、超时、取消、客户端断开取消、经 `/v1/runs/:id/tool-results` 完成的待处理工具调用（未声明的工具名返回工具错误）、按 Provider 能力拒绝图片请求、文本增量与 `tool_call` 回调、子进程注册与回收、错误归类 |
| `src/process-tree.ts` | 进程组快照与终止（SIGTERM → SIGKILL 升级）、持久化 active child 注册表与崩溃后回收；发信号前核对记录的进程身份 |
| `src/policy.ts` | 统一策略模块：Provider 环境变量白名单与沙箱内 PATH、对声明工具之外请求的工具/审批拒绝策略、沙箱可用性探测、Linux bubblewrap 与 macOS sandbox-exec 沙箱、`/tmp` tmpfs 64 MiB、按磁盘块异步统计 HOME/工作区/临时目录与 Provider 目录写入上限、扫描条目上限、收窄的 macOS 运行路径、一次性运行目录、在暂存登录文件前恢复会话快照并在回合成功后保存快照、每 run 的 MCP 工具服务及其沙箱桥接挂载（Linux 为 `tools.sock`，macOS 放行回环端口）、`homeFiles` 只读来源的 0600 副本、`runtimePaths` 只读挂载、Node 运行时 PATH、Claude/Codex 凭据副本挂载、待恢复凭据写回、每 run 出站代理接入 |
| `src/session-store.ts` | `<stateDir>/sessions/<id>/` 下的会话快照：复制 `HOME` 与 Provider 目录（跳过符号链接、硬链接与登录文件），写入 `session.json` 清单，原子替换，恢复到新 run，保留 7 天且最多 100 份；缺失、过期或 Provider 不匹配的快照抛出 `session_not_found` |
| `src/tool-server.ts` | 每 run 的 MCP 工具服务：在运行目录的 0600 Unix socket（Linux）或回环 TCP 端口（macOS）监听，10 秒内要求首行携带每 run token，为本回合声明的工具提供 `initialize`、`ping`、`tools/list` 与 `tools/call`，把调用转给运行并返回文本与图片结果，单行上限 1 MiB |
| `src/sandbox-tools.ts` | 只读挂载进沙箱的桥接脚本：连接本回合的工具 socket 或端口，发送每 run token 行，在 stdio 与工具服务之间转发字节，并转发 EOF 与错误 |
| `src/network-proxy.ts` | 每 run 出站代理：鉴权 CONNECT、Provider 允许域名 443、宿主解析 DNS 并逐个尝试已解析公网 IP、拦截内嵌 IPv4 与其他非公网 IPv6 前缀、解析 TLS ClientHello SNI 与 CONNECT 主机严格一致（拒绝 ECH/ESNI、重复扩展类型与多 host_name 条目），并设并发 socket、请求头、连接、SNI 与隧道空闲上限；记录允许/拒绝事件 |
| `src/sandbox-forwarder.ts` | 挂载到 Linux 沙箱的转发器：先连一次 daemon 的代理套接字，连接成功后才启动 Harness；在沙箱 loopback 监听并把代理请求转发到 bind-mounted Unix socket，接收每 run 代理 token 并在代理 URL userinfo 中提供给 Harness，转发信号 |
| `src/credential-sync.ts` | 宿主登录凭据来源（文件与 macOS Keychain）与运行副本写回：以 `O_NOFOLLOW`/普通文件/单链接/1 MiB 上限读取并校验凭据 JSON 结构，校验运行开始时已有账号标识的变更或消失及密钥字段连续性，加锁比较宿主快照后原子写回，失败时保存 0600 待恢复文件，锁文件带随机 token 且过期回收先 rename 复核 token（恢复遇 EEXIST 时清理 reclaim 文件）；Keychain 通过 `security -i` stdin 异步读写、回读校验并尝试恢复 |
| `src/log.ts` | JSON 行日志与凭据/令牌脱敏 |
| `src/control-client.ts` | CLI 到 daemon 的 HTTP 控制客户端与握手封装 |
| `src/providers/types.ts` | Provider 接口、运行输入（含图片、`mode`、`tools`、工具回调、`session` 与文本增量）与结果（含图片、文本增量与 `harness_session_id`）及 token usage 归一化（未报告的数字为 `null`） |
| `src/providers/catalog.ts` | Provider 目录：内置 `claude`/`codex`/`antigravity` 描述符（模型、Mode、Thinking 选项）、状态与能力类型（含 `sessions`），以及宿主机 `<providersFile>` 中自定义 ACP Provider 的解析、校验和去重（`allowedHosts`、`homeFiles`、`runtimePaths`）；`command`/`env` 只留在宿主机，不进入握手响应或日志 |
| `src/providers/errors.ts` | Provider 失败归类：额度耗尽、临时限流、网络、登录鉴权与其他失败映射到 daemon 错误码，并给出下一步 |
| `src/providers/claude.ts` | Claude Code Provider：`@anthropic-ai/claude-agent-sdk`，本机 `claude` 可执行文件，工具锁定并放行本回合声明的 Skiplec MCP 工具、隔离环境、沙箱包装、图片、文本流、结构化输出、`default` 与 `plan` Mode、带 `resume` 的持久会话与 `session_not_found` 归类 |
| `src/providers/codex.ts` | Codex Provider：`codex app-server` JSON-RPC，锁定权限与工具配置并配置本回合声明的 Skiplec MCP 工具、隔离 `CODEX_HOME`、沙箱包装、审批拒绝、图片、文本流、`thread/resume` 会话、outputSchema 归一化与错误归类 |
| `src/providers/acp.ts` | ACP 适配器：Antigravity（`agy acp`）与自定义 ACP Provider；后台探测/刷新、模型切换、经 `session/set_mode` 切换 Mode、`session/load` 会话、放行本回合声明的 Skiplec MCP 工具并匹配权限、权限拒绝、图片与文本流、提示式结构化输出、Antigravity 登录与环境注入、失败通知归类 |
| `test/unit.test.ts` | 凭据、布局迁移（含 harness home v3）、协议、配置、状态文件、Host 白名单、环境清理与沙箱 PATH、沙箱策略（tmpfs 大小、macOS 运行路径、磁盘块写入上限与条目上限、HOME/工作区/临时目录/Provider 目录计量、异步扫描、锁忙碌时的清理）、`homeFiles`、schema 归一化、日志脱敏单测 |
| `test/network-proxy.test.ts` | 出站代理测试：真实转发器与本地假上游间的 150 KiB、1 MiB、5 MiB 请求、慢速接收与 Harness 同步回写大消息；鉴权、域名/端口/方法限制、DNS 解析后私有/回环/链路本地/元数据、内嵌 IPv4 与其他非公网 IPv6 地址拒绝、逐个解析地址连接、SNI 匹配、缺失、非法、高位字节、ECH/ESNI、重复扩展与多 host_name 拒绝、并发连接与各类超时、Unix socket 权限与拒绝日志 |
| `test/network-isolation.test.ts` | 真实 bubblewrap 集成测试：沙箱无法连接宿主 loopback 与元数据地址，代理无鉴权返回 407、鉴权后非白名单域名返回 403，宿主监听端口无连接，每 run 的工具桥经挂载 socket 提供声明的工具 |
| `test/session-store.test.ts` | 会话快照测试：清单校验、恢复、跳过登录文件/符号链接/硬链接、原子替换、过期与数量清理、Provider 不匹配与 `session_not_found` |
| `test/tool-server.test.ts` | 工具服务与沙箱桥测试：token 鉴权、MCP `initialize`、`tools/list` 与 `tools/call`、行上限、鉴权超时、工具错误、Unix socket 与回环传输、结果内容校验 |
| `test/credential-sync.test.ts` | 凭据来源与写回单测：文件原子写、副本未变不写、并发宿主修改保留宿主、符号链接/FIFO/硬链接/超大/非法 JSON 拒绝且宿主不变、已有账号标识变更或消失与新增密钥拒绝、新增账号标识允许、写回失败待恢复文件与恢复、暂时性读错误保留 pending、锁 token 与原子过期回收及 EEXIST 清理、macOS Keychain stdin 异步读写、回读校验、恢复成功与无法恢复 |
| `test/mac-provider.test.ts` | macOS Provider 配置测试：假 `sandbox-exec` 与假 `security` 验证宿主 Keychain 读取与 stdin 写回、运行副本挂载、带代理 token 的 `HTTPS_PROXY`、代理端口 profile |
| `test/daemon-server.test.ts` | HTTP server 与 RunManager 集成测试：鉴权、限流、协议 2 握手与目录状态/能力、工具/会话/Mode 请求校验、图片、含文本与 `tool_call` 事件的 NDJSON 流、工具结果、会话、并发/重复、取消、超时、断开、shutdown 与子进程回收 |
| `test/process-tree.test.ts` | 进程组终止、SIGKILL 升级、身份核对、ChildRegistry 持久化与回收测试 |
| `test/codex-provider.test.ts` | 假 `codex` 脚本驱动真实 Provider：RPC 流程、图片、流式文本、审批拒绝、沙箱命令与挂载、凭据刷新写回、结构化输出、429/鉴权/空响应失败路径、工作区与 Provider 目录写入超限终止 |
| `test/claude-provider.test.ts` | 假 `claude` 脚本驱动真实 Provider：隔离参数与环境、图片、流式文本、沙箱命令与挂载、凭据刷新写回/并发修改/未变化、结构化输出、429/鉴权/max turns、工作区与 Provider 目录写入超限终止、取消与进程回收 |
| `test/acp-provider.test.ts` | ACP Provider 测试：假 ACP Agent 驱动 Antigravity 与自定义 ACP；探测状态与刷新、模型切换、图片与提示式结构化输出、流式文本、权限拒绝、`providers.json` 校验、`homeFiles`/`runtimePaths`/包目录挂载、Antigravity 环境与失败通知 |
| `test/fake-acp-agent.mjs` | 假 ACP Agent：模拟 `initialize`/`session/new`/`session/prompt`、配置选项、模型、图片能力、流式消息、失败通知与探测场景 |
| `test/fake-bwrap.ts` | 测试用 bubblewrap 替身：解析 `--ro-bind` 与 `bind` 挂载并执行映射后的沙箱命令 |
| `test/supervisor.test.ts` | CLI 与 supervisor 集成：start 幂等、worker 崩溃重启、status、stop 清理与端口释放 |
| `THIRD_PARTY_NOTICES.md`、`LICENSE-PASEO` | Paseo 参考实现的 Apache-2.0 许可与来源说明 |

## 协议（版本 2）

所有端点要求 `Host` 在白名单内（`127.0.0.1`、`localhost`、`[::1]`、`host.docker.internal`），并携带 daemon 凭据：`Authorization: Bearer <credential>` 或 `X-Skiplec-Daemon-Credential: <credential>`。凭据由 daemon 在 `<stateDir>/credential/daemon-credential` 创建（32 字节随机值，文件权限 0600，父目录 0700），Compose 只读挂载该凭据目录；值只出现在该文件和请求头中，不写入日志、响应或源码。

未鉴权请求按远端地址限流：同一地址 60 秒内 10 次鉴权失败后返回 HTTP 429 `rate_limited`（带 `Retry-After` 与 `retry_after_sec`），成功鉴权清除该地址的失败记录。请求仍必须通过 Host 白名单。

### 端点

- `GET /v1/health`：返回 `ok`、`protocol_version`、`daemon`（name/title/version/pid/started_at）、`provider_catalog`、`active_runs`、`max_concurrent_runs`、`listen_addresses`、`port`。health 返回各 Provider 当前缓存的状态，不等待 ACP 探测完成。
- `POST /v1/handshake`：请求 `{protocol_version, client?: {name, version, title?}}`；返回 `{protocol_version, daemon, provider_catalog, limits: {max_concurrent_runs, default_timeout_sec}}`。`protocol_version` 不等于 2 时返回 HTTP 400 `protocol_version_mismatch`，`details` 写明 `daemon_protocol_version` 与 `client_protocol_version`；缺失或非数字返回 `invalid_request`。`client` 的 `name` 与 `version` 必填非空，`title` 可选。
- `provider_catalog`：每项 `{id, label, extends, description?, models: [{id, label, thinking_options: [{id, label}]}], modes: [{id, label}], thinking_options: [{id, label}], status: {available, code, reason}, capabilities: {images, structured_output, streaming, sessions}}`。数组始终存在并按固定顺序排列：内置 `claude`、`codex`、`antigravity`，随后是自定义 Provider 按 id 排序；内置描述符定义在 `src/providers/catalog.ts`。
  - `status`：可运行时 `available=true`、`code=""`、`reason=""`；不可运行时 `available=false`，`code` 取 `checking`（ACP 首次探测尚未完成）、`not_installed`（可执行文件不存在）、`not_signed_in`（登录文件或探测登录失败）、`sandbox_unavailable`、`probe_failed`，`reason` 为面向用户的下一步说明。探测时机见[探测与刷新](#探测与刷新)。
  - `capabilities`：`images` 表示 Provider 是否接收图片；`structured_output` 为 `native`（Provider 原生支持 schema）或 `prompted`（在提示中附加 schema 并从回复解析 JSON）；`streaming` 表示是否转发文本增量；`sessions` 表示 Provider 是否支持多轮会话并接收本回合声明的工具，Claude、Codex 与 ACP Provider 报告 `true`。Claude 与 Codex 使用 `images=true`、`structured_output="native"`、`streaming=true`；ACP Provider 使用 `structured_output="prompted"`、`streaming=true`，`images` 由 ACP 探测与 Provider 环境决定。
  - `antigravity` 的模型列表默认空，由探测结果或用户在设置页追加；`src/providers/catalog.ts` 中的 Mode 选项为 Claude 的 `default` 与 `plan`、Codex 无 Mode（权限配置由 daemon 固定）以及 Antigravity 的 `default`、`plan`、`accept-edits` 与 `auto`，自定义 ACP 的 Mode 来自 `providers.json`；ACP Provider 在探测成功前发布配置的 Mode，探测成功后发布真实会话提供的 Mode；Claude、Codex、Antigravity 的 Thinking 选项定义在 `src/providers/catalog.ts`。
- 自定义 ACP Provider 配置：`SKIPLEC_DAEMON_PROVIDERS_FILE` 指向 JSON 文件（默认 `<stateDir>/providers.json`，文件不存在视为没有自定义 Provider；非法文件使 daemon 启动失败）。结构为 `{ "providers": { "<id>": { "extends": "acp", "label?": "...", "description?": "...", "command": "..." | ["...", "..."], "env?": {"KEY": "..."}, "allowedHosts?": ["..."], "homeFiles?": ["..."], "runtimePaths?": ["..."], "models?": [{"id": "...", "label?": "...", "thinkingOptions?": [{"id": "...", "label?": "..."}]}], "modes?": [{"id": "...", "label?": "..."}], "thinkingOptions?": [{"id": "...", "label?": "..."}] } } }`。
  - Provider id 匹配 `^[a-z][a-z0-9-]*$` 且不能与内置 id（`pi`、`claude`、`codex`、`antigravity`）重复；`extends` 只接受 `"acp"`；`label` 缺省为 id；`description` 去空白后为空时省略。
  - `command` 是非空字符串或非空字符串数组，内部统一为数组；首项是绝对路径或由宿主 `PATH` 查找。`env` 只接受非空键与字符串值，并入沙箱环境。`command` 与 `env` 只留在宿主机 daemon，不写入握手响应和日志。
  - `allowedHosts` 是主机名数组（去空白、转小写、去掉末尾点；拒绝 scheme、端口、通配符与 IP 地址，重复项合并）；每 run 出站代理只放行这些主机的 443 CONNECT。
  - `homeFiles` 是相对宿主 HOME 的路径数组（拒绝绝对路径、`..` 逃逸、NUL 与反斜杠）；运行开始时存在的文件须是单链接普通文件且不超过 1 MiB，复制为沙箱 HOME 中同相对路径的 0600 文件，文件缺失时跳过。
  - `runtimePaths` 是绝对路径数组，不能等于或包含宿主 HOME；存在的路径以只读方式挂载到沙箱内同一路径。
  - `models` 条目 id 非空且唯一，`label` 缺省为 id，`thinkingOptions` 同下；`modes`/`thinkingOptions` 条目 `{id, label?}` 按 id 去重且 `label` 缺省为 id。`models`、`thinkingOptions` 为空时由探测结果填充，非空时覆盖探测结果；`modes` 在探测成功前为配置的列表，探测成功后为真实会话提供的 Mode。
  - 完整示例与沙箱可见范围见[自定义 ACP](#自定义-acp)。
- `POST /v1/runs`：请求 `{protocol_version, provider, model, prompt, run_id?, system_prompt?, output_schema?, effort?, timeout_sec?, max_turns?, mode?, tools?, session?, images?, stream?, client?}`。
  - `provider` 是目录中的 Provider id，匹配 `^[a-z][a-z0-9-]*$`；未知 Provider 返回 `invalid_request` 并附可用列表。带 `images` 且 Provider 的 `capabilities.images` 为 `false` 时返回 `capability_unsupported`。
  - `model` 非空字符串；`prompt` 字符串；`system_prompt` 字符串；`output_schema` JSON 对象；`effort` 非空字符串；`run_id` 匹配 `[A-Za-z0-9_.:-]{1,128}`；`timeout_sec` 范围 0.1–3600（默认 600，由 `SKIPLEC_DAEMON_TIMEOUT_SEC` 设置）；`max_turns` 为 1–20 的整数（默认 1）；`client` 同握手。
  - `mode` 非空字符串，由 Provider 按其 Mode 选项校验，其他值返回 `invalid_request`。
  - `tools` 列出本回合的 Skiplec 工具：最多 64 项 `{name, description, input_schema}`，`name` 匹配 `^[A-Za-z0-9_-]{1,64}$` 且唯一，`description` 为字符串，`input_schema` 为 JSON 对象。`tools` 要求 `stream=true`，否则返回 `invalid_request`。
  - `session` 为 `{id, resume?}`，`id` 与 `resume` 均匹配 `^[A-Za-z0-9_-]{1,64}$`。daemon 在暂存登录文件前把 `resume`（上一回合的 `id`）指向的快照恢复到新 run，并在回合成功时把本次运行的 HOME 与 Provider 目录保存为快照 `id`。`resume` 快照缺失、过期或属于其他 Provider 时返回 `session_not_found`，后端随即带完整消息历史重跑该回合一次。
  - `images` 最多 20 张，每项 `{media_type, data}`：`media_type` 取 `image/png`、`image/jpeg`、`image/webp`、`image/gif`，`data` 为非空 base64。图片只随本次请求进入沙箱内的 Provider 进程内存，不写入 `/input`、运行目录或日志。
  - 请求成功返回 `{run_id, provider, model, text, structured_output?, usage, duration_ms, client_identity?, provider_meta?, session?}`。请求带 `session` 且 Provider 报告可加载的 Harness 会话时，`session` 为 `{id, harness_session_id}`；Provider 不支持加载会话或快照保存失败时省略。`stream=true` 时返回 HTTP 200 `application/x-ndjson`，事件见[流式响应](#流式响应ndjson)；校验失败或未开始运行的错误仍以普通 JSON 错误响应返回。
- `GET /v1/runs/:id`：返回最近或正在运行的 run 状态（`running`、`completed`、`failed`、`cancelled`、`timed_out` 及错误）。完成的 run 在内存里保留结果 1 小时、最多最近 100 个 run，期间响应带 `result`（与 `POST /v1/runs` 的成功响应相同）；未知 run 与 daemon 重启前的 run 返回 404 `run_not_found`。
- `DELETE /v1/runs/:id`：取消活动 run，返回 `{run_id, cancelled, status}`；原 `POST` 请求收到 499 `cancelled`。客户端断开连接时 daemon 取消该 run。
- `POST /v1/runs/:id/tool-results`：交付活动 run 某个待处理 `tool_call` 的结果。请求为 `{call_id, content, is_error?}`：`call_id` 来自 `tool_call` 事件，`content` 是 `{type: "text", text}` 或 `{type: "image", data, mimeType}` 条目数组（base64 `data` 与 `mimeType` 非空），`is_error` 为可选布尔值。响应为 `{ok: true}`；未知 run、未知或已回答的 `call_id`、已结束的 run 返回 404 `run_not_found`。

### 流式响应（NDJSON）

`stream=true` 且 run 开始后，响应逐行输出 JSON 对象，每行以换行结束：

- `{ "type": "ping" }`：每 10 秒一次心跳；
- `{ "type": "text", "text": "<delta>" }`：Provider 文本增量，只包含主回答文本，不包含思考与工具输入；
- `{ "type": "tool_call", "call_id": "<id>", "name": "<tool>", "arguments": {...} }`：Provider 调用了本回合声明的工具；后端执行后把结果提交到 `POST /v1/runs/:id/tool-results`。只有声明了 `tools` 且 `stream=true` 的请求会产生工具调用事件；
- `{ "type": "result", ...RunResponse }`：最终结果，字段与普通 `POST /v1/runs` 响应相同；
- `{ "type": "error", "error": { "code": "...", "message": "...", "retryable": false } }`：运行开始后的失败，随后结束响应。

### 用量

`usage` 固定包含 `input_tokens`、`output_tokens`、`cache_read_tokens`、`cache_write_tokens`、`total_tokens` 五项，每项为数字或 `null`。`null` 表示该 Provider 没有报告这一项，`0` 只表示 Provider 报告了 0；非负数字截断为整数。Provider 没有报告 `total_tokens` 且其余四项都有报告时，daemon 将四项求和填入；任一项未报告时 `total_tokens` 保持 `null`。

### 错误码

错误响应统一为 `{error: {code, message, retryable, details?}}`；HTTP 429 带 `retry_after_sec` 时同时返回 `Retry-After`。

| 错误码 | HTTP | 含义 |
| --- | --- | --- |
| `unauthorized` | 401 | 缺少凭据或凭据不匹配 |
| `forbidden_host` | 403 | `Host` 不在白名单内 |
| `protocol_version_mismatch` | 400 | 请求的 `protocol_version` 不是 2，`details` 给出双方版本 |
| `invalid_request` | 400 | 请求体或字段不合法、未知 Provider、未知模型等 |
| `duplicate_run` | 409 | `run_id` 已有活动 run |
| `not_found` | 404 | 没有匹配的路由 |
| `run_not_found` | 404 | 未知 run id，或该 `call_id` 没有待处理的工具调用 |
| `session_not_found` | 404 | 保存的会话快照缺失、过期或属于其他 Provider，或 Provider 无法加载其保存的 Harness 会话 |
| `payload_too_large` | 413 | 请求体超过 `SKIPLEC_DAEMON_MAX_BODY_BYTES` |
| `concurrency_limit` | 429（retryable） | 达到最大并发 run 数 |
| `rate_limited` | 429（retryable） | 未鉴权请求达到地址限流 |
| `cancelled` | 499 | run 被取消、daemon 关闭或客户端断开 |
| `timeout` | 504 | run 超过 `timeout_sec` |
| `provider_rate_limited` | 429（retryable） | Provider 返回 429、限流或过载 |
| `provider_auth_error` | 502 | Provider 登录被拒绝或鉴权失败，提示重新登录 |
| `provider_quota_exhausted` | 429 | Provider 额度或用量上限耗尽，不自动重试，等待重置或换模型 |
| `provider_permission_denied` | 502 | Provider 的工具请求被拒绝；Antigravity 只要拒绝过操作就按失败处理 |
| `provider_unavailable` | 503 | Provider 可执行文件不存在、沙箱不可用或平台不支持 |
| `provider_error` | 502 | 其他 Provider 失败：空回复、截断、拒答、未知模型、写入超限；网络类失败标为 retryable |
| `capability_unsupported` | 400 | Provider 不支持请求的能力（例如图片） |
| `internal` | 500 | daemon 未预期的内部错误 |

Provider 失败的归类顺序与规则在 `src/providers/errors.ts`：额度耗尽先于临时限流判断；随后是网络错误、登录鉴权，最后落到通用的 `provider_error`。

## 监听地址与容器连通

默认监听 `127.0.0.1:17890`。Docker 容器经 `host.docker.internal` 访问宿主时，Linux Docker bridge 的 `host-gateway` 是 bridge 网关地址（如 `172.17.0.1`），而不是宿主 loopback。`npm run -s skiplec -- daemon start` 因此默认：

1. 读取 `SKIPLEC_DAEMON_LISTEN`（逗号分隔）作为显式监听地址；
2. 否则监听 `127.0.0.1`，并在 Docker 可用时通过 `docker network inspect bridge` 探测 bridge gateway（也可用 `SKIPLEC_DAEMON_DOCKER_GATEWAY` 指定）追加监听该地址；
3. 设 `SKIPLEC_DAEMON_NO_DOCKER=1` 时只监听 `127.0.0.1`（宿主侧客户端与测试使用）。

Docker 未运行或 bridge gateway 探测不到时，启动会在 stderr 打印明确警告，说明当前只监听 `127.0.0.1`、容器无法访问，并给出启动 Docker 或设置 `SKIPLEC_DAEMON_DOCKER_GATEWAY` 后重启的命令。所有监听地址共用同一套 Host 白名单、凭据校验与未鉴权限流；`daemon.state.json` 的 `listen_hosts`/`listen_addresses` 记录实际绑定地址。默认启动不监听 `0.0.0.0`。

## Provider 沙箱边界

每个 Provider 运行都在 daemon 自建的一次性目录（`skiplec-run-*`，0700，运行结束删除）中启动，由沙箱隔离宿主文件系统与网络：

- **Linux**：使用 bubblewrap（`bwrap --unshare-all --unshare-net --die-with-parent --new-session`）。沙箱内只挂载：
  - 系统运行库与动态加载配置（只读）；
  - Provider 可执行文件及其运行时目录（只读，映射到中性路径 `/opt/skiplec-runtime`；自定义 ACP 位于 `node_modules` 下时只读挂载整个包目录，其余 Provider 挂载单个可执行文件，名称默认 `harness`，Codex 为 `codex`，Antigravity 为 `agy`）与 `runtimePaths` 中存在的宿主绝对路径（只读、同路径）；
  - 本任务输入文件（只读 `/input`，含 `prompt.txt` 与可选 `system_prompt.txt`，文件模式 0400）；
  - 可写 `HOME`（`/home/skiplec`），其中包含 `homeFiles` 从宿主复制来的 0600 登录文件副本；可写工作目录（`/workspace`）与 `/tmp`（tmpfs，`--size 67108864` 即 64 MiB 上限）；
  - Provider 配置目录（`/run/skiplec/<provider>`，Claude/Codex 的单个 0600 登录凭据副本位于其中，允许会话日志增长）、代理转发器与工具桥所需的 `/opt/skiplec-proxy`（宿主 Node 与转发器只读，本回合声明工具时另只读挂载 `tools.mjs`）和只读回环路径 `/run/skiplec/proxy`（本回合声明工具时暴露 `tools.sock`）；`/proc` 与 `/dev` 为沙箱内挂载，工作目录为 `/workspace`。
  - 宿主 `$HOME`、`~/.ssh`、`~/.skiplec`、daemon 凭据/日志、其他用户数据与项目目录不在沙箱内。
- **写入上限**：运行中上一次扫描结束 1 秒后开始下一次异步扫描，按 `st_blocks * 512` 统计 `HOME`、`/workspace` 与宿主临时目录的占用，默认上限 64 MiB（`SKIPLEC_DAEMON_RUN_WRITE_LIMIT_BYTES` 可配置），单次扫描访问条目上限 100000；Provider 配置目录使用独立上限，默认 256 MiB（`SKIPLEC_DAEMON_RUN_PROVIDER_WRITE_LIMIT_BYTES` 可配置），同一监控同时计量；超过任一上限（含条目上限）即终止 Run 并记录 `sandbox_write_limit_exceeded` 与 `provider_error`。
- **macOS**：使用 `sandbox-exec` 与白名单 profile，一次性运行目录取规范化真实路径（`realpath`）。默认拒绝，只读放行运行必需的系统路径（`/System/Library`、`/Library/Apple`、`/usr/bin`、`/usr/lib`、`/usr/sbin`、`/usr/share/zoneinfo`、`/bin`、`/sbin`、`/private/var/db/dyld`）、Provider 可执行文件/运行时、`runtimePaths`、任务输入目录、一次性运行目录，以及本回合声明工具时的宿主 Node 可执行文件与工具桥脚本；可写放行空 `HOME`（含 `homeFiles` 副本）、工作区、Provider 配置目录与临时目录（均纳入周期写入上限计量）；`(allow network-outbound)` 只放行本 run 的代理回环端口，以及本回合声明工具时的工具服务回环端口，`(allow mach-lookup)` 只列出运行所需的 Mach 服务（日志、偏好、TLS trustd 与用户目录查询）。macOS 配置由单元测试覆盖，尚未在真实 macOS 机器上验证。
- **平台支持**：Linux 与 macOS 支持 Provider 沙箱；其他平台启动 run 返回 HTTP 503 `provider_unavailable`。
- **网络隔离与出站代理**：沙箱运行在独立网络命名空间（Linux `--unshare-net`；macOS profile 只允许代理端口），不能访问宿主 loopback、私有网络、链路本地或云元数据地址。所有外部访问只经每 run 启动的宿主出站代理。本回合声明工具时，唯一额外的宿主通路是每 run 的工具桥：沙箱内工具脚本在 Linux 连接挂载的 `/run/skiplec/proxy` 下的 `tools.sock`，在 macOS 连接放行的回环工具端口，提交每 run token 后只把字节转发给宿主工具服务。
  - 每次运行生成随机 `Proxy-Authorization` token，放在 `HTTPS_PROXY`/`HTTP_PROXY`/`ALL_PROXY` 的 userinfo 中（`http://skiplec:<token>@127.0.0.1:<port>`）；代理要求 `Proxy-Authorization: Basic` 匹配该 token，缺失或错误返回 407，先于域名与端口判断。
  - 代理只接受 Provider 允许域名列表上的 `CONNECT`（端口 443）。`claude` 允许 `api.anthropic.com`、`claude.ai`、`console.anthropic.com`、`platform.claude.com`；`codex` 允许 `api.openai.com`、`auth.openai.com`、`chatgpt.com`；`antigravity` 允许 `cloudcode-pa.googleapis.com`、`daily-cloudcode-pa.googleapis.com`、`oauth2.googleapis.com`、`www.googleapis.com`、`generativelanguage.googleapis.com`、`aicode.googleapis.com`、`accounts.google.com`，并追加宿主 `AGY_LLM_GATEWAY_URL` 的主机；自定义 ACP 使用 `providers.json` 的 `allowedHosts`。
  - 代理在宿主解析 DNS 后拒绝任何回环、私有、链路本地、元数据、保留、IPv4-mapped 或内嵌 IPv4 的 IPv6 前缀（`::/96`、`::ffff:0:0/96`、`::ffff:0:0:0/96`、`64:ff9b::/96`、`64:ff9b:1::/48`、`2002::/16`，以及 `2001::/32`、`2001:10::/28`、`3fff::/20`、`5f00::/16`、`fec0::/10`）非公网地址，按解析结果顺序逐个尝试连接已解析 IP（不只尝试第一个地址）以防止 DNS rebinding。
  - 连接建立后，代理缓冲客户端数据并按字节解析 TLS `ClientHello` 的 SNI，要求与 `CONNECT` 主机完全一致；SNI 不一致、缺失、非法、过大或超时都会断开连接且不向源站转发任何字节。`ClientHello` 含 `encrypted_client_hello`（`0xfe0d`）或 ESNI（`0xffce`）扩展、任一扩展类型重复或多于一个 `host_name` 条目时判为非法并断开。
  - Linux 转发器在回环 TCP 与 Unix socket 之间双向转发。目标写入缓冲区满时暂停读取来源，收到 `drain` 后恢复。Harness 继承的标准输出保持原有阻塞模式，Codex 可以同步写完含图片的 JSON-RPC 通知。
  - 代理限制每次运行最多 64 个并发 socket，请求头读取超时 10 秒（返回 408），上游连接超时 10 秒（返回 502 `upstream_timeout`），SNI 校验超时 10 秒，隧道空闲超时 5 分钟。
  - Linux 代理监听运行目录内 0600 Unix socket，经只读 bind mount 暴露给沙箱内转发器；转发器通过 `--token` 接收本次代理 token，在沙箱 loopback 监听动态端口，为 Harness 设置带 userinfo 的代理环境变量与 `NODE_USE_ENV_PROXY=1`。macOS 代理监听宿主 loopback 临时端口并把同一代理环境变量直接传给 Harness。ACP Provider 额外设置 `NO_PROXY`/`no_proxy=127.0.0.1,localhost,::1`。代理记录 `network_proxy_allowed` 与 `network_proxy_denied` 事件，不记录凭据或 token。
  - 剩余风险：写入上限在上一次扫描结束 1 秒后开始下一次异步扫描，按磁盘块与条目计量；打开后删除的文件及两次扫描之间写入后立即删除的文件不计入，写后即删的检测窗口为扫描间隔 1 秒加单次扫描耗时；SNI 校验阻止 CONNECT 后改用其他 SNI 的 domain fronting；凭据写回的连续性校验比较运行开始时已有账号标识与密钥字段，OAuth access/refresh token 不参与比较，Claude `.credentials.json` 通常不带账号标识、此时连续性校验不提供保护，且不验证 JWT 签名；代理不检查 TLS 加密载荷或隧道内 HTTP Host；Harness 仍可以把数据发到白名单 API 上由攻击者持有的 API key，或将自有内容发往该 API。
- **登录凭据**：Claude 与 Codex 每次运行把宿主登录文件复制为运行目录中的可写 0600 副本（Claude 为 `~/.claude/.credentials.json`，macOS 上文件不存在时 daemon 在宿主侧用 `security find-generic-password` 读取 Keychain 的 `Claude Code-credentials`；Codex 为 `~/.codex/auth.json`），沙箱只看到这份副本，不访问宿主登录文件、配置目录或 Keychain。运行结束写回前，daemon 用 `O_RDONLY|O_NOFOLLOW|O_NONBLOCK` 打开副本，经 `fstat` 确认是单链接普通文件、大小不超过 1 MiB，并解析 JSON 校验该 Provider 凭据的基本结构（Claude 需非空 `claudeAiOauth.accessToken`，Codex 需非空 `OPENAI_API_KEY` 或 `tokens` 中非空的 `access_token`/`refresh_token`/`id_token`）；符号链接、硬链接、FIFO、超大文件、非 JSON 或结构不符都记录 `credential_writeback_skipped` 且不读宿主、不改宿主。校验通过后 daemon 比较副本与运行前快照的账号连续性：运行开始时已存在的 Claude 账号/组织标识（`accountUuid`/`organizationUuid` 等）与 Codex `auth_mode`/`account_id` 发生变化或消失时拒绝，刷新新增的账号标识允许；OAuth `access_token`/`refresh_token`/`id_token` 不参与连续性比较（刷新会更新这些令牌）；Claude 的 `.credentials.json` 通常不带账号标识，此时连续性校验不提供保护；原本未设置的非空密钥字段（如 `OPENAI_API_KEY`）不能新增且已有密钥字段不能变更；不一致时记录 `credential_writeback_skipped`（`account_changed`/`new_secret_field`/`secret_changed`）且不写宿主。随后 daemon 在锁内比较宿主凭据与运行前快照：副本未改变时不写；宿主未变时原子写回（文件 0600 或 Keychain 更新）；宿主已被并发修改时保留宿主值并记录 `credential_writeback_skipped`（`host_changed`）；成功写回记录 `credential_refreshed`（含来源 `file` 或 `keychain`）。锁文件保存随机 ownership token，stale 回收先把锁 rename 到唯一名、复核移动后的 token 与 mtime 后删除，结束删除也只在 token 仍匹配时执行；替换了刚好在 rename 前出现的新锁会恢复到锁路径，恢复遇 EEXIST 时删除 reclaim 文件。写回失败或锁超时时，刷新后的副本保存到 `<stateDir>/<provider>-credential-pending.json`（0600，原子写，日志只记路径），运行目录仍会被删除且原 run 结果保留，cleanup 错误只记录不覆盖结果。下一次运行开始前先尝试恢复写回：宿主仍等于原快照时写回并删除待恢复文件，宿主已变化时保留宿主并删除待恢复文件，宿主缺失时保留待恢复文件；暂时性读取错误（如 `EMFILE`/`EIO`）保留待恢复文件并记录 `credential_pending_unreadable`，只有符号链接、非普通文件、硬链接、超大、非法内容才判为无效并删除。宿主上的 Claude 或 Codex 自行刷新令牌时不获取这把锁，daemon 比较快照与写回之间仍存在一个很窄的竞态窗口。Keychain 写入使用 `security -i` 从 stdin 传入命令，凭据不进入进程命令行参数；写入后回读并与压缩后的凭据文本比较，不一致时尝试恢复原值并报告失败，由写回流程保存待恢复文件；Keychain 读写均为异步子进程调用，不阻塞事件循环。
- **ACP 登录文件**：Antigravity 与自定义 ACP 的宿主登录文件通过 `homeFiles` 在运行开始时复制到沙箱 HOME（0600，普通单链接文件、不超过 1 MiB，符号链接与硬链接拒绝）；Antigravity 的 `.gemini/antigravity-cli/settings.json` 复制时只保留 `modelProvider` 键，`.gemini/antigravity-cli/antigravity-oauth-token` 原样复制。副本随一次性运行目录删除，沙箱内改动不写回宿主。
- **环境变量**：只继承 `LANG`、`LC_ALL`、`LC_CTYPE`、`TZ`，PATH 使用沙箱内固定值（Linux `/usr/local/bin:/usr/bin:/bin`，Codex 的运行时目录存在时置于前面，含 node shebang 的 ACP 运行时把 node 运行时目录追加在后；macOS `/usr/bin:/bin:/usr/sbin:/sbin`），再注入沙箱内 `HOME`/`TMPDIR`/`TMP`/`TEMP`、代理环境变量与 Provider 自身环境（Claude `CLAUDE_CONFIG_DIR`、`CLAUDE_AGENT_SDK_CLIENT_APP`；Codex `CODEX_HOME`；Antigravity 的 `AGY_CLI_DISABLE_AUTO_UPDATE=1`、`AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1`、`GODEBUG=tlsechgrease=0`、`AGY_CLI_MODEL_API_MAX_RETRIES=2` 与宿主非空 `AGY_LLM_GATEWAY_*`；自定义 ACP 的 `env` 键值）。ACP Provider 还设置 `NO_PROXY`/`no_proxy=127.0.0.1,localhost,::1`。宿主 PATH 与其余环境变量不进入沙箱。
- **不可用时的失败**：启动运行前解析并探测沙箱机制（`SKIPLEC_SANDBOX_BIN` 优先；Linux 依次查找 `PATH`、常见系统路径与 Codex 内置 `codex-resources/bwrap`；macOS 查找 `sandbox-exec`）。沙箱可执行文件缺失、不可执行或能力探测失败时，run 返回 HTTP 503 `provider_unavailable`，消息说明原因并注明 daemon 只在沙箱内运行 Provider。

沙箱是文件系统、进程与网络隔离的第一层；工具锁定与审批拒绝是第二层，两者都经过 `src/policy.ts`。

## Provider 行为

### 配置总表

| Provider | 可执行文件 | 登录文件 | 允许的网络主机 | 环境与参数 |
| --- | --- | --- | --- | --- |
| `claude` | `SKIPLEC_CLAUDE_BIN`（默认 `~/.local/bin/claude`） | `~/.claude/.credentials.json`；macOS 无文件时宿主侧读取 Keychain `Claude Code-credentials` | `api.anthropic.com`、`claude.ai`、`console.anthropic.com`、`platform.claude.com` | `CLAUDE_CONFIG_DIR` 指向沙箱 Provider 配置目录；`CLAUDE_AGENT_SDK_CLIENT_APP=skiplec-daemon/0.1.0` |
| `codex` | `SKIPLEC_CODEX_BIN`（默认 `~/.local/bin/codex`） | `~/.codex/auth.json` | `api.openai.com`、`auth.openai.com`、`chatgpt.com` | `CODEX_HOME` 指向沙箱 Provider 配置目录；启动 `codex app-server` 并追加 `CODEX_LOCKED_ARGS` |
| `antigravity` | `SKIPLEC_AGY_BIN`，否则宿主 `PATH` 中的 `agy`，否则 `~/.local/bin/agy`；运行 `agy acp` | `~/.gemini/antigravity-cli/antigravity-oauth-token` 与 `settings.json`（只保留 `modelProvider`）；登录命令 `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1 agy` | `cloudcode-pa.googleapis.com`、`daily-cloudcode-pa.googleapis.com`、`oauth2.googleapis.com`、`www.googleapis.com`、`generativelanguage.googleapis.com`、`aicode.googleapis.com`、`accounts.google.com`；设置 `AGY_LLM_GATEWAY_URL` 时追加该 URL 的主机 | `AGY_CLI_DISABLE_AUTO_UPDATE=1`、`AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1`、`GODEBUG=tlsechgrease=0`、`AGY_CLI_MODEL_API_MAX_RETRIES=2`；透传宿主非空 `AGY_LLM_GATEWAY_*`；`NO_PROXY` 设为本机回环 |
| 自定义 ACP | `providers.json` 的 `command`（绝对路径或宿主 `PATH` 查找） | `homeFiles` 列出的宿主 HOME 相对路径（如 OpenCode 的 `.local/share/opencode/auth.json`） | `providers.json` 的 `allowedHosts`（如 `opencode.ai`、`models.opencode.ai`） | `providers.json` 的 `env` 键值；`NO_PROXY` 设为本机回环 |

### 会话与工具

- 带 `tools` 的回合会收到一个名为 `skiplec` 的 MCP 服务，其工具正好是声明的列表。沙箱内的 Agent 启动桥接脚本连接宿主工具服务并转发 MCP JSON-RPC；`tools/call` 变成 `tool_call` NDJSON 事件，daemon 等待后端的 `POST /v1/runs/:id/tool-results`。调用列表之外的名字返回错误结果，Provider 也不放行其他工具或审批请求。
- Skiplec 工具由后端使用本回合的短期只读 token 执行；该 token 留在后端，daemon 与 Agent 都拿不到。daemon 只持有每 run 的工具服务 token，并转发工具参数与结果。
- 带 `session` 的回合会先在暂存登录文件前把 `session.resume`（如有）恢复到本次运行的 HOME 与 Provider 目录，待 Harness 成功退出后再把 HOME 与 Provider 目录保存到 `<stateDir>/sessions/<id>/`，并写入包含 Provider、`harness_session_id` 与保存时间的 `session.json` 清单。快照排除 `homeFiles` 目标路径、Provider 登录文件、符号链接与硬链接，原子写入，并保留最近 100 份、最多 7 天；停止、失败和取消的回合不保存。保存失败时从结果中去掉 `session` 并记录 `session_save_failed`。
- 已保存的快照不可变：恢复只是把普通文件复制进每 run 的目录，运行不会修改已保存的副本。
- Provider 无法加载 `session.resume`（快照缺失、过期、属于其他 Provider 或 Harness 恢复失败）时，运行在开始前或回合中以 `session_not_found` 失败；后端随即不带 `resume`、带完整消息历史重跑该回合一次。macOS 的工作区路径是每 run 的目录，Claude Code 无法从不同工作区路径恢复已保存会话，后端改用完整历史运行该回合。

### 共同策略

- 对声明工具之外请求的工具权限与审批拒绝集中在 `src/policy.ts` 的 `refuseServerRequest` 与 `denyToolPermission`，Claude 与 Codex 只调用它；ACP 的服务端请求由 `src/providers/acp.ts` 的 `respondToServerRequest` 处理，`session/request_permission` 指向本回合声明的 Skiplec 工具时以 `allow_once`（或 `allow_always`）放行：`toolCall.rawInput` 是对象且带字符串 `ServerName` 时只按 `ServerName === 'skiplec'` 且 `ToolName` 在声明列表中判断（不看标题），否则按标题匹配；其余权限请求选择 `reject_once`/`reject_always`（没有时回 `cancelled`），其余服务端请求返回 JSON-RPC 错误 `-32601`。日志只记录事件与截断后的字段。
- 工具请求被拒绝时：一次性回合中，Antigravity 在 `AcpProviderSpec.failOnDeniedActions` 声明拒绝即失败，只要记录到 `denied_actions` 就以 `provider_permission_denied` 失败（即使同时给出文字，消息列出被拒操作并提示换模型或重试）；会话回合中，Antigravity 与自定义 ACP 只在没有回答时以 `provider_permission_denied` 失败，有文字时成功并在 `provider_meta.denied_actions` 记录。自定义 ACP 的一次性回合遵循同一规则。空回复、拒答（`stopReason=refusal`）与输出截断以 `provider_error` 失败。
- Provider 运行输入通过沙箱只读文件传入（`prompt.txt` 与可选 `system_prompt.txt`），daemon 不传入任何 Skiplec 凭据或用户文件路径；声明的 Skiplec 工具作为 `skiplec` MCP 服务暴露并由后端执行，不由 daemon 执行。ACP Provider 同时经 `session/prompt` 传递合并后的系统提示与提示文本。图片只存在于本次运行的进程内存中，不落盘、不进入日志。
- 文本流只转发主回答增量：Claude 转发主对话的 `content_block_delta` 文本，Codex 转发 `item/agentMessage/delta`，ACP 转发 `agent_message_chunk` 的文本内容；思考内容、工具调用输入与工具结果不转发。只有请求 `stream=true` 时才订阅并转发增量。

### Claude（`claude`）

使用 `@anthropic-ai/claude-agent-sdk`，`pathToClaudeCodeExecutable` 指向 `SKIPLEC_CLAUDE_BIN`（默认 `~/.local/bin/claude`），运行在沙箱中。配置：

- `settingSources: []`、`tools: []`，`allowedTools` 为每个声明工具的 `mcp__skiplec__<name>`（无工具时为空），`disallowedTools: CLAUDE_DISALLOWED_TOOLS` 屏蔽 shell、文件读写/搜索、Web、Agent/子 Agent、Skill、MCP 资源与 `mcp__*`；声明工具时从屏蔽列表去掉 `mcp__*`，只放行声明的 Skiplec 工具；
- `canUseTool` 只放行声明的 `mcp__skiplec__<name>` 工具，其余请求一律经 `denyToolPermission` 拒绝（记录 `tool_permission_denied`）；
- `permissionMode` 来自 `mode`（`default` 或 `plan`，其他值在创建沙箱前返回 `invalid_request`），只有带 `session` 时 `persistSession` 为 true，`strictMcpConfig: true`、`maxTurns` 默认 1、`cwd` 为沙箱工作区、`env` 为沙箱环境并注入 `CLAUDE_CONFIG_DIR` 与 `CLAUDE_AGENT_SDK_CLIENT_APP=skiplec-daemon/0.1.0`；
- 声明工具时 `mcpServers` 增加 stdio 服务 `skiplec`（桥接命令与参数，`alwaysLoad: true`），并以 `mcpServersDelivery: 'argv'` 经命令行传入；
- 恢复了 `session.resume` 时传 `resume: resumedSessionId`；`harness_session_id` 为结果的 `session_id`；恢复失败（`No conversation found with session ID`）映射为 `session_not_found`；会话回合用完轮数时以 `provider_error` 失败并提示缩小问题范围；
- 有图片时把 `prompt` 构造为包含 base64 `image` 内容块与文本的 user 消息；有 `system_prompt` 时作为 `claude_code` preset 的 append；`effort` 透传为 SDK `effort`；
- 子进程以独立进程组（detached）启动并注册到 ChildRegistry；取消/超时/结束时终止进程树；
- 有 `output_schema` 时传 `outputFormat: {type: 'json_schema', schema}`，`maxTurns` 至少为 5（每次 StructuredOutput 校验失败消耗一轮，让重试耗尽后报告 `error_max_structured_output_retries`），结果中的 `structured_output` 原样返回；结果 `is_error`/非 `success`、429/401/403 显式归类为对应错误码；
- 请求 `stream=true` 时开启 `includePartialMessages`，只转发 `parent_tool_use_id` 为空的 `text_delta`；`provider_meta` 记录 init 信息、`subtype`、`num_turns` 与 `protocol_version`。

### Codex（`codex`）

启动 `codex app-server`（JSON-RPC over stdio，新行分隔），经沙箱包装。沙箱内 `CODEX_HOME` 指向每次运行的可写配置目录 `/run/skiplec/codex`（包含 `~/.codex/auth.json` 的 0600 运行副本），与沙箱工作区隔离。启动参数 `CODEX_LOCKED_ARGS` 禁用 `shell_tool`、`unified_exec`、`view_image`、`browser_use`、`computer_use`、`apps`、`plugins`、`multi_agent`、`image_generation`、`skill_search` 等工具，并锁定权限配置。权限配置由 daemon 固定，因此 Codex 不报告 Mode：

- `permissions.skiplec-outline.extends=":read-only"`、`permissions.skiplec-outline.filesystem={"/"="deny"}`、`default_permissions="skiplec-outline"`；
- 本回合声明工具时，参数设置 `mcp_servers.skiplec.command`、`mcp_servers.skiplec.args`、`mcp_servers.skiplec.required=true`、`mcp_servers.skiplec.default_tools_approval_mode="approve"` 与 `mcp_servers.skiplec.tool_timeout_sec=600`；
- `thread/start` 使用 `approvalPolicy: 'on-request'`、`approvalsReviewer: 'user'`、`permissions: 'skiplec-outline'`、无 `session` 时 `ephemeral: true` 有 `session` 时 `false`、`cwd: /workspace`、`developerInstructions` 来自 `system_prompt`；
- 恢复了 `session.resume` 时，`thread/resume` 使用 `threadId`、`excludeTurns: true` 及相同的模型、cwd、审批、权限与指令参数；恢复失败映射为 `session_not_found`，但鉴权、额度与限流失败保留各自错误码；`harness_session_id` 为 thread id；
- `turn/start` 传 `input`（提示文本与 `data:<media_type>;base64,...` 图片）、`effort`、归一化后的 `outputSchema`。

服务端请求均经 `refuseServerRequest`：

- `item/commandExecution/requestApproval`、`item/fileChange/requestApproval` → `{decision: 'decline'}` 并记录 `tool_permission_denied`；
- legacy `execCommandApproval`、`applyPatchApproval` → `{decision: {denied: {rejection: ...}}}`；
- `mcpServer/elicitation/request` → `{action: 'decline', content: null}`；
- `item/tool/requestUserInput`、`tool/requestUserInput` 及其余服务端请求 → JSON-RPC error `-32001`。

`outputSchema` 经 `normalizeCodexOutputSchema` 递归补全 `additionalProperties: false` 与 `required`（移植自 Paseo，见 THIRD_PARTY_NOTICES）；非对象根或 `additionalProperties: true` 返回 400 `invalid_request`。有 `outputSchema` 时对最终 `agentMessage` 尝试 JSON.parse 填 `structured_output`；文本不是 JSON 时保留 `text` 且不伪造 `structured_output`。`item/agentMessage/delta` 文本增量通过 `onText` 转发。`turn/completed` 的 `failed`、通知 `error` 中的 `codexErrorInfo`（含 `rateLimitExceeded`、`httpStatusCode: 429`、`unauthorized`）归类到对应错误。用量汇总本回合 `thread/tokenUsage/updated` 的 `last` 数值（跳过重复的总量），`inputTokens` 减去缓存读写得到 `input_tokens`，未报告项为 `null`。`provider_meta` 记录 `approval_policy`、`approvals_reviewer`、`permissions`、`instruction_sources`、`thread_id`、`turn_id`、`model`。

### Antigravity（`antigravity`）

Antigravity 通过 ACP 适配器启动 `agy acp`（`SKIPLEC_AGY_BIN` 优先，否则宿主 `PATH` 中的 `agy`，否则 `~/.local/bin/agy`），运行在沙箱中。登录与环境：

- 沙箱读不到系统钥匙串，所以宿主登录使用 `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1 agy` 登录并把令牌写入文件；daemon 在沙箱内固定设置 `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1`，并把 `~/.gemini/antigravity-cli/antigravity-oauth-token` 与仅保留 `modelProvider` 键的 `settings.json` 复制进沙箱 HOME。未登录时状态为 `not_signed_in`，提示运行上述命令后重试。
- `AGY_CLI_DISABLE_AUTO_UPDATE=1` 关闭沙箱内自动更新。
- `GODEBUG=tlsechgrease=0`：Go TLS 的 GREASE 会带占位用的 ECH 扩展，而沙箱出站代理拒绝 ECH，设置后模型请求可以建立连接。
- `AGY_CLI_MODEL_API_MAX_RETRIES=2`：把失败模型请求的重试预算限制在约 13 秒，默认重试预算超过 80 秒。
- 可设置宿主的 `AGY_LLM_GATEWAY_*` 环境变量（非空值）使用自己的模型网关；`AGY_LLM_GATEWAY_URL` 的主机会自动加入该 Provider 的出站代理允许列表。配置了 `AGY_LLM_GATEWAY_URL` 时 `agy` 只给模型发图片文字占位，因此 Provider 声明 `capabilities.images=false`，带图请求在运行前返回 `capability_unsupported`；未配置网关时 `images` 取 ACP `initialize` 报告的能力。
- 已验证范围：经 SoC 网关验证；Google 账号登录路径待在真实 Google 账号上验证。
- 模型列表与 Thinking 选项来自后台 ACP 探测（`describe()` 中为用户追加模型留空）；Mode 在探测成功前为内置的 `default`、`plan`、`accept-edits`、`auto`，探测成功后为真实会话提供的 Mode，请求的 `mode` 必须是会话的 Mode 之一并用 `session/set_mode` 设置。
- 模型请求失败时 `agy` 可能把 `\n⚠ <message>\n` 当作普通回答发出并正常结束。daemon 把最后一段是这种整块通知、且 `session/prompt` 结果没有用量报告的情况按失败处理：通知不进入流式文本与最终回答，文本按额度耗尽、限流、登录、网络与其他错误归类；登录失败同时把 Provider 状态标为 `not_signed_in`。
- 匹配本回合声明 Skiplec 工具的权限请求放行，其他操作一律拒绝。一次性回合中拒绝过任何操作即以 `provider_permission_denied` 失败（有文字回答也一样），消息列出被拒操作并提示换模型或重试；会话回合中只在没有回答时失败，流式请求以 `error` 事件结束且不产生 `result`。

### 自定义 ACP

`providers.json` 中 `extends: "acp"` 的 Provider 与 Antigravity 共用 `src/providers/acp.ts` 的 ACP 适配器：

- 探测通过沙箱内 `initialize` 与 `session/new` 学习可用性、图片能力、模型、Mode 与 Thinking 选项；本回合声明工具时 `session/new` 与 `session/load` 收到 `skiplec` MCP 服务；请求的 `mode` 必须在会话的 Mode 列表中，并在切换模型前用 `session/set_mode` 设置；`model` 切换经 `session/set_config_option`（`category=model`）或 `session/set_model` 执行并核对返回的当前模型，切换失败或模型不在可用列表时以 `provider_error` 失败。
- `effort` 匹配 `thought_level` 配置选项的 id 或 label 后经 `session/set_config_option` 设置，`provider_meta.effort_applied` 记录是否生效。
- 提示由一条说明可用工具的指令、`system_prompt`、`prompt` 与（有 `output_schema` 时）JSON Schema 输出要求合并；声明工具时指令说明只可使用 `skiplec` 工具（列出工具名）、自身的文件/shell/Web 访问不可用，没有工具时指令说明本会话没有工具；图片作为 ACP `image` 块随 `session/prompt` 发送。
- 恢复了 `session.resume` 时，Agent 的 `initialize` 报告 `agentCapabilities.loadSession` 则调用 `session/load`，否则返回 `session_not_found`，由后端带完整历史运行该回合并新建会话；只有 Agent 支持加载会话时才返回 `harness_session_id`，`session/load` 期间重放的 `session/update` 通知不进入回答。加载失败映射为 `session_not_found`，但鉴权、额度与限流失败保留各自错误码。
- `stopReason` 必须为 `end_turn`，`refusal`、`max_tokens`、`max_turn_requests` 或其他值以 `provider_error` 失败；无文本回答且拒绝过工具请求时以 `provider_permission_denied` 失败。
- 结构化输出为提示式：解析回答中的 JSON 或 fenced JSON，能解析时填入 `structured_output`，否则保留 `text` 且不伪造 `structured_output`。`provider_meta` 记录 `effort_applied`、`session_id`、`model`、`stop_reason` 与 `denied_actions`。
- ACP 进程在取消时收到 `session/cancel`，daemon 同时终止进程树；写入上限监控触发时立即失败并终止进程。

以 OpenCode 为例的完整 `providers.json`：

```json
{
  "providers": {
    "opencode": {
      "extends": "acp",
      "label": "OpenCode",
      "description": "Host OpenCode agent over ACP",
      "command": ["opencode", "acp"],
      "env": {},
      "allowedHosts": ["opencode.ai", "models.opencode.ai"],
      "homeFiles": [".local/share/opencode/auth.json"],
      "runtimePaths": [],
      "models": [],
      "modes": [],
      "thinkingOptions": []
    }
  }
}
```

沙箱内能看到的内容：

- Provider 可执行文件：`command[0]` 为绝对路径时使用该路径，否则在宿主 `PATH` 中找到可执行文件；真实路径位于 `node_modules` 下时只读挂载整个包目录，可执行文件从包内相对路径运行，否则只读挂载可执行文件本身（Linux 映射到 `/opt/skiplec-runtime/harness`）；脚本 shebang 使用 node 时把宿主 Node 运行时所在目录加入沙箱 PATH。
- `runtimePaths` 列出的宿主路径（只读、同路径挂载）与 `homeFiles` 列出的宿主 HOME 相对路径副本（0600，写入沙箱 HOME 同一相对路径）。
- 只读 `/input`（`prompt.txt`、`system_prompt.txt`）、空的可写工作区 `/workspace`、tmpfs `/tmp`（64 MiB）、可写 Provider 配置目录 `/run/skiplec/<id>`、代理转发器目录，以及声明工具时的工具桥脚本及其 socket。
- 宿主 HOME 的其他内容、项目目录、`~/.skiplec` 与 daemon 凭据/日志都不在沙箱内；暂存进沙箱 HOME 的登录文件副本随运行目录删除，不写回宿主。
- 网络只有出站代理到 `allowedHosts` 中的主机 443 端口；未列入的主机请求被拒绝。

## 探测与刷新

- Claude 与 Codex 的状态在每次握手、health 与启动 run 前的 `describe()` 中同步计算：检查可执行文件、登录文件（macOS 上 Claude 跳过文件检查，由宿主 Keychain 提供）与沙箱可用性；沙箱能力探测结果在进程内缓存。它们不启动子进程探测。
- Antigravity 与自定义 ACP 使用后台探测：daemon 创建 Provider 时立即启动第一次探测；每次 `describe()`（握手、health、启动 run 前）在状态仍为初始 `checking`，或缓存年龄超过刷新间隔时触发一次新的探测，可用状态每 5 分钟刷新，不可用状态每 15 秒重试；并发调用共享同一个探测。
- `checking` 是 ACP Provider 第一次探测结束前的默认状态：`available=false`、`code="checking"`、`reason` 提示稍后重试，能力为 `images=false`、`structured_output="prompted"`、`streaming=true`。握手和 health 立即返回当前缓存状态，不等待探测完成。
- 探测在独立一次性沙箱中运行，超时 20 秒；成功后状态变为可用并带上探测到的模型、Mode、Thinking 与图片能力；可执行文件缺失为 `not_installed`，沙箱不可用为 `sandbox_unavailable`，登录鉴权失败为 `not_signed_in`，其他探测失败（含超时与进程退出）为 `probe_failed`。daemon 关闭时中止活动探测并终止探测进程。

## 生命周期

- supervisor 写 `<stateDir>/daemon.pid`；worker 将 `supervisor_pid`/`worker_pid`、进程身份指纹、实际端口与监听地址写入 `daemon.state.json`（0600）。
- worker 退出（崩溃或被杀）时 supervisor 先调用 `reapRecordedChildren` 清理上次记录的 provider 进程组，再按 300ms 起、最长 5s 的指数退避重启。
- 停止 daemon 与清理记录子进程前，先按 `/proc/<pid>/stat` 启动时间与 cmdline（读不到 `/proc` 时用 `ps -p <pid> -o lstart=,command=`）核对记录的进程身份，身份吻合时才发送信号；缺少身份记录的注册项跳过信号发送。
- `stop` 结束 supervisor 和 worker：worker 先按 `daemon.state.json` 里的 `worker_pid` 与身份确认，state 缺失或失效时用本机凭据对端口握手，取响应中的 `daemon.pid` 并经 `readProcessIdentity` 核对是 daemon worker 脚本。确认进程退出且本 daemon 不再应答端口后才报告停止，做不到时打印原因并以非 0 退出；端口被无关程序占用时明确提示且不向它发信号。
- `start` 在清理 pid/state 文件前同样查找并结束孤立的旧 worker 再启动；端口被无关程序占用时给出提示并以非 0 退出。`status` 在只剩 worker 时如实报告并提示运行 `stop`。
- SIGTERM/SIGINT 时 supervisor 通知 worker 优雅停止：server 停止接受新连接，`RunManager.shutdown()` 中止所有活动 run 并让客户端收到 499 `cancelled` 响应，随后 server 关闭剩余连接；终止活动 ChildRegistry 进程组并清空注册表；中止 ACP 探测并清理探测进程；随后清理 state/pid 文件。
- 单次 run 的取消（DELETE/客户端断开）与超时（timer abort）触发 AbortController；Provider 的 finally 与 RunManager 的清理双保险终止进程组。

## 布局迁移

首次启动时，`npm run -s skiplec -- daemon start`（以及直接启动 worker）按顺序执行两次一次性布局迁移：

- 凭据布局迁移写 0600 标记 `<stateDir>/layout-migration-v2.json`：把 `<stateDir>/daemon-credential` 移到 `<stateDir>/credential/daemon-credential`（或 `SKIPLEC_DAEMON_CREDENTIAL_FILE` 指定路径），保留原凭据值并收紧为文件 0600、目录 0700；已有有效新凭据时保留新凭据并删除旧文件；删除 `<stateDir>/empty-cwd`。
- harness home 迁移写 0600 标记 `<stateDir>/layout-migration-v3.json`（`version: 3`、`provider_credentials: per-run-copy`）：清理 daemon 管理的 `<stateDir>/claude-home` 与 `<stateDir>/codex-home` 目录。
- 每份标记存在时跳过对应迁移；迁移中途中断时没有标记，下次启动会幂等完成剩余步骤。

## CLI 与配置

宿主机需要 Node ≥ 22.18，只需 Node 与 npm（无需在仓库根目录安装依赖）：

```bash
npm run -s skiplec -- daemon start [--port 17890]
npm run -s skiplec -- daemon status
npm run -s skiplec -- daemon stop
```

`scripts/skiplec/daemon.ts` 调用 agent-connector/dist/cli.js：`start` 在 `agent-connector/node_modules` 缺失或 `package-lock.json` 比 `node_modules/.package-lock.json` 新时先运行 `npm --prefix agent-connector install`，然后每次运行 `npm --prefix agent-connector run build`；`stop` 与 `status` 在 `dist/cli.js` 存在时直接使用，缺失时才安装并构建。升级后旧版本 daemon 仍在运行时，新 CLI 的 `start`/`status` 会根据握手响应报告运行中的是旧版本（含协议版本）并给出 `npm run -s skiplec -- daemon stop` 再 `start` 的步骤；新版 `stop` 能停止旧版本 daemon。

| 环境变量 | 默认值 | 作用 |
| --- | --- | --- |
| `SKIPLEC_DAEMON_STATE_DIR` | `~/.skiplec` | pid、state、children 文件、日志、凭据目录、会话快照与布局迁移标记的根目录 |
| `SKIPLEC_DAEMON_CREDENTIAL_FILE` | `<stateDir>/credential/daemon-credential` | 客户端凭据文件路径（0600，父目录 0700） |
| `SKIPLEC_DAEMON_PROVIDERS_FILE` | `<stateDir>/providers.json` | 自定义 ACP Provider 配置文件（可不存在；`command`/`env` 只留在宿主机） |
| `SKIPLEC_DAEMON_PORT` | `17890` | 默认端口，CLI `--port` 覆盖 |
| `SKIPLEC_DAEMON_LISTEN` | `127.0.0.1`（start 自动追加 Docker bridge gateway） | 逗号分隔监听地址 |
| `SKIPLEC_DAEMON_NO_DOCKER` | 未设置 | `1` 时只监听 loopback |
| `SKIPLEC_DAEMON_DOCKER_GATEWAY` | 自动探测 | 指定 bridge gateway |
| `SKIPLEC_DAEMON_MAX_CONCURRENCY` | `2` | 最大并发 run 数 |
| `SKIPLEC_DAEMON_TIMEOUT_SEC` | `600` | 默认 run 超时 |
| `SKIPLEC_DAEMON_MAX_BODY_BYTES` | `16777216` | HTTP body 上限 |
| `SKIPLEC_DAEMON_RUN_WRITE_LIMIT_BYTES` | `67108864` | 每个 run 的 HOME、工作区与临时目录写入磁盘占用上限（64 MiB） |
| `SKIPLEC_DAEMON_RUN_PROVIDER_WRITE_LIMIT_BYTES` | `268435456` | 每个 run 的 Provider 配置目录写入磁盘占用上限（256 MiB） |
| `SKIPLEC_CLAUDE_BIN` | `~/.local/bin/claude` | Claude Code 可执行文件 |
| `SKIPLEC_CODEX_BIN` | `~/.local/bin/codex` | Codex 可执行文件 |
| `SKIPLEC_AGY_BIN` | 宿主 `PATH` 中的 `agy`，否则 `~/.local/bin/agy` | Antigravity 可执行文件 |
| `SKIPLEC_SANDBOX_BIN` | 自动探测 | 指定 bubblewrap / sandbox-exec 路径 |

## 后端接入

- 后端协议客户端是 `backend/app/llm/daemon_client.py`，外部 Agent 来源解析见 `backend/app/llm/model_source.py`，网关协议适配器是 `backend/app/gateway/agent_provider.py`；说明见 [llm README](../backend/app/llm/README.zh-CN.md)，功能范围与用量规则见 [local-mode 的外部 Agent Provider 一节](../docs/local-mode.zh-CN.md)。
- 自部署版的外部 Agent 来源字符串是 `agent:<provider_id>`，经网关 `agent_daemon` 协议适配器调用 daemon 的 `POST /v1/runs`，不需要 Endpoint 或 Profile。能选外部 Provider 的功能由能力决定：文本类请求（分章大纲、单篇生成、课后丰富等 `Capability.CHAT`）都可以；Chat 与 Vibe Study 需要 `capabilities.sessions`；看图功能要求 Provider 的 `capabilities.images`；需要工具循环的分章写作与插件会话使用内置 `pi`。派发与网关按能力校验并返回带原因的 `AgentProviderError`。
- 外部 Provider 的报错与取消原样归属用户选定的来源：请求或重试不会切换到其他 Provider；恢复会话返回 `session_not_found` 的回合会不带 `resume`、带完整消息历史重跑一次，其他失败直接停止。daemon 并发已满（`concurrency_limit`）时网关在超时内等待后重试。调用写一行 `usage_events`，金额为 0，不写 `token_transactions` 行，Provider 未报告的 token 数存 NULL，页面显示为“—”。
- 分章生成使用外部 Provider 生成 `OutlineDraft` 大纲时，daemon 收到 `output_schema`（`OutlineDraft` JSON Schema）、`system_prompt`（含数据标识规则）与按 JSON 数据信封组织的课件文本，请求还须传 `chapter_model`（可选 `chapter_provider`），由内置 `pi` 按大纲写章节；`/generate-note` 与 `single` 模式同样接受外部 Agent 来源，经单篇路径生成。[课后丰富](../backend/app/document_parsing/README.zh-CN.md#note-generation-api)传 `provider` 和非空 `model`，转写对齐、章节丰富和补充节都由该来源执行。
- 后端连接环境变量：`SKIPLEC_DAEMON_URL`（默认 `http://host.docker.internal:17890`）、`SKIPLEC_DAEMON_CREDENTIAL_FILE`（默认 `/run/skiplec-daemon/daemon-credential`）、`SKIPLEC_DAEMON_RUN_TIMEOUT_SEC`（默认 `600`）。`docker-compose.local.yml` 为 backend 与 worker 设置 `extra_hosts: host.docker.internal:host-gateway` 并只读挂载 `${HOME}/.skiplec/credential` 到 `/run/skiplec-daemon`；local 栈的凭据目录由 Compose 创建，`migrate` 通过 `claim_credential_dir.sh` 交给检出目录所有者并设为 0700，因此 daemon 未配置时基础栈也能启动；`npm run -s skiplec -- daemon start` 在该目录创建 0600 凭据文件，凭据文件缺失时后端显式报告 daemon 未配置。
- daemon 未运行时后端错误消息包含连接地址与 `npm run -s skiplec -- daemon start` 启动提示；429、握手版本不符、凭据缺失/被拒绝、超时、取消、Provider 额度与登录错误都映射为明确错误，取消经 `DELETE /v1/runs/{run_id}` 传递，`run_not_found` 时重试直到取消送达或请求结束。

## 验证

```bash
cd agent-connector
npm test                 # tsc build + tsc test + node --test（包含真实 bubblewrap 网络隔离用例）
npm run typecheck
cd ..
./node_modules/.bin/vitest run scripts/skiplec-cli.test.ts
./node_modules/.bin/tsc --noEmit -p tsconfig.ci.json
python3 scripts/check_docs.py
```

单元与集成测试使用假 `claude`/`codex`/ACP 可执行文件、假 bubblewrap/sandbox-exec 与假 `security`，并包含一个使用真实 bubblewrap 的网络隔离用例（宿主 loopback 与元数据地址不可达、代理无鉴权返回 407、鉴权后非白名单域名返回 403），不访问外部网络；测试同时覆盖协议 2 握手与目录状态/能力、图片与 NDJSON 流、ACP 探测与刷新、模型切换、提示式结构化输出、Antigravity 环境与失败通知、`providers.json` 校验、代理鉴权/SNI/资源限制、凭据副本安全读取、写回连续性、待恢复写回、Keychain 回读与恢复、运行及 Provider 目录写入上限、扫描条目上限与异步扫描。
