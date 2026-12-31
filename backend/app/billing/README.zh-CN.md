# Billing

[English](README.md) · 简体中文

[网关](../gateway/README.zh-CN.md)为本地调用记录用量，金额为 0。本模块写入 `usage_events`，按当前账户汇总调用次数和 token。支付与账本代码供共用的服务接口使用。

## 文件

| 文件 | 职责 |
| --- | --- |
| `token_routes.py` | `/api/tokens` 路由，读取本人流水与用量汇总 |
| `token_service.py` | `TokenService`：记账/预留/释放/入账/余额/流水/用量分组门面；Data API 运行时走 `app.persistence.token_ledger` |
| `usage_record.py` | 两种持久化后端共用的 `UsageRecord`、`Reservation` 与 `LedgerAccountMissing` |

## 接入

路由：

- `/api/tokens`：`GET /balance`、`GET /transactions`、`GET /usage-summary`（依赖 `get_current_user_id`）。
- `GET /usage-summary?days=30`（1–365）：读 `usage_events`，返回 `total_cost`（积分）、`total_tokens`、`total_count` 与六组 `{key, cost, tokens, count}`（`by_day` 按 UTC 日期补零到 `days` 天、升序；`by_model`、`by_purpose`、`by_plugin`、`by_provider`、`by_capability` 按积分、token 降序；核心功能的插件键为 `""`，外部客户端与回填记录的 Provider 键为 `""`）。`usage_events` 的 token 列可空：分组中只要一条记录报告过 token 就汇总已报告值，全部未报告时该组 `tokens` 与总计为 `null`，页面显示 `—`，token 数为 0、金额为 0 的调用仍计入；外部 Agent 调用 `provider` 为 Agent id、`endpoint` 为 `agent:<provider_id>`。

调用约定：

- `TokenService.record_usage(record, ledger_key, action_type)` 按 `call_id` 幂等写入 `usage_events`。本地积分为 0，只写用量事件。外部 Agent 未报告的 token 存 NULL。
- `token_ledger.record_usage`、`reserve_usage`、`release_reservation`、`credit_tokens`、`list_transactions`、`list_expired_reservations`、`aggregate_usage` 是同一组语义的 Data API 实现；入账与网关调用通过唯一 ledger key 保持幂等。`token_transactions` 的 metadata 在 SQLAlchemy 模型、Alembic `e0a1b2c3d4e5` 与 Data API `0040_gateway_billing_caps.sql` 同步，`gateway_compat_reserve` 行有按 `created_at` 的部分索引。
- 读取本人流水走 `TokenService.list_transactions`（分页 + 过滤，返回 `LedgerPage`）与 `TokenService.get_usage_summary`（返回 `UsageSummary`）；两者把 SQLAlchemy 行与 `TokenTransactionRecord` 映射成同一组 `LedgerEntry` / `UsageBucket`，数据面读取失败抛 `TokenHistoryError`，路由转成 503。租户范围只由路由传入的身份（`get_current_user_id`）决定，SQLAlchemy 查询按 `clerk_user_id` 过滤，Data API 查询按 `users.clerk_issuer` + `clerk_subject` 关联。
- Data API 的统计 SQL 显式使用 `AT TIME ZONE 'UTC'`（会话时区不影响日期桶与窗口起点），过滤参数用 `CAST(:name AS text)` 避免 UUID 形状的值被编码成 UUID 类型；`tests/persistence/test_token_ledger_postgres.py` 在测试 Postgres 上用与 Data API 同结构的临时表实跑这些 SQL（临时表里同时有两个账号，用于验证租户过滤），并与 `TokenService` 的 SQLAlchemy 路径逐项比对。
- 个性化速查表的一次模型调用经网关记账，用途 `cheatsheet_generation`，插件 `cheatsheet`，带任务 ID（见 [cheatsheet](../cheatsheet/README.zh-CN.md)）。
- 知识点详细解释的生成与重新生成经网关按 `knowledge_explanation` 记账，指定笔记时带上该笔记的任务 ID。展开已保存的解释、换回上一版和重发命中已有结果时复用已存内容（见 [learning](../learning/README.zh-CN.md#接入)）。
- 知识点关系抽取的每次模型调用经网关记账，用途 `relation_extraction`，带任务 ID（见 [knowledge_map](../knowledge_map/README.zh-CN.md)）。
- 从笔记建议知识点的抽取与条目核对经网关记账，用途 `knowledge_suggestion`，带任务 ID（见 [learning](../learning/README.zh-CN.md#建议知识点)）。
- 新增模型或算力调用经网关接入即被记账；余额响应按当前用户身份过滤。

## 验证

在 `backend-test` 容器内运行，命令前缀见[测试地图](../../../docs/testing.zh-CN.md)：

```bash
pytest tests/billing tests/gateway/test_metering.py tests/persistence/test_token_ledger.py tests/persistence/test_token_ledger_postgres.py tests/persistence/test_usage_events_migration.py
```

`tests/billing/test_token_history_api.py` 覆盖本人可见与他人不可见、分页边界、过滤（含空模型）、空账本、422 参数、描述只在充值行返回、六种用量分组、未知 token 汇总为 NULL 与页面 `—` 语义、Data API 运行时经同一路由读取与账本不可用时的 503。`tests/billing/test_token_service.py` 覆盖入账、余额、积分 0 只写事件与账户缺失；`tests/gateway/test_metering.py` 与 `test_gateway_billing.py` 覆盖幂等、失败记账、预留结算与回收；`tests/gateway/test_agent_usage.py` 覆盖外部 Agent 的未知 token、金额 0 与无 ledger，`tests/persistence/test_unknown_usage_tokens_migration.py` 与 `test_agent_sources_migration.py` 覆盖新迁移；`tests/persistence/test_token_ledger_postgres.py` 与 `test_usage_events_migration.py` 需要 Postgres，实跑 Data API SQL 与回填，在 SQLite 下自动跳过。
