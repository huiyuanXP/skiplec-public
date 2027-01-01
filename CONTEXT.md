# Skiplec domain glossary

English · [简体中文](CONTEXT.zh-CN.md)

This glossary defines the business meaning of study materials, notes, the platform and agent, accounts and storage. For the implementation, see [System architecture](docs/project-understanding.md).

## Study materials and notes

**Source Material (原始材料)**: course slides, recordings, videos, subtitles or papers submitted by the user; the input to generation and reading capabilities.

**Task Folder (任务材料集)**: a group of related source materials, parsed artifacts and study notes that has stable ownership and a lifecycle.

**Runtime Task (处理任务)**: a persistent business unit of work that runs one parse or note generation, with a stable identity, processing progress and a terminal state.

**Study Note (学习笔记)**: study content generated from materials or edited by the user; its body can link images, formulas and citations.

**Course (课程)**: the top-level container for what the user studies (a university course, a book, a set of online lessons), holding folders and study notes; notes that belong to no course sit in the default "Uncategorized". Courses can have directed prerequisite relationships between them; prerequisite relationships are independent of display order.

**Note Folder (笔记文件夹)**: a user's organizational group of notes, recording grouping, order and expanded state.

**Citation (来源引用)**: a link in a note or answer that points to a specific location in a source material.

**Shared Note (分享笔记)**: a note whose owner has granted public read access; an importer gets a copy under its own ownership.

**Paper Document (论文文档)**: a paper processed by the paper reader, with its structured content, translation and related reading materials.

**Knowledge Point (知识点)**: a term the user is learning, with a type (memory / concept / procedure / design), a mastery score from 0 to 100, answering evidence and a review schedule; terms that normalize to the same string under one user are the same knowledge point.

**Mastery (掌握度)**: a score computed from the recency-weighted accuracy of recent answers and a long-term evidence cap; 100 means mastered, at which point the note body returns to plain text and highlights it again when its review is due, while `/knowledge` and `/review` list due cards.

**Cheat Sheet (速查表)**: exam and review reference material written for a note or a course; knowledge points with low mastery are written in detail, those close to 100 keep only an outline and formula triggers, and knowledge points whose review is due re-enter the sheet; saved as a Markdown file in the user's namespace.

## Platform and Agent

The terms match Paseo.

**Provider (Agent Harness)**: a runtime with its own agent loop, tool calls and sessions; the built-in `pi` has the same standing as Claude Code, Codex, Antigravity and any ACP Agent, and external providers are driven by `skiplec daemon` on the host machine.

**Model (模型)**: a model that belongs to a provider; each provider has its own model catalog, where users can hide models or add their own.

**Mode (权限档位)**: a permission mode defined by the provider that governs the harness's own tools (reading and writing files, running commands); Skiplec passes it through unchanged.

**Write Tier (写入档位)**: Skiplec's own permission policy that governs how an agent writes Skiplec data, independent of the provider; three tiers, read-only, propose (writes produce a change awaiting confirmation) and auto (writes take effect immediately and can be undone), enforced in one place by the MCP token.

**Thinking / Features (推理强度与特性开关)**: the thinking level and feature toggles of each provider or model, passed through unchanged.

**Endpoint (模型连接)**: a connection instance of a model API, with an ID, protocol, address, key and model catalog. Templates prefill the new form, the protocol determines the gateway request format, and the instance ID identifies the call target. The self-hosted edition includes only OpenRouter.

**Agent (Agent 会话)**: a session made of a provider, Model, Mode, Thinking, system prompt and MCP servers, with a timeline; a Skiplec session also carries a write tier.

**Chat (Chat 面板)**: the interface for an agent session's timeline; sending a message sends a prompt to this agent.

**Profile (配置档)**: a named set of provider, Model, Mode, Thinking, system prompt and options; the set saved by default for a purpose is a profile, and plugins can register a default profile for their own purposes.

**Operation (能力)**: a capability in the kernel registry that declares its name, input and output schema, required permissions, side-effect level, idempotency, undo method and execution method; REST, MCP, the plugin SDK and the CLI call the same implementation.

**Base Artifact (基础产物)**: artifacts that product features read, including source files, page images, page parses, frame sets, transcripts, paper layout and paper translations; each type has a single validator that checks the schema and consistency with the source.

**Final Result (最终结果)**: note bodies and final artifacts registered by plugins (explanations, study trees, cheat sheets and so on), which become the head after three-layer validation.

**Intermediate Artifact (中间产物)**: artifacts that flow only inside a recipe (source index, outline, chapter drafts, alignment results and so on); they are not validated, and when handed back to the recipe only the input format of the next recommended step is checked.

**Checkpoint (检查点)**: an OpRecord created by each write that records the writer, the owning run, the previous and next versions and `group_id`; you can restore in place to any checkpoint and undo the writes in the same group.

**Recipe (推荐流程)**: an ordered set of steps, each with a prompt, available tools and an output format; a runner can run the steps one step at a time, and an agent can also follow them, skip, replace, or hand back artifacts partway and continue.

**Goal (目标)**: the goal of one agent run, containing the target artifact, available base artifacts, a budget and a recommended recipe; the validator is determined by the type of the target artifact.

**Run (运行)**: one execution of a goal that extends `task_jobs` and records the driver, provider, profile, budget, checkpoint sequence and usage.

## Identity and ownership

**User Account (用户账户)**: a Skiplec account that carries personal entitlements, usage activity and material ownership.

**Verified Identity (已验证身份)**: an identity whose issuer, subject and current primary email are all confirmed by an authoritative identity source.

**Verified Primary Email (已验证主邮箱)**: a primary email designated and verified by an authoritative identity source, usable as a lookup clue during recovery.

**Storage Owner Key (存储归属标识)**: a stable namespace ownership identifier controlled by the server; current materials and materials approved for restore each keep their own ownership identifier.

**Upload Session (上传会话)**: a short-lived single-use authorization for an account to upload and confirm a specified object in its namespace.

## Translation terms

Use these pairs in both language versions. Lowercase the English terms in running text; interface labels follow `frontend/public/locales/`.

| English | 中文 |
| --- | --- |
| study note, note | 学习笔记、笔记 |
| knowledge map | 知识地图 |
| study tree | 学习树 |
| explanation | 讲解 |
| retelling, follow-up question | 复述、追问 |
| outline, chapter | 大纲、章节 |
| chaptered generation | 分章生成 |
| stepwise regeneration | 分步重新生成 |
| enrichment | 课后丰富 |
| Trash | 废纸篓 |
| version history | 版本历史 |
| highlight, annotation | 高亮、批注 |
| workbench, panel, left rail, right rail | 工作台、面板、左栏、右栏 |
| model gateway | 模型网关 |
| usage, billing | 用量、计费 |
| turn, conversation | 回合、会话（聊天记录） |
| access token, token | 访问令牌、token（模型用量） |
| proposal | 提案 |
| lease, heartbeat | 租约、心跳 |
| retry deduplication | 重发去重 |
| validation, acceptance | 验收（产物）、验收（测试样本） |
| page image, frame | 页图、帧 |
| transcription, transcript | 转写、转写稿 |
| self-hosted edition, local mode | 自部署版、本地模式 |
