# 服务端 Agent 回合

[English](README.md) · 简体中文

一个回合对应一次回答。浏览器提交后由服务端继续运行，订阅者断开时保留执行和事件。业务负责准备输入、加工结果和在结算事务内保存回答。

| 文件 | 职责与入口 |
| --- | --- |
| `store.py` | PostgreSQL 状态机、租约、按序号回放、保留期。SQLAlchemy 和 Data API 共用事务接口。 |
| `kinds.py` | 用 `register_kind` 登记 `TurnKind`。业务通过 `prepare`、`failure`、`finish`、`save` 接入。`replay` 拼接增量、按 id 覆盖步骤，遇到 note 将草稿移出正文。 |
| `runtime.py` | `dispatch_turn` 派发，`run_turn` 认领并执行，`stop_turn` 停止，`settle_expired` 处理失联。进程生命周期管理实例锁和关闭信号。 |
| `node_process.py` | 预热一个空闲进程，空闲 10 分钟回收。每回合独占一个子进程，工具声明与凭据随一行 stdin JSON 传递，协议见 [Node 会话 CLI](../../../agents/README.zh-CN.md#会话-cli)。 |
| `routes.py` | 当前用户的 SSE、停止和预热接口。 |

## 状态与失败边界

1. 发起端先检查 `runtime.draining()`，关闭期间返回 503。调用 `store.start(..., owner=runtime.owner_id())`，与业务写入一起提交。提交后，回合处于 `queued` 就调用 `dispatch_turn(turn)`。同一 id 重发取回已有记录，仍在 `queued` 时再次派发，原子认领保证只执行一次，同一会话有活动回合时抛出 `SessionBusyError`。
2. `queued` 按派发顺序等待名额。认领后进入 `running`，业务返回 `TurnPlan`。网关每次授权续约，按实际调用累计用量。`session_input` 按 `TurnPlan.tools` 从内核注册表读取各 Operation 的描述和输入 schema，遇到未登记的名称时回合结算为 `failed`。Node 执行工具时通过 MCP `tools/call` 提交参数，使用绑定该回合和工作区的只读令牌。
3. 先写 meta，首段正文立即写，后续约 80 ms 合批，步骤触发写入。数据库短暂中断时独立线程继续读 Node，执行者保存内容并退避重试，最后一批及结算各重试至多 10 分钟。网关授权最多等待 45 秒。内存缓冲随进程退出释放。
4. 终态为 `completed`、`stopped` 或 `failed`。结果与 `TurnKind.save` 同事务提交。用户停止保留已落库的步骤与正文，随即中止本进程的模型流和子进程。单次执行限时 30 分钟。SIGTERM / SIGINT 触发约 5 秒的关闭窗口，执行者写出已有内容并结算失败。
5. 进程每 5 秒给排队和执行中的回合续约。超过 20 秒未续约时，订阅者再等至少 3 秒复查，小时清理任务也检查过期回合。失联失败带 `lost=true`，原执行者可以续约或提交完整回答，用户停止或发起新回合后以用户操作为准。启动时通过临时目录的进程文件锁识别已退出实例，直接结算其遗留回合。
6. 终态事件保留 1 小时，回合记录保留 7 天。永久删除所属会话或账户时级联清理。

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
