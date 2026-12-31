# Core

[English](README.md) · 简体中文

运行配置、SQLAlchemy 连接、数据库模型、Celery 应用和错误捕获工具。

## 文件

| 文件 | 职责 |
| --- | --- |
| `config.py` | `settings` 单例：环境变量、provider、cookie、S3、Redis、CORS、执行后端与运行模式（`is_local_mode`） |
| `runtime_config.py` | 从 `RUNTIME_CONFIG_SECRET_ARN` 指向的 Secrets Manager JSON 读取并校验运行配置；`is_strong_admin_api_key` |
| `db.py` | SQLAlchemy engine（`hide_parameters=True`，异常消息保留 SQL 文本且不输出绑定参数）、`init_db` |
| `db_models.py` | SQLModel 持久化模型：`AuthUser`、`NoteFolder`、`LLMProviderConfig`、`TaskJob`、`ChatConversation`、`ChatNoteConflict`、`ChatMessage`、`TokenTransaction`、`NoteShare`、`KnowledgePointRow`、`KnowledgeAnswerRow`、`NoteSearchDocument`、`NoteSearchState`、`ArtifactRow`、`ArtifactHeadRow` |
| `celery_app.py` | Celery broker（`REDIS_URL`）、队列、任务路由、late-ack 与 Redis `visibility_timeout`（`CELERY_VISIBILITY_TIMEOUT_SECONDS`，默认 6 小时，需高于最长任务）、worker Sentry 初始化（`include_local_variables=False`）、`beat_schedule`（每小时 `purge_expired_trash`、`purge_expired_accounts` 与 `purge_expired_account_exports`，每 15 分钟 `reclaim_gateway_reservations`，worker 以 `-B` 启动） |
| `errors.py` | `capture_error` 将异常发送到 Sentry 并返回展示安全的消息；`to_message` |

## 接入

- 路由和服务使用 `from app.core.config import settings` 读取配置；来源优先级为初始化参数、环境变量、运行配置 secret、dotenv、文件 secret。
- `ENV` 以 `prod` 开头时启用 secure/lax cookie 默认值，并拒绝默认 `SECRET_KEY`。`ENV` 以 `staging` 开头或设置了 `DATABASE_CLUSTER_ARN` / `DATABASE_SECRET_ARN` 时必须提供 `RUNTIME_CONFIG_SECRET_ARN`。
- `PERSISTENCE_BACKEND` 取 `sqlalchemy` 或 `data_api`；Alembic 使用 `app.core.db_models` 元数据。
- Celery 队列和路由取自 `app.document_parsing.task_config`；任务实现位于各域的 `celery_tasks.py` / `tasks.py`（例如 `document_parsing/celery_tasks.py`、`notes/trash_tasks.py`、`auth/account_tasks.py`、`gateway/tasks.py`）。
- except 块使用 `capture_error(exc, context=...)`；日志脱敏由 `app.shared` 层完成。

## 验证

在 `backend-test` 容器内运行，命令前缀见[测试地图](../../../docs/testing.zh-CN.md)：

```bash
pytest tests/test_config_auth_cookie.py tests/test_runtime_config.py tests/persistence/test_data_api.py tests/test_celery_app.py
```
