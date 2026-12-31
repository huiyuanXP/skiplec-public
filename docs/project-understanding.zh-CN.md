# Skiplec 系统架构

[English](project-understanding.md) · 简体中文

本文描述系统机制。阅读入口见[文档导航](README.zh-CN.md)。

## 系统边界

Skiplec 将用户材料解析成中间产物，再生成笔记；阅读、编辑、引用、问答和导出复用这些产物。前端负责工作台状态、编辑和时间线展示。后端负责身份、材料归属、持久化、任务分派、Chat 回合、模型网关与用量统计。

| 边界 | 入口 | 职责 |
| --- | --- | --- |
| 应用路由 | `frontend/App.tsx`、`frontend/index.tsx` | 账户加载、权限、页面导航、全局 provider |
| API | `backend/app/main.py` | 路由聚合、CORS、异常、健康与运行环境 |
| 持久用户文件 | `backend/app/shared/path_helper.py` | app data root 下的用户/任务文件及对象存储访问 |
| 产物索引 | `backend/app/kernel/artifacts.py`、`backend/app/persistence/artifacts.py` | 任务目录 workspace 的不可变产物版本、head、内容引用、旧格式迁移与双后端存储 |
| Agent 会话 | `backend/app/agent_sessions/`、`backend/app/chat/` | 回合派发、事件续读、停止、Chat 上下文和消息树 |
| 任务执行 | `backend/app/document_parsing/execution.py` | 运行时选择、解析/生成分派、取消与重试 |
| 数据库 | `backend/app/core/db.py`、`backend/app/persistence/` | SQLAlchemy 与 Data API 适配、事务和用户作用域 |
| 模型网关 | `backend/app/gateway/` | Endpoint 授权、协议适配、能力检查、`call_id`、兼容端点与调用目录 |
| 模型配置 | `backend/app/llm/` | Endpoint、Agent Provider 注册表、Profile、按用途默认与 `GPTHandler` 门面 |

## 交互学习

Vibe Study 的讲解与分支在浏览器中运行 `pi`，通过 `/api/chat/pi/api/stream` 调用模型，经 TypeScript SDK 读取课件。复述和自测由服务端判定。笔记与知识点分别拥有学习树，选区创建分支，追问追加到所属卡片。服务端以用户和树为边界校验版本，完整内容经统一文件服务保存，删除标记存数据库。分支、移入废纸篓和恢复操作按树串行化。见 [学习树存储](../backend/app/vibe_study/README.zh-CN.md) 和 [模型交互](../frontend/agents/vibeStudy/README.zh-CN.md)。

## 运行时组成

| 环境 | 计算与调度 | 数据 | 权威入口 |
| --- | --- | --- | --- |
| 本地个人实例 | Nginx + FastAPI + Celery workers | PostgreSQL、Redis、SeaweedFS | [local Compose](../deploy/docker-compose.local.yml)、[本地模式](local-mode.zh-CN.md) |
| 隔离测试栈 | `backend-test` 运行 pytest | 独立的 PostgreSQL、Redis 与对象存储 | [test Compose](../deploy/docker-compose.test.yml)、[测试地图](testing.zh-CN.md) |

本地 Compose 使用 `APP_MODE=local`、SQLAlchemy、Celery 和进程内 Agent 回合（`AGENT_TURN_BACKEND=inprocess`）。运行开关定义在 `backend/app/core/config.py`，调用者通过 facade 选择适配器。


## 账户与所有权

1. `AuthProvider` 在本地构建中使用 `DeveloperAuthProvider`。
1. `CurrentUser` 将身份、角色与服务端控制的 storage owner 交给路由。持久文件通过用户路径工具和 `UniversalFileHandler` 处理；数据库查询限定账户/owner。
1. `APP_MODE=local` 使用 `ensure_local_user()` 建立 `local_user`，个人实例免费：网关只写 `usage_events`。

`/api/auth/warmup` 探针固定 `SELECT 1`，返回 `ready` 或 `warming`。`/api/health` 只表示服务健康，数据库就绪由 warmup 探针和业务读操作确认。

模块合同见 [auth](../backend/app/auth/README.zh-CN.md)，领域词汇见 [CONTEXT](../CONTEXT.zh-CN.md)。

## Operation 调用

应用启动时由 `backend/app/operation_catalog.py` 加载各领域的声明。[内核](../backend/app/kernel/README.zh-CN.md#operation)统一校验输入、权限与目标归属。`POST /api/operations/{name}`、已接入的领域路由和 [Skiplec MCP server](../backend/app/mcp_server/README.zh-CN.md) 共用 `execute_operation`。MCP 按个人、Run 或会话令牌的权限提供工具和产物资源。[SDK](../sdk/README.zh-CN.md) 从同一份契约生成 TypeScript 和 Python 调用类型，Vibe Study 的浏览器文档工具与 [skiplec CLI](../scripts/README.zh-CN.md#skiplec-cli) 共用 TypeScript 客户端。CLI 通过该客户端查询任务和翻译论文块，通过笔记正文和文件路由导出完整正文与页面分析。

## 材料 → 解析 → 笔记

```text
NewNoteDialog / PaperReaderUploadDialog
  → 上传会话或上传 API，验证用户与材料
  → 用户任务目录中的原件、TaskJob
  → execution facade 按运行时分派
  → 幻灯片 PDF 页面 / 视频帧 / 音频抽取
  → 图像分析 / STT / 中间描述
  → checkpoint 与状态持久化
  → 笔记生成：POML + 模型流 / 后台生成任务
  → UniversalFileHandler 保存正文与产物
  → 前端轮询/流事件、清单刷新、打开笔记
```

- 解析入口在 `backend/app/document_parsing/`：`slides_processor.py`、`recording_processor.py`、`processors.py` 分别处理幻灯片、录音/视频与笔记生成编排；论文解析由 [paper_reader](../backend/app/paper_reader/README.zh-CN.md) 的 `parse_job.py` 经 [gateway](../backend/app/gateway/README.zh-CN.md) 的 `mineru_batch_parse_pdf` 调用 MinerU。录音任务由 `recording_processor.py` 编排两条独立管线：`screenshot_pipeline.py`（ffmpeg 每 30 秒抽帧 → phash 去重 → 描述保留帧）与 `transcript_pipeline.py`（MP3 转换 → STT 或字幕），请求的 `selected_sources` 决定运行哪几条；每种任务的参数由 `task_specs.py` 定义一次，写入 `result.workflow`，任务执行与重试经同一读取函数取用。
- 后端通过 `app.shared.pdf` 调用 PDFium（pypdfium2）读取 PDF、提取文字、渲染课件和论文页图。PDFium 打开文件时若报告格式错误，系统会用 pikepdf（qpdf）在内存中重建 PDF，再交给 PDFium 读取。论文导出由 WeasyPrint 和 Pango 将 HTML 排版为 PDF。渲染镜像提供文泉驿微米黑，用于原文未嵌入字体的中日韩文字。许可证见[第三方声明](../backend/THIRD_PARTY_NOTICES.md)。
- `celery` 后端由 `default_queue`/`video_queue` worker 完成解析和生成。
- STT 经 `backend/app/transcription/`：自部署版用用户在 Settings → Models → Transcription（设置 → 模型 → 录音转写）选择的连接、模型和语言（存 `transcription_settings`），经 gateway 的 `stt` 能力调用；录像转写按块调用上游，每块成功后保存到任务目录的 `.artifacts/transcript_chunks/`，失败、取消或进程被杀后重试只调用没有结果的块，整段字幕保存后清理；笔记读取时 `chaptered/transcript.py` 把 VTT / SRT / Whisper JSON / 纯文本统一成 `TranscriptSegment`。
- 图像描述与笔记生成在 `backend/app/note_generation/`，产物可用于断点重试与增量跳过。
- 各阶段输出同时登记为产物：`app.kernel.artifacts` 的 `ArtifactStore` 以任务目录为 workspace，在 `artifacts` / `artifact_heads` 表记录 version、内容引用、schema 版本、状态（`staged`/`accepted`/`rejected`/`superseded`）、producer、输入血缘与参数哈希；内容经 `UniversalFileHandler` 存到 `.artifacts/structured/`（每次写入新文件）或 `.artifacts/blobs/`（页图/帧按 sha256 去重）；来源文件与 `recording.audio` 以 reference 指向原任务 key 并记录 sha256 与大小，不复制。每次写入是不可变新版本，head 指向当前 accepted 版本，批量写入在一个事务内完成；SQLAlchemy 与 Data API 通过同一接口访问，迁移分别是 Alembic `f1a2b3c4d5e6` 与 `persistence/sql/0037_artifacts.sql`。页图、页面解析（`all_pages.json` 是 head 的镜像，幻灯片解析直接以 PDF hash 页面键写入一个版本）、帧列表、转写、论文版面与译文、章节草稿与修复中间态、大纲与笔记正文（`note.final`）都登记版本和血缘；流水线通过 `app.kernel.pending_outputs` 的 `register_outputs` 为页面与截图描述、转写、来源索引、提纲、章节和修复终稿先写待登记记录，再登记产物。登记失败时，`settle_outputs` 在生成收尾或读取相关输入前按记录补登记。待登记记录写入和产物登记都失败时抛错。可选产物经 `best_effort_record` 登记，失败时只记 warning。保存正文时 `note.final` 登记失败会回滚正文与版本；旧任务目录在没有相关 head 时扫描登记，旧 schema 在读取时迁移。系统保留全部帧文件并给出全部/选中两份列表，只描述、只索引 `selected` 帧。账户导出跳过 `.artifacts/` 派生内容并导出索引数据，彻底删除任务/论文和账户时按 workspace 清理索引行。详情见 [kernel](../backend/app/kernel/README.zh-CN.md)。
- `taskRecovery.ts` 结合活跃任务与 unfinished folders 恢复状态；生成中的任务继续轮询。
- 删除任务目录的生命周期与生成保存相协调，文件归属、取消和迟到写入收口由后端完成。

接口与失败边界见 [document_parsing](../backend/app/document_parsing/README.zh-CN.md)、[note_generation](../backend/app/note_generation/README.zh-CN.md)、[HtmlNotes](../frontend/pages/HtmlNotes/README.zh-CN.md)。

## 笔记读写与检索

`notes/routes.py` 聚合笔记清单，`folder_routes.py` 维护文件夹与排序；`crud_routes.py` 读取和保存正文，用 `version` 处理并发编辑（不匹配返回 409）。分享、媒体重连由 `share_routes.py` 承担，文件与导出由 `export_routes.py` 承担。课程（`course_routes.py`）是顶层容器：`courses` 属于用户，`task_jobs.course_id` 与 `note_folders.course_id` 引用它（NULL 为未分类），先修关系存于 `course_prerequisites`，与展示顺序 `sort_order` 分离；`course_store.get_course_store()` 按 `PERSISTENCE_BACKEND` 返回 SQLAlchemy 或 Data API 实现，路由只面对这一个接口，先修边写入在同一事务里锁定用户课程后用 `shared/prerequisite_graph.py` 的 DFS 校验（知识点先修边共用同一份）。模块细节见 [notes](../backend/app/notes/README.zh-CN.md)。

Markdown 在 `NoteContentPanel` 转换后进入 `TiptapEditor`；自动保存、内容切换和卸载刷新由编辑器 hooks 管理。引用、MinerU block、公式、表格和图片路径通过 editor extensions 与 Markdown converter 保持。PDF 和 citation events 连接阅读器及正文。

统一搜索由 `components/GlobalSearch` 调用 `/api/search`。服务端在 `unified_search_routes.py` 按用户和筛选条件分派至 `search_sources.py`，各组保留独立游标、状态和重试入口。笔记组与 `/api/html_notes/search` 共用 `search_backfill.py`、`search_index.py` 及用户持久索引。会话组按文档归属解析目标，论文组复用阅读器的可见清单。详见[搜索接口](../backend/app/notes/README.zh-CN.md#搜索)。已有材料分批补建，写入、生成、导入、改名和删除同步更新索引。SQLAlchemy/Alembic 与 Data API SQL 使用各自迁移入口，已应用版本分别记录在 `alembic_version` 与 `schema_migrations` 表。

## 知识点与掌握度

笔记里的术语成为用户的知识点（`backend/app/learning/`）。正文加载时前端把可见文本发给 `/api/knowledge/match`，后端用同一个文本定位核心（`source_match.py`）在用户的知识点里做整词匹配，零模型成本；返回的偏移由前端映回 DOM Range，用 CSS Custom Highlight API 只绘制掌握度低于 100 的术语，完全掌握的词到复习日也不画高亮。新建知识点保留持有同一术语的原知识点，编辑带读到的内容版本，CSV 导入默认保留已有内容；冲突由用户在对话框里决定。作答来自章末小测、Vibe Study 复述与 Operation `knowledge.record_answer`：前两者的题目、答案与判定由服务端持有（选择题与数值题确定性判分，开放题与复述由模型判定、服务端核对引文后得出对错）；后者由调用方给出题目与答案键，选择题与数值题由服务端判分，开放题采用调用方的判定。`KnowledgeService` 用服务器时间计算掌握度与下次复习，并与作答证据在一个事务里写入；`KnowledgeStore` 协议有 SQLAlchemy 与 Data API 两个实现，按 `PERSISTENCE_BACKEND` 选择。模块合同见 [learning](../backend/app/learning/README.zh-CN.md)。

## 流式问答

`ChatInterface` 通过 `chatHistoryService.startSessionTurn` 向 `POST /api/conversations/{id}/turns` 提交问题、模型和范围。服务端将问题与回合一起写入数据库，首轮同时创建会话。`ChatTurnKind` 沿消息父链读取历史，组合指令、选区与附件。选择多篇笔记或课程时，服务端预取相关摘录。使用当前文档时，服务端绑定阅读位置与工作区，Node 经 MCP 调用[文档工具](../backend/app/chat/README.zh-CN.md#文档读取)。笔记与论文共用正文、页文字和页图，笔记还可查视频帧与转写。

[服务端回合](../backend/app/agent_sessions/README.zh-CN.md)在 `agents/runtime/node/sessionCli.ts` 中运行 `pi`，每轮最多调用模型 8 次。[网关](../backend/app/gateway/README.zh-CN.md)在执行进程内通过回环 HTTP 授权并计量，Endpoint 凭据留在服务端。事件按序号落库，`useChatTurn` 通过 `agentTurns.ts` 订阅 SSE，断线后携带 `after` 续读。切换页面后回合继续，重新打开时从会话详情取得 `active_turn`。完成、失败和停止时，助手消息与回合结果一起提交，分支按 `parent_id` 保存。

[共享层](../agents/README.zh-CN.md) `agents/core` 提供 Agent 构造、步骤映射、模型调用上限与上下文预算。后端 worker 经 `app.shared.agents_bridge.run_agent_stream` 以子进程运行 `agents/runtime/node/cli.ts`，pi-ai 请求只到同进程网关回环地址，使用随机网关令牌；上游 Endpoint 协议与凭据留在后端网关。backend 镜像自带 Node 与 `/app/agents`。笔记渲染检查与定点修复（`note_generation/chaptered/render_check.py`）经 `run_render_check` 调用同目录的 `renderCheckCli.ts` 做 KaTeX 与 Markdown 检查，再把失败块交给带 `render_check`/`edit_block` 工具的 Node agent，该 agent 同样经网关回环环境调用模型。

会话接口与持久化见 [Chat](../backend/app/chat/README.zh-CN.md)。

## Paper Reader

Paper Reader 上传 PDF 后创建 `paper_parse` 任务，经 execution 门面派发给对应运行时的 worker，后者经网关调用 MinerU 云 API 解析并保存与手动上传相同的结构化文档；PDF + MinerU JSON 同时上传时直接校验并保存。`PaperReader` 组合 PDF/正文、选择工具栏、Lens 与聊天；Lens 工作区按用户与论文存服务端并带版本号的乐观并发；翻译接口按用户/任务保存并复用译文，翻译优先使用手动选择的模型与 Endpoint，其次使用服务端为 `translation` 解析的默认值。成果导出复用任务文件与翻译服务。笔记与论文是两个独立子系统：`shared/document_ownership.py` 以 `paper_reader_metadata.json` 判定已上传论文，笔记只包含任务目录根下的 Markdown/HTML 文件；论文库清单、文件路由与 Lens 只处理已上传论文，笔记清单、笔记搜索、课程中的笔记列表、进度和知识地图只处理笔记。

解析产物和访问边界见 [paper_reader](../backend/app/paper_reader/README.zh-CN.md)，界面契约见 [pages](../frontend/pages/README.zh-CN.md)。

## 用量与配置

网关为每次调用写入 `usage_events`，本地实例记录用量，金额为 0。见 [billing](../backend/app/billing/README.zh-CN.md)。

`EndpointConfigContext` 调用 Endpoint 配置 API；后端按用户保存 Endpoint 连接、密钥和模型列表，列表响应使用脱敏信息。`ProfilesContext` 读取 Agent Provider 目录与 Profile：Agent Provider 是 `pi` 或宿主机 daemon 报告的外部 Harness，Profile 是命名的 Provider、Endpoint（仅 `pi`）、模型、Mode、Thinking 与系统提示，按用途默认保存 Profile 引用并在失效时报告原因。所有使用 Endpoint 的模型、STT 与 MinerU 调用经 [gateway](../backend/app/gateway/README.zh-CN.md)：`get_endpoint_config` 授权，模型 Endpoint 的 `driver` 选择 `openai_chat` 或 `openai_responses` 协议，STT 使用 `openai_audio` 或 `mistral_audio` 协议，论文解析的 MinerU 批量端点使用 `mineru_batch` 协议，能力检查拒绝不匹配请求，每次调用记录 `call_id`。兼容 HTTP 端点提供 OpenAI Chat Completions、Anthropic Messages 与 Responses 三种协议，请求校验、用量记录与流总时长上限见 [gateway](../backend/app/gateway/README.zh-CN.md)。Endpoint、Agent Provider 与 Profile 配置见 [llm](../backend/app/llm/README.zh-CN.md)。

## 扩展与验证

每个模块目录的 `README.md` 提供职责、关键文件、public seam、失败边界和测试入口。新增能力沿用户、存储、任务、Agent Provider、Endpoint 和用量统计边界接入。测试由 `scripts/ci.sh` 阶段统一接入，命令和隔离边界见[测试地图](testing.zh-CN.md)。
