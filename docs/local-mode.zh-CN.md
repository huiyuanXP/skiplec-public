# 本地单用户模式

[English](local-mode.md) · 简体中文

`APP_MODE=local` 是自部署 Docker 版的运行形态：固定单用户身份、只记录用量、用户自带 Endpoint 配置，上传、解析、笔记、搜索、编辑、Paper Reader 和聊天走正常业务路径。

## 运行入口

local 栈的启动命令、端口、数据卷、升级和故障恢复见 [deploy](../deploy/README.zh-CN.md#启动-local)。Web 入口 `http://localhost:8088`。启动命令 `docker compose -f deploy/docker-compose.local.yml up -d --build` 返回时迁移已完成、backend 健康；栈只发布 `127.0.0.1:${SKIPLEC_PORT:-8088}`。改端口在 `deploy/.env` 写 `SKIPLEC_PORT` 后重新执行启动命令，`restart` 不重新读取 `deploy/.env`。

## 从其他地址访问

单人版没有登录，能打开应用的人都能读写和删除全部笔记与文件，也能使用已保存的模型 Key 消耗额度。**请先在反向代理上设置登录，或只在可信网络内开放访问。**

Compose 默认只绑定 `127.0.0.1`，由你的反向代理或隧道把请求转发到 Web 端口。`SKIPLEC_ALLOWED_ORIGINS` 只控制来源检查，默认值为空，只允许本机地址。通过 SSH 隧道在本机用 `localhost`、`127.0.0.1` 或 `[::1]` 的任意端口访问时，无需配置。

要在本机直接打开 `http://[::1]:8088`，启动命令再叠加 [`docker-compose.local-ipv6.yml`](../deploy/docker-compose.local-ipv6.yml)，需要本机启用 IPv6。

使用反向代理域名、隧道域名或局域网域名时，在 `deploy/.env` 中填写浏览器访问应用的完整地址（协议、主机和非默认端口），多个地址用空格分隔。保存后重新执行[启动命令](../deploy/README.zh-CN.md#启动-local)。

```dotenv
SKIPLEC_ALLOWED_ORIGINS=https://notes.example.com http://nas.local:8088
```

web 的 Nginx（[配置文件](../deploy/nginx.conf)）对页面、`/api/` 和 `/my-app-storage/` 统一检查请求来源。以下两项都满足时才放行，否则在转发前返回 403。

- `Host` 是本机地址（`localhost`、`127.0.0.1`、`[::1]`、`host.docker.internal`，端口任意）或允许名单中的主机。
- 请求没有 `Origin`，或 `Origin` 的主机和端口与 `Host` 一致，或 `Origin` 是名单中的完整地址。

CLI、MCP 客户端、daemon 和容器里的外部 Agent 发出的请求没有 `Origin`，使用允许的 `Host` 即可。内置 `pi` 在容器内直连 backend。

## 身份与用量

`frontend/contexts/AuthContext.tsx` 在 `VITE_AUTH_MODE=local` 构建下使用
`DeveloperAuthProvider`，建立 `local_user` / Local User / admin 的前端身份；前端启动时自动登录，`useAuth().logout` 为 `null`，账户菜单没有退出入口。
`backend/app/auth/dependencies.py:get_current_user` 根据 `settings.is_local_mode`
调用 `backend/app/auth/local_mode.py:ensure_local_user`，返回 `issuer="local"`。
该函数按 `clerk_user_id`、再按 username 查找并创建或刷新本地 SQLAlchemy 账号；
`backend/app/core/db_models.py:AuthUser` 的唯一主键为 `clerk_user_id`，关联表也使用该字段。

默认值由 `backend/app/core/config.py` 提供：

| 变量 | 默认值 |
| --- | --- |
| `LOCAL_USER_CLERK_ID` / `LOCAL_USER_USERNAME` | `local_user` |
| `LOCAL_USER_DISPLAY_NAME` | `Local User` |
| `LOCAL_USER_ROLE` | `admin` |
| `LOCAL_USER_TOKEN_BALANCE` | `1000000000.0` |

Skiplec 在本地模式下不收费：网关为每次模型与算力调用写一条金额为 0 的 `usage_events`；余额检查直接放行，
`token_ledger` 保持为空，余额接口返回配置的固定余额。界面只展示[用量](../backend/app/billing/README.zh-CN.md)，
不请求也不显示余额。

## 统计与外部请求

`VITE_AUTH_MODE=local` 的构建和开发服务器均停用第三方统计，页面不发送统计请求。React 应用的 `index.html` 在 local 构建中不包含 Google Analytics 脚本。前端代码静态导入 PostHog 和 Sentry，`initPostHog`、`initSentry` 在初始化前直接返回，配置了 key 或 DSN 时同样如此。
字体随应用打包，离线显示一致。

## 存储与模型

PDF、图片和笔记通过 `UniversalFileHandler` 写入 Compose 中的对象存储。local 和 local-dev 的后端都签发同源路径 `/my-app-storage/…`（`S3_PRESIGN_ENDPOINT_URL=/`）。浏览器用哪个地址打开应用，就经哪个地址上传和下载文件。
任务、身份、文件夹、搜索索引和其他关系数据进入本地 PostgreSQL。基础 local 栈的 backend 与两个 worker 从镜像运行仓库代码；开发叠加挂载 `backend/` 源码，backend 以 `--reload` 运行，`backend/data` 使用检出目录。

对象存储桶拒绝匿名读取，但存储凭据写在公开的 Compose 文件中。阻止其他网站的页面读取对象存储靠的是 web 的[来源检查](#从其他地址访问)。

在 Settings → Models（设置 → 模型）管理模型连接。新账户只有 OpenRouter。填入 Key、选好模型并测试连接，也可以从模板或自定义新建 Endpoint。模板只预填表单。OpenRouter 的名称与协议固定，始终保留。每个账户的配置独立持久化，升级时的一次性导入见 [部署说明](../deploy/README.zh-CN.md#启动-local)。
删除或停用默认 Endpoint 时，同时选择接替者。已派发的任务继续使用原 ID，已保存的用途默认指向不可用连接时显示原因，恢复或重新启用后可继续使用。删除后可立即撤销，或在保留期内从废纸篓恢复。彻底删除会一并清除 Key。详见 [LLM](../backend/app/llm/README.zh-CN.md#接入)。
`APP_MODE=local` 放行回环与内网 base URL（如 Ollama 的 `http://host.docker.internal:11434/v1`）。Linux 上 Ollama 默认只监听 `127.0.0.1`，先设 `OLLAMA_HOST=0.0.0.0` 后重启 Ollama，并用防火墙限制外部访问。
自建推理网关需要降低部分模型的推理强度时，可在 `deploy/.env` 设置 `LOW_EFFORT_HOSTS`。用逗号分隔主机名，匹配该主机和子域。默认列表为空，适用模型见[网关](../backend/app/gateway/README.zh-CN.md)。
停用或没有可用模型时，笔记页空状态、模型选择器、知识点建议提示和论文上传对话框直接说明缺什么并给出「打开模型设置」链接。
设置页「模型」分组还列出内置 `pi` 与宿主机 daemon 报告的 Agent Provider：外部 Provider 可启用/停用，模型可隐藏或手动追加，`pi` 的模型来自已启用的 Endpoint 并在 Endpoint 设置中勾选或手动添加；Profile 组合 Provider、`pi` 的 Endpoint、模型、Mode、Thinking 与系统提示。用途默认下拉列出自动选择和 `pi` Profile，并保留已保存的外部 Profile。自部署版可通过 `PUT /api/settings/model-defaults/{purpose}` 提交外部 Profile 的 `profile_id`，由服务端校验 Provider 和模型是否满足用途要求。
宿主机代理和录音转写配置见 [deploy](../deploy/README.zh-CN.md#启动-local)。已存 Key 绑定到 Base URL 的协议、主机和端口，改变其中任一项时需重新填写或清除 Key。

## 论文解析（MinerU）

Paper Reader 只上传 PDF 时由后端调用 MinerU 云 API 自动解析，解析按页记入 `usage_events`。
每个用户可以把自己的 MinerU token 保存在设置页“模型”分组的「PDF 解析（MinerU）」区域，区域内的「获取 Token」链接打开 <https://mineru.net/apiManage/token>，并可用「清除已保存的 Token」按钮清除已保存的 token；
token 经 `UniversalFileHandler` 存在服务端（保存要求存储同步成功），接口只返回是否已配置，不返回 token 本身。
用户未保存 token 时回落到环境变量 `MINERU_API_TOKEN`：在 `deploy/.env` 设置，重新执行启动命令生效，
backend 与 worker 共用同一配置。`MINERU_API_BASE_URL` 可覆盖 API 根地址（默认
`https://mineru.net/api/v4`）。未配置 token 时上传返回 503“MinerU 未配置”，上传对话框在错误旁显示「打开模型设置」链接，不请求外部服务。

## 外部 Agent Provider（宿主机 daemon）

自部署版默认使用内置 `pi`，也可以把任务交给宿主机上已登录的 Agent CLI：Claude Code、Codex、Antigravity（`agy acp`），以及 `providers.json` 中配置的自定义 ACP Provider。宿主机运行 `npm run -s skiplec -- daemon start`（源码、协议与各 Provider 配置见 [agent-connector](../agent-connector/README.zh-CN.md)），容器里的后端经 `host.docker.internal:17890` 连接它。

- 宿主机需要 Node ≥ 22.18，只需 Node 与 npm（无需在仓库根目录安装依赖）。启动、查看与停止：

```bash
npm run -s skiplec -- daemon start
npm run -s skiplec -- daemon status
npm run -s skiplec -- daemon stop
```

- 外部 Agent 的来源字符串是 `agent:<provider_id>`，直接指定 daemon 目录中的 Provider。外部 Provider 可执行文本和结构化任务，声明 `images` 能力时可看图。Chat 与 Vibe Study（讲解、分支、追问、复述）可选外部 Agent；分章写笔记、修块与插件会话使用内置 `pi`。Chat 或 Vibe Study 使用外部 Agent 时，每一回合经 daemon 的受控工具通路拿到本回合的工具，工具由后端使用留在后端的短期只读 token 执行，daemon 与 Agent 都拿不到这个 token。未报告 `sessions` 能力的 daemon 会在模型选择器里提示更新 Skiplec 并重启 daemon。详见[功能支持表](../backend/app/llm/README.zh-CN.md#外部-agent-来源)。Provider 的登录方式、允许的网络主机与沙箱边界见 [agent-connector](../agent-connector/README.zh-CN.md#provider-沙箱边界)（Antigravity 在宿主机用 `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1 agy` 登录，使令牌写入文件供沙箱读取）。
- 外部 Provider 失败时任务停止并给出原因，保持用户选择的 Provider 与模型。用量在 `usage_events` 中记为一笔金额为 0 的记录；Provider 未报告的数字保持为空，用量页面显示“—”。daemon 并发已满（429 `concurrency_limit`）时，[网关](../backend/app/gateway/README.zh-CN.md)在截止时间内等待后重试。选择外部 Provider 而 daemon 未运行时，任务显式失败，错误消息说明连接地址并提示在宿主机运行 `npm run -s skiplec -- daemon start`。
- daemon 在 `~/.skiplec/credential/daemon-credential` 生成 0600 凭据文件（父目录 0700），Compose 把 `${HOME}/.skiplec/credential` 只读挂载到 backend 与 worker 的 `/run/skiplec-daemon`，后端读取 `/run/skiplec-daemon/daemon-credential`（`SKIPLEC_DAEMON_CREDENTIAL_FILE`），连接地址由 `SKIPLEC_DAEMON_URL` 提供。凭据值只留在宿主机文件与请求头中。local 栈的凭据目录由 Compose 创建，`migrate` 通过 `claim_credential_dir.sh` 交给检出目录所有者并设为 0700。因此 daemon 未配置时基础栈照常启动。凭据文件缺失时后端显式报告 daemon 未配置，`npm run -s skiplec -- daemon start` 创建该文件。
- 布局在首次 `npm run -s skiplec -- daemon start` 时按标记一次性迁移：`~/.skiplec/daemon-credential` 移到 `~/.skiplec/credential/daemon-credential`（保留原凭据值，0600），删除 `~/.skiplec/empty-cwd`，写 `~/.skiplec/layout-migration-v2.json`；清理此前 daemon 管理的 `~/.skiplec/claude-home`、`~/.skiplec/codex-home`，写 `~/.skiplec/layout-migration-v3.json`；已有标记的迁移在后续启动跳过。
- 监听地址默认包含 `127.0.0.1` 与 Docker bridge gateway，使 Linux 容器经 `host.docker.internal` 到达宿主端口；Docker 未运行时启动给出明确警告，未鉴权请求按地址限流，具体规则见 [agent-connector](../agent-connector/README.zh-CN.md#监听地址与容器连通)。
- 每个外部 Provider 在 daemon 自建的一次性沙箱中运行，隔离宿主文件系统与网络：
  - **文件系统**：Linux 使用 bubblewrap（`--unshare-all --unshare-net`，`/tmp` tmpfs 上限 64 MiB），macOS 使用 sandbox-exec 白名单 profile（只读系统路径收窄到运行必需项）。沙箱只含 Provider 可执行文件与运行时（只读）、`runtimePaths` 指定的宿主路径（只读）、本任务输入文件（只读）、可写 HOME（含 `homeFiles` 的 0600 登录文件副本）、可写工作区、临时目录、Provider 配置目录、代理转发器目录，以及本回合声明工具时的工具桥；宿主 `$HOME`、`~/.ssh`、`~/.skiplec`、daemon 凭据/日志与项目目录不在沙箱内。宿主环境变量只保留 `LANG`、`LC_ALL`、`LC_CTYPE`、`TZ`，PATH 使用沙箱内固定值。运行中按磁盘块异步计量 HOME、工作区与临时目录的占用，默认上限 64 MiB（`SKIPLEC_DAEMON_RUN_WRITE_LIMIT_BYTES` 可配置）；Provider 配置目录使用独立默认上限 256 MiB（`SKIPLEC_DAEMON_RUN_PROVIDER_WRITE_LIMIT_BYTES` 可配置）；单次扫描访问条目上限 100000，超过任一上限即终止 Run 并报告。
  - **网络**：沙箱没有宿主网络，不能连接宿主 loopback、私有网络、链路本地或云元数据地址；模型 API 访问只经每 run 的宿主出站代理。代理要求本次运行的随机 `Proxy-Authorization` token，只放行 Provider 允许域名的 443 CONNECT，在宿主解析 DNS 后拒绝私有、回环、元数据、内嵌 IPv4 的 IPv6 等非公网地址，逐个尝试已解析公网地址，要求 TLS ClientHello SNI 与 CONNECT 主机一致（拒绝 ECH/ESNI、重复扩展类型与多 host_name 条目），并限制并发连接（64）、请求头/连接/SNI 超时与隧道空闲时间（5 分钟）。本回合声明工具时，沙箱内的每 run 桥接只连到 daemon 当回合的工具服务。
  - **凭据写回**：Claude 与 Codex 的运行凭据使用 0600 副本。运行后 daemon 只接受经过无符号链接、单链接普通文件、1 MiB 上限与 Provider 凭据 JSON 结构校验的副本，并校验运行开始时已有的账号标识（Claude 账号/组织标识，Codex `auth_mode`/`account_id`）保持连续（允许刷新新增标识）且已有密钥字段保持不变（拒绝新增密钥字段），在带随机 token 的锁内比较宿主凭据快照并原子写回；宿主并发修改时保留宿主值，过期锁通过 rename 后复核 token 回收，恢复遇 EEXIST 时清理 reclaim 文件。写回失败或锁超时时保存 0600 待恢复文件、删除运行目录并在下一次运行前恢复，暂时性读取错误保留待恢复文件。宿主上 Claude/Codex 自行刷新令牌不经过该锁，仍有很窄竞态窗口。macOS Claude 的宿主登录从 Keychain 在宿主侧读取后写入运行副本，沙箱不访问 Keychain；Keychain 写入经 `security -i` stdin 异步完成并回读校验，不一致时尝试恢复原值并报告失败，由写回流程保存待恢复文件。
  - **平台与沙箱可用性**：沙箱支持 Linux（需安装 `bubblewrap`）与 macOS（系统自带 `sandbox-exec`）；Windows 原生环境没有沙箱支持，以 `provider_unavailable` 拒绝该 Provider，沙箱不可用时同样以 `provider_unavailable` 拒绝。完整边界见 [agent-connector](../agent-connector/README.zh-CN.md#provider-沙箱边界)。
- 沙箱内的第二层限制把每个 Provider 限定在本回合声明的 Skiplec 工具：daemon 将它们暴露为一个名为 `skiplec` 的 MCP 服务，只放行这些工具名，其余工具与审批请求在一处拒绝。Claude 使用 `settingSources: []` 与无内置工具，Codex 保持锁定工具集与 `skiplec-outline` 权限配置，ACP 只放行匹配的 Skiplec 工具权限请求，均不加载项目或用户的指令文件或 hooks。未声明工具的回合无法使用任何工具。
- 分章生成选择外部 Provider 时，由它按 `OutlineDraft` schema 生成大纲。课件文本包装为 JSON 数据并标注为资料。请求还须传 `chapter_model`，可选传 `chapter_provider`（Endpoint id），由内置 `pi` 写章节。提交审阅时默认沿用保存的章节模型和 Endpoint，改选时成对提交 `model` 与 `provider`，由服务端在派发前校验。详见 [llm README](../backend/app/llm/README.zh-CN.md) 与 [chaptered](../backend/app/note_generation/chaptered/README.zh-CN.md)。
- [课后丰富](../backend/app/document_parsing/README.zh-CN.md#note-generation-api)选择外部 Provider 时，传 `provider` 和非空 `model`。转写对齐、章节丰富和补充节都由该 Provider 执行。

## 排查

- 页面返回 403 时，按[从其他地址访问](#从其他地址访问)核对浏览器地址、代理转发的 `Host` 与允许名单。
- 登录画面出现：核对 web 的构建参数 `VITE_AUTH_MODE=local` 并重建 web；核对 backend 与 worker 的 `APP_MODE=local`。
- 启动命令提示 `migrate` 没有成功：数据保持完整，首次启动或升级时新版服务等迁移成功后才启动；用 `docker compose -f deploy/docker-compose.local.yml logs migrate` 查看原因，处理后重跑启动命令。详见 [deploy](../deploy/README.zh-CN.md#迁移失败)。
- 启动命令提示 `restore-check` 没有成功：用 `docker compose -f deploy/docker-compose.local.yml logs restore-check` 查看原因。提示备份或恢复正在运行时，等它结束后重跑启动命令；提示恢复中断时，用同一份归档重跑恢复命令。详见[备份与恢复](../deploy/README.zh-CN.md#备份与恢复)。
- 修改 `deploy/.env` 后重新执行启动命令，`restart` 不会重新读取 `.env`。
- Ollama 连不上：在容器内用 `http://host.docker.internal:11434/v1` 访问宿主机；Linux 上让 Ollama 监听 `0.0.0.0` 并限制外部访问。
- 设置页或任务提示容器解析不到 `host.docker.internal` 时，在 `deploy/.env` 设 `SKIPLEC_HOST_GATEWAY`，再重新执行启动命令。Linux 默认网桥的地址通常是 `172.17.0.1`，用 `docker network inspect bridge` 核对。`docker exec skiplec-local-backend grep host.docker.internal /etc/hosts` 显示 `invalid IP` 时，原因是 Docker 29 重载配置后丢失了网关地址；用 `sudo systemctl restart docker` 重启 Docker，再给启动命令加 `--force-recreate` 也能恢复。
- 页面提示缺少模型或模型不可用：在「设置 → 模型」配置 Endpoint 与模型，页面上的「打开模型设置」链接直接跳到那里。
- 502、schema 缺失、上传失败、任务停住与源码修改后的更新方式见 [deploy](../deploy/README.zh-CN.md#验证)。
- 本地服务状态用 `docker compose -f deploy/docker-compose.local.yml ps` 查询；后端测试的隔离栈与 local 恢复开关见 [scripts](../scripts/README.zh-CN.md#后端隔离与本地恢复)。
