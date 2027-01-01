# Skiplec 领域词汇

[English](CONTEXT.md) · 简体中文

本词汇表定义学习材料、笔记、平台与 Agent、账户与存储的业务含义。实现见[系统架构](docs/project-understanding.zh-CN.md)。

## 学习材料与笔记

**Source Material（原始材料）**：用户提交的课程幻灯片、录音、视频、字幕或论文，是生成与阅读能力的输入。

**Task Folder（任务材料集）**：一组相互关联的原始材料、解析产物和学习笔记，拥有稳定归属与生命周期。

**Runtime Task（处理任务）**：执行一次解析或笔记生成的持久业务工作单元，拥有稳定身份、处理进度与终态。

**Study Note（学习笔记）**：由材料生成或用户编辑的学习内容，正文可关联图像、公式与来源引用。

**Course（课程）**：用户学习的顶层容器（一门大学课、一本书、一套网课），包含文件夹与学习笔记；未归属任何课程的笔记属于默认的“未分类”。课程之间可设有向的先修关系，先修关系与展示顺序相互独立。

**Note Folder（笔记文件夹）**：用户对笔记的组织分组，记录分组关系、顺序与展开状态。

**Citation（来源引用）**：笔记或回答中指向原始材料具体位置的关联。

**Shared Note（分享笔记）**：由拥有者授予公开阅读权限的笔记；导入者取得独立归属的副本。

**Paper Document（论文文档）**：供论文阅读器处理的论文及其结构化内容、译文和关联阅读材料。

**Knowledge Point（知识点）**：用户正在学习的术语，带类型（memory / concept / procedure / design）、0–100 的掌握度、答题证据与复习计划；同一用户下归一化后相同的术语是同一个知识点。

**Mastery（掌握度）**：由最近作答的加权正确率与长期证据上限算出的分数；100 表示已掌握，此时它在正文里恢复普通文字，复习到期时重新标出，`/knowledge` 和 `/review` 列出到期卡片。

**Cheat Sheet（速查表）**：为一篇笔记或一门课程写成的考试与复习速查资料；掌握度低的知识点写得详细，接近 100 的只留提纲与公式触发，复习到期的知识点重新进入；保存为用户命名空间下的 Markdown 文件。

## 平台与 Agent

术语与 Paseo 对齐。

**Provider（Agent Harness）**：自带 Agent 循环、工具调用和会话的运行体；内置 `pi` 与 Claude Code、Codex、Antigravity 和任意 ACP Agent 地位相同，外部 Provider 由宿主机上的 `skiplec daemon` 驱动。

**Model（模型）**：属于某个 Provider 的模型；每个 Provider 有自己的模型目录，用户可以隐藏或追加。

**Mode（权限档位）**：Provider 定义的权限档位，管 Harness 自身的工具（读写文件、执行命令），Skiplec 原样透传。

**Write Tier（写入档位）**：Skiplec 自己的权限策略，管 Agent 怎样写 Skiplec 的数据，与 Provider 无关；分只读、提案（写操作生成待确认的修改）和自动（写操作直接生效，可撤销）三档，由 MCP 令牌在一处强制执行。

**Thinking / Features（推理强度与特性开关）**：每个 Provider 或模型的推理强度和特性开关，原样透传。

**Endpoint（模型连接）**：模型 API 的连接实例，包含 ID、协议、地址、Key 和模型目录。模板预填新建表单，协议决定网关请求格式，实例 ID 标识调用目标。自部署版只内置 OpenRouter。

**Agent（Agent 会话）**：由 Provider、Model、Mode、Thinking、系统提示和 MCP servers 组成的会话，带时间线；Skiplec 的会话另带一个写入档位。

**Chat（Chat 面板）**：Agent 会话时间线的界面；发一条消息就是向这个 Agent 发一个 prompt。

**Profile（配置档）**：一组命名的 Provider、Model、Mode、Thinking、系统提示与选项；按用途默认保存的就是 Profile，插件可为自己的用途注册默认 Profile。

**Operation（能力）**：内核注册表里的一项能力，声明名字、输入输出 schema、所需权限、副作用级别、是否幂等、撤销方式和执行方式；REST、MCP、插件 SDK 与 CLI 调用同一个实现。

**Base Artifact（基础产物）**：产品功能会读取的产物，包括原始文件、页图、页面解析、帧集合、转写、论文版面与论文译文；每种有唯一验收器，检查 schema 与来源一致性。

**Final Result（最终结果）**：笔记正文和插件注册的最终产物（讲解、学习树、速查表等），经分三层验收后成为 head。

**Intermediate Artifact（中间产物）**：只在推荐流程内部流转的产物（来源索引、大纲、章节草稿、对齐结果等），不验收，交回流程时只检查下一步推荐步骤的输入格式。

**Checkpoint（检查点）**：每次写入生成的一条 OpRecord，记录写入者、所属 Run、前后版本与 `group_id`，可就地回溯到任一检查点并撤销同组写入。

**Recipe（推荐流程）**：若干有顺序的步骤，每步包含 prompt、可用工具和输出格式；Runner 可以逐步执行，Agent 也可以照做、跳过、替换或中途交回产物后继续。

**Goal（目标）**：一次 Agent Run 的目标，包含目标产物、可用的基础产物、预算和推荐的 Recipe；验收器由目标产物的类型决定。

**Run（运行）**：Goal 的一次执行，扩展自 `task_jobs`，记录驱动方式、Provider、Profile、预算、检查点序列和用量。

## 身份与所有权

**User Account（用户账户）**：承载个人权益、使用活动和材料归属的 Skiplec 账户。

**Verified Identity（已验证身份）**：签发方、主体和当前主邮箱均经权威身份来源确认的身份。

**Verified Primary Email（已验证主邮箱）**：权威身份来源指定且已验证的主邮箱，可作为恢复查找线索。

**Storage Owner Key（存储归属标识）**：由服务端控制的稳定命名空间归属标识；当前材料和获准恢复的材料各自保有归属标识。

**Upload Session（上传会话）**：对某个账户在其命名空间内上传并确认指定对象的短期单次授权。

## 翻译用语

两种语言的文档都用下表的对应说法。英文术语在正文里用小写，界面文字以 `frontend/public/locales/` 为准。

| 中文 | English |
| --- | --- |
| 学习笔记、笔记 | study note, note |
| 知识地图 | knowledge map |
| 学习树 | study tree |
| 讲解 | explanation |
| 复述、追问 | retelling, follow-up question |
| 大纲、章节 | outline, chapter |
| 分章生成 | chaptered generation |
| 分步重新生成 | stepwise regeneration |
| 课后丰富 | enrichment |
| 废纸篓 | Trash |
| 版本历史 | version history |
| 高亮、批注 | highlight, annotation |
| 工作台、面板、左栏、右栏 | workbench, panel, left rail, right rail |
| 模型网关 | model gateway |
| 用量、计费 | usage, billing |
| 回合、会话（聊天记录） | turn, conversation |
| 访问令牌、token（模型用量） | access token, token |
| 提案 | proposal |
| 租约、心跳 | lease, heartbeat |
| 重发去重 | retry deduplication |
| 验收（产物）、验收（测试样本） | validation, acceptance |
| 页图、帧 | page image, frame |
| 转写、转写稿 | transcription, transcript |
| 自部署版、本地模式 | self-hosted edition, local mode |
