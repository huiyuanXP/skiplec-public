# 第一方插件宿主

[English](README.md) · 简体中文

宿主把 Python MCP server 的工具、用途、文档类型、Recipe、任务和事件订阅登记到 Skiplec。先按[开发示例](../../../plugins/README.zh-CN.md)运行一个插件，再按下表扩展。内核只依赖注册表，插件通过 [SDK](../../../sdk/README.zh-CN.md#第一方插件) 调用内核。

| 文件 | 职责与入口 |
| --- | --- |
| `packages.py` | `scan` 找出带 `package.json` 的子目录，`load_package` 读取清单与语言文件，检查路径、模块和版本 |
| `host.py` | `start` 激活插件，`invoke` 调工具，`stop` 撤销登记。每个插件有独立的激活锁 |
| `runtime.py`、`schemas.py` | 经进程内 MCP 列工具、读资源、调用工具。把 JSON Schema 接入 Operation 的 Pydantic 输入与输出声明 |
| `tokens.py` | `plugin_token` 签发调用令牌，`KernelTransport` 将 SDK 请求交给 `execute_operation` |
| `lifecycle_operations.py`、`events.py` | 管理账户开关与失败记录，认领并投递已提交的事件 |
| `model_operations.py`、`agent_operations.py`、`agents.py` | 单次模型请求、回合操作与 `PluginTurnKind` |
| `tasks.py` | `start_task` 创建任务，`run_plugin_task` 认领并执行工具或 Recipe |

## 启动、下线与恢复

三个入口从 `settings.PLUGINS_DIR` 读取同一份包，默认目录是仓库根下的 `plugins/`。注册表在各自进程内。

| 入口 | 启动方式 |
| --- | --- |
| [API](../main.py) | lifespan 调用 `host.start(monitor=True)`，负责探活、重新激活和事件投递，退出时调用 `host.stop()` |
| [Celery](../core/celery_app.py) | `worker_init` 调用 `host.start(monitor=False)`，prefork 子进程继承注册表 |
| [一次性任务](../document_parsing/oneoff_runner.py) | `kind="plugin"` 时调用 `host.start(monitor=False)`，再执行插件任务 |

自部署[镜像](../../../deploy/Dockerfile.backend)包含插件和 Python SDK，[开发叠加](../../../deploy/docker-compose.local-dev.yml)把两个目录只读挂载给 API 和 worker。


1. 宿主先载入内核 Operation。包须有 `name`、SemVer `version` 和兼容当前 [Skiplec 版本](../core/version.py)的 npm 范围 `engines.skiplec`。`skiplec.manifestVersion` 为 1，`client.entry` 与 `server.module` 至少给一项。`locale/en.json` 需要 `title`。插件根目录不能是符号链接，Python 入口、语言文件和清单须位于插件内。权限取自内核 scope，ID 与内核 Operation 前缀冲突或包校验失败时标为 `failed`。
2. 只有前端的包登记元数据。服务端从 `server/<module>.py` 或 `server/<module>/__init__.py` 导入 `server: MCPServer`，通过内存传输列出工具。每次激活读取一次 `skiplec://contributions` 文本资源，省略时采用空贡献。宿主检查声明、工具引用和 schema，登记成功后置为 `ready`。失败时撤销本次登记，置为 `offline` 并记录原因。其他插件继续启动。
3. 工具返回 MCP `isError` 或调用超时，当前调用报 `plugin_error`（502），服务端仍在线。公开同步工具默认限时 120 秒。通信中断报 `unavailable`（503），宿主移除该插件的 Operation、用途、Recipe、Goal、文档类型与验收器，保留状态与已知订阅。下线后按原名调用返回 `unknown_operation`（404）。
4. API 监控线程收到唤醒或等待 30 秒后检查服务。列工具和读取资源各限时 10 秒。探活失败也会下线，后续重新激活成功即恢复登记。worker 执行任务前也会尝试激活离线服务。更改清单、模块或安装目录后重启各进程，让它们重新扫描并导入代码。

## 贡献与处理工具

用 [Contributions](../../../sdk/python/skiplec_sdk/contributions.py) 的五个列表声明贡献。每类名称唯一，每种事件最多订阅一次。工具名和 Task、Recipe 的本地名称匹配 `[a-z][a-z0-9_]*`。公开同步工具与 Task 共用 `<插件 ID>.<名称>` 命名空间。用途 ID 全局唯一，建议带上插件名，用下划线分词。

| 列表与类型 | 声明 | 宿主调用的工具参数与结果 |
| --- | --- | --- |
| `purposes: Purpose` | `id`、`usage_label` 必填，标签包含 `en`。`tools` 列出会话可用的 Operation。可设 `system_prompt`、`on_finish` 和[模型要求](../llm/README.zh-CN.md#用途与-profile) | `on_finish(turn_id, session_id, content, context, output_truncated)` 在回合成功且仍有效时调用。工具负责保存，失败使回合失败 |
| `documents: DocumentType` | `collection` 组成 `plugin.<id>.<collection>`。可用 `data_schema` 约束 `data`，用 `validator` 指定验收工具 | `validator(kind, key, title, markdown, data)` 返回 [ValidationReport](../kernel/validation.py) 对象，如 `{"passed":true}`。`data` 可为空。验收器只用传入的数据，无插件令牌 |
| `recipes: Recipe` | `name`、`description`、`purpose`、`steps`、`target`、`sources`、`budget`。同步登记同名 Goal | 每个 `RecipeStep.tool(input, results)` 收到原始任务输入和按 `produces` 索引的前序结果，返回本步结果对象 |
| `tasks: Task` | `name`、`description`、`scope`、`undo`（默认 `change`）。`tool` 和 `recipe` 二选一 | `tool` 直接接收任务输入的各字段，返回结果对象。默认沿用工具输入 schema。选 `recipe` 时填写本地 Recipe 名和必需的 `input_schema` |
| `events: EventSubscription` | `event` 与 `tool` | `tool(event_id, event, payload)` 接收整数 ID、事件名与对象，成功返回即确认。处理失败要抛错 |

表中的执行工具都要用 `@server.tool()` 注册，引用时写本地名。宿主只通过对应回调调用它们。处理工具可省略公开工具的权限和撤销元数据，若提供 scope，须在清单中声明。`Purpose.tools` 和 `RecipeStep.tools` 引用已登记的 Operation，内核能力写全名，本插件的短名自动补前缀。需要公开一个处理工具时，另写公开入口并共用业务函数。

`Recipe` 与 Goal 的名称都带插件 ID 前缀，`recipe.get` 和 `goal.get` 用全名查询。`RecipeStep` 还需 `name`、`description`、`prompt`、`inputs`、`produces`。输入来自 `sources` 或前序产出，最后一步产出须等于 `target`。`Budget` 的 `tokens`、`minutes`、`submissions` 都取正整数。完整例子见 [sample-kit](../../tests/plugin_host/plugins/sample-kit/server/skiplec_plugin_sample_kit.py)，流程约束见 [Recipe 与 Goal](../kernel/README.zh-CN.md#recipe-与-goal)。

## 账户与令牌

`plugin.list`（`plugins:read`）显示安装状态、工具与用途、当前用户的 `enabled`、每个插件的 `document_count` 和投递错误，以及 `uninstalled`：本账户仍有可见文档、但已不在登记表里的插件，带记录下的 `titles`、`document_count` 和最近 `updated_at`，按时间从新到旧。开关按用户和插件写入 `plugin_settings`，未设置时取 `defaultEnabled`。`plugin.set_enabled` 和 `plugin.retry_events` 需要 `plugins:write`，插件身份无权管理开关或重试。`plugin.set_enabled` 对 `failed` 插件返回 409 `conflict`，修好插件包并重启服务后才能切换；`plugin.retry_events` 对它仍然可用。停用隐藏 MCP 工具、模型目录中的用途、Recipe 和 Goal，拒绝调用，停止该用户的活动回合与任务。再次停用可重试清理。已保存的[文档](../kernel/README.zh-CN.md#插件文档)仍归用户所有。

宿主在每次有调用方的工具调用期间，把短期令牌放入 MCP `_meta["skiplec/token"]`。`client(ctx)` 通过进程内 transport 使用它。令牌绑定当前插件、用户和调用方的工作区，scope 取清单与调用方的交集。写入档位沿用调用方，公开只读工具强制降至 `read`，无法写入或调用 `model.invoke`。内核逐次检查[权限与归属](../kernel/README.zh-CN.md#operation)。调用结束撤销令牌，过期、停用或任务停止也会使授权失效。

## 模型与会话

`model.invoke`（`models:invoke`）与 `agent.start`（`agents:run`）仅供插件调用，`purpose` 必须属于调用插件。`messages` 为 1 到 200 条纯文本消息，`role` 为 `system`、`user` 或 `assistant`，`content` 为字符串。可指定 `model`、`provider`。网关按插件 ID 与用途记用量。

- 单次请求返回 `text`、`data`、模型、来源与 token 数。传 `output_schema` 时校验 JSON 对象，回复不合格返回 `model_reply_invalid`。`task_id` 可关联当前用户的任务。
- 每次 `agent.start` 提交一轮完整消息，末条须为 `user`。可复用 `session_id`，同一会话有活动回合时返回 409。`system` 可替换用途的系统提示，`context` 最多 16 KiB，交给 `on_finish`。`workspaces` 默认空列表，`write_tier` 默认 `read`，也可选 `propose` 或 `auto`。工作区和写入档位均受调用方授权限制。
- `agent.start` 返回 `turn_id`、`session_id` 和 `status="queued"`。API 直接派发本进程发起的回合。Celery 或一次性任务发起的回合由 API 进程认领并执行，API 离线期间保持排队。
- `write_tier` 限制模型能用的工具。`on_finish` 沿用发起回合的调用方的写入档位，所以只读回合也能保存结果。保存文档时在清单中声明 `plugin_documents:write`。回调限时 60 秒。可声明 `output_truncated: bool` 判断模型是否达到了输出上限，也可以省略该参数。
- 用返回的 `turn_id` 调用 `agent.get`（`agents:read`）。响应包含 `status`、`content`、`output_truncated`、`error`、`error_kind`、`events` 和 `next`。结果产生前，截断标记默认为 `false`。从 `after=0` 开始，把 `next` 作为下次 `after` 续读 `{seq, event}` 事件。`agent.cancel`（`agents:run`）停止回合并保留部分回答。[回合运行时](../agent_sessions/README.zh-CN.md)负责事件、租约与结算。

## 后台任务

以测试插件为例，调用 `job.start` 传 `{"operation":"sample-kit.digest","input":{"words":["recall"]}}`。调用者需有 `jobs:run` 和 Task 声明的 scope。任务保存输入、插件、权限交集和工作区。派发失败返回 503，任务记为失败。worker 从 `pending` 认领，复核用户、启用状态和声明后执行。任务工具和步骤都能从 `_meta["skiplec/job_id"]` 取任务 ID。

工具用 `await ctx.report_progress(done, total, message)` 报进度，Recipe 由 Runner 按步骤报告。凭 `job_id` 调用 `job.get`（`jobs:read`）查看 `progress`、`current_step`、`result.output` 或 `error_message`，用 `job.cancel`（`jobs:run`）取消。任务限时 1800 秒，一次性执行还受 `ONEOFF_TASK_TIMEOUT_SECONDS` 限制。停止或超时时宿主结束等待并收回令牌，已进入的 Python 代码可能仍在运行。

## 事件投递

[内核](../kernel/plugin_events.py)在业务事务内把事件写入 `plugin_events`。API 监控线程用独立事务认领已提交的行。账户清理有单独的提交顺序，见下表。处理异常由队列重试，用户操作照常完成。

| 事件 | `payload` 字段 | 时机 |
| --- | --- | --- |
| `note.trashed`、`note.restored` | `note_id` | 笔记进入废纸篓或恢复。论文使用独立的删除流程，不发送 `note.*` |
| `note.purged` | `note_id` | 清理认领后经过 24 小时沉降期，清扫确认无剩余内容，真正删行时 |
| `knowledge.merged` | `source_id`、`target_id` | 知识点合并 |
| `knowledge.deleted`、`course.deleted` | 分别为 `point_ids` 数组、`course_id` | 进入废纸篓时，之后仍可恢复 |
| `account.purged` | `user_id`、`username` | 账户清理通过检查后，先独立提交事件，再调用账户存储删除。处理时账户可能已不存在 |
| `plugin.enabled`、`plugin.disabled` | `{}` | 账户开关实际改变时，仅发给该插件 |

- 首次激活失败、订阅尚未知时，内核先为离线插件保留事件。宿主只认领 `ready` 插件的事件，投递时跳过已取消的订阅。普通业务事件在投递时检查启用状态，已停用则跳过。开关与账户清理事件独立于该检查。`plugin.disabled` 没有令牌，账户清理处理工具也应能在没有令牌时工作。
- [队列](../persistence/plugin_state.py)按插件和用户分组，每组按事件 ID 保序，较早的事件在租约或退避期内会阻塞后续事件。每次认领租约 120 秒，处理限时 60 秒。进程中断或确认失败会重复投递，处理工具须按 `event_id` 幂等执行。
- 失败后从 30 秒开始指数退避，最多间隔 1 小时。第 8 次失败后停止自动重试，放行后续事件。`plugin.list` 给出 `failed_events` 和 `last_event_error`。用户用 `plugin.retry_events` 传 `plugin_id` 可把该账户该插件的失败事件重新入队。失败记录从 `failed_at` 起保留 7 天，监控线程每小时清理过期记录。

## 验证

在仓库根目录运行 `scripts/backend-test.sh -q tests/plugin_host`。测试使用 [sample-kit 包](../../tests/plugin_host/plugins/sample-kit/package.json)，通过 `host.start(directory, monitor=False)` 隔离注册表。

| 测试文件 | 覆盖范围 |
| --- | --- |
| [`test_packages.py`](../../tests/plugin_host/test_packages.py) | 检查清单、路径与版本范围，确认损坏的包不影响发现其他插件。 |
| [`test_host.py`](../../tests/plugin_host/test_host.py) | 检查 API 与 worker 的登记、激活失败回滚、工具超时与下线恢复。 |
| [`test_access.py`](../../tests/plugin_host/test_access.py) | 检查权限交集、写入档位、文档与工作区隔离和令牌撤销。 |
| [`test_enablement.py`](../../tests/plugin_host/test_enablement.py) | 检查清单默认值、各账户的可见范围、重复设置和模块导入边界。 |
| [`test_events.py`](../../tests/plugin_host/test_events.py) | 检查提交后投递、事务回滚、顺序、失败重试与中断后重新投递。 |
| [`test_jobs.py`](../../tests/plugin_host/test_jobs.py) | 检查工具与 Recipe 执行、派发失败、取消及取消后的写入限制。 |
| [`test_agents.py`](../../tests/plugin_host/test_agents.py) | 检查网关用量、用途归属、回复校验、结果保存与停止回合。 |
