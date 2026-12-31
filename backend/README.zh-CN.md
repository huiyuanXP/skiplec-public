# Backend

[English](README.md) · 简体中文

FastAPI 应用、Alembic/PostgreSQL 迁移、独立运维脚本与 pytest 测试。

## 文件

| 路径 | 职责 |
| --- | --- |
| `app/` | 路由、领域服务、LLM、文件存储、持久化与运行时边界 |
| `alembic/` | SQLAlchemy 数据库版本迁移 |
| `scripts/` | 容器启动、环境检查、类型基线与手工工具 |
| `tests/` | pytest 行为、契约与集成测试 |
| `run.py` | 本地 uvicorn 启动 |
| `pytest.ini`、`ruff.toml`、`mypy-baseline.json`、`requirements*.txt` | 测试、lint、reviewed mypy 基线与依赖 |

### app/

`main.py` 创建应用、配置 CORS 与 Sentry、注册路由、提供 `GET /health` 与 `GET /api/health`、处理 HTTP 异常响应。领域模块及其路由前缀：

| 模块 | 前缀 / 职责 |
| --- | --- |
| [`auth`](app/auth/README.zh-CN.md) | `/api/auth`、`/api/access-tokens` |
| [`kernel`](app/kernel/README.zh-CN.md) | Operation 注册表、检查点、`/api/proposals` |
| [`mcp_server`](app/mcp_server/README.zh-CN.md) | `POST /api/mcp`（工具与产物资源） |
| [`billing`](app/billing/README.zh-CN.md) | `/api/tokens` |
| [`chat`](app/chat/README.zh-CN.md) | `/api/chat`、`/api/conversations` |
| [`document_parsing`](app/document_parsing/README.zh-CN.md) | `/api/file_parser`（上传、解析、task、note 生成） |
| [`notes`](app/notes/README.zh-CN.md) | `/api/html_notes` |
| [`paper_reader`](app/paper_reader/README.zh-CN.md) | `/api/paper_reader` |
| [`llm`](app/llm/README.zh-CN.md) | `/api/config` |
| [`learning`](app/learning/README.zh-CN.md) | `/api/knowledge` |
| [`knowledge_map`](app/knowledge_map/README.zh-CN.md) | `/api/knowledge-map` |
| [`transcription`](app/transcription/README.zh-CN.md) | `/api/stt` |
| [`core`](app/core/README.zh-CN.md) | 配置、数据库、模型、Celery、错误捕获 |
| [`persistence`](app/persistence/README.zh-CN.md) | Data API 适配器、领域存储、SQL 迁移 |
| [`shared`](app/shared/README.zh-CN.md) | 路径、S3、日志、保留策略 |
| [`note_generation`](app/note_generation/README.zh-CN.md)、[`media_processing`](app/media_processing/README.zh-CN.md) | note 生成、媒体处理 |

`static/welcome_notes/` 保存欢迎笔记模板。

### alembic/

| 文件 | 职责 |
| --- | --- |
| `env.py` | 读取 `settings.DATABASE_URL`（写入前转义 `%`，支持 URL 编码密码），加载 `app.core.db_models` 元数据，执行 offline/online 迁移 |
| `versions/` | revision 链 |
| `script.py.mako` | 新 revision 模板 |

`b4e7c2d9f1a6` 为缺少 `token_transactions.metadata` 与预留行部分索引的数据库补齐这两样，已齐全的数据库结构保持不变。已合入基准分支的迁移文件内容固定，改结构新建迁移，由仓库根的 `scripts/check_migrations.py` 在 contracts 阶段校验。

### scripts/

| 文件 | 职责 |
| --- | --- |
| `entrypoint.sh` | 容器入口：环境检查、PostgreSQL 就绪重试、Alembic 迁移，再 `exec` 传入的启动命令；启动程序是 `celery` 时跳过迁移 |
| `check_env.sh` | 输出运行时变量配置状态 |
| `check_mypy_baseline.py` | 比较 reviewed mypy fingerprint 与 `mypy-baseline.json` |

### tests/

按领域分目录：`agent_sessions/`、`auth/`、`billing/`、`chat/`、`cheatsheet/`、`document_parsing/`、`gateway/`、`kernel/`、`knowledge_map/`、`learning/`、`llm/`、`mcp_server/`、`media_processing/`、`note_generation/`、`notes/`、`paper_reader/`、`persistence/`、`sdk/`、`shared/`、`transcription/`、`vibe_study/`、`api/`、`integration/`、`scripts/`；根目录有 `test_main.py`、`test_runtime_config.py`、`test_config_auth_cookie.py`、`test_credentials.py`（凭据常量与 token / header helper）、`test_no_raw_local_file_access.py`。`conftest.py` 提供认证 client、测试用户、临时目录、S3 / Celery / task manager / LLM mock。`fixtures/` 见 [tests/fixtures/README.md](tests/fixtures/README.zh-CN.md)。

## 接入

- 本地运行与镜像见 [deploy](../deploy/README.zh-CN.md)；`deploy/Dockerfile.backend` 的入口是容器内 `/app/backend/scripts/entrypoint.sh`，随后启动 Gunicorn/Uvicorn worker。
- backend CI 的 `pip check` 与 `backend_worker_smoke` 分别检查依赖元数据与 Celery app 经 Redis transport 建立连接。
- 新增领域路由：在领域模块定义 `APIRouter`，在 `main.py` 集中 `include_router`。路由使用 `app.auth.dependencies` 做身份与管理员校验，`app.core.config.settings` 读取配置，`app.shared.logger.get_logger` 输出结构化日志。处理函数内有 `await` 时才写成 `async def`，其余写成 `def`，让阻塞的存储与数据库访问在线程池执行（`tests/test_route_handlers.py` 检查）。
- SQLAlchemy 部署的 schema 迁移（在 `backend/` 目录）：

  ```bash
  python -m alembic upgrade head
  python -m alembic revision --autogenerate -m "describe_change"
  ```

  生成 revision 后先检查 SQL，再执行 `upgrade head` 并跑后端测试。

## 验证

```bash
./scripts/ci.sh backend                 # pytest + ruff + mypy 基线
```


pytest 在隔离的 `backend-test` 容器中运行，命令前缀与单文件目标见[测试地图](../docs/testing.zh-CN.md)。行为测试通过 API 或模块公开入口断言结果，覆盖 tenant scope、token ledger、上传路径、错误响应与 task 状态。
