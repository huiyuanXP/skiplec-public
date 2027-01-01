# Auth

[English](README.md) · 简体中文

本地模式由 `ensure_local_user` 建立单用户账户，`CurrentUser` 提供当前身份。文件归属使用 storage owner key。

## 文件

| 文件 | 职责 |
| --- | --- |
| `database_errors.py` | 账户数据库的 503 响应：`database_resuming()` 返回 503 `Database is resuming` 并带 `Retry-After: 2` 与 `Cache-Control: no-store`；`account_database_unavailable()` 返回不带 `Retry-After` 的 503；`account_database_error(error)` 把 `DataApiUnavailableError` 映射为恢复中、其余映射为不可用。 |
| `access_tokens.py` | `create_personal_token` 签发个人令牌，`issue_run_token` 签发 绑定工作区和执行 ID 的 Run 令牌，`issue_session_token` 签发回合令牌，`verify` 还原带令牌行 ID 的 `OperationCaller` |
| `access_token_routes.py` | `/api/access-tokens` 个人令牌列表、创建与撤销 |
| `account_store.py` | `AccountStore` 端口、`SqlAlchemyAccountStore`、`DataApiAccountStore`，以及 `Account`、`AccountExportRecord` 与 `Account*Error`；含删除冷却期、会话版本与导出记录/一次性下载令牌 |
| `runtime.py` | 缓存的 `get_account_store()` / `get_clerk_verifier()` / `get_clerk_identity_deleter()`，按 `PERSISTENCE_BACKEND` 选择适配器；`warm_account_database()` 探测数据库 |
| `routes.py` | `/api/auth` 路由与 `MeResponse` 等契约；`GET /api/auth/me` 返回 `deletion_purge_after` 供全局删除条幅显示 |
| `dependencies.py` | `CurrentUser`（含 `deletion_purge_after`）、`get_current_user`、`get_current_user_id`、`get_current_username`、`require_admin`；校验 JWT 的 `sv` 与账户 `session_version`；认证通过后由 `_set_sentry_user` 设置 Sentry 用户 |
| `clerk_service.py` | 基于 SQLAlchemy `AuthUser` 的 sync/setup/显示名 helper；`repair_welcome_note` |
| `service.py` | 应用 JWT 的 `create_access_token` / `decode_access_token`（携带 `sv`）、按 storage owner key 删除账户的 `delete_user`（委托 `purge_account`） |
| `account_data_scope.py` | 用户数据范围的唯一定义：每个类别的数据库表、存储前缀、导出归档路径、脱敏字段与生命周期；导出 manifest 与文档引用此注册表 |
| `account_export.py` | 数据导出：按 `account_data_scope.py` 的查询、存储前缀与脱敏字段聚合当前用户数据库与本地/S3 文件，Data API 查询按响应大小自适应分页，脱敏 Endpoint 密钥并把导出文件中出现的长密钥原值（去除首尾空白后至少 8 个字符且值与去除后一致）替换为 `[redacted]`，旧 `task/` 布局与 `users/<username>/task/` 归档到 `notes/`，跳过任务目录下派生的 `.artifacts/` 内容目录并导出 `data/artifacts.json` 索引；流式写入数据目录中的临时 ZIP（`STREAM_CHUNK_SIZE` 分块读取，逐条写入 ZIP entry，不把整个归档或文件载入内存），写归档前按目录中的源文件总大小预检上限 `MAX_EXPORT_SOURCE_BYTES`（1.5 GiB，超出抛 `ExportTooLargeError` 并带固定可读文案），对象存储模式上传成功后删除本地临时文件（下载只走预签名 URL），本地磁盘模式用 `os.replace` 移到导出路径，任何失败路径都删除临时文件；`run_account_export` 开始时清扫超过 `IN_FLIGHT_WINDOW` 的 `.account-export-*` 孤儿临时文件；生成过程按时间每 `EXPORT_PROGRESS_HEARTBEAT_SECONDS`（60 秒）上报进度心跳，不只按每 25 个文件，长任务不会在 `IN_FLIGHT_WINDOW` 内被当作中断；`start_export` 以按用户命名的锁串行查找并创建任务（重复请求复用 `IN_FLIGHT_WINDOW` 20 分钟内进行中的任务），`run_account_export` 是任务执行体（完成前在账户生命周期锁内复查账户仍存在且未删除/未到期，归档写入与清理在锁外；失败时任务记录固定通用错误文案与 `error_code`，详情只写日志和 `capture_error`，并清理半成品与导出记录），导出记录保存 issuer 与 15 分钟一次性下载令牌哈希，下载预签名 URL 有效期由 `EXPORT_DOWNLOAD_URL_TTL_SECONDS`（60 秒）限制且不超过导出与令牌过期时间，`purge_expired_exports` 按可选时间预算清理超过 7 天保留期的归档与记录 |
| `account_deletion.py` | 账户删除：`deletion_status`、`schedule_deletion`（确认匹配后先调用 `check_deletion_allowed`，持有 legacy recovery claim 的账户抛 `AccountDeletionBlockedError` 不进入冷却；通过后设置 7 天冷却、递增 `session_version`、撤销分享）、`cancel_deletion`（保留 `session_version`、恢复本次申请撤销且未过期的分享）、`purge_account`（管理员与到期清理共用的硬删除：锁内复查并清理搜索投影，锁外删除本地/S3 对象，再在锁内复查并删除数据库行与最后清理搜索投影；`require_due` 跳过已取消账户）与 `purge_due_deletions`；账户生命周期锁只覆盖数据库变更与状态复查，PostgreSQL 与带 `DATABASE_CLUSTER_ARN` 的 Data API 用 `named_lock`，其余用进程内锁 |
| `account_routes.py` | `/api/account` 路由：删除状态/申请/取消（legacy recovery claim 返回 409）、导出启动、导出状态、一次性下载链接与下载；对象存储模式下载校验并消费令牌后 302 到 60 秒有效（`EXPORT_DOWNLOAD_URL_TTL_SECONDS`，且不超过导出与令牌过期时间）的预签名 URL（携带 `ResponseContentDisposition` 文件名），本地模式用 `FileResponse` 流式返回，令牌一次性语义留在 API 侧 |
| `account_tasks.py` | Celery 任务 `purge_expired_accounts` 与 `purge_expired_account_exports`：分别调用 `purge_due_deletions` 与 `purge_expired_exports`，由 beat 每小时调度 |
| `local_mode.py` | `ensure_local_user()`：local mode 的 `local_user` 账户；`update_local_display_name()` 供 `PUT /display-name` 在 local mode 直接写该账户（1-64 字符，空白截断后校验，非法返回 400）；`LOCAL_USER_DISPLAY_NAME` 只在账户没有显示名时写入，用户在设置页保存的显示名保持不变 |
| `welcome_note_service.py` | `WelcomeNoteService`：欢迎笔记的创建、修复与事件日志 |

## 接入

路由（前缀 `/api/auth`）：`PUT /display-name`、`POST /logout`、`POST /warmup`、`GET /options`、`GET /me`。warmup 返回 ready 或 warming。

- `GET /api/access-tokens` 返回当前用户未撤销的个人令牌与 `creatable`。自部署版 `POST` 接收名称、写入档位、可选有效天数（1–3650，省略则长期有效）与注册表中的 scope 列表（省略为 `*`）。201 响应含一次性明文，带 `Cache-Control: no-store`。`DELETE /api/access-tokens/{token_id}` 撤销本账户的个人令牌，成功返回 204，未找到或已撤销返回 404。
- `skp_…` Bearer 仅供 [MCP](../mcp_server/README.zh-CN.md) 使用，`_authenticate_user` 在本地自动登录与 JWT 验证前拒绝此类凭据（401）。`verify` 拒绝已撤销、过期、账户不存在或已到删除期限的令牌。账户导出对 `token_hash` 脱敏。
- Run 令牌绑定一个 workspace 和一次执行。签发时，`run_id` 保存任务主键并标识写入者，`execution_id` 保存该用户活动任务的 `result.execution.run_id`。每次验证都要求任务仍处于活动状态且执行 ID 一致。重试会生成新的执行 ID，需重新签发令牌。
- Session 令牌绑定一次 Agent 回合（`run_id` 存回合 ID）与 1–200 个去重后的本人 workspace（插件回合为 0–200 个），须设置正有效期。默认只读且仅授予 `sources:read`，可指定已注册的 scope 和写入档位。每次验证要求回合归属当前账户且处于活动或可恢复的失联状态。写入者为 `session:<turn_id>`。回合结束调用 `end_session_token` 删除令牌，每小时由 `purge_session_tokens` 清理过期行。
- `get_current_user` 从 Authorization header 或 `AUTH_COOKIE_NAME` cookie 取 token，header 优先，返回 `CurrentUser`（账户 ID、username、role、issuer、email、display name）；`settings.is_local_mode` 时返回 `ensure_local_user()` 的账户。
- `get_current_clerk_user` 提供 billing 作用域；`require_admin` 执行管理员检查（`ADMIN_CLERK_USER_IDS` 非空时按其判断，否则按 `role="admin"`）。
- `AccountStore.delete_by_storage_owner_key` 在一个事务中删除账户及其按账户 ID 归属的任务、文件夹、课程与课程先修、分享、聊天（含用户聊天指令）、知识点、知识点关系与作答、知识点导入回执与改动记录、学习进度、废纸篓记录（含学习分支）、Endpoint 配置、Agent Profile、外部 Agent Provider 设置、按用途默认 Profile、MCP 访问令牌、导出记录、用量记录（`usage_events`）与 token ledger（Data API 另含 `runtime_tasks`；`artifacts`/`artifact_heads` 按用户 workspace 前缀删除）；导出记录按 `clerk_user_id` 与 `issuer` 同时匹配，Data API 多 issuer 下相同 subject 的导出互不删除。删除语句来自 `account_data_scope.py` 的共享主体语句与后端账户/ledger 语句（`SQLALCHEMY_ACCOUNT_DELETION_STATEMENTS`、`DATA_API_ACCOUNT_DELETION_STATEMENTS`）。不存在时返回 False。
- `purge_account(username, issuer=...)` 是自助到期删除与管理员 `/api/tokens/admin/delete-user`（`auth.service.delete_user`）共用的硬删除入口，保持“本地/S3 存储 → 数据库行”顺序：锁内先执行删除阻断检查，调用 `begin_deletion_purge` 把账户标记为删除中（`deletion_purge_after` 设为当前时间，未调度账户递增 `session_version` 并撤销分享，已调度账户保留原 `session_version`），并清理搜索投影；释放锁后按注册表 `LOCAL_STORAGE_ROOTS` 与 `OBJECT_STORAGE_MAPPINGS` 删除用户本地目录与 S3 前缀（`users/<username>/`（含 `chat_attachments/`）、`<username>/tasks/`、`<username>/task/`），随后在锁内复查、执行注册表的删除语句删除数据库行与导出记录，最后再清一次搜索投影；导出任务第二次进锁时看到删除中会清理已上传归档并结束；部分失败通过 `DeletionPurgeOutcome` 报告。主体行删除语句、两个后端的账户/ledger 删除语句与导出查询同处 `account_data_scope.py`，两条删除路径共用这一处实现。
- `AccountStore.schedule_deletion` 设置 `deletion_requested_at`（7 天后 `deletion_purge_after`），仅在尚未调度时递增 `session_version`，并把该用户的活跃分享置为撤销（`updated_at` 记为 `deletion_requested_at`）；确认值匹配账户邮箱或 storage owner key（用户名）。`cancel_deletion` 清除两个日期，保留 `session_version`，并把本次申请撤销、`updated_at` 等于 `deletion_requested_at` 且尚未过期的分享恢复为活跃；删除前签发的 JWT 始终被 `get_current_user` 以 401 拒绝。`deletion_purge_after` 过后 `deletion_due` 为真，`get_current_user`、`clerk-sync`、`clerk-setup` 返回 401 且 `cancel_deletion` 拒绝取消（`DeletionExpiredError`，路由 410）。登录接口签发带当前 `session_version` 的 `sv` 声明；`/api/auth/me` 返回 `deletion_purge_after`，前端已登录且账户待删除时显示全局条幅、删除日期与 `Cancel deletion` 入口。`list_due_deletions` 返回已到 `deletion_purge_after` 的账户。
- 导出记录（`account_exports`）保存任务 id、所属 `issuer`、文件信息、manifest 计数、7 天过期时间与下载令牌哈希；两个适配器的 `consume_export_download_token` 都以条件更新原子校验并写入 `downloaded_at`，重复使用、过期或令牌无效返回 410/403，只有 `issuer` 与 subject 匹配的所有者可查询状态与创建下载链接。下载端点在对象存储模式下校验令牌后 302 到 60 秒有效的 S3 预签名 URL，预签名参数包含 attachment `Content-Disposition` 文件名；本地磁盘模式用 `FileResponse` 流式返回 ZIP；两种模式都先由 API 消费一次性令牌。生成任务失败可重新发起，进行中的导出任务由 `start_export` 内的按用户锁与 20 分钟内的 `find_in_flight_export` 复用；过期归档与记录由 `purge_expired_account_exports` 清理。
- 路由（前缀 `/api/account`）：`GET /deletion`、`POST /deletion`（legacy recovery claim 返回 409；删除申请成功后清除认证 cookie）、`POST /deletion/cancel`、`POST /export`（202）、`GET /exports/{export_id}`、`POST /exports/{export_id}/download-link`、`GET /exports/{export_id}/download?token=`（校验后消费一次性令牌；对象模式 302 预签名、本地模式流式 ZIP）。
- 错误：`AccountNotFoundError`、`AccountSetupRequiredError`、`AccountSetupConflictError`、`AccountIssuerMismatchError`、`AccountDeletionBlockedError`；恢复中的 503（`Database is resuming`，`Retry-After: 2`）只在业务写入前或可重复的单个事务处发出，其他账户库故障返回不带 `Retry-After` 的 503（`/api/account` 的读取经 `_store_read` 使用可重试映射，写入经 `_store_write` 使用不可重试映射），已知业务结果保持 400/401/403/404/409/410/500。导出失败对用户固定显示通用文案（超限显示 1.5 GiB 上限文案），异常详情只写日志与 `capture_error`。
- local mode 下账户没有 JWT 会话，`get_current_user` 直接使用本地账户并在冷却期结束后返回 401；到期硬删除后下一次请求由 `ensure_local_user()` 重新创建空的本地账户。本地模式没有可撤销的会话令牌，删除冷却期内通过本地自动登录仍可访问并可取消删除。`validate_username` 拒绝 `users`，避免用户命名空间与共享的 `data/users` 根目录重合。
- 新增认证字段时同步 `Account`、两个 store 适配器、`MeResponse` 与契约测试。

## 验证

在 `backend-test` 容器内运行，命令前缀见[测试地图](../../../docs/testing.zh-CN.md)：

```bash
pytest tests/auth tests/shared/test_welcome_note_service.py
```

导出与删除的回归测试为 `tests/auth/test_account_export.py` 与 `tests/auth/test_account_deletion.py`；存储契约与生命周期迁移另见 `tests/auth/test_account_store_contract.py`、`tests/persistence/test_account_lifecycle_migration.py`。
