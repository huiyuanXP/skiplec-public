# 服务端 Agent 回合

[English](README.md) · 简体中文

一个回合对应一次回答。提交后由服务端继续运行，订阅者断开时保留执行和事件。各业务自行登记回合类型并保存回答。

- [Chat](../chat/README.zh-CN.md) 的 `ChatTurnKind`（`chat`）在结算事务内保存助手消息，停止时保留已记录的正文和步骤。
- [Vibe Study](../vibe_study/README.zh-CN.md) 的 `VibeStudyTurnKind`（`vibe_study`）在 `finish` 校验并保存讲解、深学、追问与复述批改。保存失败可复用回合结果，停止时丢弃草稿。
- [插件回合](../plugin_host/README.zh-CN.md#模型与会话)使用 `PluginTurnKind`（`plugin`）。用途指定了 `on_finish` 时，`finish` 调用该工具保存结果。

| 文件 | 职责与入口 |
| --- | --- |
| `store.py` | PostgreSQL 状态机、租约、按序号回放、保留期。SQLAlchemy 和 Data API 共用事务接口。 |
| `kinds.py` | 用 `register_kind` 登记 `TurnKind`。业务通过 `prepare`、`failure`、`finish`、`save` 接入。自部署版的 `failure` 可用 `provider_rejection` 把上游拒绝、余额不足、Agent Provider 错误、网关错误、调度选择错误和 Endpoint 未找到错误映射为回合错误；上游故障保持 `client_error=false`，`UpstreamError.detail` 只留在网关日志。线上版继续使用通用失败文案。 |
| `runtime.py` | `dispatch_turn` 派发，`run_turn` 认领并执行，`stop_turn` 停止，`settle_expired` 处理失联。进程生命周期管理实例锁和关闭信号。 |
| `node_process.py` | 预热一个空闲进程，空闲 10 分钟回收。每次 Node 会话独占一个子进程，工具声明与凭据随一行 stdin JSON 传递，协议见 [Node 会话 CLI](../../../agents/README.zh-CN.md#会话-cli)。 |
| `external.py` | `ExternalAgent`：按 `TurnPlan.endpoint_id` 在外部 Agent Provider 上执行回合，经网关发出与 `pi` 相同的 `text`、`step`、`meta` 和 `reset` 事件。声明的工具由后端用绑定本回合的令牌经 MCP `tools/call` 执行，令牌的 scope 和写入档位取自 `TurnPlan`，令牌留在后端；`TurnPlan.mode`、`session_id` 和 `resume` 携带 Profile Mode 与保存的会话，停止时取消 daemon 的 run。 |
| `routes.py` | 当前用户的 SSE、停止和预热接口。 |

## 状态与失败边界

1. API 发起端先检查 `runtime.draining()`，关闭期间返回 503。调用 `store.start(..., owner=runtime.owner_id())`，与业务写入一起提交。提交后，回合处于 `queued` 就调用 `dispatch_turn(turn)`。同一 id 重发取回已有记录，仍在 `queued` 时再次派发，原子认领保证只执行一次，同一会话有活动回合时抛出 `SessionBusyError`。
2. `queued` 按派发顺序等待名额。认领后进入 `running`，业务返回 `TurnPlan`。运行时按 `TurnPlan.endpoint_id` 选择执行者：外部 Agent 来源使用 `ExternalAgent`，其他来源使用 Node 会话进程。网关每次授权续约，按实际调用累计用量。`plan_tools` 按 `TurnPlan.tools` 从内核注册表读取各 Operation 的描述和输入 schema，遇到未登记的名称时回合结算为 `failed`。工具经 MCP `tools/call` 使用绑定该回合和工作区的令牌执行：Node 把令牌交给子进程，`ExternalAgent` 自己调用 MCP 并把令牌留在后端。`TurnPlan.scopes` 为 `None` 时默认使用 `sources:read`，`write_tier` 默认为 `read`。
3. 先写 meta，首段正文立即写，后续约 80 ms 合批，步骤触发写入。数据库短暂中断时独立线程继续读执行者，执行者保存内容并退避重试，最后一批及结算各重试至多 10 分钟。网关授权最多等待 45 秒。内存缓冲随进程退出释放。
4. 终态为 `completed`、`stopped` 或 `failed`。结果与 `TurnKind.save` 同事务提交。用户停止时按已落库事件结算，随即中止本进程的模型流和回合执行。整个回合限时 30 分钟。SIGTERM / SIGINT 触发约 5 秒的关闭窗口，执行者写出已有内容并结算失败。
5. 进程每 5 秒给排队和执行中的回合续约。超过 20 秒未续约时，订阅者再等至少 3 秒复查，小时清理任务也检查过期回合。失联失败带 `lost=true`，原执行者可以续约或提交完整回答，用户停止或发起新回合后以用户操作为准。启动时通过临时目录的进程文件锁识别已退出实例，直接结算其遗留回合。
6. 终态事件保留 1 小时，回合记录保留 7 天。永久删除所属会话或账户时级联清理。

## 续跑与结果恢复

`prepare` 只执行一次。`TurnPlan.context` 存放传给 `finish` 的业务私有数据，只在进程内传递。`finish` 返回 `TurnOutcome` 时结算，返回 `TurnPlan` 时由执行者写入 `{"type":"reset"}`，写入成功后用该计划启动下一次执行会话（Node 或外部 Agent）并再次调用 `finish`。业务决定续跑次数。各次会话共用回合租约、截止时间和累计用量，分别释放自己的执行资源、网关绑定和会话令牌。

`replay` 拼接正文增量，按 id 更新步骤，遇到 note 步骤或 `reset` 事件时清空正文，保留步骤和元数据。续跑的步骤 id 带上对应 `reset` 的事件序号，确保各次会话的步骤可分别更新。

回答已生成而业务保存失败时，业务可在 `finish` 返回的 `completed` 结果中填写 `save_error`。回合将原因和回答一起保存在 `agent_turns.result`，供业务直接重试保存。`store.open_turns(user, kind)` 取该用户和类型下每个会话按 `(created_at, id)` 排序的最后一个回合，保留排队中、执行中、失败和已完成但带有非空 `save_error` 的回合，按创建时间升序返回。`store.discard(turn_id, user)` 删除该用户已结束且 `lost=false` 的回合时返回真，同一会话更早的回合和关联事件随之删除。

## 插件回合

API 在 `runtime.lifespan()` 服务期间将 `runtime.serving()` 置为真，直接派发本进程发起的插件回合。Celery 和一次性任务以相同参数调用 `agent.start`，宿主以 `owner=NULL` 保存回合并立即返回 `queued`。API 离线时，这些回合保持排队，等待认领后才开始计算租约。

已登记插件的 API 进程约每秒按 `created_at, id` 顺序查询一批待认领的插件回合。`dispatch_turn` 通过条件更新将每个回合交给一个进程并启动租约。关闭时，待认领的回合留给下一个 API 进程。

[PluginTurnKind](../plugin_host/agents.py) 登记为 `plugin`。`prepare` 复核启用状态和用途，按 `PurposeDefinition.tools` 构造工具列表。只有一个工作区时，带 `workspace` 字段的工具会绑定该值。回合令牌沿用请求中保存的 scope 和写入档位，验证时从回合恢复插件 ID 并复核开关。插件可以用空工作区集合处理自己的数据。

生成成功且回合仍有效时才调用保存工具。工具失败时，回合标为 `failed`。该工具的写入与回合结算分别提交，`save` 留空。调用参数及停止行为见[插件宿主](../plugin_host/README.zh-CN.md#模型与会话)。

## HTTP 接口

- `GET /api/agent/turns/{id}/events?after=0` 用 SSE 依次推送活动状态、序号大于 after 的 `{seq,event}` 和终态 `{type:"settled",turn_id,status,lost,result}`。空闲 15 秒发送 ping。重连携带最后收到的序号。
- `POST /api/agent/turns/{id}/stop` 返回 `{turn_id,status}`，重复调用取当前状态。查询和停止其他用户的回合均返回 404。
- `POST /api/agent/turns/warm` 触发预热，返回 204。数据库恢复期间首次请求返回带 Retry-After 的 503，已连接的 SSE 等待恢复。

## 设置与部署

| 设置 | 默认值 | 用途 |
| --- | --- | --- |
| `AGENT_TURN_BACKEND` | `inprocess` | API 后台线程派发。未知值报错。 |
| `AGENT_MAX_PROCESSES` | `6` | 每个 API 进程的执行并发数，另有一个预热位。 |
| `AGENT_RUNNER_NAME` | `api` | 同一临时目录内的 worker 共用稳定名称。各主机或独立容器使用各自的名称。 |
| `AGENT_MCP_URL` | `http://127.0.0.1:8000/api/mcp` | 子进程可访问的 MCP 地址。 |


## 验证

仓库根目录运行 `scripts/backend-test.sh -q tests/agent_sessions tests/gateway/test_agent_server.py` 和 `python3 scripts/check_docs.py`。测试覆盖 PostgreSQL、真实 Node CLI、回环网关、停止、恢复和 SSE 续读。
