# 平台内核

[English](README.md) · 简体中文

平台内核提供 Operation 注册表与统一执行入口、Recipe 与 Goal 注册表和 Runner、产物索引与内容存储（`ArtifactStore`）、插件文档、产物验收与提交、写入活动记录与检查点回溯（OpRecord / `checkpoint.rewind`）、统一保留策略、存储配额与废纸篓 kind 注册表。

## 文件

| 文件 | 职责 |
| --- | --- |
| `operations.py` | `@operation` 校验与登记声明，`describe_operations()` 导出目录，`execute_operation` 统一执行，`start_job` 供 `job.start` 调用 |
| `note_source.py` | `UserNoteSource` 按当前用户读取 Markdown 笔记和课程笔记，供知识地图、学习、速查表与插件文档共用 |
| `plugin_registry.py` | 保存实例内的插件信息与订阅，`enabled` 和 `hidden` 按当前账户读取开关 |
| `plugin_events.py` | `publish` 在调用者的事务内写事件，由[插件宿主](../plugin_host/README.zh-CN.md#事件投递)投递 |
| `plugin_documents.py` | [插件文档](#插件文档)的版本读写、链接校验、导出、废纸篓计量与清理 |
| `plugin_document_operations.py` | 登记 `plugin_document.*`，按账户和插件身份检查归属，为 `plugin_document.put` 生成 Markdown 差异预览 |
| `recipes.py` | 声明 `Recipe`、`Step`、`Goal` 与 `Budget`，用 `Recipe.exclusive` 指定流程是否独占，登记流程和目标，`check_catalog` 校验引用关系 |
| `recipe_runner.py` | `recipe_run` 创建 `RecipeRun`，执行本地计算、流程锁内的 `StepCall`/`StepWork` 和逐个结果加锁的 `SharedCall`，管理模型选择、断点、并行、重试、取消、截止时间、进度、用量与部分执行 |
| `recipe_operations.py` | `goal.get` 读取目标，`recipe.get` 读取推荐流程的步骤、提示词、工具与输出格式 |
| `proposals.py` | 写入预览、提案去重与存储、执行、拒绝和到期清理 |
| `proposal_operations.py` | `proposal.list` 与 `proposal.get` 按写入者过滤提案 |
| `proposal_routes.py` | 登录用户通过 `/api/proposals` 查看、确认或拒绝提案 |
| `operation_routes.py` | `POST /api/operations/{name}` 从会话构造调用方，在线程池执行 Operation 并返回 JSON |
| `operation_transport.py` | `result_json` 序列化结果，`error_payload` 转换异常，`read_faults` 收集读取期间的存储故障 |
| `artifact_operations.py` | `owned_workspace` 检查工作区归属。`artifact.list` 列出 head，`artifact.get` 读取当前或指定版本，`artifact.history` 分页列出版本，`artifact.diff` 比较文本或 JSON |
| `validation.py` | 按产物类型登记验收器和评分器，定义候选内容、共享上下文与验收报告 |
| `artifact_submission.py` | 登记可提交的产物类型，暂存并验收候选内容，更新 head 和投影 |
| `acceptance_operations.py` | 同步操作 `artifact.validate`、`artifact.score` 与 `artifact.submit` 的输入、权限、归属检查和返回值 |
| `checkpoint_operations.py` | `checkpoint.list` 返回检查点与可回溯性，`checkpoint.rewind` 校验检查点归属并按组回溯 |
| `artifacts.py` | `ArtifactStore` 接口与共用内容层。`FileArtifactError` 表示产物存储之外的用户产物文件读取、写入或删除失败。`write_context` 在调用期间共享写入者与 `group_id`，`current_write_context()` 读取当前上下文。`BaseArtifactStore` 通过 `UniversalFileHandler` 写内容（结构化产物写入 `.artifacts/structured/<kind>/<key>/v-<token>-<sha12>.<ext>`，页图与帧图写入按 sha256 去重的 `.artifacts/blobs/<prefix>/<sha256>`，来源文件与 `recording.audio` 以 `type="reference"` 指向原任务 key，摘要规则见[产物与检查点](#产物与检查点)）；`SqlArtifactStore` 实现 SQLAlchemy 索引；每次写入在同一事务追加 `op_records` 行，写入可带 `created_at` 用于数据迁移；`amend_text` 原地替换一个已存在版本的内容（用于 5 分钟内连续用户编辑合并，不新增版本或 OpRecord，并删除被替换的结构化内容文件）；`history_page` 按创建时间倒序分页读取历史版本；`is_workspace_migrated` / `mark_workspace_migrated` 读写 `workspace_migrations` 一次性迁移标记；`get_artifact_store()` 按 `PERSISTENCE_BACKEND` 选择实现；`workspace_for_path` 把任务目录映射到 workspace；`record_*_artifact` / `record_json_artifacts` / `record_reference_artifacts` 与 `read_*_artifact` 封装任务目录调用；`best_effort_record` 是唯一的 best-effort 登记入口；`supersede_artifact_head` 退休单个当前 head；`restore_artifact_head` 用指定版本的正文与 `input_lineage` 追加新 head 版本并去掉 `kept_aside` 标记；`delete_artifact_workspaces` 清理工作区索引行与 OpRecord；`delete_artifacts` 在同一事务删除对应 `artifact_heads` 行后删 `artifacts` 行；`purge_artifact_kind(workspace, kind, key=None)` 先删除内容目录，再清除版本、head、OpRecord 与血缘引用。传入 `key` 时每一步都只处理该键，按整个 kind 清理时一并删除清空的 workspace。`artifact_ref` / `head_inputs` 生成血缘引用（`artifact_ref` 带内容 sha256）；`stale_artifacts` 按血缘与当前 head 推出过期的 head，迁移版本沿其引用的上一版本比较 |
| `artifact_schemas.py` | 各 kind 的 schema 版本与校验/旧格式迁移：`slides.page_text`、`recording.audio`、`slides.page_analysis`、`recording.page_analysis`、`recording.frames`、`recording.transcript`、`paper.layout`、`paper.translation`、`note.source_index`、`note.outline` 等；读取低版本时迁移并写新版本 |
| `pending_outputs.py` | 流水线产物的待登记记录。`register_outputs` 先持久化整批 `Output`，再按顺序登记；记录写不下时照常登记，成功即完成，只有同一结果的记录和登记都失败（或因依赖前项失败未登记）时才在处理完其余结果后抛错。`settle_outputs` 在读取 head 前补登记，`pending_outputs` 提供只读预览，`discard_outputs` 在回滚时清除指定 kind 的记录。 |
| `artifact_legacy.py` | 任务目录到产物的登记：`register_source_artifacts`、`record_slide_pages`、`record_recording_duration`、`record_recording_audio`、`record_frame_files`、`record_frame_lists`、`record_paper_layout`、`record_paper_translation`、`record_note_final`、`record_chapter`、`record_chapter_draft`、`record_repair_state`；页图、帧图、来源引用与帧列表按批登记；`ensure_task_artifacts` 只在没有 `source.*` head 时扫描旧任务目录并按需登记，经[共用读取器](../shared/pdf_manifest.py)识别派生 PDF 副本；`transcription.txt` 的转写血缘记 `source.subtitle`（存在字幕 head 时），其余转写记 `source.recording`；`record_note_final` 的生成保存按章节、提纲或来源产物取默认血缘，其他保存沿用当前 `note.final` head 的血缘；`status="superseded"` 的正文在 `validation_report` 写 `kept_aside: true`，标明只供历史查看和主动采用、从未成为当前笔记。页面分析与转写的现行登记入口分别在 `document_parsing/sidenote_handler.py` 与 `document_parsing/transcript_pipeline.py` |
| `checkpoints.py` | `OpRecord` 读取、`rewind_checkpoint`、`undo_group` 与 `checkpoint_rewindability`：rewind 把检查点所属 `group_id` 的相关产物恢复到该组最后记录的 `version_after`；undo 把该组每个产物的最早 `version_before` 恢复，组内首次创建且没有更早版本的产物抛 `CheckpointUnavailable`；采用旧版写入的新版本复制 `validation_report` 并去掉 `kept_aside` 标记，成为生效版本；已有后续写入时两者都写入内容等于旧版的新版本并返回冲突列表；重复操作幂等；不存在的检查点/组抛 `CheckpointNotFound`，目标版本已被清理抛 `CheckpointUnavailable`；跨越分步重新生成媒体提交的 page_analysis rewind/undo 在锁内抛 `CheckpointUnavailable`（HTTP 409），规则见[分步重新生成的媒体不可回退](#分步重新生成的媒体不可回退)；写入新 head 后经 `rewind_registry` 钩子同步投影文件与索引；`checkpoint_rewindability` 返回当前检查点能否 rewind 及原因供列表标记 |
| `rewind_registry.py` | 按产物类型登记提交、回溯和撤销共用的投影钩子与锁（`register_rewind_hook`、`apply_rewind_hooks`、`rewind_lock_for`）。`register_rewind_prefix` 按 kind 前缀登记投影钩子，精确匹配优先。完整范围见[产物与检查点](#产物与检查点) |
| `projection_locks.py` | `workspace_projection_lock` / `folder_projection_lock`：workspace 级投影锁（进程内锁加 `named_lock`，超时抛 `NamedLockTimeout`）；`paid_stage_lock(kind, task_folder, *, should_stop=None, wait=True)`：经 `held_lock` 串行同一目录同一阶段的“读检查点 → 付费调用 → 写检查点”，`wait=False` 只尝试一次，见 [document_parsing](../document_parsing/README.zh-CN.md#取消后重试与付费调用)；`workspace_owner_task` 从 workspace 路径解析所属用户与任务 id |
| `checkpoint_routes.py` | `/api/checkpoints` 接口：`GET` 调用 `checkpoint.list`（最新在前，带 `rewindable` 与 `rewind_reason`），`POST /{checkpoint_id}/rewind` 调用 `checkpoint.rewind`，`POST /groups/{group_id}/undo` 撤销写入组，`POST /retention/run` 对本人数据或指定自有 workspace 立即执行保留清理；跨用户 workspace、检查点与组返回 404 |
| `retention.py` | `run_retention` 清理满 7 天的条目，再按历史占用从最旧的条目开始清理，降至配额以内即停止。`run_retention_for_all_users` 供周期任务逐账户执行 |
| `history_usage.py` | `StoredFiles` 按本地路径或对象存储键列出文件及大小。历史占用按文件引用去重，移除条目时更新 |
| `storage_quota.py` | 账户历史配额。`DEFAULT_STORAGE_QUOTA_BYTES` 为 1 GiB，`get_storage_quota_bytes` / `set_storage_quota_bytes` 在 SQLAlchemy（`auth_users.storage_quota_bytes`）与 Data API（`users.storage_quota_bytes`）读取和保存，`validate_storage_quota` 限制范围 |
| `quota_routes.py` | `/api/settings/storage-quota`：`GET` 返回当前配额、默认 1 GiB 与是否可改；`PUT` 在自部署版或管理员下修改当前账户配额 |
| `trash_registry.py` | 废纸篓 kind 注册表：`TrashKindSpec`、`register_trash_kind`、`register_trash_purge`、`require_trash_kind`、`trash_kind_names`；内核不引用具体领域模块 |

Data API 索引实现在 [persistence](../persistence/README.zh-CN.md) 的 `artifacts.py`，与 `SqlArtifactStore` 实现同一接口；两侧迁移分别是 Alembic `b9c0d1e2f3a4_checkpoints_retention.py` 与 `persistence/sql/0041_checkpoints_retention.sql`。

## 契约

### Operation

`@operation` 在模块导入时把同步函数登记为 `handler`。声明包含带命名空间的唯一 `name`、用途 `description`、输入 `input`（继承 `OperationInput`，默认拒绝额外字段）、输出 `output`（继承 Pydantic `BaseModel`）、权限 `scope`（如 `checkpoints:write`）、归属检查 `resolve` 和以下属性。

- `side_effect` 为 `read`、`write` 或 `destructive`，`idempotent` 为布尔值。
- `undo` 为 `head`、`trash`、`void`、`change` 或 `none`，读操作固定为 `none`。`change` 表示写入留下可撤销的改动记录，由对应领域的撤销 Operation 处理（如 `knowledge.undo`）。
- `mode` 为 `sync` 或 `job`，后者的输出固定为 `JobHandle`。
- `plugin` 是声明所属插件的 ID，内核声明为空串。[宿主](../plugin_host/README.zh-CN.md#贡献与处理工具)用 `add_operation` 登记 `<插件 ID>.<工具或任务名>`，输入按插件 schema 校验。下线时 `remove_plugin` 按归属撤销登记。
- `plugin_only` 默认为 `false`，设为 `true` 时还要求调用方带有 `OperationCaller.plugin_id`。

内核声明在注册时校验 `resolve` 和 `handler` 都是同步可调用对象。协程函数、重复名称、非法属性或无法生成 JSON Schema 的模型会触发 `OperationDeclarationError`，应用在启动时就会报错。`describe_operations()` 按名称排序，返回公开属性、`input_schema` 和 `output_schema`。

唯一对外执行入口 `execute_operation(name, payload, caller, *, group_id=None)` 进入 `_run`。`_check` 依次查找声明、检查所属插件是否启用、检查执行模式、scope 与插件身份、校验输入、检查 workspace 和只读限制，再由 `resolve(request, caller)` 校验归属。提案档的写操作在此后返回 `PendingProposal`，其余调用执行 `handler(request, call)` 并检查输出类型，类型不符抛出 `TypeError`。`OperationCall` 提供 `caller`、已校验的 `target` 和写入上下文 `write`。

`OperationCaller.session(user)` 代表登录用户，具备全部 scope，默认自动执行。令牌调用者由 [auth](../auth/README.zh-CN.md) 构造。限定 `workspaces` 集合时，`_check` 用 `@workspace_locator` 注册的定位器解析输入中的 `workspace`、`task_id`、`paper_id`、`resource_scope`、`job_id`、`turn_id` 或 `checkpoint_id`，结果须唯一且属于该集合。`paper_id` 按当前用户的论文目录定位，文档的 `resource_scope` 按笔记任务目录或论文目录定位。

`job.start` 在内层目标上检查工作区。带 `plugin_id` 的调用方可按账户和插件归属调用自己的 Operation、`plugin_only` 能力和 `plugin_documents:*` 操作。内核通过 `job_id`、`turn_id` 定位到本插件的任务或回合时返回 `PLUGIN_OWNED`，仅内核 Operation 接受该标记。其他工作区调用仍须匹配授权范围。`agent.start` 另行核对工作区集合与写入档位。

写入限制由 `staged_only` 单独控制。Run 令牌绑定单个 workspace 且开启该限制，Session 令牌按写入档位执行。开启限制后，嵌套写入继承该限制，令牌只能直接写入 `staged`，直接切换、原地修改或退休 head 均抛 `ArtifactWriteForbidden`。Run 通过 [`artifact.submit`](#验收与提交) 交回产物，由内核验收并发布。

#### HTTP 调用

[SDK](../../../sdk/README.zh-CN.md) 的外部客户端通过通用 HTTP 入口调用注册表。第一方模块使用[进程内传输](../plugin_host/README.zh-CN.md#账户与令牌)。[MCP server](../mcp_server/README.zh-CN.md) 按令牌权限提供同一批 Operation。三个入口共用 `operation_transport.py` 处理读取故障、结果序列化和错误转换。

`POST /api/operations/{name}` 复用 `get_current_user`，以 `OperationCaller.session(user)` 执行。请求体直接传入声明的 JSON 对象。例如查询任务时向 `/api/operations/job.get` 发送 `{"job_id":"42"}`。后台任务向 `/api/operations/job.start` 发送 `{"operation":"note.enrich","input":{"task_id":"123"}}`。

- 成功时 HTTP 200 直接返回输出模型的 JSON。缺少时区的时间按 UTC 序列化，已有偏移量保持原值。
- 执行失败时返回 `{code, status, detail, details?, retry_after?}`。整数 `status` 与 HTTP 状态码一致，`detail` 保留错误内容，`details` 可带字段校验错误。`retry_after` 与响应头 `Retry-After` 同为字符串。
- `side_effect=read` 的操作在读取期间一旦记录存储故障，即使读取函数返回空值或报告资源缺失，HTTP 入口也返回 503、`unavailable` 和 `Retry-After: 1`。

| `OperationError.code` | HTTP 状态码 | 触发条件 |
| --- | --- | --- |
| `unknown_operation` | 404 | 注册表中找不到指定名称 |
| `plugin_disabled` | 403 | 当前账户已停用目标插件 |
| `plugin_error` | 502 | 插件工具返回错误或执行超时 |
| `job_required` / `not_a_job` | 400 | 直接调用 `job` 目标 / 通过 `job.start` 启动 `sync` 目标 |
| `forbidden` | 403 | 缺少所需 scope 或插件身份、令牌绑定的工作区无法确定或不匹配、只读调用者请求写入，或触发 `ArtifactWriteForbidden` |
| `invalid_input` | 422 或 400 | 输入校验失败为 422，`details` 包含字段错误。业务层的 HTTP 400、422 保留原状态码 |
| `validation_failed` | 422 | `plugin_document.put` 直接在 `details` 返回验收报告。`artifact.submit` 验收失败，`details` 包含验收报告 `report` 与版本号 `version`。新内容预览时返回基准版本，暂存后返回候选版本，复用 head 时返回其版本 |
| `not_found` | 404 | `resolve` 返回 `None`，或目标不存在、属于他人 |
| `conflict` | 409 | 版本冲突、向隐藏或已删除的插件文档写入内容、检查点版本已清理、读取的引用内容已改变或不可用 |
| `unavailable` | 503 | 插件通信中断、`StorageReadError`、`StorageWriteError` 或 `NamedLockTimeout`，锁超时附带 `Retry-After: 1` |
| `failed` | 原状态码 | 其他未映射的 HTTP 异常 |

`execute_operation` 原样传递 `resolve` 与 `handler` 抛出的 `OperationError`，转换 HTTP 异常时保留 `detail` 和响应头。通用 HTTP 入口对其他异常复用应用已注册的处理器，缺少处理器时记录异常并返回 500、`internal_error` 和通用提示。

#### 写入与后台任务

写操作在 `write_context(call.write)` 内运行，每次经 `ArtifactStore` 写入新版本都产生一条 OpRecord，同一次调用默认共用写入者与 `group_id`。读操作的 `call.write` 为 `None`，不产生检查点。`job.cancel` 等仅改变任务状态的操作把状态记在任务行里。知识点和作答分别在 `knowledge_points` 和 `knowledge_answers` 行内记录 `writer_type`、`writer_id`、`run_id` 和 `group_id`，不生成 OpRecord。

长操作通过 `execute_operation("job.start", {"operation": name, "input": payload}, caller)` 启动。`job.start` 先要求 `jobs:run`，再由 `start_job` 复用调用方与写入上下文，按目标声明检查模式、权限、输入与归属。返回的 `JobHandle` 包含 `job_id` 和 `status`。调用方用 `job_id` 查询或取消任务。`job.get`（`jobs:read`）读取已保存的任务状态、进度与结果，并先对账失联的论文解析与关系抽取任务再返回最新状态；对账只更新任务状态、不改用户内容，因此仍声明 `side_effect="read"`，只读令牌也可触发。`job.cancel`（`jobs:run`）负责取消任务。

### Recipe 与 Goal

两类调用的接入示例见[登记一条 Recipe](#登记一条-recipe)。

- **流程参数**。`Recipe.params` 可指定流程参数的 Pydantic 模型。登记前，`Recipe.params` 与 `Step.output` 都须能生成 JSON Schema。`recipe.get` 的 `params_schema` 返回流程参数的 JSON Schema，未指定模型时为 `null`。
- **步骤**。Recipe 名与 Operation 一样采用点分命名。`Step` 名须匹配 `[a-z][a-z_]*`。`inputs` 必须声明至少一个输入产物，来源为 Goal 的来源产物或前序步骤的产出。`compute(run)` 和 `plan(run)` 二选一。前者直接返回本地结果。后者按结果顺序返回 `StepCall`、`StepWork`、`SharedCall` 或已知的 `Outcome`，例如用 `skipped` 保留无需改写的原文。`per` 说明展开单位，实际调用数由 `plan` 决定。`RunOptions.concurrency` 默认是 4。
- **模型**。`RunOptions.choose_model()` 按需返回 `(endpoint, model)`；`endpoint` 是网关来源字符串（Endpoint id 或外部 Agent 来源 `agent:<provider_id>`）。Runner 在首次计算默认调用指纹或首次提问前解析一次，并行项共享选择结果或异常。普通提问按消息内容校验 Endpoint 能力，带图片时用 `vision`，其余用 `chat`。外部 Agent 来源按 Provider 握手能力运行，Provider 不可用或能力不足时网关抛带原因的错误，Runner 不切换来源。`Step.max_tokens` 默认 32 000，指定时须为正整数。`Step.max_tokens=None` 时由网关应用 Endpoint 的输出上限。
- **提问**。`Step.output` 留空时 `accept` 接收 Markdown 字符串，指定 Pydantic 模型时接收通过校验的实例。`accept` 返回业务结果，或抛 `ReplyRejected`、`ValueError` 说明问题。`Step.attempts` 是每次提问的尝试上限，含首次，须为正整数，默认 3 次。`Step.correct_replies` 默认为 `True`。空回复、截断（`length`、`max_tokens`）、拒答（`refusal`、`content_filter`）、解析或验收失败且还有尝试次数时，普通提问带上问题请求修订，带工具的提问从原始消息重试。设为 `False` 时，两类提问的回复首次被拒即抛 `ReplyRejected`，避免为看图等步骤重复付费。可重试的网络错误仍由 `Step.attempts` 限制尝试次数。
- **调用失败**。响应里没有消息（`NoReply`）或模型返回错误（`MODEL_ERROR`）时调用直接失败，不重发。上游 4xx 中只有 408、409、429 可重试，其余 4xx 直接抛 `CallFailed`。其他网关错误按 `GatewayError.resend_is_safe` 判断能否重发。连接未建立时按指数退避重试；已送达上游而结果未知的读超时、504、524、流中断等不自动重发，抛 `CallFailed` 交给用户重试。其余本地调用异常按指数退避重试。外部 Provider 并发已满时，网关在单次调用的截止时间内等待重试，超时仍无空位才向 Runner 抛出 `concurrency_limit`。末次回复仍不合格时抛 `ReplyRejected`，不可重试的 Provider 错误或耗尽次数的调用错误抛 `CallFailed`。
- **带工具的提问**。`StepCall.tools` 或 `StepWork` 的 `ask(messages, accept, tools)` 传入 `AgentTools(names, context, read, max_turns, timeout, on_event=None)`，由 `agents_bridge.run_agent_stream` 运行带工具的 Node agent。每次尝试从原始 `messages` 重新开始，`messages[0]` 作为 system，其余作为 CLI `messages`；payload 包含 `system`、`messages`、`tools`、`model`、`effort`（空值为 `"off"`）、`max_turns`、`tool_context`，其中 `context(attempt)` 接收从 1 起的累计尝试序号。`read(attempt, output, error)` 返回交给 `accept` 的回复，结果不经 `_parse`；没有可用结果时抛出传入的错误。失败运行的用量从 `exc.output["usage"]` 计入。每次调用经 `self.timeout(tools.timeout)` 取超时，经 `self.agent_env()` 取网关环境；每次尝试创建独立的网关观察者绑定，记录本次尝试中最近一次网关错误和是否发起过模型调用，并发步骤互不串。
- **Agent 失败归类**。已取消时调用一次 `read` 保留草稿后抛 `CancelledError`；回环网关因 Endpoint 删除或停用返回 404、或因 Endpoint 配置缺失返回 `endpoint_not_configured` 时，观察者记下原因，Runner 先调用 `read` 保留草稿再抛出对应的 `GatewayNotFoundError` 或 `EndpointNotConfiguredError`；截止时间已到抛 `RunDeadlineExceeded`；`balance_refusal(clerk_user_id)` 返回 `InsufficientBalanceError` 时抛出该错误；本次尝试记录到网关错误时沿用普通提问的重发规则；没有网关错误记录时，本次尝试未发起模型调用才按完整可重试规则（含超时、连接与进程中断文字）判断，发起过模型调用则只认明确拒绝（429、5xx、限流、过载）规则；其余抛 `CallFailed`。`on_event`、`read`、`accept` 抛出的其他异常原样传播。外部 Agent 来源遇到带工具的提问时抛 `CallFailed("This step needs the built-in pi Provider")`。
- **截止时间**。`RunOptions.deadline` 是 `time.monotonic()` 时刻。`run.timeout(limit)` 返回 `min(limit, 剩余时间)`，已到期抛 `RunDeadlineExceeded`。每次模型调用的超时取 `timeout()` 并作为网关 `timeout` 参数，同时把绝对截止时间传给网关 `deadline`；`deadline` 为 `None` 时沿用现有参数。退避等待不超过剩余时间，等待流程锁、步骤之间和等待并行项时检查截止时间，到期抛出 `RunDeadlineExceeded`。等待流程锁和并行项时每秒检查 `should_stop`。`run.failed_at` 记录终止运行的 `(步骤名, 项 key)`：某项抛异常时为该项，等待中到期时为第一个未完成项，步骤之间到期时为 `(刚完成的步骤名, "")`。
- **部分执行**。`execute(inputs, given=None, until=None)` 把 `given` 记为 `reused=True` 的结果并从最后给定步骤之后开始，执行到 `until`（含）并返回其值；未知名称或没有剩余步骤抛 `ValueError`。同一个 run 可多次 `execute`，`outcomes`、`usage` 和 `timings` 累积；`timings` 记录各步骤起止 `time.time()`。
- **环境**。`run.agent_env()` 首次调用时用 `app.gateway.core.prepare_chat` 校验 Endpoint 与模型，再经 `app.gateway.agent_server.agent_env` 取得网关回环环境，attribution 为 `CallAttribution(recipe.purpose, task_id=...)`；之后复用并在线程安全保护下按令牌年龄刷新。带工具的提问每次尝试按同一份准备结果创建独立令牌和观察者。自部署版绑定 `prepared.provider_id`，并通过运行内的拒绝观察者识别 Endpoint 失效。
- **中止**。Endpoint 不存在或已停用、存储读写错误、选模型失败、截止时间和取消直接向外传播。网关返回 `AgentProviderError` 的 `cancelled` 时，若本次运行已设置取消事件或 `should_stop()` 为真，Runner 抛出 `CancelledError`；其他 Provider 错误按 `AgentProviderError` 处理。
- **结果**。`run.outcomes[step]` 保留各项状态、用量、错误、`cause`（`failed` 项的原始异常；`CallFailed` 取其 `__cause__`，其余取自身）和 `latency_s`（本项从开始到得出结果的秒数，复用断点时由 `Checkpoint.load` 填写）。`Outcome.rejected` 标记回复未通过验收，`Outcome.replies` 统计本项收到的回复次数，含被拒的回复。`run.values(step)` 按计划顺序返回结果，`run.value(step)` 取单项。读到失败项时抛 `StepFailed`，包含首个失败项的标签或键及错误。`plan` 或 `compute` 抛出该异常时，Runner 将该步标为失败，后续步骤仍可检查已有结果。`execute(inputs)` 返回末步结果。
- **读取**。`goal.get` 和 `recipe.get` 均需 `artifacts:read`。绑定工作区的令牌须传入绑定的 `workspace`，省略或越界返回 403。未绑定的调用方可省略该字段，传入时校验归属。`goal.get` 省略 `name` 时按名称排序，指定时 `goals` 列表仅含该目标。`recipe.get` 必须指定 `name`。插件的 Goal 和 Recipe 按账户开关过滤，未知或已停用的名称返回 404。

#### 流程锁内的 StepCall 与 StepWork

`Recipe.exclusive` 默认为 `True`，`recipe_run` 按流程名和任务目录持锁；传入 `scope` 时锁的 kind 为 `f"{name}:{scope}"`。拿锁先以 `wait=False` 尝试一次，遇到 `NamedLockTimeout` 后改为等待；每次持锁运行在 `translation_attempts` 登记 `attempt`（`recipe-run:{kind}:{workspace}`），正常结束记 `succeeded`，异常或取消记 `failed`，写结局沿用三次重试与失败日志。等待者在到达和取锁后各读一次记录，只有持锁运行记录为 `succeeded`，且到达时该运行尚未有结局或是在到达后开始的，才记 `run.overlapped=True`；进程被杀留下的空结局不算成功。锁内业务抛出的 `NamedLockTimeout` 原样传出。`StepCall(key, label, messages, accept)` 和 `StepWork(key, label, work, fingerprint)` 依赖这把锁，非独占流程计划中出现时抛 `RecipeDeclarationError`。`key` 标识结果，`label` 标识出错项。`CallFailed` 记为 `failed`。`ReplyRejected` 可用 `fallback()` 生成保底结果，缺省记为 `failed`。

`StepWork.work(ask)` 在锁内调用任意多次 `ask(messages, accept, tools=None)` 得出结果；每次 `ask` 有 `step.attempts` 次机会，`Outcome.attempts` 累计。`work` 抛出 `ReplyRejected` 或 `CallFailed` 时本项记为 `failed`，计费、存储、取消与到期照常向外传播。

可选的 `Checkpoint.load(fingerprint)` 返回可复用的 `Outcome` 或 `None`。默认指纹是将 `messages`、`model`、`effort` 按键排序序列化为 JSON 后计算的 SHA-256，也可显式传 `StepCall.fingerprint`（`StepWork` 必须提供）。命中时标记 `reused` 并调用 `done`。新调用在状态不为 `failed` 时调用 `save(outcome)`。本项得出结果后调用一次 `done(outcome)`，含复用和 `failed`；`done` 抛错终止整次运行。

#### 逐个结果加锁的 SharedCall

`SharedCall` 用 `scope` 标识互斥写入的结果，用 `attempt` 标识可共享的输入。`work(ask)` 可调用零次或多次 `ask(messages, accept)`，返回完整结果。`SharedCheckpoint.read()` 在业务锁内读取 `SavedResult`，含可见值 `value`、版本 `version`、待交付的已付费结果 `paid` 和它要替换的版本 `paid_replaces`。`save(outcome)` 负责保存新结果或补交 `paid`。

1. Runner 在读断点前经 [`paid_attempts.py`](../persistence/paid_attempts.py) 查询 `translation_attempts`，主键是 `attempt` 的 SHA-256；进入 `work` 前读取同一 attempt 在 `paid_replies` 里按问题指纹留存的已接受回复。读取或创建记录失败时抛 `PaidAttemptError`（HTTP 503）。普通请求命中可见值即返回。其余请求等待跨进程锁 `paid-call:{scope}`，上限为 600 秒（`SHARED_CALL_WAIT_SECONDS`），超时抛 `NamedLockTimeout`（HTTP 503，`Retry-After: 1`）。
2. 取锁后重读断点和记录。请求到达时仍在执行或此后开始的同一输入调用算作重叠。优先复用可见值，主动替换（`replace=True`）要求版本已变或重叠调用成功。其次补交 `paid`，带 `paid_replaces` 时须匹配当前版本，未指定版本时仅普通请求或与成功调用重叠的替换请求可用。
3. 有可补交结果时跳过 `work`。新调用与补交都在锁内登记并保存，成功记 `succeeded`。除选模型失败外，`work` 抛 `ReplyRejected` 或 `ValueError` 时只将本项记为 `failed`、`rejected=True`，其余项继续。`CallFailed` 和其他向外传播的异常中止队列，已完成的结果保留。
4. `ask` 按 `call_fingerprint(messages, model, effort)` 查留存回复，命中就验收并返回，不再被接受时照常调用模型。调用模型前先把已接受而未留存的回复写入 `paid_replies`，单片段的调用不产生额外写入；写入失败只记日志并保留为未留存。`lost` 标记最近一次提问花了钱却没有被接受的回复，`unkept` 保存已接受、尚未写入 `paid_replies` 的回复。
5. `lost` 为真、`unkept` 非空或正在补交已付费结果（`reused`）时按已付费处理，失败记 `rejected` 或 `failed`，抛出的 `CallFailed` 带 `paid=True`；否则清除记录，等待者可接手并复用留存片段。重叠请求收到已记录的失败或 `INTERRUPTED` 时抛 `CallFailed(paid=True)`。成功后清理 `paid_replies`；`ReplyRejected` 或 `ValueError` 来自某次 `ask` 时保留之前的片段，来自全部 `ask` 之后的处理时清理，清理失败只记日志。写结局或清除记录时核对 `attempt_id`，最多尝试三次，耗尽后记日志，保留原调用结果。

持锁进程被杀后，数据库连接断开即释放锁。重叠请求若读到空结局且没有可复用结果，抛 `CallFailed(INTERRUPTED, paid=True)`，由用户点击重试。新请求到达时若能立即取得空闲锁，且锁内复查仍为同一条空结局，视为先前已中断，允许重新调用并复用已留存的片段。

### 提案

`propose` 在用户目录 `.proposals/<id>.json` 保存执行输入、写入者、预览、`notice` 和状态，`target_title` 记录创建时的目标笔记或论文标题，缺省为 `null`。`@preview` 为 `note.apply_edit`、`artifact.submit`、`checkpoint.rewind` 与知识点写入 `knowledge.update`、`knowledge.create`、`knowledge.bulk_update`、`knowledge.delete`、`knowledge.restore`、`knowledge.merge`、`knowledge.undo` 生成差异或术语列表，也可通过 `ProposalPreview.input_updates` 将预览依据合并到执行输入。知识点创建遇到已持有术语时，预览带 `notice`（`term_exists` 或 `term_in_trash`），随待确认提案返回并出现在 `proposal.get` 的结果中。同一写入者、Operation 和合并后的输入复用已有的 `pending` 记录。`job.start` 通过 `check_job` 先校验目标再调用其预览。没有预览的操作返回 `diff: null`。

提案档调用 [`artifact.submit`](#验收与提交) 时，内核先核对新内容的基准版本与摘要，再验收候选内容。版本冲突直接返回 409，验收失败直接返回 422。两项检查通过后才生成带差异的提案。预览阶段只比较当前 head 与候选内容。用户确认后，内核用原输入执行提交，再次核对版本与摘要并验收。

`checkpoint.rewind` 用同一批 head 生成差异和 `expected_heads`。每项记录 `kind`、`key`、版本号和按键排序的 `content_ref` 的 SHA-256 摘要，head 缺失时版本号与摘要均为 `null`。确认时内核在投影锁内、写入前核对整组基线。新增版本和同版本自动保存引起的内容变化都触发 Operation 冲突（409），提案记录为 `failed` 并提示重新审阅。REST 与自动档直接回溯可省略基线。

`proposals:read` 允许令牌读取自己的提案。`GET /api/proposals` 供登录用户查看全部记录，`POST /api/proposals/{proposal_id}/apply` 与 `POST /api/proposals/{proposal_id}/reject` 仅供用户决定。决定锁防止并发执行，冲突返回 409。确认把 `pending` 改为 `applying`，再以用户权限、原写入者和原输入调用 `execute_operation`，保存 `applied` 与结果或 `failed` 与错误。拒绝将待确认记录或执行中断后已释放锁的 `applying` 记录标为 `rejected`。账户清理时删除创建超过 7 天的提案。

### 产物与检查点

- **workspace**：一个任务目录（或用户级目录、论文目录）是一个 workspace。位于 app data root 下的路径取相对路径（如 `users/<username>/tasks/<task_id>`），其他目录取规范化绝对路径；所有读写按 workspace 精确过滤，跨用户或跨任务读不到彼此的产物。账户拥有的 workspace 是 `users/<username>` 及其子路径。
- **artifacts 与 artifact_heads**：`artifacts` 的字段为 `workspace`、`kind`、`key`、`version`、`content_ref`、`schema_version`、`status`、`validation_report`、`producer`、`input_lineage`、`params_hash`、`created_at`、`updated_at`，唯一键 `(workspace, kind, key, version)`；`artifact_heads` 每个 `(workspace, kind, key)` 一行指向当前 accepted 版本。状态取 `staged` / `accepted` / `rejected` / `superseded`。
- **不可变版本**：流程写入时登记新版本，`artifact.submit` 的新版本先以 `staged` 暂存。`accepted` 的更高版本把 head 移到自身并把旧 head 标为 `superseded`；乱序 promote 的较低版本标为 `superseded` 且不移动 head；`supersede_head` 把当前 head 标为 `superseded` 并移除 `artifact_heads` 行而不写入新版本（同一 key 的下一版本仍从历史最大版本递增）。`staged` / `rejected` 不移动 head。同一 key 的版本分配与 head 更新在 PostgreSQL 上按 workspace 取 `pg_advisory_xact_lock` 串行，SQLite 退化为进程内锁。`note_store` 对同一写入者的连续 `source="edit"` 保存在 5 分钟内调用 `amend_text` 合并到现有 head 版本，内容文件与内容原地更新，不新增版本或 OpRecord；超出窗口后生成新版本。
- **内容引用**：结构化产物（JSON/markdown/文本）每次写入新文件；二进制（页图、帧）按内容 sha256 去重，相同字节共用一个 blob；上传来源登记为 `type="reference"`，`path` 指向工作区内的原文件。内联上传登记大小和 sha256，预签名直传登记时只记录大小。移走或覆盖来源文件、签发直传 URL 前，为同路径仍与文件匹配的引用补存 sha256。替换材料时同时检查原路径和目标路径。路径为空时保留引用原样，文件读取或摘要补存失败时停止操作。读取时按版本 ID 取回后来补存的 sha256，校验已记录的大小和 sha256。恢复原文件后校验通过即可读取，同名文件内容不符时抛出 `ArtifactContentChanged`。缺少 sha256 的引用在同一 `(workspace, kind, key)` 下已有同路径新版本时，也抛出该异常。`artifact.get` 与 `artifact.diff` 将 `ArtifactContentChanged` 映射为 409 `conflict`。来源文件被替换后应登记新的 `source.*` 版本。`content_ref` 另记录 `media_type` 与去重/元数据；对象存储模式下经 `UniversalFileHandler` 要求 S3 同步。内部内容路径必须位于 `.artifacts/` 之下。
- **`.artifacts/` 目录**：任务目录下的 `.artifacts/` 存放派生内容与中间结果；`.artifacts/transcript_chunks/` 是转写的块结果，沿用该目录在导出、复制与未完成列表中的规则，不登记产物。
- **schema 与旧任务**：已知 kind 写入前经 `migrate_payload` 校验归一到当前 schema；`ensure_task_artifacts` 把旧任务目录已有文件登记为 `schema_version=0`，首次结构化读取迁移为当前格式并写入新版本，旧文件保持原样可读；没有 `source.*` head 时扫描旧任务目录，已有来源 head 时跳过扫描；扫描时跳过 `pdf_manifest.json` 记录的派生副本。清单损坏时按同目录原件的文件名哈希排除副本。清单读取失败时在登记来源前停止，直接调用的操作返回 503，`best_effort_record` 包裹的调用记录警告。生成与解析结果的登记规则见[验收与提交](#验收与提交)。
- **OpRecord 与检查点**：每次经 `ArtifactStore` 写入新版本时，在同一个索引事务里追加一条 `op_records` 行：`id`、`workspace`、`artifact_id`、`artifact_kind`、`artifact_key`、`version_before`（写入前该 `(kind, key)` 当前 head 的版本号；没有 head 时取历史最大版本号，首次写入为空；同一批内前一条 `accepted` 写入成为后一条的写入前版本）、`version_after`（本次新版本号）、`writer_type`（`user` / `run` / `plugin`）、`writer_id`、`run_id`、`group_id` 与 `created_at`。`put_*` 可显式传 `writer_type`、`writer_id`、`run_id`、`group_id`。写入者字段都省略时沿用上下文的写入者，`group_id` 独立取默认值，优先沿用上下文的组。上下文外，`writer_type` 从 `run_id`（`run`）、`user:*` producer（`user`）或 `run:*` producer（`run`）推断，其余为 `plugin`，`writer_id` 取 `producer`（run 取 `run_id` 或 producer），每次 `put_*` 调用默认生成一个 `group_id`，一次批量的所有产物共享同一个 `group_id`。
- **外部 Agent 笔记写入**。登录用户轮询 `GET /api/checkpoints/agent-note-writes`。首次省略 `since`，返回空 `writes` 和服务器时间 `checked_at`。后续将上次的 `checked_at` 作为带时区的 ISO 时间传入 `since`。服务器把起点限制在最近 24 小时内，再向前重叠 2 分钟以覆盖延迟提交。查询按当前用户的任务目录筛选个人令牌（`writer_id=token:<id>`）写入的 `note.final`，每组取最新一条，按时间倒序最多返回 20 组。客户端按 `group_id` 去重。每项包含 `group_id`、`task_id`、`title`、`writer_label`、`created_at` 与 `undoable`，标题或令牌名缺失时为 `null`。该组写入仍是笔记 head 且组内各产物都能恢复到组前版本时，`undoable` 为 `true`，可调用 `POST /api/checkpoints/groups/{group_id}/undo`。
- **可回溯 kind 与投影**。投影钩子把最终 head 同步到文件或索引。[note_rewind.py](../notes/note_rewind.py) 登记笔记、材料和论文的钩子，`plugin_documents.py` 为 `plugin.` 前缀登记同步文档标题的钩子。缺少钩子的 kind 回溯或撤销时抛 `CheckpointUnsupported`（HTTP 409）。
  - `note.final` 在笔记锁内同步正文、`.note_version` 和搜索索引。`note.highlights` 与 `paper.annotations` 分别同步 `note_highlights.json` 和 `paper_reader_lens_workspace.json` 中的高亮。
  - `slides.page_analysis` 与 `recording.page_analysis` 同步各自的 `all_pages.json`。`slides.page_text` 使用空投影，读取方直接使用 head。
  - `recording.transcript` 写回对应格式的 `transcription.*` 和输入指纹，并清除其他格式的旧转写。指纹沿血缘取录音或字幕的哈希，无法确定时留空。
  - 回溯 `paper.layout` 时把历史版面写回 JSON 文件。`paper.translation` 在 `locked_translation` 内同步 `paper_reader_translations.json`，只替换可见译文，保留废纸篓里的译文层。
  - 批量写入和投影共用各类型的锁。页面解析、页文本、转写和论文版面各用工作区投影锁。模型调用在锁外进行。回溯和撤销即使沿用原 head 也在锁内执行投影。锁超时抛 `NamedLockTimeout`，HTTP 返回 503 与 `Retry-After: 1`。
- **保留策略**由 `retention.run_retention` 统一执行。每个产物保留当前 head。head 的 `validation_report.acceptance.passed` 为 `false` 时，清理与笔记恢复共用 `artifacts.previous_restorable_version`，将上一个合格版本也视为当前内容。它是同一 `(workspace, kind, key)` 下版本号小于 head、状态为 `superseded`、没有验收失败记录且不带 `kept_aside` 标记的最高版本。head 验收通过或没有验收报告时，该版本回到普通清理范围。
  - 存储配额只算历史版本和废纸篓独占的字节：当前内容引用的文件不计入，共用文件只算一次。在用的录音、视频和课件都属于当前内容。废纸篓中的笔记按整个任务目录计量，目录内的版本文件只算一次。整份文件已计入时，其中的解释旧版、译文层或学习分支也只算一次。父子学习分支先后删除时，共有的节点只算一次。
  - 产物版本被替换或退休时开始计算 `RETENTION_DAYS = 7` 天，起点为 `superseded` 行的 `updated_at`，清理血缘时保持该值。从未当过 head 的版本（`staged`、`rejected`、未选中的 `recording.frame`）从创建时起算。恢复旧版与撤销都写入新版本，5 分钟内合并的连续自动保存算同一版本。OpRecord 随它写出的版本（`artifact_id`）保留与清理，同组产物各自到期。找不到版本行的记录从自身创建时起保留 7 天。
  - 知识点解释保留当前版，旧版从 `earlier[].replaced_at` 起算，包括废纸篓中知识点的解释。清掉的旧版计入 `pruned_versions`，释放字节取文件改写前后的大小差。内容损坏的解释文件记警告并跳过。指定 workspace 时跳过知识点解释旧版。
  - 满 7 天的条目照常清理。按配额清理前先测量历史占用。超额时将其余可清理版本、解释旧版和废纸篓条目按时间混排，从最旧开始清理，直到占用不超过配额。清理历史版本后文件回收结果不确定时，以及每清理一个废纸篓条目后，立即重新测量。测量失败、解释清单不完整或解释旧版清理失败时，暂停该账户本轮配额清理。`remaining_bytes` 是剩余历史占用，无法测量时为 `null`。
  - `prune_versions` 在工作区写锁内复核 head、恢复目标和候选版本，保留受保护的版本，跳过状态、更新时间或内容路径已变化的候选。删除版本和对应 OpRecord 时，保留的 `input_lineage` 中指向已删版本的条目标为 `cleaned: true`。提交后 `release_content` 在写锁内确认所有版本都已解除引用，才回收内容文件和帧投影文件。版本写入回执不明时也先核对引用，数据库不可用时保留文件。
  - 账户配额默认 `DEFAULT_STORAGE_QUOTA_BYTES = 1 GiB`。自部署版在 `/api/settings/storage-quota` 修改。`run_retention(username=..., workspace=...)` 对他人的 workspace 抛 `RetentionForbidden`。
  - `notes/note_history.py` 在首次访问时把 `note_history/` 快照一次性迁移为 `superseded` 的 `note.final` 版本与 OpRecord（`workspace_migrations` 标记 `note_history_to_checkpoints`），再删除快照文件。原快照 `created_at` 是正文被替换的时间，也是保留期起点。
- **workspace_migrations**：`(workspace, name)` 主键与 `migrated_at`，供各模块记录只执行一次的数据迁移；`delete_workspaces` 与账户删除按 workspace 前缀清理标记行。
- **废纸篓 kind 注册表**：`app.kernel.trash_registry` 提供 `register_trash_kind(TrashKindSpec)` 与 `register_trash_purge(kind, handler)`；`TrashKindSpec` 描述 `name`、存放表、id 列、名称列、`keeps_updated_at`、共享 marker 表的 `kind_value`、`marker` 与 `artifact`。现有 `note` / `plugin_document` / `folder` / `paper_folder` / `course` / `study_branch` / `conversation` / `endpoint` / `knowledge_merge` / `knowledge_relation` / `knowledge_point` / `cheatsheet` / `explanation` / `translation` / `material` / `paper` 由 `app.notes.trash_kinds.register_builtin_trash_kinds` 在启动时注册，彻底删除处理由 `app.notes.trash.register_builtin_trash_purges` 注册（`paper` 经 `paper_reader.trash_service.purge_paper` 清除论文自己的文件与行，保留同 id 笔记；`knowledge_merge` 的条目是 `knowledge_changes` 的 `kind = 'merge'` 记录，恢复时撤销合并，彻底删除记录行后，若来源知识点已不在任何知识点行中则清除它的学习树，讲解文件只在没有知识点行使用该 key 时清除）；`trash_store` 与 `/trash` 路由按注册表动态列出与校验，未知 kind 返回 422。`note` 的彻底删除由认领的 `note_trash` 行标记：清扫 `purge_note` 可重复执行并报告本轮移除数量，认领满 24 小时且一轮清扫没有移除内容后才删行，规则见 [notes](../notes/README.zh-CN.md#废纸篓)。
- **过期判定**：`stale_artifacts(task_folder, *kinds)` 按每个 head 的 `input_lineage` 与当前输入 head 推出过期的 `(kind, key)`，不存储过期标记。引用的输入缺失、或当前 head 的 id 变了且内容 sha256 不同时该 head 过期；内容 sha256 相同（同内容换来源）不算过期；引用的自身旧版本沿前一版本递归判断；当前 head 是 `input_lineage` 带 `migration` 的 schema 迁移版本时，沿它引用的上一版本比较 id 与内容 sha256；`artifact_ref` 的引用带内容 sha256 供比较。来源变化而产物内容相同时再次登记会写新版本并刷新血缘；重做阶段前清除完成标记，中断的半成品不被复用（见[解析断点](../document_parsing/README.zh-CN.md#解析断点)）。
- **写入与失败边界**：`put_*` 与 `put_*_batch` 在一次索引事务里分配版本、插入产物行与 OpRecord，写入 `accepted` 时把旧 head 标为 `superseded` 并移动 head，同一 workspace 的写入以 advisory lock 串行。`put_text` / `put_json` 可传入 `guard(transaction)`，SQLAlchemy 与 Data API 都在锁内分配版本前调用它，使归属检查、索引更新和产物写入共用事务。Data API 读用单条语句。流程登记时 schema 校验失败在写入前抛 `ArtifactSchemaError`；内容或索引失败抛 `ArtifactStoreError`。上传流程中页图、帧列表、帧图与音频引用的可选登记经 `best_effort_record` 执行，失败时记录 warning。材料和笔记单步 Operation 写入目标产物失败时，同步调用抛错，后台任务标为 `failed`。`note_store` 的正文保存与 `note.final` 登记同成同败，登记失败时恢复原正文与版本并抛 `NoteWriteError`；`note_store` 读路径每个进程只检查一次旧笔记 head。
  - 流水线保存解析或付费结果后，`register_outputs` 通过 `UniversalFileHandler` 将整批结果与 UTC 写入时间存入 `.artifacts/pending/<kind>/<encoded key>.json`，对象存储模式要求同步成功。记录写不下时记 warning 并照常登记，登记成功即算完成；只有同一结果的记录没写下且登记也失败（或因依赖的前一项失败而没有登记）时，处理完其余结果后抛 `StorageWriteError`，原登记异常作 `__cause__`。登记时按顺序解析输入 head，失败项及依赖它的后续项保留待登记记录，独立项继续登记。登记成功后删除记录，清理失败记 warning。
  - 读取来源、提纲或章节 head 前，`settle_outputs` 按写入时间补登记指定种类及其依赖的待登记输入。更新的同键 head（含回溯）取代旧记录。补登记失败保留记录并抛带原始原因的 `StorageWriteError`，损坏的记录抛 `StorageReadError`。旧任务扫描跳过待登记的键。只读检查用有效记录覆盖同键 head，保留存储原状。回滚用 `discard_outputs` 清除相应记录，删除失败上抛。

### 插件文档

每个账户的插件文档都在 `users/<username>/plugin_documents` 工作区。产物 kind 为 `plugin.<id>.<collection>`，由插件 ID 和集合名组成。同一 kind 下用 `key` 区分文档，每个版本保存 `title`、`markdown` 和 `data`。

索引表 `plugin_documents` 以 `(clerk_user_id, kind, key)` 唯一定位文档，记录文档 ID、当前标题与删除时间。链接表 `plugin_document_links` 记录文档当前链接的对象，目标为 `note:<id>`、`point:<id>` 或 `course:<id>`。读取历史版本、恢复旧版或回溯检查点都沿用当前链接。全实例共用的 `plugin_titles` 表记录每个保存过文档的插件包中的各语言 `title`，写入事务随内容一起更新；插件卸载后这一行仍然保留。

#### 调用权限

- 登录用户可用 `plugin_document.list` 列出自己的可见文档，按 `plugin_id`、`collection`、`key`、`link` 或标题中不区分大小写的 `query` 子串筛选；`plugin_id` 对已卸载的插件同样有效。将结果中的 `id` 作为 `document_id` 传给后续操作。`plugin_document.get` 读取当前或指定版本，`plugin_document.history` 按从新到旧列出版本，`plugin_document.export` 导出当前 Markdown 或含链接的 JSON，`plugin_document.delete` 将文档移入废纸篓。
- `OperationCaller.plugin_id` 携带插件身份，检查点将其记为 `writer_id`，写入者类型为 `plugin`。插件只看得到当前账户下自己的文档，列出时也只含自己的文档，传其他 `plugin_id` 返回 403 `forbidden`。按 ID 访问其他账户、其他插件或不可见的文档返回 404。
- 读取和导出需要 `plugin_documents:read`，保存、恢复旧版和删除需要 `plugin_documents:write`。`plugin_document.put` 与 `plugin_document.rewind` 声明 `plugin_only=true`，只有插件可以调用。用户与持有 `checkpoints:write` 的 Agent 经 `checkpoint.rewind` 或撤销组回到插件写过的版本，被替换的版本留在历史里。

#### 保存与恢复旧版

- `plugin_document.put` 在保存前用已登记的 Draft 2020-12 schema 检查 `data`，再执行该类型的验收器。未登记的检查项跳过。schema 不匹配返回 422 `invalid_input`，验收不通过返回 422 `validation_failed`，`details` 直接包含报告。执行检查时抛错返回 503 `unavailable` 和 `Retry-After: 1`。以上失败都发生在写入版本之前。
- `plugin_document.put` 提交内容和完整的 `links`，新建时传 `base_version=0`，更新时传当前版本号。`plugin_document.rewind` 传当前 `base_version` 和要采用的 `version`，用该版内容写入新版本。
- 内容和链接集合与可见的当前版本相同时，即使重试带着旧 `base_version`，也直接返回当前版本。仅改动链接也会写入新版本。
- 新增链接的目标须属于当前用户且在用。笔记先由 `UserNoteSource` 核对正文，写入事务再检查笔记的废纸篓标记、知识点和课程的归属与删除状态。目标不存在、属于他人或已删除时返回 404。保留的链接可以指向废纸篓中的对象。
- 写入冲突返回 409 `conflict`。版本或文档 ID 变化时，`details.server_version` 给出当前版本号（例如 `{"server_version": 3}`）。按同一键保存已删除或因链接对象全部隐藏而不可见的文档时，`details` 为 `{"reason": "in_trash"}`。

#### 废纸篓与清理

- 内核按链接对象的状态推导可见性。只要还有一个对象在用，文档就可见。全部进入废纸篓时文档随之隐藏，恢复任一个就重新可见，文档版本保持不变。无链接文档不受其他对象删除或恢复的影响。
- 单独删除的文档以 `plugin_document` 出现在废纸篓，恢复链接对象后仍保持已删除。恢复有链接的文档时须至少有一个链接对象在用，否则返回 409，提示先恢复其中一个对象。
- 彻底删除对象时移除指向它的链接。移除最后一条链接时一并清除文档、各版本文件和检查点。知识点合并时保留来源点链接，并为文档新增指向目标点的链接。撤销合并时只移除这次合并新增的目标点链接。
- 文档的列出、读取、导出与清理都由内核执行，未被插件代码认领的 kind 同样适用。账户导出包含文档索引、链接以及每份文档的 Markdown 和 JSON，账户删除一并清除文档。

### 验收与提交

验收器检查一个候选产物（`Candidate`）的内容和来源，返回 `ValidationReport`。同一批次通过 `ValidationContext` 复用来源信息。每种产物类型只登记一个验收器。插件文档的验收器由[宿主](../plugin_host/README.zh-CN.md#贡献与处理工具)动态登记，在 `plugin_document.put` 时调用。内置验收器按下面步骤登记。

1. 在领域模块用 `@validator("kind")` 装饰接收 `Candidate` 的函数，用 `report_of(issues, metrics)` 汇总结果。新增基础产物时把类型加入 `validation.py` 的 `BASIC_KINDS`。
2. 在 [validator_catalog.py](../validator_catalog.py) 加一行模块导入。[目录测试](../../tests/test_validator_catalog.py) 核对所有基础产物都有验收器。
3. 每种验收器都配“应拒绝”和“应通过”两组回归用例。前者核对错误码和位置，后者用有效内容防止误判。

报告的 `passed` 表示验收是否通过，`metrics` 保存覆盖率等指标。`issue_count` 记录全部问题数，`issues` 优先列出错误，最多保留 50 项。每项包含 `code`、`severity` 和 `message`，可附位置 `location`、原文片段 `source` 和修正示例 `example`。出现 `error` 即失败，`warning` 仅提醒。

**流程写入**。解析结果由 `artifacts.py` 的 `BaseArtifactStore._accept_prepared` 在登记前验收。范围限于当前 schema、状态为 `accepted` 且未带 `validation_report` 的基础产物。来源文件 `source.*`、旧任务登记（`legacy`）和迁移写入跳过自动验收。中间产物由下一步检查。`note.final` 的验收时机见[保存与版本历史](../notes/README.zh-CN.md#保存与版本历史)。

流程将报告存入 `validation_report.acceptance`，产物摘要通过 `acceptance` 返回报告。验收失败时完整的生成与解析结果仍成为 head，上一份通过验收的版本可恢复。验收器抛异常时，`acceptance()` 记日志，报告用 `passed: null` 和 `error` 标明异常类型。

**只读自查**。`artifact.validate` 提供免费检查，需要 `artifacts:read`。传 `content` 检查候选内容，传 `version` 检查已存版本，两者都省略时检查 head。响应的 `report` 返回本次结果。

来源文件（`source.*`）、页图（`slides.pages`）、帧列表与帧图（`recording.frames`、`recording.frame`）、音频引用（`recording.audio`）和[论文版面](../paper_reader/README.zh-CN.md#论文操作)（`paper.layout`）由上传或解析 Operation 产生，均可自查。来源文件、音频引用和二进制图片只检查已存版本。

**模型评分**。`artifact.score` 为 `note.final` 同步请求模型评分。用 `model` 指定评审模型，可选填 `provider`。声明的 scope 为 `jobs:run`，另需 `artifacts:read`。评分按写操作处理（`side_effect=write`）。只读档拒绝调用，[提案档](#提案)在用户确认后调用模型，自动档直接执行。MCP 写请求遵循[重发去重规则](../mcp_server/README.zh-CN.md#重发去重)。

**提交**。`artifact.submit` 需要 `artifacts:write`，支持以下六种产物。提案档先生成[提交预览](#提案)，用户确认后才执行下列写入步骤。

| 类型 | 键 | 登记模块 |
| --- | --- | --- |
| `note.final`（Markdown） | `note` | [笔记](../notes/submission_kinds.py) |
| `slides.page_text`、`slides.page_analysis`、`recording.page_analysis` | `all_pages` | [材料解析](../document_parsing/submission_kinds.py) |
| `recording.transcript` | `transcript` | [材料解析](../document_parsing/submission_kinds.py) |
| `paper.translation` | `translations` | [论文阅读器](../paper_reader/submission_kinds.py) |

[operation_catalog.py](../operation_catalog.py) 导入各领域的 `submission_kinds.py`。正文用 `register_submission` 登记，结构化结果用 `register_output_submission` 登记。每种类型还需登记投影钩子与锁。

1. 内核核对类型、键和大小，按 schema 归一化内容。`prepare` 核对归属。结构化结果先结算同类型的待登记记录。若目标仍无 head，内核把对应的任务文件登记为旧版本。可补登的文件包括正文、页面描述、帧描述、转写和译文。补登记使用独立检查点，撤销提交时可还原原文件。
2. 只有目标仍无 head 时才用 `base_version=0` 创建。补登记后用 `0` 提交不同内容会返回 409，`details` 带当前的 `server_version` 和 `server_sha256`。更新时用 `artifact.get` 返回的 `version` 与 `sha256` 填写 `base_version` 与 `base_sha256`，防止覆盖同一版本内合并的编辑。
3. 新内容连同输入血缘和写入组先记为 `staged`，原 head 保持可读。验收在投影锁外进行。格式或内容验收失败时，`settle_staged` 保存报告并标记 `rejected`，返回 `validation_failed`。验收依赖暂不可用时保留 `staged` 并返回 503。
4. 验收通过后，在投影锁内调用 `settle_staged`。它在同一事务中核对原 head 的 ID 与内容摘要、保存报告并切换 head。并发修改使候选版本转为 `rejected`，返回 409 和最新版本号与摘要。
5. 在锁内按新 head 执行投影。投影失败时，`revert_settled` 撤回本次切换并标记 `rejected`，随后恢复原投影和备份的文件。成功时返回产物摘要、报告和 `checkpoint_group_id`，已有前一版的提交可以按组撤销。

重复提交与当前 head 摘要相同的有效内容时，内核先重新验收，再在锁内确认 head 未变并同步投影。此路径复用当前版本，即使请求仍携带上一次提交的基准。当前版本来自 `artifact.submit` 且检查点仍在时返回原组号，否则组号为空。回溯和撤销跳过 `staged` 与 `rejected` 版本。这些版本与其他历史版本一起由 `retention.run_retention` 按保留期和配额清理。

## 分步重新生成的媒体不可回退

分步重新生成 slides/frames 提交在 `slides.page_analysis` / `recording.page_analysis` 投影锁内替换目录，以来源任务 id 为同一 `group_id` 登记笔记 workspace 的 `slides.pages` / `slides.page_analysis` 或 `recording.frames` / `recording.frame` / `recording.page_analysis`，被移除页/帧的旧 head 登记为 superseded 并移出 head，暂存 workspace 的产物行清理；产物在 `input_lineage` 带 `stepwise_regeneration` 标记，且每次分步提交都写一个新的带标记 page_analysis 版本（即使 `all_pages.json` 内容不变），边界是该 kind 最近一次带标记的 version。`slides.page_analysis` / `recording.page_analysis` 的 rewind 目标版本早于该边界，或要撤销的组就是分步重新生成组时，在锁内抛 `CheckpointUnavailable`（`REGENERATED_MEDIA_MESSAGE`，HTTP 409）；检查点列表通过 API 字段 `rewindable` 与 `rewind_reason` 标记不可回退及原因（当前没有检查点前端界面），替代路径是重新生成。`note.final` 等其他 kind 的 rewind/undo 照常。目录提交时先登记带分组与图片哈希的页面分析；记录和登记都失败时恢复原目录与 PDF 清单，仅登记失败时保留本次提交和待登记记录，分步运行收尾或读取来源时补登记。

## 接入

### 登记一个 Operation

1. 在所属领域的 `*_operations.py` 中用 `from app.kernel import operations as ops` 引入注册表，定义输入和输出模型。输入只接收业务参数，身份与权限取自 `OperationCaller`。
2. 实现 `resolve(request, caller)`，核对归属后返回目标。仅涉及当前账户时复用 `ops.own_account`，按工作区访问时复用 `app.kernel.artifact_operations.owned_workspace`。目标缺失或属于他人时抛出 `ops.not_found(...)`。
3. 用 `@ops.operation` 装饰同步 handler，复用领域函数并返回声明的模型。[checkpoint.rewind](checkpoint_operations.py) 的 `_owned_checkpoint` 先按 ID 读取记录、校验所属用户与可选的 workspace，handler 使用该记录的工作区和本次调用的写入者。

   ```python
   @ops.operation(
       "checkpoint.rewind",
       description="Restore the artifacts touched by a checkpoint group to the recorded versions.",
       input=RewindCheckpoint,
       output=RewindResponse,
       scope="checkpoints:write",
       side_effect="write",
       idempotent=True,
       undo="head",
       mode="sync",
       resolve=_owned_checkpoint,
   )
   def rewind(request: RewindCheckpoint, call: ops.OperationCall) -> RewindResponse:
       write = call.write
       assert write is not None
       try:
           result = rewind_checkpoint(
               request.checkpoint_id,
               workspace=call.target.workspace,
               writer_type=write.writer_type,
               writer_id=write.writer_id,
               run_id=write.run_id,
               group_id=write.group_id,
               expected_heads=request.expected_heads,
           )
       except CheckpointNotFound:
           raise ops.not_found("Checkpoint not found") from None
       except (CheckpointUnavailable, CheckpointUnsupported) as exc:
           raise ops.conflict(str(exc)) from None
       return RewindResponse.model_validate(result, from_attributes=True)
   ```

4. 长操作声明 `mode="job"` 和 `output=JobHandle`，完整调用示例见 [任务生命周期测试](../../tests/document_parsing/test_job_operations.py)。handler 用 `task_manager.create_task` 建立任务或用 `task_manager.transition_task` 原子认领已有任务，认领冲突返回 409。成功后经 [execution.py](../document_parsing/execution.py) 的 `dispatch_*` 派发，返回 `JobHandle(job_id=task.id, status=...)`。
   - 派发前，`start_run` 把写入者、`run_id` 与 `group_id` 保存到任务的 `result.operation`。本次派发的运行标识另存于 `result.execution.run_id`。
   - worker 在 `with write_context(job_write_context(task)):` 内登记产物。`ContextVar` 不会自动传入线程池的新线程。提交任务时显式传递 `writer_type`、`writer_id`、`run_id`、`group_id` 给写入函数，或把上下文传入线程并在线程内进入 `write_context`。
5. 已有 REST 路由复用登录依赖，构造 `OperationCaller.session(current_user)`，经 `execute_operation` 调用并适配响应。测试覆盖权限不足、跨用户访问和成功结果，写操作核对检查点分组，长操作核对重复认领与 worker 写入者。
6. 新组在 [operation_catalog.py](../operation_catalog.py) 加一行模块导入（如 `import app.kernel.checkpoint_operations  # noqa: F401`），把新增名称加入 [目录测试](../../tests/test_operation_catalog.py) 的预期名称集合。
7. 在仓库根目录运行 `pnpm sdk:generate`，将 `sdk/operations.json` 与 [TypeScript 和 Python 生成物](../../../sdk/README.zh-CN.md) 随声明一起提交。

### 登记一条 Recipe

1. 在业务模块定义各步的输入、产出、prompt、工具、输出模型和处理函数。整条流程需要独占时选 `StepCall`，按需提供 `Checkpoint`，见[课后丰富](../note_generation/enrichment/recipe.py)。逐块触发的短请求选 `SharedCall`，提供 `SharedCheckpoint` 并设置 `exclusive=False`，让同一目录里的不同块并行，见[论文翻译](../paper_reader/translation_recipe.py)。断点文件经 `UniversalFileHandler` 读写。
2. 用 `register_recipe` 登记流程，用 `register_goal` 登记指向该流程的目标。确保 [operation_catalog.py](../operation_catalog.py) 在 `check_catalog()` 前直接或间接导入声明模块。
3. 在任务入口组装 `RunOptions`，用 `RunOptions.endpoint` 传入网关来源：Endpoint id 或外部 Agent 来源 `agent:<id>`（默认 `None` 走默认 Endpoint）；来源由 `llm/model_source.py` 解析，外部 Provider 的模型、状态与能力由网关在派发时校验。传入模型或 `choose_model`、用户、任务号、`should_stop` 与 `on_progress(step, done, total)`。在 `with recipe_run(name, folder, options) as run:` 内读取输入、调用 `run.execute(inputs)` 并保存结果。示例见[录音补充任务](../document_parsing/enrichment_job.py)。

### 产物接入

- 阶段输出用 `record_json_artifact` / `record_text_artifact` / `record_bytes_artifact` / 批量的 `record_json_artifacts`、`record_reference_artifacts` 或 `artifact_legacy` 的语义化 helper。`producer` 标明来源（如 `recipe:slides`、`recipe:recording`、`recipe:notegen`、`user`、`legacy`），`input_lineage` 存 `{"inputs": [{"artifact_id", "kind", "key", "version"}]}`。需要区分用户、Agent Run 与插件时传 `writer_type` / `writer_id` / `run_id`；同一步写多处时传同一个 `group_id`。
- `put_json_batch` 与 `record_json_artifacts` 接受 `(kind, key, payload)` 或 `(kind, key, payload, input_lineage)`。第四项覆盖该条目的批次默认血缘。`record_frame_lists` 可单独或同时登记 `all` 与 `selected`，后者优先取同批 `all` 的内容哈希，单独写时取已有 `all` head 的哈希。
- `slides.pages` 按 `page_NNN` 登记二进制页图。`slides.page_analysis`、`slides.page_text` 与 `recording.page_analysis` 各用键 `all_pages`。`slides.page_text` 的 schema 校验页面键为八位小写十六进制哈希、下划线与至少三位页码，值为字符串。`record_recording_audio` 在 schema、输入血缘、引用路径、sha256 与大小都匹配时沿用 head。`recording.transcript` 键 `transcript` 保存 `{"format", "content"}`。`paper.layout` 保存归一化版面，`paper.translation` 保存译文 store。
- 笔记 JSON 产物 `note.source_index` 用键 `source_index`，`note.outline` 与 `note.outline.skeleton` 用 `outline`，`note.chapter.skeleton` 与对应的 Markdown 章节 `note.chapter` 共用章号键 `ch_NN`。合并稿 `note.merged` 与正文 `note.final` 用 `note`，块修复稿 `note.repair` 用 `blocks`。
- 保留策略由周期 `purge_expired_trash` 任务（Celery beat）调用 `run_retention_for_all_users` 执行，也可经 `POST /api/checkpoints/retention/run` 针对当前用户立即执行。
- 对外接口：`GET /api/checkpoints?workspace=&limit=`（每项带 API 字段 `rewindable` 与 `rewind_reason`，当前没有检查点前端界面，范围见[分步重新生成的媒体不可回退](#分步重新生成的媒体不可回退)）；`POST /api/checkpoints/{checkpoint_id}/rewind`（可选 `{"workspace": ...}`，响应 `{checkpoint_id, group_id, rewind_group_id, changes: [{kind, key, target_version, head_version}], conflicts: [{kind, key, previous_head_version, target_version, new_version}]}`；未知或他人检查点 404，目标版本已清理 409）；`POST /api/checkpoints/groups/{group_id}/undo`（可选 `{"workspace": ...}`，响应 `{group_id, undo_group_id, changes, conflicts}`，未知或他人组 404，目标版本已清理 409）；`POST /api/checkpoints/retention/run`（可选 `{"workspace": ...}`，非自有 workspace 返回 404，响应 `{pruned_versions, pruned_op_records, purged_trash, freed_bytes, remaining_bytes}`）；`GET|PUT /api/settings/storage-quota`（`{quota_bytes}`，范围外 422）。
- 生命周期：账户导出跳过任务下的 `.artifacts/` 派生内容目录并导出 `data/artifacts.json` 索引；笔记/论文彻底删除与账户删除按 workspace 前缀清理 `artifacts` / `artifact_heads` / `op_records` 行。
- 新表与列迁移见 [persistence](../persistence/README.zh-CN.md)。检查点与保留策略对应 Alembic `b9c0d1e2f3a4`（down_revision `e0a1b2c3d4e5`）与 Data API `0041_checkpoints_retention.sql`，插件文档对应 Alembic `d7f3b9e5a2c4`（down_revision `c8e2f4a6b1d3`）与 Data API `0068_plugin_documents.sql`。

## 已知限制

- 没有 `source.*` head 的任务（例如只有笔记、导入的笔记）每次调用 `ensure_task_artifacts` 都会重新 `list_tree`，当前没有扫描结果缓存。
- 回收无引用的内容文件失败时记录 warning。已提交的版本清理仍然生效，存储中可能留下孤立文件。
- Data API 配额读取依赖 `users.clerk_subject` 映射，宿主账户表的实现与 SQLAlchemy `auth_users` 分别维护。

## 验证

在 `backend-test` 容器内按范围选择命令，命令前缀见[测试地图](../../../docs/testing.zh-CN.md)。

```bash
# Operation 注册表与各组操作
pytest tests/kernel/test_proposals.py
pytest tests/kernel/test_recipes.py tests/kernel/test_recipe_runner.py tests/kernel/test_shared_calls.py
pytest tests/test_operation_catalog.py tests/kernel/test_operation_routes.py tests/kernel/test_operations.py tests/kernel/test_artifact_operations.py \
  tests/kernel/test_checkpoint_api.py tests/document_parsing/test_job_operations.py tests/notes/test_source_operations.py \
  tests/document_parsing/test_slides_operations.py tests/document_parsing/test_recording_operations.py \
  tests/paper_reader/test_paper_operations.py tests/learning/test_knowledge_operations.py tests/learning/test_progress_routes.py \
  tests/notes/test_edit_operations.py tests/note_generation/test_step_operations.py tests/note_generation/test_step_jobs.py \
  tests/note_generation/test_render_operations.py tests/note_generation/test_repair_block_operation.py \
  tests/note_generation/test_enrich_operation.py tests/note_generation/test_registration_rule.py

# 插件文档、废纸篓与索引迁移
pytest tests/kernel tests/notes tests/persistence/test_plugin_documents_migration.py -k plugin_document

# 内核与存储迁移
pytest tests/kernel tests/persistence/test_artifacts_migration.py tests/persistence/test_checkpoints_migration.py
```

`tests/kernel/test_artifact_store.py` 在 SQLAlchemy 与 Data API（测试 Postgres 上实跑 Data API SQL）两端覆盖版本递增、head 移动、head 退休、二进制内容哈希去重、workspace 隔离、同一 key 并发写、来源引用、内部路径边界、批量写、按 workspace 删除与旧目录登记/读取迁移；`tests/kernel/test_artifact_content_lifecycle.py` 覆盖写入回执丢失、数据库不可用、锁内复核与最后一个引用解除后的文件回收。

`tests/kernel/test_history_usage.py` 覆盖本地和对象存储清单、去重与读取失败。`tests/kernel/test_trash_item_files.py` 覆盖各类废纸篓条目的文件范围、共享附件与部分文件计量。`tests/kernel/test_retention_quota.py` 覆盖在用媒体、共用文件、超额清理与测量失败。`tests/kernel/test_checkpoints_retention.py` 覆盖 OpRecord 字段、任一检查点回溯、`group_id` 整组回溯与撤销、撤销新创建产物返回不可用、冲突版本与幂等、未知/不可用检查点、未选中帧文件在普通 page_analysis rewind/undo 后保留、7 天清理、配额从最旧清理与 head 保留、保留期从版本被替换时起算、OpRecord 随版本保留与清理、head 退休、从未当过 head 的版本、自动保存合并、清理期间并发保存、未选中帧清理、血缘清理标记、废纸篓参与配额清理、`all_pages.json` 投影同步、workspace 迁移标记与跨用户拒绝；`tests/kernel/test_checkpoint_api.py` 覆盖检查点 HTTP、跨用户拒绝与配额设置；`tests/kernel/test_artifact_staleness.py` 覆盖按血缘与内容哈希推出过期、同内容换来源登记新版本刷新血缘、迁移版本的自引用追溯与下游当前判定、字幕转写按字幕血缘过期而录音变化保持当前、批登记刷新、来源退休后过期与 workspace 隔离（双后端）；`tests/kernel/test_artifact_statements.py` 用计数假 client 统计 30 页课件与录音登记的 Data API 语句数；`tests/persistence/test_artifacts_migration.py` 与 `tests/persistence/test_checkpoints_migration.py` 覆盖 Alembic 迁移与 ORM 的一致性和各自的约束，`tests/persistence/test_alembic_head.py` 核对 SQL 迁移的列。
