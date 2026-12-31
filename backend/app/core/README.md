# Core

English · [简体中文](README.zh-CN.md)

Runtime configuration, SQLAlchemy connections, database models, the Celery app and error-capture utilities.

## Files

| File | Responsibilities |
| --- | --- |
| `config.py` | The `settings` singleton: environment variables, provider, cookie, S3, Redis, CORS, execution backend and run mode (`is_local_mode`) |
| `runtime_config.py` | Reads and validates runtime configuration from the Secrets Manager JSON that `RUNTIME_CONFIG_SECRET_ARN` points to; `is_strong_admin_api_key` |
| `db.py` | SQLAlchemy engine (`hide_parameters=True`; exception messages keep the SQL text and omit bound parameters), `init_db` |
| `db_models.py` | SQLModel persistence models: `AuthUser`, `NoteFolder`, `LLMProviderConfig`, `TaskJob`, `ChatConversation`, `ChatNoteConflict`, `ChatMessage`, `TokenTransaction`, `NoteShare`, `KnowledgePointRow`, `KnowledgeAnswerRow`, `NoteSearchDocument`, `NoteSearchState`, `ArtifactRow`, `ArtifactHeadRow` |
| `celery_app.py` | Celery broker (`REDIS_URL`), queues, task routes, late-ack and Redis `visibility_timeout` (`CELERY_VISIBILITY_TIMEOUT_SECONDS`, 6 hours by default, which must exceed the longest task), worker Sentry initialization (`include_local_variables=False`), `beat_schedule` (hourly `purge_expired_trash`, `purge_expired_accounts` and `purge_expired_account_exports`; every 15 minutes `reclaim_gateway_reservations`; the worker starts with `-B`) |
| `errors.py` | `capture_error` sends the exception to Sentry and returns a display-safe message; `to_message` |

## Integration

- Routes and services read configuration with `from app.core.config import settings`; source precedence is init parameters, environment variables, runtime config secret, dotenv, file secret.
- When `ENV` starts with `prod`, the cookie defaults become secure with SameSite=lax and the default `SECRET_KEY` is rejected. When `ENV` starts with `staging`, or either `DATABASE_CLUSTER_ARN` or `DATABASE_SECRET_ARN` is set, `RUNTIME_CONFIG_SECRET_ARN` is required.
- `PERSISTENCE_BACKEND` takes `sqlalchemy` or `data_api`; Alembic uses the `app.core.db_models` metadata.
- Celery queues and routes come from `app.document_parsing.task_config`; task implementations live in each domain's `celery_tasks.py` / `tasks.py` (for example `document_parsing/celery_tasks.py`, `notes/trash_tasks.py`, `auth/account_tasks.py`, `gateway/tasks.py`).
- Except blocks use `capture_error(exc, context=...)`; the `app.shared` layer handles log redaction.

## Verification

Run inside the `backend-test` container; see the [test map](../../../docs/testing.md) for the command prefix:

```bash
pytest tests/test_config_auth_cookie.py tests/test_runtime_config.py tests/persistence/test_data_api.py tests/test_celery_app.py
```
