# 代码导览

[English](code-tour.md) · 简体中文

这份导览说明 Skiplec 各部分的位置，以及一个请求在代码中如何流转。模块 README 提供英文和中文两版，代码、标识符和注释用英文。要运行应用，请从 [CONTRIBUTING.md](../CONTRIBUTING.zh-CN.md) 开始。

## 组成部分

`deploy/docker-compose.local.yml` 中的本地服务栈包含这些部分：

```text
浏览器（由 frontend/ 构建的 React 应用）
   |
   v
Nginx (web)                     提供构建好的应用，转发 /api 和对象请求
   |
   v
FastAPI 后端 (backend/)         HTTP API、SSE 笔记流、模型网关
   |
   +--> Celery worker (worker-default, worker-video)   上传解析和排队任务
   +--> PostgreSQL (db)          应用数据和任务记录
   +--> Redis (redis)            Celery broker 和任务状态
   +--> SeaweedFS (object-storage)   上传的文件、页图和笔记
   |
   +--> 模型网关 (backend/app/gateway/) --> 在 设置 -> 模型 中配置的模型 API
            |
            +--> 可选的宿主机 Skiplec daemon (agent-connector/, 端口 17890) --> 本地 agent CLI
```

API 和 Celery worker 都会把每次模型、语音和文档解析调用发往网关，由网关解析选定的 Endpoint 或 agent 来源。daemon 是可选的，它让后端可以运行 Claude Code、Codex 这样的本地 agent。

## 各部分的位置

| 目录 | 内容 | 模块 README |
| --- | --- | --- |
| `frontend/` | React 应用。`platform/` 是 Cordis 插件宿主（路由、插槽、目录、可选插件加载器）；`pages/` 放页面和路由；`components/` 放共享 UI；`services/` 放 API 客户端和缓存。 | [frontend](../frontend/README.zh-CN.md)、[pages](../frontend/pages/README.zh-CN.md)、[components](../frontend/components/README.zh-CN.md)、[services](../frontend/services/README.zh-CN.md) |
| `backend/app/` | FastAPI 应用；下面每个包都有自己的 README。 | [backend](../backend/README.zh-CN.md) |
| `backend/app/document_parsing/` | 上传路由、任务状态、幻灯片和录音解析、SSE 笔记流。 | [document_parsing](../backend/app/document_parsing/README.zh-CN.md) |
| `backend/app/note_generation/` | 大纲、章节和单写手笔记的提示词与流水线；`chaptered/` 负责章节并行笔记。 | [note_generation](../backend/app/note_generation/README.zh-CN.md)、[chaptered](../backend/app/note_generation/chaptered/README.zh-CN.md) |
| `backend/app/notes/` | 笔记存储、版本、检查点、搜索、分享和废纸篓。 | [notes](../backend/app/notes/README.zh-CN.md) |
| `backend/app/paper_reader/` | 论文上传、MinerU 解析、按块翻译和导出。 | [paper_reader](../backend/app/paper_reader/README.zh-CN.md) |
| `backend/app/chat/`、`backend/app/agent_sessions/` | Chat API 和资源；agent 回合、租约、停止与恢复。 | [chat](../backend/app/chat/README.zh-CN.md)、[agent_sessions](../backend/app/agent_sessions/README.zh-CN.md) |
| `backend/app/gateway/` | 模型、语音和文档解析调用的唯一出站路径：授权、协议适配器、用量记录。 | [gateway](../backend/app/gateway/README.zh-CN.md) |
| `backend/app/llm/` | Endpoint 配置、agent provider、配置档、模型目录，以及调用方使用的服务门面。 | [llm](../backend/app/llm/README.zh-CN.md) |
| `backend/app/kernel/` | 共享内核：能力注册表、产物、检查点、验收和推荐流程执行器。 | [kernel](../backend/app/kernel/README.zh-CN.md) |
| `backend/app/persistence/` | 领域存储、SQL 迁移和数据库事务接口。 | [persistence](../backend/app/persistence/README.zh-CN.md) |
| `backend/alembic/` | 数据库迁移。 | [backend](../backend/README.zh-CN.md) |
| `agents/` | 共享的 `pi` agent 运行时：核心、Node 会话 CLI、工具，以及 Vibe Study 的提示词和解析器。 | [agents](../agents/README.zh-CN.md) |
| `agent-connector/` | 为后端运行本地 agent CLI（Claude Code、Codex、ACP agent）的宿主机 daemon。 | [agent-connector](../agent-connector/README.zh-CN.md) |
| `plugins/` | 可选插件包：浏览器入口由前端插件宿主加载，服务端模块由后端插件宿主加载。 | [plugins](../plugins/README.zh-CN.md) |
| `sdk/` | 生成的 TypeScript 和 Python 能力客户端，以及 UI 插槽类型。 | [sdk](../sdk/README.zh-CN.md) |
| `e2e/` | Playwright 浏览器冒烟测试。 | [e2e](../e2e/README.zh-CN.md) |
| `deploy/` | Dockerfile、Compose 文件和 Nginx 配置。 | [deploy](../deploy/README.zh-CN.md) |
| `scripts/` | CI 阶段、测试运行器、CLI 和辅助脚本。 | [scripts](../scripts/README.zh-CN.md) |

## 从上传幻灯片到生成笔记

1. **上传。** `frontend/components/NewNoteDialog.tsx` 收集 PDF；`frontend/pages/HtmlNotes/noteCreationFlows.ts` 通过 `frontend/services/api/documentParsingApi.ts` 把它上传到 `backend/app/document_parsing/upload_routes.py` 中的 `POST /api/file_parser/slides`。
2. **排队解析。** `upload_routes.py` 创建任务、存储文件，并调用 `backend/app/document_parsing/execution.py` 中的 `dispatch_slides_task`，后者发送 `backend/app/document_parsing/celery_tasks.py` 中定义的 Celery 任务 `process_slides`。
3. **渲染页面并生成描述。** `backend/app/document_parsing/slides_processor.py` 中的 `process_slides_task` 调用 `slides_recipe.py` 中的 `run_slides`，由内核 Runner 分四步执行 `slides.parse`。`render_slide_pages` 生成 `slides_img/page_NNN.png`，`dedup_slides` 选出不重复的页。`image_descriptions.py` 中的 `_describe` 复用匹配的检查点，其余页经网关描述。`_publish` 写入 `all_pages.json` 并登记 `slides.page_analysis`。
4. **跟踪进度。** 浏览器通过 `frontend/pages/HtmlNotes/noteGenerationTaskPoller.ts` 轮询任务状态。解析完成后，`noteCreationFlows.ts` 通过 `frontend/pages/HtmlNotes/noteGenerationStreaming.ts` 启动笔记流。
5. **大纲。** `backend/app/document_parsing/note_routes.py` 中的 `POST /api/file_parser/generate-note-stream` 以流式返回事件，事件来自 `backend/app/document_parsing/streaming.py` 中的 `generate_chaptered_note_stream_sse`。该函数运行 `backend/app/note_generation/chaptered/recipe.py` 中的 `note.generate` 推荐流程。大纲步骤的代码在 `backend/app/note_generation/chaptered/outline.py`，提示词是 `backend/app/note_generation/poml_prompts/outline.poml`（外部 agent 来源用 `backend/app/note_generation/poml_prompts/outline_agent.poml`），模型调用经过网关。开启大纲审核后，流以 `outline_review` 结束；用户在 `frontend/pages/HtmlNotes/OutlineEditor.tsx` 中编辑，`note_routes.py` 中的 `submit_outline_review` 保存编辑后的大纲。
6. **撰写章节。** `backend/app/note_generation/chaptered/pipeline.py` 中的 `generate_chaptered_note` 并行运行多个章节写手。写手代码在 `backend/app/note_generation/chaptered/writer.py`，提示词是 `backend/app/note_generation/poml_prompts/generate_chapter.poml`。每次模型调用都经过网关。
7. **合并、检查和保存。** `backend/app/note_generation/chaptered/merge.py` 合并各章节；`backend/app/note_generation/chaptered/render_check.py` 通过 `agents/runtime/node/markdownRender.ts` 检查 KaTeX 和 Markdown，并检查引用，让模型修复未通过的块。随后 `pipeline.py` 通过 `backend/app/notes/note_store.py` 中的 `note_store.save_note_in_folder` 保存 `note.md`，该函数写入一个版本，并附上 `backend/app/note_generation/note_validator.py` 给出的验收报告（`note.final`）。
8. **打开笔记。** `noteGenerationStreaming.ts` 收到 SSE `done` 事件后，通过 `frontend/pages/HtmlNotes/generationRegistry.ts` 中的 `openFinishedNote` 打开笔记。

## 三种常见改动

### 修改界面

页面从 `frontend/pages/` 开始看，共享组件从 `frontend/components/` 开始看。颜色、间距和圆角来自 `frontend/styles/tokens.css`；布局和交互规则见 [Design.md](../Design.zh-CN.md)。界面文案位于 `frontend/public/locales/en/translation.json` 和 `frontend/public/locales/zh/translation.json`，两处都要改。还要更新组件旁的测试（`*.test.tsx`）。

运行 `./scripts/ci.sh frontend`；快速迭代时运行 `scripts/heavy.sh npx vitest run frontend/<path>.test.tsx`，浏览器流程运行 `pnpm run test:workbench-smoke`。按 [testing.md](testing.zh-CN.md) 选择具体命令。

### 修改笔记的生成方式

从 `backend/app/note_generation/poml_prompts/` 开始：`outline.poml` 是内置 `pi` agent 的大纲提示词（外部 agent 用 `outline_agent.poml`），`generate_chapter.poml` 在章节并行模式下写一章，`generate_note.poml` 在单写手模式下写整篇笔记。`generate_html_note.poml` 和 `enrich_*.poml` 分别用于 HTML 笔记和课后丰富。

你可能还会改动 `backend/app/note_generation/chaptered/`（`recipe.py` 定义 `outline`、`chapters`、`merge` 和 `repair` 步骤；`pipeline.py` 是入口；`writer.py`、`merge.py` 和 `outline.py` 存放各自的逻辑）、`backend/app/note_generation/chaptered/render_check.py` 中的引用和渲染修复、`backend/app/note_generation/note_validator.py` 中的最终验收检查，以及 `backend/app/note_generation/poml_note_generator.py` 中的单写手路径。测试提示词改动时，用便宜的模型和自备的小型幻灯片。

用 `scripts/backend-test.sh -q tests/note_generation/<file>.py` 运行 `backend/tests/note_generation/` 下的针对性测试，然后运行 `./scripts/ci.sh backend`；完整的测试分级见 [testing.md](testing.zh-CN.md)。

### 添加模型来源

兼容 OpenAI 的服务只需配置即可接入。在「设置 → 模型」中新建 Endpoint，选择 OpenAI 兼容或 Responses API，填入 Base URL 和 API Key，再添加模型 ID。之后每次选择这些模型，网关都会把调用路由到该服务。

某个服务需要额外的请求选项时，改 `backend/app/gateway/vendors.py`（`vendor_features`）。新增传输协议从 `backend/app/gateway/protocols.py` 和 `backend/app/gateway/core.py` 中的协议分支开始。接入新的本地命令行 agent 时，从 `agent-connector/src/providers/` 开始（`claude.ts`、`codex.ts`、`acp.ts` 和描述符目录）。

用 `scripts/backend-test.sh -q tests/gateway/<file>.py` 运行 `backend/tests/gateway/` 的测试，并运行 `./scripts/ci.sh backend`。改动 `agent-connector/` 时，运行 `npm --prefix agent-connector ci && npm --prefix agent-connector test` 和 `./scripts/ci.sh contracts`。

## 当前的插件

`plugins/vibe-study/client.tsx` 和 `plugins/cheatsheet/client.tsx` 是客户端入口，由 `frontend/platform/boot.tsx` 中的宿主加载。Vibe Study 的功能代码在 `frontend/components/VibeStudy/`，速查表界面在 `frontend/pages/Courses/`，两者的后端分别在 `backend/app/vibe_study/` 和 `backend/app/cheatsheet/`。`plugins/example/` 是自带后端的参考插件，默认停用，后端由 `backend/app/plugin_host/` 加载，写法见[插件指南](../plugins/README.zh-CN.md)。下一步是把速查表和 Vibe Study 拆成独立插件，并支持安装第三方插件，方向见 [ROADMAP.md](../ROADMAP.zh-CN.md)。
