# Docker 镜像与 Compose

[English](README.md) · 简体中文

本目录保存应用栈的 Docker 镜像、Compose 与 Nginx 配置。所有命令从仓库根目录执行。单用户机制见[本地模式](../docs/local-mode.zh-CN.md)。

## 文件

| 文件 | 职责 |
| --- | --- |
| `docker-compose.local.yml` | 项目 `skiplec-local`：web、API、两个 Celery worker、PostgreSQL、对象存储（SeaweedFS）、Redis，以及一次性 `migrate` 与 `createbuckets`；入口 `http://localhost:<SKIPLEC_PORT，默认 8088>` |
| `docker-compose.local-dev.yml` | 与 local 叠加的开发配置：挂载后端、插件和 Python SDK 源码，backend 以 `--reload` 运行，`backend/data` 用检出目录，由 web 发布 API 和对象存储端口，见[端口表](#选择-compose-栈) |
| `docker-compose.local-ipv6.yml` | 与 local 叠加的可选配置：Web 端口另绑定 `[::1]`，需要主机启用 IPv6 |
| `docker-compose.test.yml` | `scripts/backend-test.sh` 使用的隔离测试栈，含 `backend-test`、`db-test`、`object-storage-test`、`createbuckets-test` 和 `redis-test` |
| `backup.sh` | local 栈 `backup`、`restore` 与 `restore-check` 服务的入口：栈停止时备份或恢复三个数据卷，首次升级前的备份还带上检出的 `backend/data`，归档写到仓库根 `backups/`；启动前确认上一次恢复已完成 |
| `.env.example` | 单人版可选样板，复制为 `deploy/.env`，取消需要的配置项前的注释。连接、模型和录音转写在设置 → 模型里管理 |
| `Dockerfile.backend` | Python 3.12 + FFmpeg + Node（`agents` 阶段按 `agents/package-lock.json` 安装 Node 运行时依赖，`dependencies` 复制 `node` 与 `/app/agents` 并设 `AGENTS_CLI_PATH`），`dependencies` → `runtime` → `production`；`test` 从 `dependencies` 派生并添加开发工具。两种镜像都带 `/app/plugins` 和 `/app/sdk/python`，设置 `PYTHONPATH=/app/backend:/app/sdk/python` |
| `Dockerfile.frontend` | `build-app` 构建 Vite 应用，默认目标 `app` 用 Nginx 提供应用静态文件 |
| `Dockerfile.frontend.dockerignore` | 前端构建上下文白名单，放行前端、agents、sdk、plugins 与离线阅读器构建文件，排除 node_modules/coverage，过滤凭据/环境文件 |
| `nginx.conf` | 单人版的[来源检查](../docs/local-mode.zh-CN.md#从其他地址访问)、`/api/` 代理；`/my-app-storage/` 转给对象存储（浏览器经 Web 端口读写对象）；SPA fallback；PDF.js `.mjs` MIME；上传限额 2 GiB；访问日志经 `share_safe` 格式将请求路径、`token` / `share_id` 查询参数和 Referer 中的分享令牌替换为 `[token]`，保留常规访问日志字段 |
| `create-bucket.sh` | 各栈的 `createbuckets*` 服务的入口：经 S3 签名请求建桶并确认匿名读取返回 403，任一步不符即非零退出 |


镜像基底与 Compose 依赖使用 digest 固定版本。更新依赖时同步相应 Dockerfile、Compose 与构建合同。

## 接入

### 选择 Compose 栈

| 配置 | 用途 | 主机入口/端口 |
| --- | --- | --- |
| `docker-compose.local.yml` | 单用户 `APP_MODE=local`，React 首页（无登录） | 只绑定 `127.0.0.1:${SKIPLEC_PORT:-8088}`（web，含 `/api/` 与 `/my-app-storage/` 代理）；API、DB、对象存储、Redis 只在 Compose 网络内 |
| local + `docker-compose.local-dev.yml` | local 开发叠加 | web 加开 API 8010 和 S3 9000，均与 Web 端口共用来源检查。另开 DB 5432 和 Redis 6379。所有端口均绑定 `127.0.0.1` |

local 与 local-dev 免登录，web 统一执行[来源检查](../docs/local-mode.zh-CN.md#从其他地址访问)。浏览器通过后端签发的[同源路径](../docs/local-mode.zh-CN.md#存储与模型)读写私有桶中的对象。

隔离测试栈默认项目名为 `skiplec-test`，只用内部网络端口，PostgreSQL、对象存储和 Redis 使用临时存储，`backend/`、`plugins/` 和 `sdk/` 源码只读挂载。


### 对象存储

local、local-dev 与测试栈使用固定版本加 digest 的 `chrislusf/seaweedfs`，以 `weed mini` 单进程运行：

- 凭据固定写在各 Compose 文件顶部，存储、建桶、backend 与 worker 共用，覆盖 `.env` 中的同名变量。缺少凭据时 SeaweedFS 接受匿名请求，`scripts/tests/test_compose_data_isolation.sh` 锁定这一项。
- filer、master、volume 端口留在 Compose 网络内。Admin UI、WebDAV、遥测与写入时自动建桶处于关闭状态。
- 健康检查为 `http://127.0.0.1:9000/healthz`；`createbuckets*` 在健康后运行 `create-bucket.sh`，backend 与 worker 等它成功后启动。
- local 与 local-dev 的 S3 客户端通过 Web 端口访问，使用 path-style 寻址、桶 `my-app-storage`、region `us-east-1`。local-dev 还可通过 web 发布的 `http://localhost:9000` 访问。

### 启动 local

安装 Git 和带 Compose v2.24 或更高版本的 Docker。在仓库根目录启动应用，再用下面三条命令检查默认端口。

```bash
docker compose -f deploy/docker-compose.local.yml up -d --build
curl --fail http://localhost:8088/api/health
curl --fail http://localhost:8088/api/auth/me
curl --fail http://localhost:8088/api/tokens/balance
```

一次性服务 `restore-check` 先确认上一次恢复已完成，数据库和对象存储随后启动。`migrate` 执行数据库迁移，backend 与 worker 等 `migrate` 和 `createbuckets` 成功后启动；backend 健康后 web 启动，命令在 web 启动后返回，返回后一两秒即可打开应用。`deploy/.env` 可选，放在 Compose 文件旁会自动读取，local 命令可省略 `--env-file`。Compose 创建宿主目录 `~/.skiplec/credential`，`migrate` 把目录交还给检出目录的所有者并设为 0700。

默认只发布 `127.0.0.1:${SKIPLEC_PORT:-8088}`。改端口时在 `deploy/.env` 写 `SKIPLEC_PORT=18088`，重新执行启动命令；`restart` 不会重新读取 `deploy/.env`。使用反向代理、隧道或局域网域名时，见[从其他地址访问](../docs/local-mode.zh-CN.md#从其他地址访问)。

数据卷 `skiplec_local_postgres_data` 保存数据库（含设置页保存的 Key），`skiplec_local_object_data` 保存上传的文件与笔记正文，`skiplec_local_app_data` 保存对象存储暂时写不进去时的本地副本。`down` 保留三个卷，`down -v` 删除全部数据。

`web` 构建参数为 `VITE_AUTH_MODE=local`、`VITE_API_BASE_URL=/api`、`VITE_ENABLE_STRIPE=false`；`ROOT_WEB_ROOT=/usr/share/nginx/html` 使 `/` 进入 React 应用。`local` 构建的页面不加载第三方统计（见[本地模式](../docs/local-mode.zh-CN.md#统计与外部请求)）。backend 与两个 worker 使用 `APP_MODE=local`，从镜像运行仓库代码；`createbuckets` 为一次性桶初始化，成功后退出。

local 栈为后端与 worker 提供宿主机 daemon 连接：`extra_hosts` 将 `host.docker.internal` 解析到 `host-gateway`，在 `deploy/.env` 设 `SKIPLEC_HOST_GATEWAY` 时解析到该地址，只读挂载 `~/.skiplec/credential` 到 `/run/skiplec-daemon`，环境变量设置 `SKIPLEC_DAEMON_URL=http://host.docker.internal:17890` 与 `SKIPLEC_DAEMON_CREDENTIAL_FILE=/run/skiplec-daemon/daemon-credential`。local 启动时由 Compose 和 `migrate` 准备 0700 凭据目录。daemon 未配置时基础栈也能启动，后端在凭据文件缺失时显式报告 daemon 未配置；在宿主机运行 `npm run -s skiplec -- daemon start` 即可启动 daemon（无需在仓库根目录安装依赖，创建 0600 凭据文件，并在 Docker 可用时同时监听 bridge gateway），自部署版请求外部 Agent Provider（`provider=codex` 或 `provider=claude`）的提纲任务即可到达。宿主机需要 Node ≥ 22.18；Linux 需要 `bubblewrap`，macOS 使用系统自带的 `sandbox-exec`，Windows 原生没有沙箱支持，启动外部 Provider 返回 `provider_unavailable`。外部 Provider 在 daemon 沙箱中运行，daemon 未运行或沙箱不可用时任务显式失败。使用说明见 [local-mode](../docs/local-mode.zh-CN.md) 与 [agent-connector](../agent-connector/README.zh-CN.md)。

Chat 回合由 backend 的常驻 API 进程派发。可在 `deploy/.env` 设置 `AGENT_TURN_BACKEND`、`AGENT_MAX_PROCESSES`、`AGENT_RUNNER_NAME` 和 `AGENT_MCP_URL`，默认值与实例命名见[回合设置](../backend/app/agent_sessions/README.zh-CN.md#设置与部署)。MCP 地址从容器内的 Node 进程访问。

修改 `deploy/.env` 后重新执行启动命令生效。从旧版升级时保留原来的 `deploy/.env`。迁移 `d6a4f8b2c7e1` 从 `migrate` 容器环境读取一次原有连接参数和模型路由，把已有账户使用的配置写入数据库。升级后在 Settings → Models（设置 → 模型）核对默认连接、模型与用途默认。此后重建容器或修改环境变量时，账户列表以数据库为准。

新账户只有 OpenRouter。在 Settings → Models（设置 → 模型）填写 Key、选择模型并测试连接，也可以从模板或自定义新建 Endpoint。访问宿主机代理时使用容器可达的地址，例如 `http://host.docker.internal:8080/v1`。Ollama 的 Base URL 填 `http://host.docker.internal:11434/v1`；Linux 上 Ollama 默认只监听 `127.0.0.1`，先设 `OLLAMA_HOST=0.0.0.0` 后重启 Ollama，并用防火墙限制外部访问。默认与派发规则见 [LLM](../backend/app/llm/README.zh-CN.md#接入)。

local 笔记生成默认分章模式（`NOTE_GENERATION_MODE=chaptered`），设为 `single` 使用单写手，请求参数 `mode` 优先。`CLAUDE_REASONING_EFFORT` 默认 `medium`，见 [note_generation](../backend/app/note_generation/README.zh-CN.md#接入)。自建推理网关的默认思考预算挤占回答时，在 `deploy/.env` 的 `LOW_EFFORT_HOSTS` 填主机名，多个主机名用逗号分隔。主机名也匹配它的子域，默认留空。

论文解析的 MinerU token 在 Settings → Models → PDF parsing (MinerU)（设置 → 模型 → PDF 解析（MinerU））保存，令牌从该区域的「获取 Token」链接或 <https://mineru.net/apiManage/token> 获取；未保存时回落到 `deploy/.env` 的 `MINERU_API_TOKEN`。未配置时上传返回 503“MinerU 未配置”，上传对话框在错误旁给出「打开模型设置」链接。

录音转写在自部署版由设置管理：在 Settings → Models → Transcription（设置 → 模型 → 录音转写）选择连接和模型，保存在数据库。新账户只有 OpenRouter：填好 Key、选择 `openai/whisper-large-v3-turbo` 即可转写。也可以接 OpenAI、Groq、Mistral，或任何提供 `/v1/audio/transcriptions` 的本机 Whisper 服务（例如 Speaches、LocalAI），地址写 `http://host.docker.internal:<端口>/v1`，本机服务可以不填 Key。自带字幕的录音不需要转写服务。升级时 `migrate` 通过迁移 `b4d8f2a6c1e3` 导入已有的转写配置，核对设置后可以移除旧转写变量。


### 升级

以下命令使用 Bash，任一步失败就停在该步。停栈前先等排队和运行中的任务完成。Redis 队列随容器移除，备份只包含持久数据。保留现有的 `deploy/.env`，在跟踪上游的分支上执行升级。

```bash
docker compose -f deploy/docker-compose.local.yml down &&
docker compose -f deploy/docker-compose.local.yml run --rm backup &&
git pull --ff-only &&
docker compose -f deploy/docker-compose.local.yml up -d --build
```

**旧版没有 `backup` 服务时，改用下列命令。** 先停栈并更新代码，再用新版工具备份旧数据。首次启动在备份成功之后。

```bash
docker compose -f deploy/docker-compose.local.yml down &&
git pull --ff-only &&
docker compose -f deploy/docker-compose.local.yml run --rm backup &&
docker compose -f deploy/docker-compose.local.yml up -d --build
```

`migrate` 自动升级数据库，并在首次升级时把检出目录 `backend/data` 里的文件导入 `skiplec_local_app_data`，完成后写入标记 `.checkout-data-imported`。导入中断时重跑启动命令即可，同名文件以检出目录为准。原目录保留，核对后可自行移走。

**退回旧版会替换三个卷中的当前数据。** 使用目标版本对应的备份，先在当前版本完成恢复，再切换代码。按提示输入归档文件名和旧版本的分支名、标签或提交号。首次升级前的归档含 `checkout/`，`--with-checkout` 会把它还原到旧版直接读写的 `backend/data`，并把该目录现有的内容存成 `backups/checkout-<时间>.tar.gz`（目录为空时不保存）。再次升级时，`migrate` 重新导入旧版写下的文件。

```bash
(
  read -r -p 'Backup filename: ' archive &&
  read -r -p 'Revision: ' revision &&
  test -n "$archive" && test -n "$revision" &&
  docker compose -f deploy/docker-compose.local.yml down &&
  docker compose -f deploy/docker-compose.local.yml run --rm restore --with-checkout "$archive" &&
  git checkout "$revision" -- &&
  docker compose -f deploy/docker-compose.local.yml up -d --build
)
```

切到标签或提交号后 HEAD 处于分离状态。再次升级时，先停栈并用 `git checkout` 切回跟踪上游的分支，再执行上面“旧版没有 `backup` 服务”的命令。它先用新版工具备份，然后启动。

### 备份与恢复

以下命令使用 Bash。等待任务完成后停止应用栈，让 PostgreSQL 干净落盘。下面的命令在备份成功后重新启动应用。

```bash
docker compose -f deploy/docker-compose.local.yml down &&
docker compose -f deploy/docker-compose.local.yml run --rm backup &&
docker compose -f deploy/docker-compose.local.yml up -d
```

看到 `backup created` 后，归档位于仓库根目录的 `backups/skiplec-<时间>.tar.gz`，权限为 0600。**归档含数据库里保存的 API Key**，请在仓库外私密保存副本。`deploy/.env` 单独保管。

停栈后若仍提示 `postmaster.pid` 存在，仅启动数据库，等它健康后正常停库，再重试原来的备份或恢复。升级时等备份成功后再启动应用。

```bash
docker compose -f deploy/docker-compose.local.yml up -d --wait db && \
  docker compose -f deploy/docker-compose.local.yml down
```

**恢复会替换当前三个卷的全部数据。** 先备份当前数据，把目标归档放进 `backups/`。按提示输入文件名，省略目录。恢复旧备份后，`migrate` 会在应用启动时升级数据库。

恢复后只使用归档里的数据。首次升级前的归档含 `checkout/`，其中的文件并入应用卷，当前检出的 `backend/data` 保持原样。

```bash
(
  read -r -p 'Backup filename: ' archive &&
  test -n "$archive" &&
  docker compose -f deploy/docker-compose.local.yml down &&
  docker compose -f deploy/docker-compose.local.yml run --rm restore "$archive" &&
  docker compose -f deploy/docker-compose.local.yml up -d --build
)
```

恢复中断后，三个卷可能处于不同时间点，`restore-check` 会拒绝启动，备份也会拒绝执行并输出原因和重试命令。用同一份归档重跑恢复命令，看到 `restore complete` 后即可启动。备份或恢复仍在运行时，`restore-check` 也会拒绝启动，等它结束后重跑启动命令。启动被拒绝后，用下面的命令查看原因。

```bash
docker compose -f deploy/docker-compose.local.yml logs restore-check
```

#### 普通启动与开发叠加之间切换

普通启动把文件存在应用卷，叠加 `docker-compose.local-dev.yml` 时存在检出目录 `backend/data`，数据库和对象存储两种方式共用。`migrate` 第一次普通启动时把 `backend/data` 导入应用卷并写下标记 `.checkout-data-imported`，标记存在时每次启动都沿用应用卷里的文件，归档也只含三个卷。因此先普通启动、再改用开发叠加时，按下表处理：

| 目的 | 做法 |
| --- | --- |
| 改用开发叠加后看到普通启动时的文件 | 停栈后运行“应用卷 → `backend/data`” |
| 备份开发叠加期间写下的文件 | 停栈后先运行 `backup`，再运行“单独备份 `backend/data`” |
| 改回普通启动后看到开发叠加期间的文件 | 停栈后运行“重新导入 `backend/data`”，再普通启动；同名文件以 `backend/data` 为准 |

```bash
# 应用卷 → backend/data，同名文件以应用卷为准
docker compose -f deploy/docker-compose.local.yml run --rm --entrypoint sh restore -c \
  'cp -a /data/app/. /data/checkout/ && rm -f /data/checkout/.checkout-data-imported'

# 单独备份 backend/data，归档写到 backups/checkout-<时间>.tar.gz
docker compose -f deploy/docker-compose.local.yml run --rm --entrypoint sh backup -c \
  'umask 077 && tar -czf "/backups/checkout-$(date +%Y%m%d-%H%M%S).tar.gz" -C /data checkout'

# 重新导入 backend/data，下次普通启动时执行
docker compose -f deploy/docker-compose.local.yml run --rm --entrypoint rm restore -f \
  /data/app/.checkout-data-imported
```

取回单独备份的 `backend/data` 时，停栈后按提示输入文件名，归档里的文件覆盖同名文件：

```bash
(
  read -r -p 'Checkout backup filename: ' archive &&
  test -n "$archive" &&
  docker compose -f deploy/docker-compose.local.yml down &&
  docker compose -f deploy/docker-compose.local.yml run --rm --entrypoint tar restore -xzf "/backups/$archive" -C /data
)
```

首次普通启动之前做的归档含 `checkout/`。以下命令恢复三个卷并把 `checkout/` 还原到 `backend/data`，现有内容先存到 `backups/checkout-<时间>.tar.gz`（为空时不保存），再启动开发栈。归档只含三个卷时，`backend/data` 保持原样。

```bash
(
  read -r -p 'Backup filename: ' archive &&
  test -n "$archive" &&
  docker compose -f deploy/docker-compose.local.yml down &&
  docker compose -f deploy/docker-compose.local.yml run --rm restore --with-checkout "$archive"
)
```

### 迁移失败

`migrate` 失败时启动命令以非 0 退出，并提示 `migrate` 没有成功；首次启动或镜像有变化时，新版 backend、worker 与 web 不会启动，镜像没变时原来的容器继续运行。`migrate` 依次执行 Alembic 迁移、旧检出文件导入和凭据目录处理；Alembic 失败时数据库停在上一个版本，后两步失败时数据库可能已升级，数据保持完整。查看原因：

```bash
docker compose -f deploy/docker-compose.local.yml logs migrate
```

处理后重新执行启动命令。两个终端同时启动时，Alembic 在 PostgreSQL advisory lock 上排队，迁移只执行一次。


### 交付应用改动

按影响范围更新当前应用栈，保留数据卷。local 栈从镜像运行应用代码。前端改动重建 web 镜像并重新创建 web：

```bash
docker compose -f deploy/docker-compose.local.yml build web &&
docker compose -f deploy/docker-compose.local.yml up -d --no-deps web
```

后端改动直接执行启动命令重建镜像和受影响的容器（backend、migrate 与两个 worker 共用该镜像，镜像由 `migrate` 构建），迁移自动执行：

```bash
docker compose -f deploy/docker-compose.local.yml up -d --build
```

local 开发叠加：

```bash
docker compose -f deploy/docker-compose.local.yml -f deploy/docker-compose.local-dev.yml up -d --build
```

它挂载 `backend/` 源码，backend 以 `--reload` 运行，`backend/data` 用检出目录，开发端口见[端口表](#选择-compose-栈)。[Vite 开发服务器](../CONTRIBUTING.zh-CN.md#本地运行)将 `/api` 和 `/my-app-storage` 代理到 web，保留浏览器发送的 `Host`，本机 Vite 地址无需加入允许名单。

开发叠加的 backend 和两个 worker 还只读挂载 `plugins/` 与 `sdk/python/`。改插件或 Python SDK 后执行以下命令，让三个进程重新加载源码：

```bash
docker compose -f deploy/docker-compose.local.yml -f deploy/docker-compose.local-dev.yml restart backend worker-default worker-video
```

只改 worker 代码后重启两个 worker：

```bash
docker compose -f deploy/docker-compose.local.yml -f deploy/docker-compose.local-dev.yml restart worker-default worker-video
```

随后检查 `ps`、`/api/health`（`{"status":"healthy"}`）与实际功能的请求和持久化路径。停止应用使用 `docker compose -f <当前配置> down` 保留卷；删除数据需单独确认。

## 验证

```bash
SKIPLEC_RESTORE_LOCAL_AFTER_TESTS=false ./scripts/ci.sh backend
./scripts/ci.sh containers
docker compose -f deploy/docker-compose.local.yml ps
docker compose -f deploy/docker-compose.local.yml logs --tail 80 backend worker-default worker-video
curl --fail http://localhost:8088/api/health
```

backend 阶段的隔离栈、`skiplec-local` 恢复与 `SKIPLEC_RESTORE_LOCAL_AFTER_TESTS` 见 [scripts](../scripts/README.zh-CN.md#后端隔离与本地恢复)。

| 现象 | 原因 | 处理 |
| --- | --- | --- |
| 单人版页面返回 403 | web 拒绝了请求的 `Host` 或 `Origin` | 按[从其他地址访问](../docs/local-mode.zh-CN.md#从其他地址访问)核对代理和允许名单，修改后重新执行启动命令 |
| `/api/` 返回 502 | backend 或 web 未就绪、DNS 或 8000 端口异常 | 查看 `ps backend web` 与 backend/web 日志 |
| 表/字段缺失 | 迁移未执行到当前版本 | local 栈重新执行启动命令让 `migrate` 自动迁移并查看 `logs migrate`；对照 `backend/alembic/versions/` |
| 上传失败 | 对象存储桶、presigned URL 或凭据配置不符 | 核对浏览器请求地址（local 与 local-dev 为同源 `/my-app-storage/`）、桶配置及 object-storage/createbuckets 日志 |
| 已上传任务停住 | worker 未消费、队列路由或 Redis 异常 | 查看两个 worker 日志、`default_queue`/`video_queue`、Redis、task_jobs 状态 |
| PDF worker 加载失败 | Nginx 的 `.mjs` MIME 或构建产物不符 | 对照 `.mjs` MIME 与 `scripts/smoke-frontend-image.sh` |
| worker 反复重启，日志出现 `kombu.exceptions.VersionMismatch`（redis-py 版本低于 kombu 要求） | 未固定的 kombu 升级到要求 redis-py 6.1+ 的版本，而 `backend/requirements.txt` 固定 `redis==5.0.1` | 保持 `celery==5.3.6`、`kombu==5.3.6`、`redis==5.0.1` 一致；重建 backend 与 worker 镜像；backend CI 的 `pip check` 与 `backend_worker_smoke` 在合入前拦截不兼容组合 |
