# CI 与开发脚本

[English](README.md) · 简体中文

所有命令从仓库根目录执行。Docker 应用栈见 [deploy](../deploy/README.zh-CN.md)，浏览器 smoke 见 [e2e](../e2e/README.zh-CN.md)。


## 文件

### CI 与本地镜像

| 文件 | 职责 |
| --- | --- |
| `ci.sh` | 按阶段登记并行任务，`--help` 列出当前检出支持的阶段和镜像目标。镜像构建失败时按 90s 递增间隔最多尝试 4 次（`DOCKER_BUILD_RETRY_DELAY` 调整间隔） |
| `backend-test.sh` | 在当前 checkout 自己的测试栈里运行后端 pytest：全量或目录用多进程，单个测试文件用单进程；按依赖文件哈希选镜像，按内存排队，结束或中断后删除自己的容器、网络和卷；`--types` 在同一镜像里运行后端类型检查，不启动数据库。`ci.sh` 复用其中的镜像、项目名和清理函数 |
| `heavy.sh` | 全机测试名额：前端重型命令直接用它运行，1–3 个测试文件的 `vitest run` 立即开始；`backend-test.sh` 与 `ci.sh` 的后端阶段取得后端名额，`ci.sh` 的 `frontend`、`frontend-unit`、`frontend-browser`、`scenarios` 与 `containers` 阶段各取得一个前端名额 |
| `install-node-deps.sh` | 按锁文件安装根项目依赖 |
| `actionlint.sh` | 下载固定 release、校验 SHA256、运行 workflow lint |
| `check_docs.py` | 校验 Markdown 相对链接与 `#` 标题锚点、模块 README 被 `docs/README.md` 索引、README 中反引号文件名存在、`docs/features.md` 每行最多 200 字，以及公开文档的 `X.md` 与 `X.zh-CN.md` 都在且标题、代码块、表格、列表、行内代码和链接一致；`DOCS_LANGUAGE_MISMATCH=warn` 时两版不一致只给提示；属于 contracts 阶段 |
| `check_migrations.py` | 校验已合入的 Alembic 迁移与编号 SQL 文件。优先取 `MIGRATION_BASE`，否则用本地 `dev` 与 HEAD 的共同祖先。公开版缺少 `dev` 时使用本地 `main`。找不到基准时退出码为 2 |
| `check_frontend_docker_context.py` | 解析 Vite 配置、tsconfig 的 paths/include、`import.meta.glob` 与 package workspaces，校验 `deploy/Dockerfile.frontend.dockerignore` 放行全部前端构建源码根目录并排除 node_modules/coverage；属于 contracts 阶段 |
| `check-tracked-secrets.sh` | 检查 tracked 环境/PEM/私钥与常见凭据模式 |
| `smoke-frontend-image.sh` | 在最终 Nginx 镜像检查页面、PDF worker/MIME 等静态服务合同 |

### Operation 客户端生成

| 文件 | 职责 |
| --- | --- |
| `generate-sdk.sh` | `pnpm sdk:generate` 的入口。在 `backend-test` 容器运行 [export_sdk.py](../backend/scripts/export_sdk.py) 导出契约和 Python 代码，再用 vite-node 生成 TypeScript 代码 |
| `sdk/generate-ts.ts`、`sdk/generateTs.ts` | 前者读取 `sdk/operations.json` 并写入 [SDK](../sdk/README.zh-CN.md)，后者生成 TypeScript 输入输出类型、后台任务集合与工具定义 |
| `sdk/generateTs.test.ts`、`sdk/client.test.ts` | 检查生成物漂移、生成结果可重复性、类型推断、任务启动、错误映射和取消信号 |

### 模型数据

| 文件 | 职责 |
| --- | --- |
| `update_model_efforts.py` | `uv run --with 'httpx[http2]' python scripts/update_model_efforts.py` 从 OpenRouter 模型列表（`https://openrouter.ai/api/v1/models`，`--source` 可读取本地 JSON）生成 `backend/app/llm/model_efforts.json`：每个模型记录它支持的思考强度，跳过带 `:` 的变体与 `~` 别名，带日期的模型同时登记无日期基名，同名取最新 `created` |

### 前端控件与报错显示

| 文件 | 职责 |
| --- | --- |
| `iconButtonAudit.ts` | 解析层：用 TypeScript AST 扫描非测试 `.tsx`，检查规则包括：可点击控件（`button`、`a`、带 `to`/`href` 的 `Link`/`NavLink`、展开 dnd-kit `attributes` 的 `div`/`span`、`role="button"`/`role="separator"`（separator 需带交互属性））；只有图标的控件必须有无障碍名称（`aria-label`、`aria-labelledby`、可见文字或 `title`）且直接位于 `<Tooltip>` 内（间接包裹也报错）；`aria-hidden="true"` 的指针代理按钮不进入无障碍树，不计为控件；图标控件不得带原生 `title`；会翻译自身文字的文件中 `aria-label` 不得是字面量；`aria-label` 的 `t('…')` key 在英文和中文 locale 中都必须存在；可点击控件的原生 `title` 必须与可见文字表达式相同或经截断函数包裹；带 `onClick` 的 `div`/`span` 必须有 role；带 `role="presentation"` 的 `onClick` `div`/`span` 不得有直接文字子节点或 `cursor-pointer` |
| `iconButtonAudit.test.ts` | 守卫：任何缺口让 `npm test` 失败并打印文件、行号与修法；每条规则各有 fixture；同时要求扫描到超过 100 个文件与 100 个控件，扫描器失效时同样失败 |
| `audit-icon-buttons.ts` | CLI：`corepack pnpm exec vite-node scripts/audit-icon-buttons.ts [--json]`，打印扫描文件数、控件总数与各缺口明细 |
| `dialogTextAudit.ts`、`dialogTextAudit.test.ts` | 用 TypeScript AST 扫描 `frontend/` 和 `plugins/` 下的非测试 TSX。Vitest 检查 `<dialog>`、带 `dialog` 或 `alertdialog` 角色的元素、`ModalFrame`、`MapDialog`、`DeleteConfirmDialog` 的正文和文字属性，以及浏览器 `prompt`、`confirm`、`alert` 首个参数中的英文常量。支持直接调用及 `window.`、`globalThis.` 调用，跳过局部同名绑定。另检查所在文件的 `t()` 字面量键和接收组件翻译的属性在中文词典中的缺项。 |
| `generate_language_forms.py` | 用 `python3 scripts/generate_language_forms.py /path/to/Unihan.zip` 从 Unicode 15.1 生成 `frontend/lib/contentLanguageForms.ts` 的简繁专用字表。 |
| `errorDisplayAudit.ts` | 用 TypeScript AST 扫描 `frontend/` 和 `plugins/` 的 `.ts`、`.tsx`，跳过测试、构建产物与 `frontend/offline/`。在单个文件内按命名与赋值追踪异常、错误字段（含 `error_message`、`*_error`、`unavailable_reason`）、`json()` 和 `JSON.parse()` 结果的 `detail`、`error`，以及 `errors`、`failures` 或以 `Errors`、`Failures` 结尾的集合索引（固定文案表放行）。检查 JSX 正文、`title`、`placeholder`、`alt`、文字属性 `aria-label`、`aria-description`、`aria-valuetext`、`aria-roledescription`、`aria-placeholder`、`aria-braillelabel` 和 `aria-brailleroledescription`、`notify`、`notifyError`、`alert` 和 `t()`。误报按出现次数逐条加入 `EXCEPTIONS`，填写仓库相对路径 `file`、检查输出的原样片段 `snippet` 和理由 `reason` |
| `errorDisplayAudit.test.ts` | Vitest 要求扫描超过 100 个文件。直接显示报错原文、将其传给 `t()` 或保留失效例外都会让测试失败。用例覆盖别名、局部函数、状态更新与例外匹配 |


### 课程批处理

| 文件 | 职责 |
| --- | --- |
| `lecture_batch.py` | 标准库 CLI（`uv run scripts/lecture_batch.py MANIFEST`）：按 manifest 逐讲对运行中的本地栈（`--api` 依次取参数、环境变量 `SKIPLEC_API`、默认 `http://localhost:8088`，末尾带不带 `/api` 均可，可选 `--token`）补充已有笔记或生成新笔记，`provider` 默认为空，使用服务端派发时的默认 Endpoint |

manifest 字段：`output_dir`（支持 `~`）、`lectures[]` 的 `id`、`title`、`action`（`enrich`/`generate`/`skip`）、`skiplec_task`、`slides_pdf`。音频取 `<output_dir>/<id>/` 下唯一的 `.m4a/.mp3/.wav/.mp4`；无音频、多个音频、未知 action、`skip`、generate 缺 PDF 或 enrich 缺 `skiplec_task` 的讲次报告后跳过。

- `enrich`：`POST /file_parser/recording`（`task_folder=skiplec_task`、`selected_sources=transcript`）→ 轮询 → `POST /file_parser/notes/{task_folder}/enrich`（`--force`、`--language` 可选）→ 轮询，打印 `backup_path` 与每章状态；409 “already enriched” 记为 skipped。
- `generate`：新建 `YY-MM-DD-HH-MM-xxxxxx` 任务目录 → `POST /file_parser/slides` 与 `POST /file_parser/recording` 共用该目录 → 轮询两个任务 → `POST /file_parser/generate-note`（`mode=chaptered`，不带大纲审阅，直接完整生成）→ 轮询。
- 选项：`--only ID...`、`--dry-run`（打印计划，不发请求）、`--model`（笔记生成与丰富）、`--parse-model`（`/file_parser/slides` 与 `/file_parser/recording` 的解析模型，缺省同 `--model`）、`--poll-interval`、`--timeout-min`。有失败讲次时退出码非零。
- 结果写入 `<manifest stem>.results.json`（`id → {action, status: done|skipped|failed, task_folder, task_ids, backup_path?, message}`），与已有文件合并，已 `done` 的条目不会被 `skipped` 覆盖；manifest 本身只读。
- 测试：`python3 scripts/tests/test_lecture_batch.py`（假 opener，无网络）。

### Skiplec CLI

`pnpm skiplec <note|paper> ...` 或 `npm run -s skiplec -- daemon <start|stop|status>`（`node scripts/skiplec.mjs`）让 agent 对运行中的本地栈（local 模式，无登录）跑 ParseNote / PaperReader 全流程并把结果写入磁盘，或控制宿主机上的 Skiplec daemon。`daemon` 只依赖 Node ≥ 22.18 与 npm：入口用 Node 内置类型剥离直接加载 `scripts/skiplec/args.ts` 与 `scripts/skiplec/daemon.ts`；`note`、`paper` 经 `vite-node scripts/skiplec-cli.ts` 运行，缺少 `node_modules` 时提示先在仓库根目录运行 `npm ci`。运行时用 `pnpm -s skiplec ...`：`-s` 关闭 pnpm 的命令回显。密钥优先放环境变量 `SKIPLEC_API_KEY`（或 `--api-key-env NAME` 指定的变量），不进入 argv 与 shell 历史；CLI 在所有输出中把已知密钥替换为 `***`。

| 文件 | 职责 |
| --- | --- |
| `skiplec.mjs` | Node 入口：`daemon` 在版本检查后动态加载 daemon 模块，其余子命令在同一进程里经 vite-node 运行 `skiplec-cli.ts` |
| `skiplec-cli.ts` | vite-node 入口：接 SIGINT/SIGTERM（第一次信号中止请求并等清理完成，第二次立即退出），调用 `main`，写 stdout 摘要并以退出码结束 |
| `skiplec/args.ts` | 参数解析、默认值、`--help` 文本 |
| `skiplec/client.ts` | 为 `@skiplec/client` 和专用 REST 路由提供 fetch、取消与重试，负责 multipart 上传、任务轮询、admin 校验与临时 Endpoint 的创建和清理 |
| `skiplec/daemon.ts` | 用 `node agent-connector/dist/cli.js <action>` 控制宿主机 daemon；`start` 在 `node_modules` 缺失或 `package-lock.json` 更新时先安装并每次构建，`stop`/`status` 在构建产物存在时直接使用；转发信号并返回子进程退出码 |
| `skiplec/main.ts` | 分发 `note`/`paper`，解析前建立密钥脱敏，admin 校验，endpoint 生命周期，退出码映射 |
| `skiplec/note.ts` | ParseNote 流程与 `pdf`/`html`/`md`/`pages` 产物 |
| `skiplec/paper.ts` | PaperReader 流程：上传、翻译块 ID 筛选、逐块请求与导出 |
| `skiplec/chrome.ts` | 用 Playwright 的 Chrome 把离线笔记 HTML 渲染成 PDF |
| `skiplec/output.ts` | jsdom 全局、输出目录分配（目录非空时加 `-2`、`-3` 后缀）与安全文件名 |
| `skiplec-cli.test.ts`、`skiplec/client.test.ts` | Vitest（假 fetch、假 spawn，无网络），随 `pnpm test` 运行 |

```bash
export SKIPLEC_API_KEY="$MODEL_API_KEY"
pnpm -s skiplec note --audio lec.m4a --subtitle lec.vtt --slides lec.pdf \
  --base-url https://llm.example/v1 --model claude-sonnet-5-5
pnpm -s skiplec paper --pdf paper.pdf --mineru-json paper.json \
  --base-url https://llm.example/v1 --model claude-sonnet-5-5 --format md,pdf
npm run -s skiplec -- daemon status
```

`note` 与 `paper` 通过 [TypeScript 客户端](../sdk/README.zh-CN.md) 调用已登记的 Operation。下表中的 REST 路径相对于 `/api`。

| 命令 | 步骤 | 调用方式 |
| --- | --- | --- |
| 两者 | 校验管理员身份、创建与删除本次运行的 Endpoint | REST `/auth/me`、`/config/endpoints`、`/config/endpoints/{id}`、`/html_notes/trash/endpoint/{id}` |
| `note` | 上传课件、录音和可选字幕 | REST `/file_parser/slides`、`/file_parser/recording` |
| `note` | 启动整篇笔记生成 | REST `/file_parser/generate-note` |
| `note` | 轮询解析和生成任务 | Operation `job.get`，传入每个任务的 `job_id` |
| `note` | 读取正文 | `GET /html_notes/task/{id}/content`，取响应的 `content` 字段 |
| `note` | 读取页面分析 | `GET /html_notes/task/{id}/file/{dir}/all_pages.json`，`dir` 取 `slides_img` 和 `frames` |
| `note` | 读取 PDF 清单，下载 PDF 与本地图片 | REST `/html_notes/task/{id}/pdf-manifest`、`/html_notes/task/{id}/file/{path}` |
| `paper` | 上传 PDF 和 MinerU JSON | REST `/paper_reader/upload` |
| `paper` | 读取版面、翻译设置与已有译文 | REST `/paper_reader/task/{id}/mineru-layout`、`/paper_reader/settings/translation-options`、`/paper_reader/task/{id}/translations` |
| `paper` | 翻译缺少译文的块 | Operation `paper.translate_blocks`，每次传一个块 ID |
| `paper` | 导出内嵌图片的 HTML 或渲染 PDF | REST `/paper_reader/export/html`、`/paper_reader/export/pdf` |

通用参数（两个子命令）：

| 参数 | 说明 |
| --- | --- |
| `--base-url`、`--model` | 必填：OpenAI 兼容端点、全流程使用的模型 |
| `SKIPLEC_API_KEY`、`--api-key-env NAME`、`--api-key` | 密钥来源：`--api-key` 或 `--api-key-env`（二选一，同时给出报用法错误），缺省读 `SKIPLEC_API_KEY`；推荐环境变量 |
| `--output <dir>` | 默认 `~/Downloads`；结果写入 `<dir>/<安全标题>/`（目录已有文件时用后缀目录） |
| `--format a,b` | 逗号列表，默认该子命令的全部格式 |
| `--title` | 默认取输入文件名（note 取音频、paper 取 PDF） |
| `--api <url>` | local 模式栈的 API，依次取 `--api`、环境变量 `SKIPLEC_API`、默认 `http://localhost:8088/api`；缺 `/api` 时自动补。CLI 面向 local 模式栈，请求不带认证头；目标主机不是 localhost 时打印警告 |
| `--timeout-min`、`--poll-interval` | 每个后端任务的等待上限（默认 120 分钟，最小 0.01）与轮询间隔（默认 10 秒，最小 1 秒） |

`note` 和 `paper` 面向本地栈的管理员账户。CLI 先读 `GET /api/auth/me` 校验角色，再用 `POST /api/config/endpoints` 创建本次运行的临时连接 `cli-<8 位随机 hex>`（`driver=openai_chat`、`is_active=false`）。每次模型调用都传入该 ID 和模型。运行结束、失败或收到首次 SIGINT/SIGTERM 时，CLI 删除本次运行的临时连接；中断时 `note` 先对已知的笔记任务调用 `POST /api/file_parser/task/{id}/cancel`（已完成的任务后端会忽略），之后 CLI 依次调用 `DELETE /api/config/endpoints/{id}` 和 `DELETE /api/html_notes/trash/endpoint/{id}`，连同 Key 彻底删除。清理遇到 404 视为已清除，其他失败会在 stderr 提示剩余操作。创建时若 ID 与废纸篓条目冲突，保留原条目。

`daemon`：`npm run -s skiplec -- daemon <start|stop|status> [--port <n>]` 控制宿主机上的 Skiplec daemon（实现与行为见 `agent-connector/README.md`）。`--port` 取 1–65535 的整数，缺省时使用 daemon 默认端口。CLI 以 `node agent-connector/dist/cli.js <action> [--port <n>]` 启动子进程，继承 stdio 与完整环境变量，等待退出并把子进程退出码作为 CLI 退出码（`status` 在 daemon 未运行时退出码 1）；收到的 SIGINT/SIGTERM 转发给子进程。`start` 在 `node_modules` 缺失或 `package-lock.json` 比安装时写入的 `.package-lock.json` 新时先运行 `npm --prefix agent-connector install --no-audit --no-fund`，然后每次运行 `npm --prefix agent-connector run build`；`stop` 和 `status` 在构建产物存在时直接使用，缺失时才安装并构建。构建输出转到 stderr，安装或构建失败时以退出码 1 结束并给出错误，且不启动 daemon。升级后旧版本 daemon 仍在运行时，`start`/`status` 按握手响应说明运行中的是旧版本并给出 `npm run -s skiplec -- daemon stop` 再 `start` 的命令；新版 `stop` 能停止旧版本 daemon。`daemon` 不需要 `--base-url`、`--model` 或 API key，也不访问 Skiplec API、不做 admin 校验。

`note`：`--audio` 必填，`--subtitle`（`.vtt`/`.srt`，提供后跳过语音转写）、`--slides`（PDF）、`--parse-model`（`/file_parser/slides` 与 `/file_parser/recording` 的模型，缺省同 `--model`）可选。流程：新建 `YY-MM-DD-HH-MM-xxxxxx` 任务目录 → `POST /file_parser/slides`（有幻灯片时）与 `POST /file_parser/recording`（`selected_sources=transcript`，有字幕时带 `subtitle_file`，否则后端用设置里选好的转写服务）共用该目录 → 轮询 → `POST /file_parser/generate-note`（`mode=chaptered`，不带大纲审阅，直接完整生成）→ 轮询。

| `--format` | 产物与来源 |
| --- | --- |
| `pdf` | `note.pdf`：笔记正文用离线阅读器模板渲染，经 Playwright 的 Chrome（headless，缺 Chrome 时用 Playwright 浏览器）打印，只保留笔记列 |
| `html` | `note.html`：与 UI 下载同一个单文件离线阅读器（`vite.offline.ts` 的 `buildOfflineNoteTemplate`），内嵌笔记 Markdown、全部图片与 `pdf-manifest` 中的 PDF |
| `md` | 将正文接口的 `content` 写入 `note.md`，按相对路径保存笔记引用的本地图片 |
| `pages` | 将 `slides_img` 和 `frames` 下的 `all_pages.json` 分别写入 `pages/slides_img_all_pages.json` 和 `pages/frames_all_pages.json`。文件路由返回 `{}` 时记录 `no <dir>/all_pages.json produced` 并跳过该文件 |

导出需要完整文件，CLI 通过笔记正文和文件路由读取，产物待登记时也能导出已写入的文件。`artifact.get` 用于内联查看已登记的产物，仅在大小已知且不超过 5 MiB 时附带内容。

笔记中的外部 Markdown 图片（`http(s)`，15 秒超时，单张上限 20 MB，不带凭据与 Referer）内嵌进 `html`/`pdf`；协议不符、超时、超限或请求失败的图片保留原链接并在 stderr 给出 warning。

`paper`：`--pdf` 与 `--mineru-json` 必填。MinerU 解析 JSON 由调用方提供，与网页上传一致（PDF/JSON 配对，两者以 PDF 基名上传）。`--target-language` 默认 `zh-CN`；`--language-mode` 取 `translation`（默认）、`both`、`source`（`source` 不调用翻译）。流程：`POST /paper_reader/upload` → `GET /paper_reader/task/{id}/mineru-layout` → 按后端给出的 `isTranslatableText` 与 `translationSkipKind` 标记跳过不可翻译块（硬跳过始终跳过，只有软跳过在 `translate_mineru_non_translatable_text` 开启时绕过），表格按单元格与设置阈值抽取翻译单元。块 ID 去重后跳过已有译文，逐块顺序调用 `paper.translate_blocks`（`block_ids: [id]`，每块最多尝试 4 次）。收到 `details.paid === true` 的 `OperationError` 时立即停止本次运行并说明这次模型调用可能已计费、因此未自动重发，重新运行同一条命令会从缺少的块继续；其他失败仍自动重试。对响应中 `failures` 列出的块，CLI 记录 `block <id> was not translated: <原因>` 后继续处理下一块。结束后汇总失败块数，用 `frontend/lib/paperReaderExport.ts` 生成 Markdown/HTML，失败块保留原文。

| `--format` | 产物与来源 |
| --- | --- |
| `md` | `paper.md`：`buildPaperReaderExportMarkdown` |
| `html` | `paper.html`：`buildPaperReaderExportHtml` 的结果经 `POST /paper_reader/export/html` 内嵌图片 |
| `pdf` | `paper.pdf`：同一份 HTML 经 `POST /paper_reader/export/pdf` 服务端渲染 |

输出：结果写入 `<output>/<安全标题>/`，该目录已有文件时写入 `<安全标题>-2`、`-3`……；stderr 为进度行，stdout 为 JSON 摘要 `{command, task_id, output_dir, files}`，`output_dir` 是最终目录。用法错误退出码 2，后端或流程失败退出码 1 并在 stderr 给出后端错误信息，SIGINT/SIGTERM 退出码 130；参数解析阶段的错误只回显 flag 名，6 个字符及以上的已知密钥在所有输出中以 `***` 替换；日志中的图片 URL 只保留 origin 与路径。

测试：`pnpm exec vitest run scripts/skiplec-cli.test.ts scripts/skiplec/client.test.ts`。

`frontend-unit` 中的 `viteProxy.test.ts` 用 Vite 和本机 HTTP 服务验证 `/api` 与 `/my-app-storage` 请求保留浏览器的 `Host`、`Origin`、路径和查询参数。

### tests/


contracts 阶段并行运行以下测试：

- `test_ci.sh` 检查公开阶段分派、失败聚合、前端单元测试与浏览器 smoke、后端镜像与测试栈、支持镜像 digest 和 agent-connector 依赖安装。
- `test_ci_images.sh`：多个 checkout 并行构建、冒烟并清理各自镜像；失败、收到 INT 或 TERM，或清理中收到信号后不留下本次容器和镜像，`ci-local.sh` 中断也等子进程清理。
- `test_check_migrations.py`：已合入的 Alembic 迁移和编号 SQL 文件被修改或删除时失败。
- `test_secret_scan.sh`：tracked 凭据检测。
- `test_page_origins.sh` 在隔离的 Nginx 容器中检查页面、API 和对象存储的 `Host` 与 `Origin`、403 提示、允许名单及签名请求转发。
- `test_compose_data_isolation.sh`：local 与测试栈的项目和卷隔离、只读测试源码与临时存储、对象存储的镜像、凭据、端口与安全参数。local 和 local-dev 默认只绑定 `127.0.0.1`，IPv6 叠加文件另绑定 `[::1]`。检查 `SKIPLEC_ALLOWED_ORIGINS` 的默认值和传递、同源签名路径，以及改端口后 web 仍代理开发端口 8010 和 9000。local 的 backend 与 worker 的 `command` 分别以 `uvicorn` / `celery` 开头。升级用的 Endpoint 变量和旧转写变量只传给一次性的 `migrate`。`migrate` 通过可选的 `env_file` 读取 Compose 目录的 `.env`，临时副本带旧转写变量和非本地 `APP_MODE` 时 `APP_MODE` 仍为 `local`，没有 `.env` 时配置照常有效。local 栈的 `migrate` 以数据卷提供 `/app/backend/data` 并只读挂入检出的 `backend/data` 作为 `/host/checkout-data`，`migrate`、backend 与 worker 使用 `pull_policy: never`，共用本机构建的镜像，`backup` 以只读 bind 挂入检出的 `backend/data` 作为 `/data/checkout`，`restore` 以可写 bind 挂入。`restore-check` 只读挂入三个数据卷，数据库和对象存储等它通过后启动。
- `test_backup.sh`：`deploy/backup.sh` 的数据卷备份与恢复往返、归档权限与排除 `.restore`。首次升级前没有导入标记且有检出目录时归档含 `checkout`（排除 `checkout/.gitkeep`）且不改动数据卷，恢复并入 `app`、保留内容与权限并写入导入标记，之后启动不补入归档外的文件。有标记或没有检出目录时归档不带 `checkout`。恢复途中收到 SIGTERM 或 SIGKILL 后，备份和启动检查都拒绝，用原归档重试成功；重试在替换前再次失败时，卷仍标为未完成；解包失败时数据保持原样；备份与恢复互斥。`--with-checkout` 还原检出目录并保存现有内容，旧版改写后再次升级得到最新文件。数据库运行中以及损坏或缺失归档时拒绝操作且不改动数据。
- `test_import_checkout_data.sh`：`backend/scripts/import_checkout_data.sh` 首次导入检出目录的文件并保留权限与时间、跳过 `.gitkeep`，同名文件以检出目录为准，卷里独有的文件保留，250 字节的文件名可导入，标记后不再导入；目标不可写或源文件不可读时不写标记且修复后重试成功，半成品在下次运行时清理，源与目标为同一目录时直接退出且不写标记。
- `test_heavy.sh`：测试名额的内存准入、前端两个名额与 6 GB 下限、与直接 `flock` 的命令共存、并发启动、小范围 vitest 的判定与退出码，久等的命令优先，一条命令按空闲内存拆成几份。
- `test_backend_test.sh`：后端测试被中断时停掉 Docker 客户端，只删除自己和主人已退出的测试栈；带 `-pid` 名称的其他 Compose 项目原样保留。
- `test_create_bucket.sh`：建桶脚本在建桶失败、凭据缺失或匿名可读时非零退出。
- `test_local_start_entrypoints.sh`：用隔离的 git 与 Docker 命令核对文档中的本地启动示例。
- `test_upgrade_commands.sh`：用隔离的 git 与 Docker 命令执行两份根 README 和 `deploy/README.md` 的升级、恢复命令，备份或恢复失败时命令停下，应用保持停止。
- `contract_agent_connector`：在 `agent-connector/node_modules` 缺失、缺少 `.package-lock.json` 或 `package-lock.json` 更新时运行 `npm ci`，然后运行 `npm --prefix agent-connector test`（协议、Provider 适配器、daemon 与沙箱测试）。

业务测试位于 `frontend/`、`backend/tests/` 与 `e2e/`。

## 接入

### 按改动选择 CI

```bash
./scripts/ci.sh contracts
./scripts/ci.sh frontend
./scripts/ci.sh frontend-unit
./scripts/ci.sh frontend-browser
./scripts/ci.sh backend
./scripts/ci.sh build
./scripts/ci.sh containers
./scripts/ci.sh all
WORKBENCH_SCENARIOS="layout paper-layout" WORKBENCH_REPEAT=2 ./scripts/ci.sh scenarios
```

本机单独重跑 `frontend-unit` 和 `frontend-browser` 用 `./scripts/ci-local.sh frontend-unit`、`./scripts/ci-local.sh frontend-browser`。

| 阶段 | 覆盖 |
| --- | --- |
| contracts | Shell/Python 编排、页面来源检查、数据隔离与备份、工作流 lint、文档、历史迁移、前端构建上下文、agent-connector daemon 测试 |
| frontend | ESLint（加载 `scripts/eslint-rules` 的 `plugin-boundary` 规则检查前端插件边界，现存例外见 `scripts/eslint-rules/plugin-boundary.json`）、TypeScript、Vitest coverage 并行。随后依次运行 Chat 模型、PDF、离线导出、[工作台](../e2e/README.zh-CN.md#工作台冒烟测试)（按空闲内存分成 1–3 组并行，不带 `--built`）和工具栏账号隔离浏览器测试 |
| frontend-unit | 申请前端名额，并行运行 ESLint 与 TypeScript，再直接运行带 coverage 和两个 reporter（`default` 与 `scripts/vitestProgress.ts`）的 Vitest，输出实时写入日志；lint 或 typecheck 失败时仍运行 Vitest 并汇总失败。`VITEST_MAX_THREADS` 默认取核数、`VITEST_MIN_THREADS` 默认 1，已设置的环境变量优先 |
| frontend-browser | 申请前端名额，按与 `frontend` 共用的顺序运行 5 个浏览器 smoke，工作台 smoke 传 `--built` 使用 Vite 构建产物；失败的场景重跑一遍以录制 trace 和录屏 |
| backend | 隔离 Compose pytest、Ruff、mypy baseline、`lint-imports`（按 `backend/.importlinter` 检查插件边界，现存反向依赖逐条列在清单里）、`pip check`、Celery Redis transport 冒烟 |
| build | `npm run build` 构建 Vite React 应用，Node 堆上限见 `package.json` |
| containers | 并行检查 support（Compose 配置与凭据扫描）、backend、frontend。前端检查 Nginx 和 PDF.js，见[容器镜像隔离](#容器镜像隔离) |
| all | 并行运行 contracts、frontend、backend、build、containers 和已登记的扩展阶段，等待全部完成并聚合失败 |
| scenarios | 单独运行工作台场景重复测试，按一个工作台组的内存用量申请前端名额 |

`Ctrl+C` 清理子进程。


### 容器镜像隔离

`ci.sh` 每次运行把镜像构建到自己的仓库名 `skiplec-ci-run-<进程号>-<随机数>` 下，冒烟只使用这些镜像。直接运行和 `ci-local.sh` 都经过这里，所以多个 checkout 可以同时检查。成功、失败或收到 INT、TERM、HUP 后，脚本删除本次的容器和镜像标签，保留构建缓存。进程被 SIGKILL 时镜像会留下，用 `docker image ls 'skiplec-ci-run-*'` 查看。

`frontend`、`frontend-unit`、`frontend-browser` 与 `containers` 阶段先用 `heavy.sh` 的 `acquire_slot` 各申请一个 frontend 名额，限制同时运行的数量。前三个阶段的申请量是 `heavy.sh` 的 `FRONTEND_PEAK_MB`（工作台分组经 `slot_parts` 在其中登记合并后的峰值），`containers` 阶段是 `ci.sh` 里的 `CONTAINERS_PEAK_MB`。单个 `container-*` target 直接运行。

### 后端隔离与本地恢复

本机 backend 使用 [独立测试栈](../deploy/docker-compose.test.yml)，项目名为 `skiplec-test-<checkout>-pid<进程号>`，多个 checkout 可以同时运行。测试栈的网络带 `skiplec.backend-test` 标签。缺少 backend-test 镜像时先构建，再取得一个后端名额、清理带该标签且进程已退出的旧项目，然后启动 test dependencies（对象存储是固定 digest 的 SeaweedFS 镜像，`createbuckets-test` 经 `deploy/create-bucket.sh` 建私有桶），多进程 pytest、Ruff、mypy、`lint-imports` 边界检查、`pip check`、worker Redis transport 冒烟并行。`lint-imports` 使用 `backend/.importlinter`：`app.kernel` 不直接引用 `app.vibe_study` 与 `app.cheatsheet`，`app` 不引用 `plugins` 包，两个第一方插件包只被自身引用；现存反向依赖逐条列在 `ignored_imports` 里，清单中失效的例外使检查失败。源码只读，数据库/对象/Redis/app/log/tool-cache 临时化；coverage 保存在测试容器 `/tmp/htmlcov`、`/tmp/coverage.xml`。

结束、失败或中断后清理测试项目。`ci.sh` 在本机默认用 `docker-compose.local.yml` 与 `docker-compose.local-dev.yml` 恢复 `skiplec-local`；任意 worktree 使用的入口 `scripts/ci-local.sh` 保持该栈原样，需要恢复时设 `SKIPLEC_RESTORE_LOCAL_AFTER_TESTS=true`。用 `ci.sh` 只运行隔离测试：

```bash
SKIPLEC_RESTORE_LOCAL_AFTER_TESTS=false ./scripts/ci.sh backend
```


本机和公开版 GitHub 工作流使用 Compose build，标签为 `skiplec-ci:backend-test-<依赖哈希>`。日常只跑 pytest 时用 `scripts/backend-test.sh`，见[测试地图](../docs/testing.zh-CN.md#与其他工作并行运行测试)。`backend/tests/shared/test_s3_local_integration.py` 在测试桶上验证对象存储合同：匿名与错误密钥拒绝、覆盖写、分段读取、分页、批量删除、复制与预签名上传下载。

### 镜像与浏览器证据

```bash
./scripts/ci.sh container-support
./scripts/ci.sh container-backend
./scripts/ci.sh container-frontend
```

浏览器 smoke 的命令与参数见 [e2e](../e2e/README.zh-CN.md)。


## 验证

```bash
./scripts/ci.sh contracts
```
