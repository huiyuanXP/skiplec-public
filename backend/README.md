# Backend

English · [简体中文](README.zh-CN.md)

FastAPI application, Alembic/PostgreSQL migrations, standalone ops scripts and pytest tests.

## Files

| Path | Responsibility |
| --- | --- |
| `app/` | Routing, domain services, LLM, file storage, persistence and runtime boundaries |
| `alembic/` | SQLAlchemy database migrations |
| `scripts/` | Container startup, environment checks, type baseline and manual tools |
| `tests/` | pytest behavior, contract and integration tests |
| `run.py` | Local uvicorn startup |
| `pytest.ini`, `ruff.toml`, `mypy-baseline.json`, `requirements*.txt` | Tests, lint, reviewed mypy baseline and dependencies |

### app/

`main.py` creates the app, configures CORS and Sentry, registers routes, serves `GET /health` and `GET /api/health`, and handles HTTP exception responses. Domain modules and their route prefixes:

| Module | Prefix / responsibility |
| --- | --- |
| [`auth`](app/auth/README.md) | `/api/auth`, `/api/access-tokens` |
| [`kernel`](app/kernel/README.md) | Operation registry, checkpoints, `/api/proposals` |
| [`mcp_server`](app/mcp_server/README.md) | `POST /api/mcp` (tools and artifact resources) |
| [`billing`](app/billing/README.md) | `/api/tokens` |
| [`chat`](app/chat/README.md) | `/api/chat`, `/api/conversations` |
| [`document_parsing`](app/document_parsing/README.md) | `/api/file_parser` (upload, parsing, task and note generation) |
| [`notes`](app/notes/README.md) | `/api/html_notes` |
| [`paper_reader`](app/paper_reader/README.md) | `/api/paper_reader` |
| [`llm`](app/llm/README.md) | `/api/config` |
| [`learning`](app/learning/README.md) | `/api/knowledge` |
| [`knowledge_map`](app/knowledge_map/README.md) | `/api/knowledge-map` |
| [`transcription`](app/transcription/README.md) | `/api/stt` |
| [`core`](app/core/README.md) | Configuration, database, database models, Celery and error capture |
| [`persistence`](app/persistence/README.md) | Data API adapter, domain storage and SQL migrations |
| [`shared`](app/shared/README.md) | Paths, S3, logging and retention policy |
| [`note_generation`](app/note_generation/README.md), [`media_processing`](app/media_processing/README.md) | Note generation and media processing |

`static/welcome_notes/` holds welcome note templates.

### alembic/

| File | Responsibility |
| --- | --- |
| `env.py` | Reads `settings.DATABASE_URL` (escapes `%` before setting it in the Alembic config and supports URL-encoded passwords), loads the `app.core.db_models` metadata and runs offline/online migrations |
| `versions/` | revision chain |
| `script.py.mako` | Template for new revisions |

`b4e7c2d9f1a6` adds `token_transactions.metadata` and the partial index for reservation rows to databases that lack them; databases that already have both stay unchanged. Migration files merged into the baseline branch keep their content, so schema changes go into a new migration, and the repository-root `scripts/check_migrations.py` checks this in the contracts stage.

### scripts/

| File | Responsibility |
| --- | --- |
| `entrypoint.sh` | Container entrypoint: environment checks, PostgreSQL readiness retries and Alembic migrations, then `exec` the given startup command; migrations are skipped when the startup program is `celery` |
| `check_env.sh` | Prints the configuration status of runtime variables |
| `check_mypy_baseline.py` | Compares reviewed mypy fingerprints with `mypy-baseline.json` |

### tests/

Directories by domain: `agent_sessions/`, `auth/`, `billing/`, `chat/`, `cheatsheet/`, `document_parsing/`, `gateway/`, `kernel/`, `knowledge_map/`, `learning/`, `llm/`, `mcp_server/`, `media_processing/`, `note_generation/`, `notes/`, `paper_reader/`, `persistence/`, `sdk/`, `shared/`, `transcription/`, `vibe_study/`, `api/`, `integration/`, `scripts/`. The root holds `test_main.py`, `test_runtime_config.py`, `test_config_auth_cookie.py`, `test_credentials.py` (credential constants and token/header helpers) and `test_no_raw_local_file_access.py`. `conftest.py` provides an authenticated client, test users, a temporary directory, and S3 / Celery / task manager / LLM mocks. See [tests/fixtures/README.md](tests/fixtures/README.md) for `fixtures/`.

## Integration

- For local runs and images, see [deploy](../deploy/README.md). The entrypoint of `deploy/Dockerfile.backend` is `/app/backend/scripts/entrypoint.sh` inside the container, which then starts the Gunicorn/Uvicorn worker.
- In backend CI, `pip check` and `backend_worker_smoke` check dependency metadata and that the Celery app connects over the Redis transport, respectively.
- Adding a domain route: define an `APIRouter` in the domain module and call `include_router` centrally in `main.py`. Routes use `app.auth.dependencies` for identity and admin checks, `app.core.config.settings` for configuration and `app.shared.logger.get_logger` for structured logging. Write a handler as `async def` only when it contains `await`; otherwise write `def` so blocking storage and database access runs in the thread pool (`tests/test_route_handlers.py` checks this).
- Schema migrations for the SQLAlchemy deployment (run in the `backend/` directory):

  ```bash
  python -m alembic upgrade head
  python -m alembic revision --autogenerate -m "describe_change"
  ```

  After generating a revision, check the SQL, then run `upgrade head` and the backend tests.

## Verification

```bash
./scripts/ci.sh backend                 # pytest + ruff + mypy baseline
```


pytest runs in an isolated `backend-test` container. For command prefixes and single-file targets, see the [test map](../docs/testing.md). Behavior tests assert results through the API or a module's public entry points and cover tenant scope, the token ledger, upload paths, error responses and task states.
