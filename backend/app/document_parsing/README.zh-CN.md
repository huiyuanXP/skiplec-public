# Document Parsing

[English](README.md) · 简体中文

上传会话与预签名上传、幻灯片/录音解析、task 生命周期、执行后端分发，以及 Markdown/HTML note 生成路由。所有路由挂载在 `/api/file_parser`（`routes.py` 聚合上传、task 与预签名子路由，`note_routes.py` 独立挂载）。

## 文件

| 文件 | 职责 |
| --- | --- |
| `source_facts.py` | 读取来源文件，核对 PDF 页数、录音时长和帧文件。同一批验收共用测量结果 |
| `slides_validators.py`、`recording_validators.py` | 核对来源文件、课件页与 PDF 的对应关系、音频引用、帧文件、描述与转写时间，见[材料验收](#材料验收) |
| `submission_kinds.py` | 登记[可提交的材料产物](../kernel/README.zh-CN.md#验收与提交)、输入来源与对应的任务文件 |
| `routes.py` | 路由聚合与 `POST /slides-and-recording` |
| `upload_routes.py` | [课件与录音上传](#上传与-task-api)校验文件、模型和 Endpoint，创建任务并保存输入。`task_folder` 指向论文时返回 404。补充录音时用 `source_materials.add_recording` 返回的最终键登记来源，内联上传还使用路由暂存的文件 |
| `presigned_upload.py` | `/upload` 下的 S3 预签名上传；`validate_task_folder`、`validate_s3_key`（owner path 与格式校验，`upload_routes.py` 同样使用）、`ALLOWED_CONTENT_TYPES` 与材料暂存前缀 `material_staging_prefix` / `build_material_staging_key` / `material_staging_filename`；材料替换键使用 24 位 hex 材料 id，补充录音键使用 `ADDED_MATERIAL`（`added`）并用 `added_material_staging_filename` 辨认；`/presign`、`/presign/material-replacement` 与 `/presign/material-addition` 的 `task_folder` 指向已上传论文 id 时返回 404，替换和补充录音入口校验文件名与上传类型 |
| `task_routes.py` | 单个任务的查询路由调用 `job.get` 核对归属、对账失联任务并读取最新状态。各种状态的响应都带 `Cache-Control: no-cache`，因为阶段重试和图片重试沿用同一个任务 ID。取消路由调用 `job.cancel`，图片重试路由调用 `job.retry_images`，阶段重试经 `_claim_retry` 认领并派发。`/tasks` 与 `/tasks/active` 经 `trash.visible_tasks` 过滤废纸篓笔记的任务；`/tasks/active` 对在途 Celery 任务做一次批量失联核对并返回最新状态，刚转为 `timed_out` 的任务仍随本次响应返回。`/tasks/unfinished-folders` 读取 `trash_store.snapshot` 的笔记 id 集合并排除废纸篓与已认领笔记 |
| `image_retry.py` | `job.retry_images` 在原任务内用 `given={"select": selection}` 接续描述和发布，只重试指定的失败图片。新检查点记录当前用户或 Agent Run |
| `job_operations.py` | `job.start` 启动指定的长操作。`job.get` 读取已保存的状态、进度与结果，先用 `settle_lost_run` 结算失联的 Celery 任务，仍在途时再走各任务类型的时间窗规则，并返回最新状态；对账只更新任务状态、不改用户内容，声明仍是只读操作，只读令牌也可触发。`job.cancel` 取消活跃任务及关联工作流任务。查询、取消与图片重试共用 `_resolve_job` 检查归属，并经 `trash.ensure_live_task` 排除废纸篓笔记。任务不存在、属于他人或关联笔记已移入废纸篓时均返回 404 |
| `slides_operations.py`、`recording_operations.py` | [材料单步处理](#材料单步处理)的输入、前置检查与 Recipe 调用 |
| `source_jobs.py` | `Sources.files` 按引用顺序取当前材料并补登记缺失的来源引用，`source_job` 声明后台步骤，`run_source_step` 执行并写回结果 |
| `note_routes.py` | `generate-note*` 路由、分章/大纲审阅、[分步重新生成](../note_generation/stepwise/README.zh-CN.md)与课后丰富路由 |
| `processors.py`、`_task_state.py` | 前者等材料解析完成后启动笔记生成，后者跟踪运行中的子进程以便取消 |
| `slides_processor.py` | `process_slides_task` 运行课件流程并报告进度。提供 `render_slide_pages` 和 PDF 页码映射 |
| `slides_recipe.py` | 登记 `slides.parse` 和同名 Goal。`run_slides` 执行[课件解析](#课件解析) |
| `recording_processor.py` | `process_recording_task` 按所选来源准备媒体，并行执行后续步骤，汇总进度、结果和错误 |
| `recording_recipes.py` | 登记 `recording.screenshots`、`recording.transcript` 和同名 Goal。`run_screenshots`、`run_transcript` 分别执行两条[录音管线](#录音管线) |
| `screenshot_pipeline.py` | `extract_screenshots` 抽帧并登记全部帧的列表，返回帧路径和复用标记 |
| `transcript_pipeline.py` | `extract_audio` 返回音频路径和复用标记。`import_subtitles` 和 `transcribe_speech` 通过 `_commit_transcript` 登记整段转写，返回 `TranscriptResult`。`has_reusable_transcription` 检查能否复用 |
| `image_descriptions.py` | `image_steps` 为课件和截图提供[图片描述与发布](#图片描述与发布)两步。`image_options` 设置模型选择、并发和取消回调，`image_progress` 将完成数换算为进度 |
| `task_service.py` | `TaskService` / `task_manager`、`Task`、`TaskStatus`、`TERMINAL_STATUSES`、`TaskType`（含 `account_export`、`paper_parse`）、`hold_run` / `is_superseded`（worker 的 run 声明与取代判断）；SQLAlchemy `task_jobs` 或 Data API（`app.persistence.task_jobs`）；`delete_tasks_by_folder(folder, clerk_user_id, task_types=None)` 按文件夹删除任务行，传入 `task_types` 时只删指定类型（论文永久清除只删 `paper_parse`，保留同 id 笔记任务行）；`TaskService.create_task` 接受可选 `task_id` 与 `result` 并在首次 INSERT 同时写入（Data API 用 `CAST(:result_json AS jsonb)`），返回带给定 id 与 result 的 `Task`；状态规则见 [Task 状态规则](#task-状态规则) |
| `task_config.py` | `QueueType`（`default_queue`、`video_queue`）、`TaskRegistry`、`get_task_routes`；注册 `extract_relations`（超时 1800）、`run_plugin_task`（超时 1800）、`paper_parse`（超时 1800）、`export_account_data`（超时 3600）、`purge_expired_accounts`（超时 1800）、`purge_expired_account_exports`（超时 1800）与 `reclaim_gateway_reservations`（超时 900，默认队列） |
| `execution.py` | 执行后端选择与 `dispatch_*`（含 `dispatch_relation_extraction`、`dispatch_term_extraction`、`dispatch_plugin_task`、`dispatch_account_export`、`dispatch_paper_parse_task`）、`start_run` / `new_execution`、`stop_dispatched_task`、workflow 对账。派发时 `start_run` 把当前写入上下文保存到 `result.operation`，worker 通过 `job_write_context(task)` 取回 |
| `task_specs.py` | 用 Pydantic 定义三条 Recipe 的参数 `SlidesSpec`、`ScreenshotSpec`、`TranscriptSpec`。`RecordingSpec` 继承后两者并加 `sources`。`recipe.get` 的 `params_schema` 返回各流程的参数结构 |
| `celery_tasks.py` | Celery 任务：`process_slides`、`process_recording`、`process_slides_and_recording`（关键字参数，spec 以 `slides_spec` / `recording_spec` 字典传递）、`generate_notes`、`run_source_step`、`run_note_step`、`enrich_note`、`generate_cheatsheet`（速查表生成，见 [cheatsheet](../cheatsheet/README.zh-CN.md)）、`extract_relations`（知识点关系抽取，见 [knowledge_map](../knowledge_map/README.zh-CN.md)）、`paper_parse`（委托 `paper_reader.parse_job.run_paper_parse`）、`run_plugin_task`、`export_account_data`（账户数据导出，见 [auth](../auth/README.zh-CN.md)） |
| `enrichment_job.py` | `run_note_enrichment` 用 `RunOptions` 传入模型、Provider、任务号、进度和取消回调。在 `recipe_run("note.enrich", folder, options)` 的阶段锁内读取来源、复查转写指纹、取得正文版本和文件名并运行[课后丰富](../note_generation/enrichment/README.zh-CN.md#流水线)。保存时在笔记锁内核对版本、文件名和取消状态。编辑或改名冲突时任务失败，保留用户修改。取消在任务边界转为 `GenerationCancelled` |
| `streaming.py` | [笔记生成 SSE](#note-generation-api) 支持单写手 v1/v2、分章和分步重新生成。`iterate_sync_stream` 在线程池迭代并收尾，`SyncStreamingResponse` 等待收尾。断线时 `finish_on_disconnect=True` 让生成器跑完，否则立即关闭。`_iter_with_heartbeat` 在 15 秒无输出时发 `: ping` 防止代理超时。保存见[流式提交](#流式提交) |
| `unfinished_folders.py`、`helpers.py` | 任务清单严格读取字面目录名（含方括号与点开头目录），已发现的目录读取失败时中止本次核对，按需为 Chat 归属核对合并当前与旧目录下的根文件及所有格式的历史快照，未完成 task 文件夹恢复只列普通目录中的笔记工作（见 [未完成列表](#未完成列表)）、模型/Endpoint 校验、共用的 `writer_choice` 模型与来源配对解析与 PDF/文件辅助 |
| `sidenote_handler.py` | `dedup_slides` 删除重复页，`dedup_frames` 保留全部帧并登记选中列表与帧图。两者都返回选中文件名与 `warnings`，后者还返回列表产物。`record_slide_page_analysis` 和 `record_recording_page_analysis` 登记描述汇总 |

上传对象通过 `UniversalFileHandler` 维护本地/S3 一致的 owner path。各阶段输出经 [kernel](../kernel/README.zh-CN.md) 的 `ArtifactStore` 登记不可变版本、内容引用与输入血缘；旧任务目录读取时按需登记（`ensure_task_artifacts`）。

转写 `recording.transcript`、课件 `slides.page_analysis` 与录像截图 `recording.page_analysis` 保存结果后经 `register_outputs` 登记产物并保留待登记记录。上传流程在待登记记录写入失败时仍尝试直接登记。只有记录和登记都失败时才报错并保留可重试检查点。仅登记失败时，笔记操作在读取来源前补登记。材料单步任务要求返回目标产物，登记失败时任务标为 `failed`。结果文件读取失败时任务报错。转写血缘按录入来源（纯文本字幕来自字幕时记 `source.subtitle`，否则记 `source.recording`），内容相同且未过期时沿用原产物版本。重试时按[解析断点](#解析断点)和[图片描述与发布](#图片描述与发布)的规则复用转写和逐图描述，从检查点重建 `all_pages.json`。分章生成在正文提交后尝试补登记剩余产物，失败时记录警告，保留待登记记录供下次读取。

## 未完成列表

`unfinished_folders.py` 在读取时按目录内容判断归属。在废纸篓的笔记（含已认领的行）、论文 metadata 的目录先排除；已有笔记正文（含只有 `note_with_images.md` sidecar）的目录在最近一次写笔记的任务是失败或超时的课后丰富、或有一项等待继续的丰富时照常列出，供使用者重试或恢复，其余已有正文的目录隐藏；其余按顺序判断：

1. 只有 `retired` 记录：流程已下线，隐藏。
2. 有论文 sidecar（`paper_reader_translations.json`、`paper_reader_lens_workspace.json`）和 `.artifacts/` 版本历史之外的文件：笔记工作，列出；没有 task 记录且来源产物只有 `source.textbook` 的目录隐藏。
3. 带论文 sidecar：属于论文，task 记录不影响结果。
4. 只有 `.artifacts/` 或是空目录，且没有 task 记录或只有 `paper_parse` 记录：没有可恢复的笔记，隐藏。
5. 只有 `.artifacts/` 或是空目录，且有其他 task 记录：在库论文的目录隐藏，其余列出。只有这一步查询论文库，一次请求至多查询一次，查询失败时接口返回 500。

等待继续的丰富来自补充录音任务：未完成列表按 `created_at` 倒序查看 `note_generation`、`note_enrichment` 或 `workflow.enriches_note` 为真的 `recording` 任务；遇到 `note_generation` 即结束，遇到 `note_enrichment` 记下其 `result.workflow.recording_task_id`，遇到第一条补充录音 R 时判断。R 的状态不是 `cancelled`，且记下的丰富任务中没有录音 ID 为空或等于 R 的任务时成立，转写中、转写完成和转写失败都算——一次丰富只对应它开始时的那段录音，后来的录音继续等待自己的丰富。此时返回项的 `pending_enrichment` 为 `{recording_task_id, model, provider}`：`recording_task_id` 是录音任务 id，`model` 是录音任务模型，`provider` 取该任务 `workflow.provider`（没有时为 `""`），且 `can_generate` 为 false，避免触发整篇生成。补充录音已取消、它之后有录音 ID 为空或等于它的丰富任务、转写与上次完成的丰富相同（`already_enriched`，`/enrich` 用同一判断返回 409）、之后有整篇生成、或只有普通录音任务（没有 `enriches_note`）时不列出。失败的丰富之后又加入新录音时，`pending_enrichment` 指向新录音。没有笔记正文的目录 `pending_enrichment` 为 null。

本地存储下读取只列目录，磁盘内容保持原样：账户没有任务目录时得到空结果；没有论文库时，笔记工作照常列出。

未完成文件夹返回解析 Endpoint `provider`（最新解析任务的 `workflow.provider`，没有时取最新带 workflow 的任务里的取值）与成对的 `note_model` / `note_provider`：依次取最新笔记任务的 `result.note_selection`、最新带 `note_model` 的 workflow、旧记录的笔记任务模型或解析模型回退；`note_selection` 由流式生成、大纲审阅提交和重跑笔记步骤的分步重新生成写入；来源未记录 provider 时，仅笔记模型与解析模型相同才返回解析的 provider，否则返回空字符串。同时返回 `note_mode`、`chapter_model`、`chapter_provider`：`note_mode` 按同一优先级取任务结果或 workflow 的 `mode`；外部 Agent 的 chaptered 笔记再取任务结果或 workflow 保存的章节 Endpoint，其余情况为空字符串。

## 接入

### 派发前的模型检查

上传、任务和图片重试、手动与流式生成、单章重做、丰富、分步和大纲审阅在写文件、创建或认领任务、开启流与付费调用前，先对每个实际使用的来源（Endpoint id 或外部 Agent 来源 `agent:<provider_id>`）和模型组合执行 [派发检查](../llm/README.zh-CN.md)，再校验用途权限。HTTP 422 的 `detail.code` 区分 `endpoint_missing`、`endpoint_disabled` 和 `model_unavailable`，外部来源另有 `provider_unknown`、`provider_disabled`、`provider_unavailable` 与 `capability_unsupported`，另含英文 `message`、规范化的 `endpoint_id` 和 `model`。自动路由仍按用途权限返回 403。组合上传的幻灯片、截图与笔记模型共用 `provider`。幻灯片与选中的截图要求 `vision`。Endpoint 来源的笔记按写作方式要求 `tools`（chaptered）或 `chat`（single）；外部 Agent 来源整篇要求 `chat`，分章时 Agent 写提纲并由 `chapter_model`、`chapter_provider` 指定的 Endpoint 提供 `tools`。分步重新生成中，提纲、章节与渲染修复步骤要求 `tools`，单篇笔记步骤要求 `chat`；选外部 Agent 来源时在创建任务前按 `capability_unsupported` 返回 422。外部 Agent 来源未带 `mode` 时按 single 处理，Endpoint 来源取 `NOTE_GENERATION_MODE`。选中转写且未上传字幕时，在笔记模型校验后、文件保存和任务创建前检查独立的转写设置，自部署版将选择快照写入 `workflow.recording.transcription`。

### 用量记录

用量记录由[模型网关](../gateway/README.zh-CN.md)完成：外部 Agent 来源调用记录 Provider 上报的 token（未报告为 NULL）、金额 0，不写 `token_transactions`，失败与取消同样留痕且不估算。本模块的每次调用传 `attribution`（`slides_parse`、`recording_parse`、`note_generation`、`document`，任务号为对应任务的 `task_id`）。

存储故障：付费步骤的素材（原图、源 PDF、转写与音频、笔记输入、解析产物下载）或阶段输入的文件内容哈希读取失败时停在模型调用前，接口返回 503、任务记为失败；阶段输出或完成标记未确认写入时该阶段失败，重试不把半成品当作完成；`retry-images` 保留原汇总与失败清单。幻灯片、录音与笔记任务的消息重复投递时，已 `completed` 的任务直接结束，失败图片由用户通过 `retry-images` 重试；幻灯片与录音任务此时只清理本机工作目录并继续触发笔记，对象存储里的结果（含图片重试后的汇总）保持不变。解析中断后再次执行时，各处理阶段按输入哈希复用未变的检查点，逐图复用只为未完成的图片调用模型并记录用量；笔记任务中断或失败后再次执行时，分章生成复用输入哈希未变的提纲与章节检查点。本机缺少解析产物时，worker 把它们下载到数据根目录下的任务目录，检查点因此写入对象存储并可由另一台 worker 续用；下载的目录在任务成功后整个删除，失败后只留 `note_parts/`：上传失败时它是已付费结果的唯一副本。下载保留本机已有的 `note_parts/` 文件。

### 上传与 task API

- `POST /upload/presign`、`/upload/confirm`、`/upload/delete-key`：预签名对象上传、确认与撤销；`POST /upload/presign/material-replacement` 按当前用户、`task_folder` 与 `material_id` 在服务端生成笔记的 `.staging/materials/<material_id>/<32 位 hex token>/<文件名>` 暂存键，`POST /upload/presign/material-addition` 按同一校验生成补充录音的 `.staging/materials/added/<32 位 hex token>/<文件名>` 暂存键，调用方不能指定目标路径。
- `POST /slides`、`/recording`、`/slides-and-recording`：解析入口；组合 workflow 创建 slides、recording 与 note_generation 任务。上传保存成功后把输入文件登记为 `source.slides` / `source.recording` / `source.subtitle` 产物：按原任务 key 引用并记录 sha256 与大小（内联上传本地流式计算，预签名上传请求内用对象元数据取大小，来源 sha256 为空，读取时按 size 和同键更高版本引用同一路径判定；登记在线程池执行），不复制文件；登记失败只记日志，不改变上传响应。`/slides` 与 `/slides-and-recording` 为每个 PDF 写入 hash 命名副本与 `pdf_manifest.json`，供笔记 citation 打开原 PDF；`/slides-and-recording` 把组合来源写入任务 `result.inputs` 的规范字段（幻灯片 `keys`、录音 `file_key`、字幕 `subtitle_key`）。请求参数含 `task_folder`、文件 key、原始文件名、模型与来源、`similarity_threshold` 与 subtitle；`/slides`、`/recording` 的可选字段 `note_model` / `note_provider` 选择笔记模型与来源，`note_model` 非空时在 `note_provider`（缺省取 `provider`）上按写作方式检查该模型，把 `note_model`、解析出的非空 `note_provider` 与 `mode` 写入任务 `workflow`，外部 Agent 分章时另写入 `chapter_model`、`chapter_provider`；三个上传入口都接受 `mode`、`chapter_model`、`chapter_provider` 并按同一规则校验来源；`/slides`、`/recording` 与 `/slides-and-recording` 的可选字段 `topic` 是本篇笔记的侧重点，归一化后在记录任务输入之前写入任务目录（[主题](../note_generation/README.zh-CN.md#主题)），写入失败时请求返回 500、不派发：单独上传的任务标为 failed 且没有可供重试的输入，合并上传不创建任务；三个上传入口都接受 `suggest_points`（默认 true），只有 `false` 会在记录任务输入之前保存，所以之后对同一篇笔记的上传沿用原选择，关闭标注的笔记跳过自动知识建议；`/recording` 与 `/slides-and-recording` 用 `selected_sources`（`transcript`、`screenshot`，缺省两者）选择运行哪些录音管线，抽帧间隔取 `ScreenshotSpec` 的默认值；服务校验 owner path、来源集合、模型权限与文件大小；`/recording` 的解析模型只用于截图分析，只在 `selected_sources` 含 `screenshot` 时按 `lecture_parsing` 校验权限。
- `/slides` 在创建任务前检查课件，只接受 `.pdf` 文件。PowerPoint 和 Keynote 文件返回 400 `SLIDES_NEED_PDF`。同一次请求里的存储文件名重复（清理后忽略大小写）或预签名键重复时返回 400，提示改名后重传。
- `/recording` 在创建任务前完整读取并解码内联上传的字幕文件，读完后复位文件流以便保存。空文件或无法识别编码时返回 400 `SUBTITLE_UNREADABLE`。
- 向已有完成笔记补充录音（`uploaded_s3_key` 是本目录的补充暂存键，或内联上传且 `task_folder` 已有完成笔记）时跳过 `_prepare_source_upload`，经 `source_materials.add_recording` 取不冲突的最终文件名并登记材料，任务 inputs、来源产物与派发都使用最终键；补充录音同时在任务 `workflow` 写入 `enriches_note: true`，供未完成列表识别等待继续的丰富；新笔记的内联录音与字幕按不冲突的存储名保存（字幕 `transcription.vtt` 存为 `transcription (2).vtt`，转写结果 `transcription.txt` 因此保留原字幕）。补充录音失败沿用任务标为 `failed` 并返回错误的处理，`HTTPException` 与 `StorageWriteError` 保留状态码与文案。
- 三个解析入口的表单可带 `folder_id`、`course_id`。服务端在派发前用 [笔记归属](../notes/README.zh-CN.md) 规则保存到任务目录对应的笔记行。单来源以 `task_folder` 为准，省略时由服务端生成；组合入口生成一个共用目录。解析任务的 `short_id`、`workflow.task_folder` 与返回的 `task_folder` 相同，重试和复用解析产物仍在该目录。
- `GET /task/{task_id}`、`/tasks`、`/tasks/active`、`/tasks/unfinished-folders`：状态与恢复清单。
- `POST /task/{task_id}/cancel`、`/task/{task_id}/retry`、`/task/{task_id}/retry-images`：取消、阶段重试、图片重试。`retry-images` 对录音帧读取 `recording.frames/selected`（取不到时用现有 `all_pages.json` 的 key 加失败的 key），只重新描述 selected 帧；对幻灯片先经 `UniversalFileHandler.ensure_file` 把任务实际存储的输入 PDF 取到本地，按 `inputs` 中的存储文件名和原始文件名构造严格的 hash 页面键映射，PDF 不可用或无法读取时在模型调用前失败并返回明确错误。重试在停止旧任务或重新派发前，先校验输入、来源和对应阶段的模型权限，再由一次 `transition_task` 认领（见 [Task 状态规则](#task-状态规则)）。录音任务重试时若需要转写且没有字幕文件、也没有与当前录音匹配的可复用整段字幕，先取当前转写设置快照写回任务 `workflow.recording.transcription`，未就绪返回 409；有字幕、只选截图或已有可复用字幕时照常重试并把快照写为 `None`。同一任务同时只有一个图片重试在执行：同时通过检查的其余请求返回 409，执行期间到达的请求返回 400，两者对任务状态零写入。图片重试只为请求里、且没有逐图检查点的图片调用模型，已完成的调用直接复用，未请求的失败图片留在 `failed_images`，未请求页面在汇总里的结果保持不变；检查点或 `all_pages.json` 遇到存储读取故障时返回 503，任务保持 `completed`，已有结果与失败列表不变；重试成功的图片移出 `failed_images`（全部成功时写空列表），再次提交它们返回 400。重试选择写入该阶段的工作流，各运行时使用相同模型与凭据来源。前置阶段重试完成后，笔记仍使用笔记任务自己的选择。笔记任务重试读取任务保存的 `mode`、`chapter_model` 与 `chapter_provider`；换成 Endpoint 时清除 Agent 分章字段并把 `chapter_selection` 置空。`failed_images` 只在页面结果写入 `all_pages.json` 之后移除：目录列举或汇总写入失败时接口返回 503，任务回到 `completed` 并保留失败清单，再次重试复用已有逐图检查点；找不到图片的请求键继续留在清单。
- `TaskStatus`：`uploading`、`pending`、`processing`、`generating_grid`、`awaiting_outline_review`（分章笔记在大纲之后暂停，等用户确认大纲）、`completed`、`failed`、`cancelled`、`timed_out`；`TaskType`：`slides`、`recording`、`slides_and_recording`、`note_generation`、`note_step`、`note_enrichment`、`cheatsheet_generation`、`relation_extraction`、`term_extraction`、`plugin`、`note`、`shared_note`、`paper_parse`、`account_export`、`retired`（已下线流程的历史记录，仍可列出、取消和删除，只有这类记录的目录不进入未完成列表）。
- `dispatch_paper_parse_task(task_id)` 将 PDF-only 上传创建的 `paper_parse` 任务交给当前执行后端：Celery 发送 `paper_parse`（`start_run` 在发送前写入 `result.execution`），由 [paper_reader](../paper_reader/README.zh-CN.md) 的 worker 执行。
- `dispatch_account_export(task_id)` 将账户数据导出任务交给当前执行后端：Celery 发送 `export_account_data`（`start_run` 在发送前写入 `result.execution`）。
- `dispatch_plugin_task(task_id=...)` 按笔记执行后端派发[插件后台任务](../plugin_host/README.zh-CN.md#后台任务)。Celery 把 `run_plugin_task` 发到默认队列，由宿主认领并执行工具或 Recipe。

### 材料单步处理

以 `source.list` 返回的笔记 `task_id` 选择材料。操作模式与权限见[注册表](../kernel/README.zh-CN.md#operation)。同步操作直接执行，后台步骤按[任务契约](../kernel/README.zh-CN.md#operation)启动，完成后从 `job.get` 的 `result.step` 读取 `artifacts`（每项含 `kind`、`key`、`version`）、`reused` 和 `usage.total_tokens`。描述步骤还返回 `failed_images` 与 `warnings`，帧去重步骤也返回 `warnings`。用 `source.read` 取得 `workspace` 后，可通过 `artifact.get` 读取指定版本。

| 同一笔记内互斥的步骤组 | 输入与顺序 |
| --- | --- |
| `slides` | PDF 可直接用 `slides.extract_text` 提取文本，返回产物引用、`page_count` 和无文本的 `blank_pages`。图像分析先用 `slides.render_pages` 渲染，再用 `slides.describe_pages` 去重并描述。纯图片课件可直接描述已有页图。 |
| `frames` | 视频按 `recording.extract_frames`（`interval_seconds`）→ `recording.dedup_frames`（`similarity_threshold`）→ `recording.describe_frames` 处理。后两步分别检查当前录屏的全部帧、选中帧列表及对应文件，缺失或过期返回 409。 |
| `transcript` | 视频先用 `recording.extract_audio` 准备音频，再用 `recording.transcribe` 转写。音频文件可直接转写。已有字幕可单独用 `recording.import_subtitles` 导入。 |

两种描述步骤都接收 `model` 与可选 `provider`（Endpoint id 或外部 Agent 来源 `agent:<provider_id>`），在派发前按 `vision` 能力校验模型；外部来源须在握手声明 `images`。`slides.describe_pages` 还接收 `similarity_threshold`。上传、单步 Operation、失败图片重试和[分步重新生成](../note_generation/stepwise/README.zh-CN.md)按来源共用同一条 Recipe。图片重试路由 `/task/{task_id}/retry-images` 与 Agent 共用 `job.retry_images`。传入已完成任务的 `job_id`、从 `job.get` 的 `result.failed_images` 选取的 `page_key` 列表（`image_keys`）、`model` 和可选的 `provider`，同步返回 `message`、`failed_images` 和 `retried_count`。阶段重试路由 `/task/{task_id}/retry` 与独立转写接口 `/api/stt/transcribe` 各自处理请求。

[step_jobs.py](../note_generation/step_jobs.py) 的 `step_slot` 在同一笔记的提交锁内检查冲突。同步提取文本持锁执行，后台步骤由 `start_step_job` 在锁内创建 `note_step` 任务，`result.workflow` 记录 `family`、步骤名 `step` 与参数 `input`。同组活跃任务使新请求返回 409，不同组可以并行。大纲与整篇生成等冲突见 [Note generation API](#note-generation-api)。worker 按笔记目录和组名串行执行，沿用派发时的写入上下文。

### 材料验收

- 登记或替换 PDF 课件时，将实测页数写入 `source.slides` 的 `content_ref.metadata.pages`。课件页图、页文本、页面描述和笔记引用共用当前 head 的页数。缺少页数时，每批验收按 head 路径读取每份 PDF 至多一次。
- `pdf_manifest.json` 提供课件编号和文件名的对应关系，清单别名与材料更换记录中的别名共同指向当前课件。尚无 `source.slides` head 的旧任务按清单页数核对，清单缺少页数时读取对应 PDF。清单缺失时使用已有来源。清单读取失败或损坏与 PDF 读取故障一样触发 `ValidationUnavailable`。主动验收和提交返回 503，生成与解析结果保留并标记验收待重试。
- 处理录音时测量时长，成功后写入 `source.recording` 的 `content_ref.metadata.duration_sec`。验收时也可从匹配来源版本的音频引用或本地原件补取时长。全部录音时长已知时，按最长时长加容差检查帧和转写时间。任一录音时长未知时，时长检查只给 `source_unavailable` 警告。
- JSON 转写段提供的 `start` 或 `end` 无法解析为有限数，或 `start` 为负时，记 `invalid_timestamp`（`error`）。纯文本转写缺少时间戳只记 `warning`。
- 课件页和帧的描述可用字符串或对象中的 `detailed_markdown`。下游读到非字符串值时记 `invalid_description`（`error`）。单项描述为空记 `warning`，全部为空记 `error`。

### 推荐流程

[Runner](../kernel/README.zh-CN.md#recipe-与-goal) 执行 `slides.parse`、`recording.screenshots` 和 `recording.transcript`。三条流程中只有 `describe` 是模型步骤。其余步骤用 `compute` 执行业务函数，包括调用转写服务的步骤。请求入口把 `SlidesSpec` 和 `RecordingSpec` 分别写入 `result.workflow` 的 `slides` 和 `recording` 块。重试用 `from_task_result` 读取，缺块时取默认值，录音仍按已保存的 `selected_sources` 选择来源。

#### 课件解析

`process_slides_task` 调用 `run_slides`。课件任务在 `render` 完成时进度为 30%，逐页描述推进到 85%。

1. `render` 按 PDF 顺序渲染 `slides_img/page_NNN.png`。分步重新生成时可直接使用已有页图。单独渲染和 CPU 阶段用 `until="render"` 停在这一步。
2. `select` 调用 `dedup_slides` 选页，建立全局页码到原文件名哈希与文件内页码的映射。单步 `slides.describe_pages` 用 `given={"render": ([], True)}` 从选页开始。
3. `describe` 和 `publish` [逐图描述并汇总](#图片描述与发布)。一次解析按 PDF 引用键登记一份 `slides.page_analysis`。

#### 录音管线

`process_recording_task` 根据 `RecordingSpec.sources` 选择截图（`screenshot`）和转写（`transcript`），默认两者都选。CPU 阶段（5–40%）依次执行所选流程的第一步，用 `until="extract"` 和 `until="extract_audio"` 取得结果。I/O 阶段（40–85%）用 `given` 传回各自的结果，并行完成后续步骤。

- **截图**。`recording.screenshots` 的 `extract` 默认每 30 秒抽一帧，纯音频跳过。[`staged_frames`](../media_processing/README.zh-CN.md) 解码完成后，`screenshot_pipeline.py` 中的 `_publish_frames` 清除完成标记，替换并上传帧图，移除多余帧，再写入新标记。随后 `extract_screenshots` 登记 `recording.frames/all`。`select` 用 pHash 与上一张保留帧比较，去重阈值和课件共用 `DEFAULT_SIMILARITY_THRESHOLD`。只有选中帧进入 `describe` 和 `publish`，供来源索引和 Chat 工具读取。
- **转写**。`recording.transcript` 在 `extract_audio` 按需把视频转成 MP3，音频文件直接使用。有字幕或整段转写可复用时，完整录音任务跳过转换。`transcribe` 先查[整段转写断点](#解析断点)，需要生成时优先导入 `RecordingInputs.subtitle_path` 指定的字幕（`transcription.txt`），否则把转写选择快照传给 [transcription](../transcription/README.zh-CN.md#切片与字幕) 的 `stt_service.transcribe_audio`，由它复用分段、调用转写服务，结果保存为 `transcription.vtt`。
- **转写设置**。自部署版需要语音转写时，录音上传、合并上传、分步重新生成、`recording.transcribe` 和录音重试在派发前检查连接。未就绪时各 HTTP 入口返回 409，`recording.transcribe` 返回 503。执行时按 `transcription` 快照中的 Endpoint ID 解析当前连接，同一派发的队列重投与进程重启沿用该快照。有字幕或只选截图时快照为 `None`。
- **抽帧失败**。解码失败保留已有帧图与描述。只选截图时任务失败，同时选了转写时继续转写，`screenshot_failure` 记录 `incomplete`、`unreadable` 或 `failed`，其中 `incomplete` 附可读和预期秒数。ffmpeg 诊断信息脱敏后写入日志。抽帧成功时该字段为 `null`。存储读写错误直接上抛。
- **并行结果**。`_finish_sources` 等两条流程结束后汇总。任一流程抛 `CancelledError` 时任务记为 `cancelled`。其他异常使任务记为 `failed`，已成功的结果保留供重试复用。两条流程报同一错误时只显示一次，不同错误按 `screenshots failed:` 和 `transcript failed:` 分开供前端翻译。


#### 图片描述与发布

课件和录音截图共用 `image_descriptions.py` 的两步。去重时的失败数量与原因随 `warnings` 写入任务结果，供 `RunManifest.warnings` 使用。

1. **准备**。`_describe` 严格列举 `Selection` 选中的图片，按页码或时间排序，在调用模型前读完检查点。逐图 JSON 的 `input_sha256` 只匹配图片内容和提示词，换模型也能复用已付费的描述。分步重新生成先读[逐图草稿](../note_generation/stepwise/README.zh-CN.md#逐图草稿)，再查工作目录。仅有本机副本时先写回对象存储。
2. **描述**。每张缺少匹配结果的图片对应一个 `StepWork`，经[网关](../gateway/README.zh-CN.md)调用视觉模型。Runner 按完成数报告进度。`PICTURE_AGENT_MAX_CONCURRENCY` 默认 15，设为 0 时同时处理全部待描述图片。成功后立即保存含 `detailed_markdown`、`_total_tokens` 和输入指纹的 JSON，分步重新生成先写草稿再写工作目录。
3. **发布**。`_publish` 在投影锁内按顺序写入 `all_pages.json`，再登记 `slides.page_analysis` 或 `recording.page_analysis`。汇总文件是当前版本的镜像。锁超时后有限次退避重试，汇总写入失败抛 `StorageWriteError`。有成功页时 `ImageDescriptions` 返回目录、产物、本次用量、`failed_images`、警告和复用标记。全部图片失败时抛错。

`describe` 设 `correct_replies=False`。模型报错、截断、拒答或缺少消息时，该图直接记为失败，交给用户重试。模型正常结束且正文为空时写占位文字。只有[内核判定可重发的调用错误](../kernel/README.zh-CN.md#recipe-与-goal)才自动退避重试，首次调用之外最多 `PICTURE_AGENT_MAX_RETRIES` 次。已送达上游但结果未知的读超时、504 和 524 交给用户处理。

Endpoint 不存在或停用、模型选择失败、存储读写故障或取消都会停止本批后续调用。外部 Agent 的 `provider_error`、`provider_permission_denied` 和 `timeout` 只影响该图，其他外部 Agent 错误停止整批。已保存的检查点可供重试。

`job.retry_images` 用 `Selection.describe_keys` 限定允许调用模型的失败页。找不到图片的键留在失败清单中。其余页先取逐图检查点，再从已保存的 `all_pages.json` 补齐。

#### 解析断点

- 页图按 PDF 内容与 dpi 匹配，`slides_img/pages.input.json` 另记渲染器版本。渲染器变化时沿用可用页图。帧按视频内容与间隔匹配（`frames/frames.input.json`），MP3 按视频内容匹配（`<名>.mp3.input.json`）。
- `description_carryover.py` 用有序课件哈希和 dpi 核对页图标记。替换、删除、恢复课件前，`slides_img/previous_decks/manifest.json` 记录首次核对通过的顺序、SHA-256 和页数，移走的 PDF 以内容哈希命名留存。追加课件时，按旧标记核对上传列表中原有的课件。后台用当前渲染器重画匹配原图和提示词的已付费页面，按新图内容复用正式描述和续跑草稿，插入或删除页面后描述随页图移动。
- 更换课件后中断的[逐图草稿](../note_generation/stepwise/README.zh-CN.md#逐图草稿)可能来自尚未发布的课件。页图标记缺少渲染器版本、课件输入已变、当前提示词与该版发布时一致时，后台核对来源顺序、内容和时间。草稿写入时间严格晚于课件文件、来源版本、材料清单和现存的来源变更标记时，按当前课件的全局页码绑定新页图。对象存储采用服务端修改时间。时间顺序无法确认时只复用图像和提示词指纹匹配的描述。
- 旧 PDF 打开或单页重画失败时，按当前课件组合在 `previous_decks/` 记录受影响的旧 PDF 哈希和页码，停在模型调用前，提示用户重试。重试时再次重画，同一页再次失败才允许重新描述。存储读写失败时停在模型调用前。页图发布后清理清单、副本和失败记录，笔记复制和账户归档只收录正式课件。
- 幻灯片先按 pHash 选页，再保留已匹配当前页图和提示词的检查点与草稿对应页，确保已付费的页面出现在汇总和页图中。多份 PDF 的引用按各份页数累计偏移，计页失败时采用与当前 PDF 内容哈希相符的 `source.slides` 实测页数。页数仍未知时，任务在调用模型和改写汇总前停止。
- 整段转写按录音或字幕内容匹配（`transcript.input.json`）。输入匹配时，同一 `task_id` 重试复用已付费结果。转写服务只返回全文时，同一文件记录 `coarse_seconds` 作为跳转精度。新任务遇到当前转写验收未通过（`acceptance.passed=false`）时重新转写。
- 转写的块结果保存在笔记目录的 `.artifacts/transcript_chunks/`，按实际送去转写的音频内容、provider、模型、语言、切块参数与块位置复用，分步重新生成还匹配笔记当前的字幕元数据。直接解析在整段字幕登记后清理块结果，分步重新生成在正式提交后清理。
- 对齐、各章与补充小节按完整消息与模型（含 effort）匹配；论文译文按每块原文与目标语言匹配。页图、帧与 MP3 在转换成功后更新文件和完成标记，发布中断时以标记判断是否需要重做；没有输入记录的旧检查点在下次重试时重算一次。

### 执行后端

`PARSE_EXECUTION_BACKEND` 默认取 `celery`；`NOTE_EXECUTION_BACKEND` 单独选择 note generation，缺省继承 parse。`dispatch_slides_task`、`dispatch_recording_task`、`dispatch_source_step`、`dispatch_note_generation`、`dispatch_note_step`、`dispatch_note_enrichment`、`dispatch_cheatsheet_generation`、`dispatch_relation_extraction`、`dispatch_term_extraction`、`dispatch_combined_workflow` 经 `execution.start_run` 在对应运行时启动任务前把 `execution.backend` 与新 `run_id` 写入 task result。

- `dispatch_source_step` 按 `PARSE_EXECUTION_BACKEND` 派发所有课件与录音后台单步。Celery 用 `run_source_step`（`video_queue`，超时 7200 秒）。
- 每次派发由 `start_run` 生成新的 `run_id` 并写入 `result.execution.run_id`；Celery 消息 ID（`send_task(task_id=run_id)`）使用同一 ID。组合任务的父消息由 slides、recording、note 三个任务共用一个 `run_id`，拆成子消息时每个子任务各自换新。
- `celery`：需要 `REDIS_URL`，发送上述 Celery 任务。
- 执行失败把 task 置为 failed 并保留 error/checkpoint。`job.cancel` 终止已跟踪的本地子进程，经 `stop_dispatched_task` 请求停止当前运行，再把任务状态记为 `cancelled`。Celery 通过 `revoke(run_id, terminate=False)` 撤销当前 `run_id` 对应的消息。运行中的 worker在阶段边界检查 `cancelled` 或被取代，见 [Worker 执行结果](#worker-执行结果)。`paper_parse` 任务的取消与 one-off 超时经 `paper_reader.parse_job` 在论文解析锁内写终态并同步更新论文元数据；超时发生时若论文产物已保存则完成任务。
- 分派前 `start_run` 写入 `result.execution.backend`与 `run_id`，避免与 worker 的状态写入竞争。没有该记录、或记录为 `api`（`API_PROCESS_BACKEND`：`retry-images` 在请求内执行、retry 认领等待派发时写入）的 active task 在 API 进程内执行（BackgroundTasks、SSE 生成、仍在处理中的上传请求）。
- Celery 的 `CELERY_VISIBILITY_TIMEOUT_SECONDS`（默认 6 小时）高于最长任务，使 late-ack 的长录音不会被 Redis 重新投递。

### 取消后重试与付费调用

[Runner](../kernel/README.zh-CN.md#流程锁内的-stepcall-与-stepwork) 在 `recipe_run` 中按流程名和[笔记目录](../shared/task_folders.py)持有 `paid_stage_lock`。完整解析任务、单步 Operation、图片重试和分步重新生成共用相应流程的锁。截图和转写使用不同的锁，可以并行执行。论文解析单独持有同类锁。

取消后立刻重试时，正在执行的调用先保存已取得的结果，再释放锁。重试取得锁后复查检查点，只为缺少结果的图片或转写块发起调用。取消后图片调用失败即停止尝试。转写在锁内复查整段结果，每块读取前检查取消信号，成功一块就保存一块。复用的块没有新的 `usage_events`。普通取消时若在途请求补齐全部结果，仍保存整段字幕。

彻底删除笔记时先认领 `note_trash` 行，任务取消或任务行被删除后，仍在运行的任务晚写的文件、产物、索引与任务行由后续清扫移除；清扫由定时清理重试，直到认领满 `SETTLE_HOURS`（24 小时）且一轮清扫没有删除任何内容。保留的锁为 `paid_stage_lock`、`note:{username}:{task_id}` 命名锁（与笔记保存、分享创建互斥）与译文锁。论文解析的检查点与保存流程见 [论文 README](../paper_reader/README.zh-CN.md)。

重试的等待上限：旧进程崩溃或被强杀时数据库连接断开，锁立即释放；断网或进程冻结时，PostgreSQL 在 90 秒没有心跳后（`idle_in_transaction_session_timeout`，心跳每 20 秒）、Data API 在 3 分钟没有调用后回滚锁的事务；旧进程仍在正常等待上游时，图片最多一次请求超时（300 秒，加 10 秒连接超时），论文最多 `MINERU_POLL_TIMEOUT_SECONDS`（默认 480 秒），转写最多等旧运行在途块的一次请求超时（300 秒），加上正在进行的重试等待最多约 60 秒或上游 `Retry-After`。进程在调用途中被杀时该块结果没有保存，重试重新调用该块；已保存的块直接复用。

### Task 状态规则

- `TERMINAL_STATUSES`：`completed`、`failed`、`cancelled`、`timed_out`。`TaskService.update_task_status` 不允许终态切换到另一个状态，只允许重复同一状态（例如给 `completed` 的 task 追加 result），并拒绝已被取代的运行写状态（见 [Worker 执行结果](#worker-执行结果)）；被拒绝的更新返回 `False` 并写一条结构化 warning（`event_action=status_update`、`event_outcome=rejected`），成功返回 `True`。SQLAlchemy 路径在行锁内检查，Data API 路径用 `AND status NOT IN (...)`，两者共用 `_statuses_blocking`。
- `TaskService.reopen_task` 无条件写入目标状态，从任意状态开始一次新运行：重置为 `pending`（可指定状态与 progress）、清除 error、合并保留的 result。只有 `retry-images` 失败时用它把任务恢复为 `completed`；前置任务完成后自动触发笔记生成用 `transition_task(当前状态 → processing)` 原子认领，只派发一次。
- `TaskService.transition_task(task_id, from_status, to_status)` 在恰好处于 `from_status` 时一步完成状态检查与写入（行锁 / Data API `NOT IN` 守卫），返回是否生效；给出 `transaction` 时随该事务一起提交或回滚。暂停的大纲审阅用它保证只有一个提交启动生成，`retry-images` 用 `transition_task(completed → processing)` 认领任务，关系抽取用它把完成状态与建议放在同一事务。`expire_task(task_id, idle=, error_message=)` 把超过 `idle` 没有更新的 `pending` / `processing` 任务一步转为 `timed_out`。`awaiting_outline_review` 没有执行者：`get_active_tasks`、未完成目录清单与取消接口包含它，启动恢复不处理它，删除未完成材料经 `trash.delete_unfinished_note`（`trash_store.begin_purge` 在写认领行的同一事务里取消活跃 task）与 `cancel_superseded_note_tasks`（同一目录新的笔记生成开始前取消 failed 与等待审阅的笔记 task）会取消它。
- `/task/{task_id}/retry` 在输入与模型校验之后由 `_claim_retry` 用一次 `transition_task` 原子认领并更新 `model`，认领写入新的 `API_PROCESS_BACKEND` execution（新 `run_id`），只有一次重试生效。`pending` / `processing` 任务先经 `settle_lost_run`：worker 与队列消息都已消失的 Celery 任务立即标为 `timed_out` 并直接认领重试；仍持有运行锁或消息仍在队列的 Celery 任务返回 200 `Task is already running`，不停止也不派发。没有 Celery execution 的任务超过 `RUN_LOST_AFTER`（30 分钟）没有更新时先经 `expire_task` 标为 `timed_out`、停止旧运行再认领；30 分钟内有更新的同样返回 `Task is already running`；其他非终态先停止旧运行再认领。派发失败把任务标为 `failed`，可立即再试。
- 启动恢复 `TaskService.fail_api_process_tasks` 在行锁内只把没有 `result.execution.backend` 或后端为 `api` 的 active task 置为 failed（API 进程已重启，执行者已不存在）；其他后端的 task 留给各自运行时。随后后台线程调用 `run_liveness.settle_lost_runs()` 结算失联的 Celery 任务，异常只记录 warning。等待前置合流的笔记任务在前置的另一运行尚未结束、仍持有 `task-run:{run_id}` 锁或刚完成 `RUN_START_GRACE` 内保持等待；失联的论文解析在任务与论文元数据写入 `LOST_RUN_MESSAGE`。
- 数据库中断：状态补写（完成、失败、取消）与产物 head 恢复经 [persistence/outage.py](../persistence/outage.py) 的 `settle` 立即执行，遇数据库中断时按调用顺序排队，数据库恢复后由后台线程按 FIFO 依次补写（任务恢复流程先写回滚的产物 head，再写失败状态）；流式收尾保存最多等待 30 秒重试（期间发送 `: ping`）；正文写好（committed）后立即提交分章结果，随后断连、其他错误或等待超过 30 秒都经 `settle` 排队补完产物登记、旧文件名清理、搜索索引与 completed（期间用户编辑保持），正文未写好时断连或超时先回滚 `note_parts/` 与产物 head、保留已付费草稿，再把任务标为 failed，超时向流返回数据库不可用文案；产物登记失败（`NoteWriteError`）撤回已写正文与版本，超时因此仍是旧稿 + failed；保存锁退出时的数据库错误发生在登记完成之后，保留新稿。`POST .../generate-note-stream/notes/{task_folder}/regenerate` 在命名锁内先对同一笔记的在途任务调用 `settle_lost_run`，再用 `expire_task` 把 `pending` / `processing`、`result.regenerate` 存在、超过 `STEPWISE_RUN_TIMEOUT_SECONDS`（默认 840 秒）加 5 分钟宽限期没有更新的遗留任务置为 `timed_out`，然后检查活跃任务；预算内的活跃任务仍使新提交返回 409。单步生成与课后丰富入口在各自的忙碌检查前同样先结算同一笔记的在途任务。

#### 流式提交

`_save_note_and_complete` 调用 `generated_notes.save_generated_note(..., base_version=..., before_replace=...)`。在保存锁内、写入 `note.md` 前用 `update_task_status(PROCESSING)` 原子认领任务，这是提交点。

- 认领前任务已取消、失败或被清扫时保留原稿并返回错误。认领后取消时保留新稿，原稿进入版本历史，任务保持 `cancelled`。彻底删除时已认领的 `note_trash` 行让后续清扫移除晚写的文件。
- 写好正文后由 `on_committed` 提交分章结果，写入前中断由 `on_unsaved` 回滚并保留付费草稿。数据库中断时按[任务状态规则](#task-状态规则)重试和补写，分步重新生成跳过进度写入。
- 重试按创建任务时记录的 `note_base_version` 与正文识别已保存的结果，补登记产物、清理文件名并更新索引，版本只加一次。期间用户改过正文时保留用户版本，生成稿带验收结果进入版本历史，任务成功并返回 `kept_current: true`。生成稿保存后发生的用户编辑也保留。

### Worker 执行结果

- `_run_guarded` 包住每个 Celery 任务：取消、记录删除或运行被取代时静默停止；任务存储读写故障（`TaskStoreUnavailableError`）向上传播且保留未结束状态留待对账；其他异常把所有未结束的 task 置为 failed 并写入错误信息，同时对 note workflow 做对账。
- worker 用 `hold_run` 声明自己的 `run_id`（Celery `_run_guarded` 取当前 Celery 消息 ID）：同一消息重复投递属于同一次运行，照常继续；存储层拒绝已被取代的运行写状态（SQLAlchemy 在行锁内、Data API 在 UPDATE 守卫中检查并记录 `reason=superseded_run`），worker 在下一个检查点停下。
- `_upload_dir_to_s3` 上传 work dir 中根目录笔记正文、`note_parts/` 与块结果目录 `.artifacts/transcript_chunks/` 之外的文件（笔记正文由 `note_store` 保存，章节断点由笔记生成自行写入，块结果由转写自己保存和清理），任何文件未存储（`S3Service.upload_file` 返回 `False` 或抛异常）时抛 `UploadFailed`。只有完整上传并写入 `completed` 之后才释放本地 work dir，释放之后才触发笔记任务（两者使用同一目录）；processor 已标记 failed 的 task 保留 work dir 且不上传，供 checkpoint 恢复。
- worker 在开始前、下载后、处理后（上传前）调用 `_raise_if_cancelled`：task 为 `cancelled`、记录已被删除或运行已被取代时停止，不写任何 artifact。
- `generate_note_task` 在 note 未能存储时抛错。后台分章生成由 Runner 在调度时检查 `should_stop`，等待并行项时每秒轮询一次。任务取消、记录被删除或运行被重试取代时停止，保留 `note_parts/` 中已写入的章节和修复进度以及原正文。

### Note generation API

- [单步生成](../note_generation/README.zh-CN.md#单步生成)经 `job.start` 创建 `note_step`，`result.workflow.step` 为 `outline`、`ch_NN` 或 `repair`。同一笔记在提交锁内检查冲突，已有活跃的课件解析、录音解析、录音补充或笔记生成（等待大纲审阅除外）时返回 409。大纲与所有单步互斥，同一章同时只能写一次，同一笔记同时只能运行一次块修复。不同章可以并行，也能与块修复并行。新单步启动前将一小时未更新的单步任务标为超时。
- `POST /generate-note`、`/generate-html-note`：同步路由（FastAPI 线程池）创建 BackgroundTasks 生成 Markdown / HTML note，输出写入 task owner storage。请求先返回 pending，后台保存遇命名锁超时时把 task 标为 FAILED，并在 `result` 给出 `retryable: true` 与 `retry_after: 1`、提示稍后重试。`POST /generate-note` 接受 Endpoint 与外部 Agent 来源以及 `mode`、`chapter_model`、`chapter_provider`：`mode` 省略时 Endpoint 来源取 `NOTE_GENERATION_MODE`、外部 Agent 来源按 single；single 经单篇路径生成；chaptered 的 Endpoint 来源要求 `tools`，外部 Agent 写提纲并由 `chapter_model`、`chapter_provider` 指向的 tools Endpoint 写章，缺少 `chapter_model` 返回 400。
- `POST /generate-note-stream`、`/generate-note-stream-v2` 在创建任务后首次置为 `processing` 时写入 `result.note_selection = {model, provider, mode}`（外部 Agent Provider 记录请求的模型与 provider，后续 result 合并保留该键），供未完成文件夹恢复最后一次选择。`POST /generate-note-stream`：SSE，表单字段 `mode`（`single` / `chaptered`；Endpoint 来源缺省 `NOTE_GENERATION_MODE`，外部 Agent 来源缺省 single；未知值 400）与 `chapter_model`、`chapter_provider` 由共享规则解析，外部 Agent 分章缺少 `chapter_model` 返回 400。两种模式都以 `start {task_id}` 开始，以 `done {task_id, note_path, final_content}`（保留用户正文时另带 `kept_current: true`，`final_content` 为用户正文）或 `error {message}` 结束，保存 `note.md`、更新 task 状态的收尾相同（`_save_note_and_complete`）。
  - `single`：中间为 `content {content}` 增量。Endpoint 与外部 Agent 来源（`agent:<id>`）都在该模式下经网关单篇路径生成。
  - `chaptered`（`generate_chaptered_note_stream_sse`）：省略 `language` 时沿用未完成轮次记录的语言。旧版未完成笔记依次查已完成章节的元数据、该用户同目录的笔记任务结果与 `run.json`，缺省为中文。worker 线程运行 [chaptered 流水线](../note_generation/chaptered/README.zh-CN.md#流式事件)（`reuse=False`、`write_note=False`），事件经队列与心跳转发：`outline {lecture_title, chapters[{id, title, summary, max_chars}]}` → 各章 `chapter_text {chapter_id, text, chars}`（整章草稿快照，非增量；每章约 300 ms 至多一次，另有最终快照；改写后可能变短）与 `chapter_done {chapter_id, status: done|fallback, chars, rewrite_rounds}`（失败章附 `reason`，与占位段使用同一条公开文案），各章交错 → `stage {stage: merge}` → `stage {stage: repair}` → `done`。首次生成、大纲审阅后继续、重试大纲和分步重做共用停止条件。客户端断开后，首次生成和大纲审阅后继续的 `SyncStreamingResponse` 在响应收尾时于线程池里跑完生成器剩余部分再关闭，生成继续写到 `completed`、`awaiting_outline_review` 或 `failed`；大纲阶段断连会完成大纲并进入等待审阅。用户主动取消或删除时 Runner 在等待期间每秒检查 `task_manager.should_stop(task_id)`，中止进行中的 Node 或外部 Agent 调用并保留已完成的断点；任务保持 `cancelled`，流以 `error {message: "Task was deleted or cancelled"}` 结束。进度写入任务：开始大纲时 `current_step="outline"`；大纲完成后 `current_step="chapters"`，progress 从 20 按完成章数升到 85；`stage` 的 `merge` / `repair` 为 `current_step="finalizing"`、88 / 94；写入使用 `processing` 状态，已取消的任务保持 `cancelled`，进入 `awaiting_outline_review` 后不再写进度；数据库中断时只记日志。请求来源为外部 Agent（`provider=agent:<id>`）时，提纲来源即该 Agent，经网关 `agent_daemon` 协议 2 与握手能力校验后发往 daemon；章节阶段必须提交能使用工具的 Endpoint 的 `chapter_model`，可用 `chapter_provider` 选择写章 Endpoint，写章目标经 `resolve_endpoint_for_dispatch(..., needs=Capability.TOOLS)` 校验（缺少 `chapter_model` 返回 400，`chapter_provider` 为外部 Agent 时返回 422 `capability_unsupported`）。校验通过的章节模型与来源随审阅状态保存；Agent 错误使 task 置为 failed，`error_message` 与 SSE `error {message}` 为 `AgentProviderError.message`，任务不自动回退到其他来源。
  - 大纲审阅：首次调用模型前写入[整篇生成记录](../note_generation/chaptered/README.zh-CN.md#步骤与断点)，进入 `awaiting_outline_review` 时保留编号并标记暂停。提交审阅结果时，记录的任务号与提交任务一致就恢复本轮，否则开启新一轮。保存审阅结果失败时回到等待审阅。正文保存失败后重试，原样提交可复用本轮已完成的章节，编辑大纲后只重做输入指纹变化或尚未完成的章节。审阅期间或取消审阅后重新点击生成会开启新一轮。`chaptered` 模式下表单字段 `review_outline=true`（缺省即不审阅，行为与不带该字段相同；`single` 模式忽略）让流在大纲之后结束：`start` → `outline` → `outline_review {task_id, outline, fallback}`（完整 `Outline` JSON；`fallback` 记录模型失败后的确定性切分原因与方式，模型生成时为 `null`）。流在 worker 线程里运行 `plan_outline`（`reuse=False`），task 以 `awaiting_outline_review`（progress 20、`result.outline_review = {language, provider}`，其中 `provider` 保存提纲来源字符串（Endpoint id 或 `agent:<id>`），使用外部 Agent 时另存解析后的 `chapter_model` 与 `chapter_provider`。省略的 Endpoint 来源为空，重试和提交时沿用自动路由）持久化，`note_parts/outline.json` 保存提纲；task 已被取消/删除时发 `error`。暂停之后连接断开不再把 task 置为 failed。UI 流默认带该字段，`/generate-note`、`scripts/lecture_batch.py`、`pnpm -s skiplec` 不带，走完整生成。外部 Agent 来源的审阅路径同样保存 `outline.json` 并暂停，`POST /notes/{task_folder}/outline-review` 读取 `result.outline_review.provider` 中的来源字符串，提交后按审阅提纲继续生成章节；章节阶段使用改选或保存的 `chapter_model`/`chapter_provider` 经 `Capability.TOOLS` 校验解析写章 Endpoint，缺少 `chapter_model` 时返回 400 并保持任务等待审阅。
- `GET /notes/{task_folder}/outline-review`：返回 `{task_id, task_folder, outline, fallback}`，来源是该用户该目录最新的 `awaiting_outline_review` 笔记 task、`note_parts/outline.json` 与 `load_outline_fallback`（页面刷新后恢复审阅）；没有等待中的 task 返回 404（`get_active_tasks` 对运行中与失败的 task 只含 24 小时内创建的，`awaiting_outline_review` 不受该窗口限制，在 task 行存在期间一直返回；`task_jobs.ACTIVE_STATUS_VALUES` 是“活跃”状态的唯一定义，`ACTIVE_STATUSES`、未完成目录清单、取消接口与 Data API 列表共用）。
- `POST /generate-note-stream/notes/{task_folder}/outline-review/retry`（`retry_outline_review`）：表单 `task_id`、可选的 `model` 与 `provider`，重新用模型生成等待审阅的提纲并返回 SSE（`start` → 心跳 → `outline_review {task_id, outline, fallback: null}` 或 `error`）。重试和提交都可成对改选章节模型与 Endpoint，`model` 为空时使用任务保存的组合，语言沿用任务记录。检查只针对实际选择，拒绝时保留等待状态和原提纲。外部 Agent 继续用任务保存的模型与 `agent:<id>` 来源经网关重试提纲，改选只影响章节写手 Endpoint。重试成功回到等待状态时同步更新 `result.outline_review` 与 `result.note_selection`，内置提纲同步更新任务模型。生成期间任务保持 `awaiting_outline_review`，断线或重启后仍可审阅；成功时先用 `transition_task(awaiting_outline_review → processing)` 认领、按 `source_index.json` → `outline.json` → `outline.meta.json` 顺序保存（清空 `fallback`，任一写入返回失败或抛错都报错并以 `require_s3_sync` 恢复旧文件）并在 `finally` 回到等待审阅；认领失败（另一页已提交、取消或删除）丢弃结果并返回 `error {code: "task_closed"}`；再次切分不保存并返回 `error {code: "outline_fallback"}`；模型报错返回原因，保存失败返回 `Failed to save the new outline.`；断线保持任务等待。任务仍等待大纲时大纲审阅的流式生成不把断言之外的模型错误静默回退；`streaming.py` 沿异常链提取 `GatewayError` 或 `BuiltinEndpointNotConfiguredError` 的原文。首次单篇、分章与 v2 流的 SSE 错误消息与任务记录使用同一段公开文案。大纲重试还会显示 Agent Provider 的错误，其他异常上报并返回通用文案（`Failed to generate the outline with the model.`）。章节阶段（完整生成、单章重写与分步重新生成）在启动章节 agent 前经 Runner 的 `run.agent_env()` 调用 `gateway.core.prepare_chat` 解析并校验 Endpoint，缺少配置时在付费前报出服务名与配置位置。
- `POST /notes/{task_folder}/outline-review`（`submit_outline_review`）：表单 `task_id` 与 `outline`（用户编辑后的 `Outline` JSON），可选 `model` 与 `provider`。校验顺序：task folder 归属（`resolve_task_folder_or_raise`）→ task 属于该用户、是该目录的 `note_generation`（否则 404）→ 状态为 `awaiting_outline_review`（否则 409）→ 章节模型派发检查与用途权限 → `chaptered.outline.normalize_edited_outline`（422，task 继续等待）→ 章节 Endpoint 的 key / base URL 检查（缺失 503，task 继续等待）→ `TaskService.transition_task(awaiting_outline_review → processing)` 原子认领并同时写入章节模型 `model`、`result.note_selection = {model, provider, mode}` 与更新后的 `result.outline_review`（改选的章节模型与来源及语言随任务记录保存；失败 409：已被恢复、取消或删除）→ 复用 `replace_outline_files` 备份并保存审阅后的提纲（保存失败恢复旧文件、把任务转回 `awaiting_outline_review` 并恢复原来的 `outline_review` 与 `note_selection`，返回 503 `Failed to save the reviewed outline. Please try again.`，用户可重新提交）。保存成功后经 `plan=` 把已保存的 `OutlinePlan` 传给 `generate_chaptered_note`（不再二次写盘），返回与 `generate-note-stream` 相同的分章 SSE（`start` → `outline` → 章节事件 → `done`），从审阅后的提纲生成：语言取自 `result.outline_review`，章节写入使用本次确认的章节 Endpoint 与模型。同一 task 重复提交只会启动一次生成。外部 Agent Provider 的创建路径（流式入口）在运行 daemon 前也检查章节 Endpoint 的 key / base URL，缺失返回 503 且不创建任务；外部 Agent 重试大纲时只检查章节模型选择和用途权限。
- `POST /generate-note-stream-v2`：SSE chunk 语义，事件 `start`、`chunk_start`、`chunk_content`、`chunk_done`、`done`、`error`。
- `POST /notes/{task_folder}/chapters/regenerate`（`regenerate_note_chapter`）：重新生成分章笔记的一章。表单 `chapter_title`（编辑器中 H2 的文字）、`chapter_index`（1-based H2 顺序）、`headings`（编辑器中全部顶层 H2 文字的 JSON 数组，格式错误返回 422）、`model` 与 `provider` 由 `writer_choice` 按 `needs=tools` 成对解析：显式给出两项时原样使用；只给一项时，只给模型取最近一次用过它的来源（Endpoint 来源只给来源则取最近写稿用的模型，没有时取该 Endpoint 的 `default_model`）；两项都省略时取最近一次能满足 tools 的写稿 `(模型, 来源)`，没有写稿任务时用旧笔记 `note_parts/run.json` 的写稿模型搭配默认 Endpoint，再没有时取 `note_generation` 用途默认（没有可用模型时返回 422 `model_not_configured`）；外部 Agent 来源不满足 tools 时不会被选用，选中的写稿来源已停用或移除时照实报错，不换成其他来源。`language` 缺省 `run.json` 记录的笔记语言，再缺省 `中文`。task folder 经 `resolve_task_folder_or_raise` 校验归属；没有 `note_parts/outline.json` 返回 409；读取已保存笔记正文（笔记锁忙返回 503 与 `Retry-After: 1`），标题对不上提纲中的章节或按位置配对缺少正文依据时返回 404 且不调用模型（匹配与正文校验见 [单章重新生成](../note_generation/chaptered/README.zh-CN.md#单章重新生成)）；随后做模型权限检查。响应头 `X-Task-Id`、`X-Task-Folder`、`X-Chapter-Id` 分别标识重写任务、笔记目录和章节。
  - `regenerate_chapter_stream_sse` 在首次迭代时为该笔记创建 `note_step` 任务，步骤为 `ch_NN`。任务进行中，同目录的分步重新生成请求返回 409。
  - SSE（worker 线程 + 心跳）依次发送 `start {task_id, chapter_id, title, max_chars}` → `chapter_text {chapter_id, text, chars}` 快照 → `chapter_done {chapter_id, status, chars, rewrite_rounds}` → `done {chapter_id, title, markdown}`（已转换定界符与图片引用并做渲染修复）。成功时更新 `ch_NN.md` / `ch_NN.meta.json`，由编辑器保存 `note.md`。发送 `done` 前经 `settle` 提交完成状态，数据库短暂不可用时排队补写。
  - 失败时，任务记录与 `error {message}` 事件携带同一条公开消息。客户端断开、用户取消任务或删除笔记会停止重写，该流通过 `settle` 提交取消状态。连接仍在时，取消以 `error` 事件结束。
- `GET /notes/{task_folder}/regenerate`（`get_note_regenerate_steps`）：返回笔记的可重新生成步骤 `{task_folder, mode, note_model, language, suggest_points, steps, unfinished}`；每个步骤带 `reads`（`slides` / `media`）、`depends_on`、`can_keep` / `can_regenerate`、`stale`（来源或上游产物已过期，保存的输出出自旧来源，覆盖来源、提纲、章节与单篇笔记步骤；幻灯片与截图的重新生成沿用未变化的部分，其他步骤整步重写）、默认模型与用途；`note_model` 取同一份最新写稿记录的模型，没有记录时为 `null`；笔记关闭自动知识建议时 `suggest_points` 为 false。任务目录没有根目录笔记或目标是论文时 404。`POST /generate-note-stream/notes/{task_folder}/regenerate`（`regenerate_note_stepwise`，位于现有流式前缀下）：表单 `plan`（`RegeneratePlan` JSON：`{"steps": [{"id": "...", "action": "keep"|"regenerate"}]}`，覆盖全部步骤、至少一步 regenerate，非法/未知/重复/缺失/不可用动作 422）、`model`、`language`、`provider`。幻灯片与截图步骤可在 `plan.steps[]` 中成对改选 `model` 和 `provider`，缺省取该来源保存的组合，来源未保存 Endpoint 时使用顶层 `provider`。校验所选步骤的 Endpoint与模型权限后，先读取起始正文版本（笔记锁忙返回 503 且不创建任务），再在命名锁内拒绝同目录活跃的 `note_generation` / `slides` / `recording` / `note_enrichment` / `note_step` 任务（409，等待大纲审阅的笔记任务除外），取消被取代的笔记任务，以固定 `task_id` 创建 `note_generation` 任务并随任务行一次写入 `result.regenerate`（模型、语言、provider 与 plan）；计划中有 `note_generation` 用途的步骤且动作是 `regenerate` 时同时写入 `result.note_selection = {model, provider, mode}`（`mode` 取笔记的 `chaptered` 或 `single`），只重跑资料解析的计划不写 `note_selection`；更新为 processing 后按[来源更换状态](../notes/README.zh-CN.md#来源材料与更换状态)的规则清除来源变更提示；创建后到启动间的失败（含离开提交锁时的数据库中断）经 `settle` 把任务标为 failed，数据库恢复后同目录可立即重提；随后返回 SSE（`X-Task-Id` / `X-Task-Folder`）：`start`、`step_start` / `step_progress` / `step_done`、分章或单篇生成事件、`done {updated}` 或 `error {message, step_id, step_title}`；来源步骤经执行 facade 派发，来源任务首次写入即带 `workflow` 与 `inputs`，成功未取消才提交，分章数据在失败或取消时恢复，只保存有变化的 `note.md`。实现见 [note_generation/stepwise](../note_generation/stepwise/README.zh-CN.md)。
- `POST /notes/{task_folder}/enrich`（`enrich_note_with_recording`）通过 `job.start` 启动 `note.enrich`。先用 `POST /recording` 把录音挂到同一 `task_folder`（`selected_sources=transcript`），录音任务完成后调用。表单可传 `language`（缺省取笔记语言）、`recording_task_id`（记入任务）和 `force`。
  - `provider` 是网关来源字符串：Endpoint ID 或外部 Agent 来源 `agent:<id>`。自部署版省略时，派发会把当前默认 Endpoint ID 写入任务，执行与重试沿用该 ID。任务把解析出的来源传给 `RunOptions.endpoint`。名为 `codex` 或 `claude` 的普通 Endpoint 仍通过网关调用。[支持表](../llm/README.zh-CN.md#功能--provider-支持情况)列出各功能的外部来源支持情况。`model` 与 `provider` 沿用同一套共用写稿配对规则：该笔记最新写稿任务的 `(模型, 来源)`，没有写稿任务时用旧笔记 `note_parts/run.json` 的写稿模型搭配默认 Endpoint，再没有时取 `note_generation` 用途默认。
  - 自部署版可传外部 Agent 来源 `provider=agent:<id>`（如 `agent:codex`）。该 Agent Provider 曾为该笔记写稿时可省略 `model` 并沿用上次模型；去掉首尾空白后，没有写稿记录且模型为空时返回 422，提示为该 Agent Provider 选择模型。派发按默认 `chat` 能力经 `resolve_endpoint_for_dispatch` 校验 Provider 状态与模型，随后校验用途模型权限；`RunOptions.endpoint` 为该来源，任务经网关的 `agent_daemon` 协议执行。
  - 用户取消或运行被取代时，旧运行停止并保留已有任务状态。daemon 主动中断时，任务记为 `failed`，`error_message` 说明失败原因。章节调用的错误原文记录在 `note_parts/enrich.json` 对应章节的 `error` 中（最多 500 字符）。笔记保留原文，可立即重试并复用已完成的断点。
  - 缺少笔记返回 404，缺少转写、同一转写已完成补充（`force=true` 可重做）或同一笔记已有活跃的补充任务时返回 409。返回的 `task_id` 是 `note_enrichment` 任务号，用 `GET /task/{task_id}` 查看 `current_step` 和结果。完成时 `result` 含 `note_file`、`version` 与 `enrich`（各章状态、`extra`、`recording_task_id`、`recording_files`、`model`、`usage`）。[录音补充流水线](../note_generation/enrichment/README.zh-CN.md#流水线)说明进度与重试。
- 两个生成 stream 路由都返回 `X-Task-Id` 并持久化 task 状态。生成实现见 [note_generation](../note_generation/README.zh-CN.md)；保存会经 `sync_projection` 更新 [notes](../notes/README.zh-CN.md) 搜索 projection。

## 验证

在 `backend-test` 容器内运行，命令前缀见[测试地图](../../../docs/testing.zh-CN.md)：

```bash
pytest tests/document_parsing
```

流式收尾、替换 `note.md` 的提交点与数据库中断的回归见 [test_stream_database_outage.py](../../tests/notes/test_stream_database_outage.py)；`create_task` 随行写入 `result` 见 `tests/document_parsing/test_task_service.py`；未完成文件夹返回成对 `note_model` / `note_provider` 见 `tests/document_parsing/test_unfinished_folders.py`。
