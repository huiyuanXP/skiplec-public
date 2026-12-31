# Cheat sheet

[English](README.md) · 简体中文

按用户的知识点掌握度与答题证据，为一篇笔记或一门课程写一份个性化速查表（考试与复习速查资料）。规划是确定性代码，整份速查表由一次模型调用写成，结果作为持久文件保存，模型调用由网关记录用量（用途 `cheatsheet_generation`，插件 `cheatsheet`）。生成是 `cheatsheet_generation` 任务：POST 创建任务并立即返回，worker 在本地通过 Celery 写成速查表，客户端轮询任务状态。路由在 `/api/cheatsheets` 下。

## 文件

| 文件 | 职责 |
| --- | --- |
| `planner.py` | 纯规划，不调用模型。`build_plan(items, now)` 给每个知识点定详细程度 `DetailTier`（掌握度 < 60 为 detailed，≥ 90 且复习未临近为 recall，其余与 untested 为 standard）、状态 `Standing`（untested：重置之后没有作答；due：`next_review_at` 已到；at_risk：3 天内到期；tested）、写法 `WritingStyle`（占多数的错因：理解偏差 → 对比表，应用错误 → 步骤清单，结构缺口 → 框架补全，元认知错误 → 自检问题，其余 plain；并列取最近一次作答的错因）与证据（重置之后最新 3 条错题，每个字段截到 400 字符）。掌握过的知识点复习到期或临近时回到 standard，使遗忘中的内容重新进入速查表。排序：detailed、standard、recall；同级里已测试的在前、未测试的在后，再按掌握度、术语。每张速查表最多 80 个知识点，其余计入 `omitted`。`load_evidence` 用 `KnowledgeStore.counted_answers` 一次读取所有知识点的有效作答（未作废且晚于 `reset_at`，每点最新 `ANSWER_PAGE_LIMIT` 条，旧的在前）；没有有效作答的知识点证据为空。 |
| `prompt.py` | `build_messages(plan, notes, title)`：系统提示写入 Good Learning 速查表规则（范围只取笔记所教；两个区：单栏的速查区在前，含查找入口、四列指标偏高偏低表、工具开销表、公式与选公式决策表、答题模板，详解区按主题、重点章在前；公式写适用条件与单位；工具与表格先给带完整表头的真实输出再逐列解释；易读错点、因果链与可抄英文模板句；章标题 `# [1,Q] 标题`、`# [2,D1] 标题` 与 `<!-- widths: .2 .5 .3 -->` 的版式记号），用户消息放计划行（术语、类型、掌握度、状态、详细程度、写法、错因）、错题证据与笔记，都在带标签的只读数据块里，块内的结束标签被改写，数据无法提前结束自己的块。 |
| [`kernel/note_source.py`](../kernel/note_source.py) | `UserNoteSource`：单篇笔记（`_find_note_md_file` + `_read_file_content`，在调用者自己的命名空间下，他人的 task id 读不到）或一门课程的 Markdown 笔记（`list_user_notes` 中 `course_id` 相等，最多 `MAX_COURSE_NOTES` = 30 篇）。课程不存在或属于他人返回 None。 |
| `artifacts.py` | `SheetArtifacts`：`users/<username>/cheatsheets/<id>.md` 与 `<id>.json` 元数据，经 `UniversalFileHandler`（`require_s3_sync`）读写；先写 Markdown、后写 JSON，JSON 存在即表示完整，写 JSON 失败时删除 Markdown；`remove` 在彻底删除时删除两份文件，`get` 读取一份速查表的元数据与正文，路由过滤掉废纸篓里的速查表。`read_strict(sheet_id)` 从权威存储读取元数据与正文，某一份为空表示确认不存在，读取失败或元数据无法解析时抛 `FileArtifactError`。`id` 形如 `20261210T090000-a1b2c3`（UTC 时间戳加随机后缀，名称顺序即时间顺序，`recent` 最多读 100 个）。`SheetMeta` 带模型、令牌数、笔记数、知识点数、是否个性化、笔记是否被截取。 |
| `service.py` | `CheatSheetService`：`check_scope(scope)` 在建任务前确认笔记或课程属于用户（笔记读一次，空文本 `EmptyScopeError`，课程只查存在）；`generate(..., sheet_id, on_progress, before_save)` 取范围内的笔记（去图片引用，每篇最多 `MAX_NOTE_CHARS` = 40000 字符，合计最多 `MAX_SOURCE_CHARS` = 150000）→ `PointNames` 按名称、别名和每篇笔记的缩写含义找出用户的知识点 → `load_evidence` + `build_plan` → `build_messages` → 一次模型调用 → 以 `before_save(meta, markdown)` 交出成品内容 → 存储，依次报告 `reading_notes`、`planning`、`writing`、`saving`；`sheet_id` 给出时用它作为成品 ID。模型调用以参数注入，默认 `call_model`（`gpt_handler.generate_response`，`max_tokens` 16000，携带任务号的 `CallAttribution`），`reply_problem` 拒绝错误、截断和拒答的回复并抛 `GenerationError`。 |
| `tasks.py` | `start_generation`：在按用户、范围、模型来源 `provider` 与模型名命名的短锁内查重并创建 `cheatsheet_generation` 任务（`short_id` 为空，`result.workflow` 一次写入 `scope_type`、`scope_id`、`model`、`provider` 与固定的 `sheet_id`），锁外经 `dispatch_cheatsheet_generation` 分发。同一用户、同一范围、同一来源与模型已有进行中的任务时返回该任务（`existing: true`）而不再分发：Celery 任务先经 `settle_lost_run` 确认没有 worker 持有且消息不在队列中，仍在排队或执行时直接返回，已失联则置为 `timed_out` 后再建新任务；其他运行时按 24 小时排队窗口与 30 分钟无进度窗口经 `expire_task` 结束后再建。没有在途任务时，取同一用户、范围、来源与模型最近一个速查表任务：它是 `failed` 或 `timed_out` 且带 `paid_reply` 时，新任务沿用这份 `paid_reply` 和同一个 `sheet_id`；最近的任务已 `completed` 或 `cancelled` 时新任务使用新的 `sheet_id`。分发失败把任务置为 `failed` 并抛 `DispatchError`。 |
| `job.py` | `run_cheatsheet_generation(task_id)`：三种运行时共用的 worker 函数。入口对 `TERMINAL_STATUSES`（含 `timed_out`）直接返回；持 `cheatsheet-task:<task_id>` 任务锁后再读状态，旧任务缺少 `sheet_id` 时用 `paid_reply` 里的 ID 或新生成的 ID 写回 `result.workflow`。按固定的 `sheet_id` 严格读取成品：元数据与正文都在时只把任务标为 `completed`；读取失败使任务失败且信息为存储暂不可用；成品不完整而任务里有 `paid_reply` 时直接保存这份回复并完成，不调用模型；只有正文没有元数据且没有 `paid_reply` 时按未完成用同一 `sheet_id` 重新生成。生成时读取 `result.workflow`，以任务所有者的命名空间保存；模型回复到手、正文非空后先经 `before_save` 以条件写入存进 `result.paid_reply`，条件写入被拒绝即停且不写文件；完成后 `paid_reply` 清为 `null`。进度与结果只经 `task_manager.update_task_status` 写入（`starting` 1% → 各步骤 → `completed` 100%），条件写入被拒绝即停；成功时 `result` 含 `sheet_id`、`title`、`scope_type`、`scope_id`、`total_tokens`、`paid_reply`；失败时任务为 `failed`，`error_message` 写明原因，不留速查表，已有 `paid_reply` 时保留供复用。 |
| `routes.py` | `/api/cheatsheets` 路由与 `get_cheatsheet_service`；模块加载时注册 `cheatsheet` 用途（非管理员只能选笔记生成模型列表）；列表过滤废纸篓里的速查表，`DELETE /{id}` 经 `trash.trash_artifact` 移入废纸篓，`GET /{id}/download` 返回 Markdown 附件与安全的 `Content-Disposition` 文件名。 |

## 接入

| 入口 | 用途 |
| --- | --- |
| `POST /api/cheatsheets` | 请求 `{scope: {type: "note"|"course", id}, model?, provider?}`，`provider` 为 Endpoint id 或自部署版的 `agent:<provider_id>`。省略 `model` 时取 `cheatsheet` 用途默认模型（再回落到笔记生成可选模型的第一个），同时省略 `provider` 时沿用该用途默认来源。只传 `model` 时使用默认 Endpoint。普通用户的 Endpoint 模型按笔记生成权限校验（拒绝时 403），外部 Agent 按 Provider 状态与模型可见性校验。按用途默认 Profile 的路由与响应契约见 [llm](../llm/README.zh-CN.md)。创建任务并返回 202 `{task_id, status, existing}`；同一范围、来源与模型已有进行中的任务时返回它（`existing: true`）。用 `GET /api/file_parser/task/{task_id}` 轮询：`current_step` 依次为 `starting`、`reading_notes`、`planning`、`writing`、`saving`、`completed`，完成时 `result.sheet_id` 指向速查表。 |
| `GET /api/cheatsheets` | 当前用户最新的速查表（不含正文）；`scope_type` 与 `scope_id` 同时给出时只列该笔记或课程的，只给其一返回 422。 |
| `GET /api/cheatsheets/{id}` | 一份速查表与 Markdown 正文；id 格式不符、不是自己的或在废纸篓里返回 404。 |
| `GET /api/cheatsheets/{id}/download` | 返回 Markdown 附件，文件名经 [`shared/content_disposition.py`](../shared/README.zh-CN.md) 清理，以 UTF-8 与 ASCII 两种形式写入 `Content-Disposition`；他人或在废纸篓里的速查表返回 404。 |
| `DELETE /api/cheatsheets/{id}` | 把速查表移入废纸篓（`artifact_trash`，kind `cheatsheet`），返回 `{success: true}`；文件保留到到期清理。 |

执行路径：`dispatch_cheatsheet_generation`（`app/document_parsing/execution.py`）与课后丰富一样按 `NOTE_EXECUTION_BACKEND` 选运行时：`celery` 发送 `generate_cheatsheet`（`default_queue`）。API 请求内只做归属检查、建任务与分发。

失败边界：POST 阶段，笔记或课程不存在或属于他人 404，范围内没有可用笔记文本 422（单篇笔记；课程内的笔记都没有文本时任务失败，原因写在 `error_message`），分发失败 500（任务置为 `failed`）。worker 阶段，模型不可用或返回空内容、范围内没有可用笔记文本、存储失败时任务都为 `failed`，不留下速查表。模型回复到手后已写进 `result.paid_reply` 时，存储失败或中断后的重投与再次生成直接保存这份回复，不再调用模型；已有 `paid_reply` 的任务失败时保留它供复用。知识点读取失败走全局的 503 `Knowledge storage is temporarily unavailable`（POST 阶段）或使任务失败（worker 阶段）。笔记里没有出现任何用户知识点时照常生成，`personalized` 为 false。笔记或笔记目录读取失败（区别于不存在）时，POST 阶段返回 503，worker 阶段在模型调用前使任务失败。

## 验证

在 `backend-test` 容器内运行，命令前缀见[测试地图](../../../docs/testing.zh-CN.md)：

```bash
pytest tests/cheatsheet
```

`test_planner.py` 覆盖规划器怎样把掌握度、复习状态和错题写成每个知识点的写作计划，`test_dispatch.py` 覆盖 Celery 任务分发。
