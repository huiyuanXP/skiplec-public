# Skiplec 文档导航

[English](README.md) · 简体中文

每个事实只有一个权威位置。按任务选入口；模块细节在各目录 `README.md`。

## 系统知识

| 要做的事 | 入口 |
| --- | --- |
| 了解产品、启动本地应用 | [README](../README.zh-CN.md) |
| 第一次读代码、找要改的位置 | [代码导览](code-tour.zh-CN.md) |
| 接下来做什么、哪些欢迎帮忙 | [路线图](../ROADMAP.zh-CN.md) |
| 发布前核对第三方许可、图片与测试素材来源 | [许可清单](license-checklist.zh-CN.md) |
| 理解边界、数据流与运行时组成 | [系统架构](project-understanding.zh-CN.md) |
| 配置本地身份、模型与存储 | [本地模式](local-mode.zh-CN.md) |
| 理解业务术语 | [领域词汇](../CONTEXT.zh-CN.md) |
| 修改 UI 视觉与布局 | [设计约定](../Design.zh-CN.md) |

## 模块

每个 `README.md` 包含文件职责、public seam、失败边界与验证命令。

| 领域 | 模块 |
| --- | --- |
| 后端总入口（应用装配、Alembic、脚本、测试） | [backend](../backend/README.zh-CN.md) |
| 平台内核（Operation 注册表、写入提案、ArtifactStore 产物索引、[验收与提交](../backend/app/kernel/README.zh-CN.md#验收与提交)、OpRecord 检查点与回溯、统一保留策略与配额、废纸篓 kind 注册表） | [kernel](../backend/app/kernel/README.zh-CN.md) |
| Skiplec MCP server（Claude Code 与 Codex 接入、工具、产物资源与重发去重） | [mcp_server](../backend/app/mcp_server/README.zh-CN.md) |
| 账户/身份与 MCP 令牌 | [auth](../backend/app/auth/README.zh-CN.md) |
| 用量统计 | [billing](../backend/app/billing/README.zh-CN.md) |
| Agent 回合执行、租约、停止与 SSE 续读 | [agent_sessions](../backend/app/agent_sessions/README.zh-CN.md) |
| 聊天/会话/Pi Agent | [chat](../backend/app/chat/README.zh-CN.md) |
| 配置/数据库/Celery | [core](../backend/app/core/README.zh-CN.md) |
| 上传/解析/任务 | [document_parsing](../backend/app/document_parsing/README.zh-CN.md) |
| 模型网关（授权、协议、call_id、兼容端点） | [gateway](../backend/app/gateway/README.zh-CN.md) |
| 知识点/掌握度 | [learning](../backend/app/learning/README.zh-CN.md) |
| 个性化速查表 | [cheatsheet](../backend/app/cheatsheet/README.zh-CN.md) |
| 知识地图 | [knowledge_map](../backend/app/knowledge_map/README.zh-CN.md) |
| Vibe Study 讲解与学习树存储 | [vibe_study](../backend/app/vibe_study/README.zh-CN.md) |
| Endpoint、Agent Provider 与 Profile | [llm](../backend/app/llm/README.zh-CN.md) |
| 媒体处理 | [media_processing](../backend/app/media_processing/README.zh-CN.md) |
| 笔记生成 | [note_generation](../backend/app/note_generation/README.zh-CN.md) |
| 笔记引用验收样本（课件与中英文笔记） | [fixtures/acceptance](../backend/tests/note_generation/fixtures/acceptance/README.zh-CN.md) |
| 章节并行笔记 | [note_generation/chaptered](../backend/app/note_generation/chaptered/README.zh-CN.md) |
| 分步重新生成 | [note_generation/stepwise](../backend/app/note_generation/stepwise/README.zh-CN.md) |
| 课后丰富 | [note_generation/enrichment](../backend/app/note_generation/enrichment/README.zh-CN.md) |
| 笔记存储/分享/搜索 | [notes](../backend/app/notes/README.zh-CN.md) |
| 论文阅读后端 | [paper_reader](../backend/app/paper_reader/README.zh-CN.md) |
| Data API 持久化 | [persistence](../backend/app/persistence/README.zh-CN.md) |
| 路径/文件/日志 | [shared](../backend/app/shared/README.zh-CN.md) |
| 转写 | [transcription](../backend/app/transcription/README.zh-CN.md) |
| 前端总入口（路由、provider、hooks、lib、contexts、offline） | [frontend](../frontend/README.zh-CN.md) |
| 页面/路由（Login、PaperReader 等） | [pages](../frontend/pages/README.zh-CN.md) |
| Notes 工作台 | [HtmlNotes](../frontend/pages/HtmlNotes/README.zh-CN.md) |
| 组件（Chat UI、Tiptap 编辑器） | [components](../frontend/components/README.zh-CN.md) |
| 前端 API/client/cache | [services](../frontend/services/README.zh-CN.md) |
| pi Agent 共享层（core、浏览器与 Node 运行时、工具注册） | [agents](../agents/README.zh-CN.md) |
| Vibe Study 的浏览器 pi 运行时与文档工具 | [agents/chat](../frontend/agents/chat/README.zh-CN.md) |
| Vibe Study 的浏览器端模型运行 | [agents/vibeStudy](../frontend/agents/vibeStudy/README.zh-CN.md) |
| 宿主机 Agent daemon 与外部 Agent Provider 连接器 | [agent-connector](../agent-connector/README.zh-CN.md) |
| 插件（带 `skiplec` 字段的 npm 包，前端 Cordis 插件、服务端 MCP server；已有 Vibe Study 与速查表的前端入口） | [plugins](../plugins/README.zh-CN.md) |
| 插件 SDK（Operation 契约、TypeScript 与 Python 客户端的生成和调用、槽位类型与 React 渲染） | [sdk](../sdk/README.zh-CN.md) |
| Docker/Compose/Nginx | [deploy](../deploy/README.zh-CN.md) |
| CI、测试与命令行工具 | [scripts](../scripts/README.zh-CN.md) |
| 浏览器 e2e | [e2e](../e2e/README.zh-CN.md) |

测试选择与隔离边界见[测试地图](testing.zh-CN.md)。`python3 scripts/check_docs.py` 校验全部相对链接与标题锚点、本页模块索引、模块 README 中的源码文件名、中英文两版是否一致，以及 `docs/features.md` 的每行不超过 200 字符，并在 `scripts/ci.sh contracts` 中运行。

## 文档归属

每份公开文档有两版：`X.md` 是英文，`X.zh-CN.md` 是中文，两版一起更新，术语以[领域词汇](../CONTEXT.zh-CN.md)为准。根目录 README 负责上手，CONTEXT 解释业务词汇，code-tour 给出目录位置、一次生成经过的部分和改动入口，project-understanding 介绍系统机制，模块 `README.md` 说明文件职责与接入方式，ROADMAP 列出公开的方向。一个事实只在其中一处维护：两边都需要时，code-tour 写一句并链接到负责细节的文档。变更过程见提交说明，已建 issue 在 GitHub Issues。
