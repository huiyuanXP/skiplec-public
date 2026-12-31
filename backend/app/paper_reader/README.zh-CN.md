# Paper Reader

[English](README.md) · 简体中文

论文阅读器后端：上传 PDF（自动调用 MinerU 云 API 解析）或 PDF + MinerU JSON，列出已上传论文，读取 Markdown / 静态资源 / PDF manifest / MinerU layout，翻译选项、用途默认 Profile 与按 Markdown block 的翻译，HTML / PDF 导出。路由挂载在 `/api/paper_reader`。论文与笔记是两个独立子系统：归属规则在 `shared/document_ownership.py`，本模块只处理带 `paper_reader_metadata.json` 的上传论文，笔记保留在 `/api/html_notes` 的笔记工作区。论文文件夹与笔记文件夹共用 `note_folders` 表（`kind='paper'`），论文的文件夹、课程与放置版本保存在论文自己的元数据里，见[文件夹与归属](#文件夹与归属)。

## 文件

| 文件 | 职责 |
| --- | --- |
| `routes.py` | 聚合文件夹、文档、上传、Lens、设置、翻译与导出子路由 |
| `folder_routes.py` | `/folders` 的 `GET`、`POST`（201）、`PATCH /folders/{folder_id}`、`PUT /folders/order`、`DELETE /folders/{folder_id}?base_version=N`，调用对应论文文件夹 Operation；列表与排序路由在 REST 直接返回数组 |
| `folder_operations.py` | `paper.list_folders`（`papers:read`）与 `paper.create_folder`、`paper.update_folder`、`paper.reorder_folders`、`paper.delete_folder`（`papers:write`）的输入校验、归属核对、冲突映射与移入废纸篓，规则见[文件夹与归属](#文件夹与归属) |
| `folder_store.py` | 论文文件夹的唯一 SQL：读写 `note_folders` 中 `kind='paper'` 的行，按 `PERSISTENCE_BACKEND` 走 SQLAlchemy 或 Data API 事务，时间戳由数据库 `CURRENT_TIMESTAMP` 计算，PostgreSQL 与 Data API 的读改写加 `FOR UPDATE`；创建用 `ON CONFLICT (id) DO NOTHING`，改名与排序按 `version` 更新 |
| `placement_operations.py` | `paper.move`（`papers:write`）与上传放置解析 `resolve_upload_placement`：先解析全部移动目标，再在 20 秒预算内逐篇调用 `move_paper_reader_document`；同时提供 `/list`、`paper.move` 结果与 `/upload` 响应共用的课程/文件夹可见性判断（一次请求内课程列表和文件夹列表各只读一次），规则见[文件夹与归属](#文件夹与归属) |
| `document_routes.py` | `/list`、`POST /papers/move`、`PATCH /task/{task_id}/title`、`DELETE /task/{task_id}`、`POST /task/{task_id}/parse/retry`（及别名 `/retry`）、Markdown、静态文件、`pdf-manifest`、`mineru-layout`；`/list` 读取时清除已删除或进废纸篓的课程与文件夹指向；对象存储模式下的静态文件按单段 `Range` 读取对象并返回 200/206/416、`Accept-Ranges` 与 `Content-Range`，本地磁盘由 `FileResponse` 处理；删除路由为同步函数在线程池执行 |
| `upload_routes.py`、`upload_schemas.py` | `POST /upload` 契约：PDF-only 走自动解析，PDF + JSON 直接入库；表单可选 `folder_id`、`course_id` 作用于新建论文和本次从废纸篓恢复的论文的放置；PDF 与 JSON 读取都按 200 MB 上限有界读取，超出返回 413 且不写文件；重命名与解析重试的请求/响应模型；条目带 `folder_id` 与 `placement_version` |
| `upload_identity.py` | 上传论文的槽位选择与恢复：`upload_slot` 先取基础 id 的解析锁，`_choose_upload_id` 在已知论文 id（`paper_document_ids`，含废纸篓内论文）或 `paper` 废纸篓标记命中基础 id 时复用该 id，否则复用最小的已存在 `<base>-N` 论文后缀；都没有时在槽位被笔记占用（`note_trash` 行、非 `paper_parse` 的 `task_jobs` 行，或任务目录内除论文 sidecar 与 `paper.translation` 产物外有文件）时依次尝试 `<base>-2`、`<base>-3`；随后在选中 id 的解析锁内由 `_settle_upload_id` 落定槽位：在库论文直接复用，废纸篓内仍在保留期的论文经 `restore` 恢复并返回已恢复，标记已过期或只剩标记没有元数据时经 `_purge_trashed_paper` 领取并彻底清除；本次恢复的论文在表单带 `folder_id` 或 `course_id` 时用当前 `placement_version` 调 `move_paper_reader_document` 移到 `resolve_upload_placement` 算出的位置；存储核对或清除失败抛 `StorageReadError`，应用层返回 503 |
| `parse_tasks.py` | PDF-only 上传的解析任务入口：入口在 `upload_slot` 的解析锁内先核对超过 30 分钟无进展的进行中 `paper_parse` 任务记为 `timed_out`，再检查全部进行中的 `paper_parse` 任务（不限于 24 小时恢复窗口，重复返回 409）；已有完成论文时直接返回现有条目（不检查 token、不建任务），已有失败草稿时保留草稿元数据与 PDF 并排队新任务；新论文检查 token（503）、创建 PDF 草稿与 `paper_parse` 任务、经 execution 门面派发、失败写入任务与论文元数据、失败论文重新派发；任务创建、初始化、状态写入或派发任一失败都把草稿标为 `failed` 并返回 503；重试在解析锁内确认论文仍在库（废纸篓里的论文按不存在返回 404） |
| `paper_validators.py` | 核对 PDF 页码、块编号和边界，检查译文内容与块编号，见[论文操作](#论文操作) |
| `submission_kinds.py` | 登记[译文提交](../kernel/README.zh-CN.md#验收与提交)，核对任务目录与论文归属 |
| `order_operations.py` | `PATCH /task/reorder` 调用 `paper.reorder`（`papers:write`）。在账户锁内按 `task_ids` 的位置更新 `paper_order.json`，从 0 开始，保留未列出和已移入废纸篓的论文位置，移除已彻底删除的条目。请求含他人、缺失或废纸篓里的论文时整批返回 404。顺序文件读取失败时列表沿用默认排序，排序写入返回 503。 |
| `paper_operations.py` | [论文操作](#论文操作)的输入、归属、解析重试与翻译处理，`validate_markdown_file_name` 校验 Markdown 文件名 |
| `parse_job.py` | `paper_parse` worker 编排：依次写 `uploading`、`parsing`、`saving`、`completed` 进度，经网关调用 MinerU 解析、`parse_mineru_payload` 与产物保存；保存、完成与失败状态写入都在 `paper-parse:{username}:{document_id}` 锁内复查论文仍在库（`is_paper_reader_document`，废纸篓里的论文按不存在处理）与当前 `parse_task_id`，已保存同一任务的重复投递跳过 MinerU，已删除或进废纸篓的论文不会被失败路径重建元数据，旧任务的失败不会覆盖新重试任务的状态；已进入终态（`completed`、`failed`、`cancelled`、`timed_out`）的任务不调用 MinerU，入口会把非 `completed` 终态对应的论文元数据补写为 `failed`；取消路由和 one-off 超时处理在 `paper-parse:{username}:{document_id}` 锁内写入 `cancelled` / `timed_out` 并同步把该任务的 `parsing` 元数据标为 `failed`，超时时若论文产物已保存则改为完成任务；`is_stale_paper_parse_task` 与 `reconcile_stale_paper_parse_*` 在锁内再次读取并确认 30 分钟无进展的活动任务后记为 `timed_out`（任务存储读写失败按异常传播，不当作任务已删除）；付费调用与检查点见下文；成功后写 `completed` 任务状态 |
| `mineru_client.py` | 论文解析的网关客户端门面：`MinerUClient(clerk_user_id, username=...)` 调用 `gateway.mineru_batch_parse_pdf`，经网关授权、能力检查与 `call_id` 日志后执行 MinerU 批量解析并返回 layout JSON 与 Markdown；同时导出 MinerU 异常类型、结果提取函数与 `resolve_mineru_token`。协议、重试、截止时间与下载限制见 [gateway README](../gateway/README.zh-CN.md) |
| `mineru_settings.py` | 运行时 MinerU token 解析 `resolve_mineru_token`：自部署版优先读取当前用户保存的 token，再回落到 `settings.MINERU_API_TOKEN`。自部署版按用户经 `UniversalFileHandler` 以 `require_s3_sync` 保存 token（`users/<username>/settings/paper_reader_mineru_settings.json`），存储同步失败时保存返回 500；读取本地 token 遇到存储错误时直接抛出，不回落成未配置 |
| `lens_routes.py`、`lens_schemas.py`、`lens_service.py` | Lens 工作区（块笔记、高亮与选区批注、看板、交接卡）：每篇论文每个用户一份 JSON，带版本号的乐观并发；高亮与选区批注通过 [highlight_undo.py](../notes/highlight_undo.py) 记录检查点和撤销，回溯时在 Lens 锁内更新工作区；`GET /lens-annotations` 汇总各论文批注；`POST /task/{task_id}/lens-workspace/locate-annotations` 为浏览器旧副本定位高亮；高亮位置的格式与定位规则见[高亮与批注的位置](#高亮与批注的位置) |
| `annotation_locator.py` | 高亮定位：把旧引文匹配到解析块原文或译文并生成块内偏移地址，供一次性迁移和浏览器旧副本上传接口共用；比较时跳过行内 HTML 标签、按解码字符比较 HTML 实体，重复文字段落按歧义处理 |
| `migrate_annotation_anchors.py` | 一次性迁移命令：把已存高亮的 DOM 路径换成解析块内的位置，见[高亮与批注的位置](#高亮与批注的位置) |
| `translation_inputs.py` | 按版面块编号提取 Markdown、正文与表格单元格原文。与前端共用 [原文夹具](../../tests/paper_reader/fixtures/translation_source_text.json) |
| `translation_routes.py`、`translation_schemas.py` | 译文读取、生成、整份删除与单块重译的路由及请求响应模型 |
| `translation_recipe.py` | 登记 `paper.translate` 流程与单块、全文两个 Goal。`generate_and_store_translations` 和 `retranslate_stored_block` 启动 Runner，按块翻译并合并结果 |
| `translation_service.py` | `PaperTranslations` 在译文锁内复查论文归属，读写可见译文和暂存回复，按元数据 `created_at` 识别同一次上传，论文在废纸篓时为它保留暂存回复，发布 `paper.translation`。管理译文删除、恢复、清理与回溯 |
| `translation_layers.py` | 译文层与废纸篓条目 id 的对应关系，按删除标记计算可见块、恢复时合并译文并保留被换下的块 |
| `settings_routes.py`、`settings_service.py`、`settings_schemas.py` | 翻译选项（表格与非翻译文本阈值）读写、旧翻译设置中 Endpoint 与模型的读取与迁移调用，以及自部署版 MinerU token 状态与保存（只返回是否已配置，不返回 token） |
| `export_routes.py`、`export_service.py`、`export_schemas.py` | HTML / PDF 导出与图片嵌入。阻塞工作经 `run_in_threadpool` 执行，图片嵌入失败返回 502，PDF 渲染失败记录日志并返回 500 |
| `pdf_render.py` | WeasyPrint 将自包含 HTML 排版为 A4 PDF，按进程串行渲染，公式 SVG 保持矢量 |
| `storage_service.py` | 论文 task 目录、S3 前缀与文档元数据；`resolve_document_dir` 只返回论文库根目录的直接子目录（新上传的目录可以尚未创建），无效 id、解析到别处的链接与普通文件抛 `PaperReaderStorageError`；`paper_reader_document_files_exist` 只判断论文文件是否存在（对象存储模式以权威对象为准）；`is_paper_reader_document` 仅在文件存在且用户没有 `artifact_trash(kind='paper')` 标记时返回真，即库内可见论文，笔记、他人、不存在与废纸篓里的论文都返回否（`strict` 时读取失败抛 `StorageReadError`）；`list_paper_reader_documents` 默认排除废纸篓里的论文，`include_trashed=True` 供一次性迁移读取全部文件（含废纸篓）；`store_document_files` 统一写本地与对象存储，写入 layout 与登记 `paper.layout` 产物在投影锁内执行并对获取超时有限退避重试；启用对象存储时论文元数据与文件内容都以对象存储中的副本为权威，本机文件只作缓存：论文文件是否存在、列表条目、名称与课程更新、Markdown / layout / manifest / PDF 与静态文件读取都只认对象存储，远端元数据存在时按论文存在处理，远端元数据缺失时按论文不存在处理，另一实例已删除的论文在本实例同样不可见；`get_remote_document_file_size` 读取对象大小，`read_document_file_range` 按包含两端的范围读取对象内容，远端读取失败经 `PaperReaderStorageError` 暴露；返回论文条目从对象存储元数据与对象大小构造，冷实例重传或另一实例完成解析后仍读取最新元数据与条目大小；上传成功后登记 `source.paper`、`source.paper_json` 与 `paper.layout` 产物，PDF-only 解析前登记 PDF，保存时登记原始 JSON 和版面。浏览器读取 layout 时按需登记旧论文文件，登记失败只记日志；论文移入废纸篓与彻底清除的存储步骤见 `trash_service.py`。`paper_reader_metadata.json` 保存论文的 `folder_id`、`course_id` 与 `placement_version`，缺失的归属字段按顶层/未分类读、缺失的 `placement_version` 按 0 读；`move_paper_reader_document` 在解析锁内读取元数据，目标与现状相同直接返回，否则核对 `base_version` 后写入新归属并把 `placement_version` 加一，本地与对象存储的元数据经 `_store_document_metadata` / `store_document_files` 同步写入；标题修改、解析元数据更新与重传已有论文保留原归属 |
| `trash_service.py` | 论文软删除与永久清除：`trash_paper` 在解析锁内复核论文在库，逐个经 `stop_dispatched_task` 与 `cancel_paper_parse_task` 取消进行中的 `paper_parse` 任务（停止派发失败只记日志，取消失败或仍有活跃任务时抛错），再经 `trash.trash_artifact` 写入 `artifact_trash(kind='paper')` 标记并返回是否写入；`purge_paper` 永久清除（步骤与重试见下文），`paper_trash_files` 列出论文目录、译文缓存、Lens 工作区及翻译与标注产物的文件键和大小，供历史配额去重 |
| `figure_service.py` | 导出时通过 `app.shared.pdf.open_pdf` 打开一次已存 PDF，按 `(page_index, bbox, layout_size)` 去重并以 200 dpi 裁剪 JPEG |

## 文件夹与归属

论文与笔记共用 `note_folders` 表，`kind` 列区分文件夹类型：笔记文件夹 `kind='note'`，论文文件夹 `kind='paper'`，并带 `version` 列（SQL 迁移 `0065_folder_kind.sql`，Alembic `c5e1a7d3f9b2`）。笔记侧的文件夹路由与废纸篓 `folder` kind 只读写 `kind='note'` 的行，论文侧的文件夹路由与 `paper_folder` kind 只读写 `kind='paper'` 的行。

论文文件夹沿用笔记文件夹的操作规则：

- `GET /folders`（`paper.list_folders`，`papers:read`）：按 `sort_order`、`created_at` 列出当前用户的论文文件夹。文件夹的课程已删除或进废纸篓时 `course_id` 读作 `null`。
- `POST /folders`（`paper.create_folder`，201）：请求 `{folder_id, name, course_id}`。`folder_id` 是客户端生成的 UUID，`name` 去首尾空白后 1–256 字符，`course_id` 必须是当前用户的在库课程（否则 404）。`sort_order` 排在当前论文文件夹末尾，`version` 从 1 起。同一 `folder_id` 重复提交返回已存在的那个文件夹；该 ID 属于其他用户或笔记文件夹时返回 409。创建可经删除文件夹撤销（`undo=trash`）。
- `PATCH /folders/{folder_id}`（`paper.update_folder`）：请求 `{base_version, name?, is_collapsed?}`，改名或切换折叠。请求结果与现状相同时直接返回现状且不检查版本（重试安全）；改名需要 `base_version` 等于当前 `version`，并把 `version` 加一；只改折叠状态时 `version` 不变。过期版本返回 409。
- `PUT /folders/order`（`paper.reorder_folders`）：请求 `{folders: [{folder_id, base_version}]}`，列表位置即顺序（从 0 起）。位置不变的文件夹跳过版本核对，位置变化且 `base_version` 不等于当前版本的文件夹使整批返回 409 且全部不变；移动的文件夹各把 `version` 加一。重复的 `folder_id` 返回 422，未知文件夹、其他用户或笔记文件夹返回 404。
- `DELETE /folders/{folder_id}?base_version=N`（`paper.delete_folder`）：`base_version` 不等于当前版本返回 409；把文件夹移入废纸篓（`paper_folder` kind，写 `note_folders.deleted_at`），返回 `{success: true}`。废纸篓的列表、恢复 `POST /api/html_notes/trash/paper_folder/{folder_id}/restore`、永久删除与到期清理沿用[通用废纸篓](../notes/README.zh-CN.md#废纸篓)；彻底删除只删文件夹行。

论文的归属存放在自己的 `paper_reader_metadata.json`（`users/<username>/PaperReader/<id>/paper_reader_metadata.json`）：`folder_id` 缺失表示顶层，`course_id` 缺失表示未分类，`placement_version` 缺失按 0 读。`GET /list`、`paper.move` 的结果和 `/upload` 的响应共用同一套可见性规则，把指向已删除或已进废纸篓的文件夹与课程的 `folder_id`、`course_id` 显示为 `null`，恢复后重新显示。文件夹进废纸篓时论文元数据保持原样，恢复后论文自动回到其中；课程进废纸篓时移入或上传到其文件夹的论文照常写入文件夹的课程，恢复课程后论文随之回到该课程。

- `POST /papers/move`（`paper.move`，`papers:write`）：请求 `{moves: [{task_id, base_version, folder_id, course_id?}]}`，1–50 项。先解析全部目标：目标文件夹不存在、属于其他用户、是笔记文件夹或已进废纸篓，或显式给出的课程不存在、属于其他用户或已进废纸篓时，整个请求返回 404。移进文件夹时论文写入文件夹存储的课程（文件夹未分类时为 `null`；课程已进废纸篓时照常写入，结果按上面的可见性规则显示为 `null`）；移到顶层（`folder_id: null`）且省略 `course_id` 时保留原课程；显式给出 `course_id`（可为 `null`）时离开当前文件夹并改到该课程或未分类。逐篇处理：论文 id 非法、不属于当前用户、不在库或已进废纸篓时该项 `error: "not_found"`；目标与现状相同直接 `ok: true` 且不递增版本；否则 `base_version` 必须等于当前 `placement_version`，相等时归属变化并把 `placement_version` 加一，不相等时 `error: "conflict"` 并带回当前 `folder_id`、`course_id` 与 `placement_version`；存储故障记日志并 `error: "failed"`；超过 20 秒预算的剩余项 `error: "failed"`。响应 `{results: [{task_id, ok, error?, folder_id, course_id, placement_version}]}`，`ok` 与 `conflict` 结果中的 `folder_id`、`course_id` 都按上面的可见性规则显示。归属写入在论文解析锁内完成，本地与对象存储的元数据同步更新（对象存储模式以远端副本为权威）；改名与解析元数据更新保留原归属。
- `POST /upload` 表单的 `folder_id`、`course_id` 决定新建论文和本次从废纸篓恢复的论文的放置：有效的在库论文文件夹优先并写入文件夹存储的课程（该课程已进废纸篓时照常写入，响应按上面的可见性规则显示为 `null`），否则有效的在库课程，否则放在顶层/未分类；传入已进废纸篓的文件夹或课程时按顶层/未分类放置。论文在废纸篓、本次上传恢复了它且表单带 `folder_id` 或 `course_id` 时，恢复后移到算出的位置，`placement_version` 照常加一；表单不带这两项时恢复到原位。仍在库的论文重传保留原归属。响应中的 `folder_id`、`course_id` 按上面的可见性规则显示，`placement_version` 是实际放置版本，新建论文的 `placement_version` 为 0。
- `GET /list` 与 `/upload` 的条目带 `folder_id`、`placement_version` 与 `course_id`。

`folder_store.py` 对两套持久化后端（SQLAlchemy 与 Data API）共用同一份 SQL，读写在一个事务中完成，PostgreSQL 与 Data API 的读改写使用 `FOR UPDATE`，时间戳来自数据库时钟。论文文件夹与笔记文件夹的共用约束与迁移见 [persistence](../persistence/README.zh-CN.md)。

## 论文操作

- `paper.layout` 由 MinerU 原始 JSON 推导。阅读器直接读取这份原件，更新版面需重新解析。`artifact.validate` 可检查版面，提交范围见[验收与提交](../kernel/README.zh-CN.md#验收与提交)。
- `paper.translation` 保存在对应的任务目录中。写入和 `artifact.validate` 自查时都对照论文库中当前的 `paper.layout` 核对块编号。表格单元格按父块编号核对。版面不可用或在版面中找不到对应块时记 `warning`，译文为空时记 `error`。
- 两个解析重试路由经 `job.start` 启动 `paper.parse_layout`。该操作用 `_resolve_parse_paper` 解析 `task_id`，由 `start_paper_parse_retry` 为失败或已取消的解析创建新任务。REST 将返回的 `job_id` 映射为 `task_id`。首次上传与重试共用 `paper_parse` worker，登记输入与保存结果时用 `write_context(job_write_context(task))` 恢复写入者与检查点组。
- 翻译生成和单块重译同步调用 `paper.translate_blocks`，由该 Operation 启动 `paper.translate` Recipe，`task_id` 取论文 document id。生成传 `block_ids`（1–5000 个编号，每个 1–120 字符），复用已缓存译文。重译传 `retranslate=true` 和仅含目标块的列表，成功后替换该块，失败保留原译文。操作属性见[注册表](../kernel/README.zh-CN.md#operation)。
- REST 保留块的 `{id, text}` 格式与校验，路由按顺序把编号交给 Operation。翻译与重译读取当前 `paper.layout`，普通块优先取 `markdown`，缺失时取 `text`。表格按 DOM 顺序给行与单元格从零编号，合并的格子占一个编号，空格子也参与计数。每个 `<块 id>:cell:<行>:<列>` 的原文保留公式与美元符转义，哈希使用翻译引擎收到的规整原文。
- 翻译前严格读取当前版面 JSON，按阅读器的规则提取含公式标记的版面，也支持回溯投影的 `pages`。内容一致时复用 `paper.layout` head，缺失或内容不一致时在解析锁和投影锁内复查并按需登记新版本。原文与血缘取自同一版本。登记或读取失败返回 503，任一块编号在当前版面找不到时整批返回 409 并提示刷新论文。两种情况都在调用模型前返回。重译时已存译文的 404 规则优先。

## 接入

路由：

- `POST /upload`：表单 `pdf_file`、可选 `json_file`、可选 `display_name`、可选 `folder_id`、可选 `course_id`；上传放置作用于新建论文和本次从废纸篓恢复的论文，规则见[文件夹与归属](#文件夹与归属)；文件名不是 `.pdf`、内容为空，或前 1024 字节不含 `%PDF-` 魔数返回 422，PDF 或 JSON 超过 200 MB 返回 413。只给 PDF 时先保存 PDF 草稿并创建 `paper_parse` 任务，立即返回 `status: "pending"`、`parse_status: "parsing"`、`task_id` 与 `parse_task_id`；同一 PDF 已有完成记录时返回现有论文条目（`status: "completed"`），不新建任务、不重写元数据，已有失败草稿时保留元数据并为其排队新任务；废纸篓内保留期的论文重传时恢复原标记与原状态（已完成直接返回，解析中/失败草稿排队新任务），表单带 `folder_id` 或 `course_id` 时恢复后移到所选位置；未配置 MinerU token 返回 503 且提示“MinerU 未配置”并不发外部请求；同一论文已有进行中解析返回 409，其他存储错误返回 422。PDF + JSON 一起上传时 PDF 与 JSON 基名不一致返回 409（含建议名），其他存储错误返回 400，成功直接返回 `status: "completed"`。
  - 两种上传方式的本地写入失败都返回 500。上传过程中或返回前核对课程、文件夹可见性时，`is_database_outage` 识别出的数据库临时故障（含连接池超时）返回 503，`detail` 为 `Paper storage is temporarily unavailable`，并记录带异常堆栈的警告。数据库临时故障、解析任务派发失败和对象存储写入失败的 503 响应都带 `Retry-After: 2`。
  - PDF-only 与 PDF + JSON 上传都先经 `upload_slot` 选槽位：重传与废纸篓内论文同基础 id 的论文时恢复该论文（保留期内的废纸篓标记与全部文件恢复；过期或只剩标记的残留先彻底清除再新建），已有完成论文返回现有条目且不重写文件、不建任务；基础 id 被笔记占用时改用最小的 `<base>-2`、`<base>-3`… 后缀且不改动笔记文件，已有后缀论文优先复用该后缀；槽位核对或清理失败返回 503 且不写文件、不建任务。上传只持久化 PDF、原始 MinerU JSON、Markdown、manifest 与元数据，不额外存储图片文件；PDF + JSON 上传同时把 PDF、MinerU JSON 登记为 `source.paper` / `source.paper_json`，把归一化版面登记为 `paper.layout`（血缘指向两个来源，登记失败只记日志）；JSON 名或 PDF 同名生成的 JSON 名是 `paper_reader_metadata.json` / `pdf_manifest.json`（不区分大小写）时按内部保留名拒绝，避免覆盖元数据与 manifest。上传在线程池执行。
- `POST /task/{task_id}/parse/retry`（别名 `POST /task/{task_id}/retry`）：接受论文 document id 或当前用户拥有的 `paper_parse` 任务 id；他人的论文/任务、笔记或废纸篓里的论文返回 404；论文解析已完成返回 409，已有进行中的解析返回 409，未配置 token 返回 503；本地元数据写入失败返回 500，派发或对象存储写入失败返回 503，其他存储错误返回 422；成功后为同一篇论文重新派发 `paper_parse` 任务并返回 `{task_id, status: "pending"}`。
- `GET /list`：只列出当前用户仍在库的已上传论文（`users/<username>/PaperReader/<id>/` 中存在 `paper_reader_metadata.json` 且该用户没有该 id 的 `paper` 废纸篓标记），本地磁盘模式下只列出论文接口接受的目录，库里的其他链接或目录跳过；条目带 `created_at`（论文元数据的创建时间，旧元数据没有时为 `""`）、`folder_id`、`placement_version` 与 `course_id`（论文的课程或文件夹已被删除或进废纸篓时分别回落为 `null`）；生成的 Markdown/HTML 笔记由 `/api/html_notes/list` 返回，不出现在论文库。对象存储故障经 `PaperReaderStorageError` 返回 500，让客户端显式看到列表不可用。
- 论文 id：路径里的 `{task_id}` 与导出请求体里的 `task_id` 先经 `is_valid_document_id`（`shared/document_ownership.py`）校验；`.`、含 `..`、`/`、`\` 或首尾带空白的 id 返回 400。导出请求体的空 `task_id` 同样返回 400。`DELETE /task/{task_id}` 后带任意数量尾斜杠（`/` 或 `%2F` 的任意组合）的路径由兜底路由返回 400；其他未匹配到路由的 `/task/` 路径（含空 id 与中间含 `/` 的路径）返回 404。
- `DELETE /task/{task_id}`：把当前用户已上传论文移入废纸篓，返回 `restorable: true`；论文从 `/list`、`/lens-annotations`、统一搜索的论文与会话组、会话列表及所有论文路由消失，文件、译文、Lens 工作区与元数据原样保留。处理在解析锁内复核论文在库，先停止并取消全部进行中的 `paper_parse` 任务（写为 `cancelled`，恢复后可由解析重试重新排队），再写入 `artifact_trash(kind='paper')` 标记；同 id 笔记的文件、版本与 `paper_parse` 之外的任务行不受影响。非法 id 返回 400，后带任意数量尾斜杠的 `/task/{task_id}/…` 返回 400，库内软链接、普通文件、笔记、他人、不存在或已在废纸篓的论文返回 404，取消失败或标记写入失败返回 500，命名锁超时或归属核对存储故障返回 503。保留期内 `POST /api/html_notes/trash/paper/{task_id}/restore` 删除标记并恢复原状（重复删除或过期后恢复返回 404）。
- `DELETE /api/html_notes/trash/paper/{task_id}`、`DELETE /api/html_notes/trash/`：永久清除废纸篓里的论文。先由 `TrashStore.claim_item` 认领仍带 `paper` 标记的条目（已被恢复或并发清除时返回 404），再执行 `purge_paper`：先调用 `migrate_chat_note_ids(..., retiring_key=paper/{task_id})` 记录旧 Chat 键证据；在解析锁内确认标记仍在，删除该论文的 `paper_parse` 任务行（`delete_tasks_by_folder(..., task_types=[PAPER_PARSE])`，不碰同 id 笔记任务行）；在译文锁内删除译文缓存文件和该论文各层的 `translation` 废纸篓标记，并经 `purge_artifact_kind` 清除 `paper.translation` 产物；在 Lens 锁内删除 Lens 工作区；删除该论文的全部 Chat 会话与不再被引用的附件并停用唯一归属该论文的旧键；删除论文目录的产物索引行；删除该论文在对象存储里的文件（`paper_reader_metadata.json` 最后删除）与本地论文目录，自下而上移除空的 `.artifacts/structured`、`.artifacts` 与任务目录，遇到非空目录即停止（同 id 笔记仍有文件时保留目录）；最后删除 `paper` 标记。任一步失败抛 `FileArtifactError` 并保留标记，路由返回 503，重试从标记认领开始重新执行整段清理；并发永久删除由解析锁串行，只有一个请求返回成功，另一个返回 404。同 id 笔记的文件、版本与任务行保持原样。
- `PATCH /task/{task_id}/title`（`new_title`，去空白后非空）：把上传论文的 `display_name` 写回 `paper_reader_metadata.json`（本地与对象存储），`note.md` 保持原样；笔记、废纸篓、他人或不存在的论文 404。
- `POST /papers/move`：把上传论文移到文件夹、顶层或课程，调用 `paper.move`（`papers:write`）；逐篇结果与目标规则见[文件夹与归属](#文件夹与归属)。
- `GET /folders`、`POST /folders`、`PATCH /folders/{folder_id}`、`PUT /folders/order`、`DELETE /folders/{folder_id}?base_version=N`：论文文件夹的列出、创建、改名与折叠、排序与移入废纸篓，分别调用 `paper.list_folders`、`paper.create_folder`、`paper.update_folder`、`paper.reorder_folders`、`paper.delete_folder`；规则见[文件夹与归属](#文件夹与归属)。
- `POST /api/html_notes/trash/paper_folder/{folder_id}/restore` 与 `DELETE /api/html_notes/trash/paper_folder/{folder_id}`：恢复或永久删除废纸篓里的论文文件夹；通用 `/api/html_notes/trash/` 的列表、清空与到期清理同样覆盖 `paper_folder`。论文元数据在文件夹进废纸篓期间保持原样，恢复后论文回到文件夹。
- `GET /task/{task_id}/markdown/{file_name}`、`/task/{task_id}/file/{file_path:path}`、`/task/{task_id}/pdf-manifest`、`/task/{task_id}/mineru-layout`：只读取当前用户在库上传论文内的文件；笔记、废纸篓里的论文或他人论文 404。`/file/{file_path:path}` 在对象存储模式下支持单段 `Range`：完整读取返回 200 与 `Accept-Ranges: bytes`，可满足范围返回 206、`Content-Range` 与该范围的字节，非法范围返回 416 与 `Content-Range: bytes */<size>`；本地磁盘模式由 `FileResponse` 提供 Range。
- `GET /task/{task_id}/lens-workspace`：已存工作区，没有存档时返回 `version: 0` 的空工作区，响应带论文的 `paper_created_at`（元数据 `created_at`，旧元数据没有时为 `""`）；读取先取元数据的 `paper_created_at` 再读工作区，所以中途被清除重传时浏览器拿到的是旧标识，下一次保存会被拒绝。`PUT` 整份保存，请求体必填 `paper_created_at`，写锁内先读当前元数据核对：不一致返回 409，`detail` 为 `{reason: "paper_replaced", current_version}`；一致后再要求 `base_version` 等于已存版本（否则 409，`detail` 为 `{reason: "version_conflict", current_version}`），成功后版本加一并返回新的 `paper_created_at`；整份序列化超过 2 MB 返回 413，字段不合法 422，元数据或工作区读取失败、存储失败 503；只接受在库上传论文，笔记、废纸篓、他人或不存在的论文或元数据 404。Lens 工作区与批注只属于论文；笔记不提供 Lens，旧 Markdown 笔记在论文阅读器里留下的 Lens 数据不迁移、不再展示。文件为 `users/<username>/tasks/<task_id>/paper_reader_lens_workspace.json`（`{version, updated_at, workspace}`，经 `UniversalFileHandler` 的 `require_s3_sync` 写入，与翻译缓存同在任务命名空间），写入时“读版本—比较—写入”由进程内的任务锁和数据库命名咨询锁（`persistence/locking.py` 的 `named_lock`，按用户与任务 id 取名）保护：同一进程内的并发保存排在本进程任务锁上，跨进程的并发保存由 PostgreSQL 事务级 advisory lock 串行，后到者读到新版本并返回 409；锁的 SQLAlchemy 分支把整段临界区放在一条连接池连接的事务里（Data API 分支让 Data API 事务在锁内保持打开），而临界区里的读版本、写文件都经 `UniversalFileHandler` 做对象存储 I/O，所以这段 I/O 期间占用一条数据库连接：连接池需容纳同时处于临界区的保存数，同一篇论文同一时刻只有一个，保存是低频的用户操作；已存在却读不出、或内容不符合当前格式的文件，读取、保存与 `/lens-annotations` 都返回 503，文件保持原样；Lens 保存与 `purge_paper` 共用 `lens:{username}:{task_id}` 锁，保存在锁内复查论文仍在库（否则抛 `LensWorkspaceNotFoundError`，路由返回 404 且不写文件），永久清除在译文锁之后取 lens 锁（Lens 流程不取译文锁，锁顺序固定），在锁内删除工作区及 `paper.annotations` 的全部版本和检查点；论文移入废纸篓时工作区与检查点保留，恢复后继续可用。
- `PUT /task/{task_id}/lens-workspace` 可附带 `undo_group_id`（1 至 64 个英文字母、数字或连字符）。浏览器为每次高亮操作生成一个标识，保存重试沿用该标识，响应丢失后仍可凭它撤销。省略时服务端生成标识。锁内校验通过后，服务端在写工作区之前把 `annotations` 的内容变更记到任务工作区的 `paper.annotations` 检查点，首次变更先记录原有批注。只移动锚点、调整顺序或修改其他工作区字段时跳过检查点。检查点写入失败返回 503，工作区保持原样。
- `POST /task/{task_id}/lens-workspace/undo` 接收 `{undo_group_id, paper_created_at}`，返回当前工作区响应和 `undone`。撤销只恢复这次操作涉及的批注，保留后续块笔记、看板、交接卡及无关批注，记录逆向变更并将版本加一。已撤销时再次返回 `undone: true`，版本保持不变。同一批注已有后续编辑、原范围全部或局部被重画，或恢复的高亮与后来新增的高亮重叠时，返回 `undone: false` 并保留当前工作区。凭据不存在、所需版本已清理、快照缺失或损坏时返回 410，`detail` 为 `This highlight change can no longer be undone`。快照读取暂时失败返回 503，可用原凭据重试。论文重传返回 409（`paper_replaced`），归属与存储错误沿用保存接口的 404 和 503。通过检查点回溯时只替换 `annotations`，内容变化才递增工作区版本。
- `GET /lens-annotations`：当前用户每篇在库且有高亮、选区批注或块笔记的上传论文的 `task_id`、`file_name`、`title`、`annotations`、`notes`；笔记不提供论文 Lens；废纸篓里的论文保留 Lens 工作区但不出现在这里。
- `POST /task/{task_id}/lens-workspace/locate-annotations`：为浏览器旧副本里的高亮定位。请求 `{"annotations": [...]}`，每条字段与 `LensAnnotation` 相同，`anchor` 是旧副本里的原始值（通常为 `{start: {path, offset}, end: {path, offset}}`，也可能缺失或损坏）；返回 `{"annotations": [...]}`，顺序、条数和其他字段不变，`anchor` 是当前格式或 `null`（对不上或有歧义）。已是当前格式的 `anchor`（含 `null`）原样返回。只接受当前用户在库的上传论文，笔记、废纸篓、他人或不存在的论文返回 404；请求内容不合法返回 422（条数上限同 `MAX_ANNOTATIONS`）；论文元数据、布局或译文暂时读不到返回 503，调用方保留旧副本并稍后重试。只计算，不写工作区、布局或译文文件。
- `GET /settings/mineru`：返回 `{api_token_configured, editable}`，token 从用户保存值或 `MINERU_API_TOKEN` 解析，响应不包含 token；`PUT /settings/mineru` 在自部署版保存当前用户的 token（传空字符串清除）。
- `GET /settings/translation-options`、`PUT /settings/translation-options`：`translate_tables`、`translate_mineru_non_translatable_text`（默认 `false`；旧设置中保存的 `true` 按一次性迁移标记重置为 `false`，用户提交 `true` 时保存 `true`）、`table_skip_word_threshold`、`force_translate_table_header_edges`；`PUT` 只更新请求中出现的字段，其余字段保留已存设置，返回合并后的完整设置，读取、合并与迁移写入在按用户命名的 `named_lock` 内完成；写入在对象存储确认后才算成功，上传失败返回 503 且不写本地文件；读取路径上的一次性迁移写入失败只记日志并返回读到的设置；已存设置读取失败时 `GET` 与 `PUT` 都返回 503，且不写文件。两个路由同时将旧 JSON 设置中保存的翻译 Endpoint 与模型经 `ensure_profile` 幂等迁入 `/api/settings/model-defaults` 的 `translation` 用途默认 Profile（见 [llm 按用途默认 Profile](../llm/README.zh-CN.md)）。翻译使用的默认 Profile 由用途默认管理，界面工具栏可临时切换。
- `GET /task/{task_id}/translations`、`POST /task/{task_id}/translations/generate`：只接受当前用户已上传论文，笔记、他人或不存在的论文返回 404；读取和删除只看当前层的 `blocks`。GET 返回全部可见块，当前层为空时返回空译文字典，`target_language` 表示文件语言，单独重译的块可以使用其他语言。生成和重译响应的 `target_language` 是请求语言，`translations` 包含该语言的可见块。生成响应还包含本批次请求的块，按收尾时存储中的当前译文返回，即使原文或语言已变。本次被拒的块只出现在 `failures`。删除译文后，生成从空的新层开始，旧层及其删除标记保留到恢复或清理。并发请求每次取锁时按已提交的标记重新计算可见块，合并写入当前层。一次请求多块时若中途因 Endpoint 错误返回失败，本次被拒的块不在响应里、重试会再次请求，逐块发送可避免。已存 `file_name` 与请求不同、本次没有新回复且命中的缓存有效时，生成经 `_write_placed` 更新 `file_name` 使缓存译文可见且不调用模型；`file_name` 缺失视为一致，命中时直接返回不写文件。译文缓存读取失败时各翻译接口返回 503 且不改写缓存；批次中途缓存变为不可读时保留原缓存，返回导致批次中断的模型错误（模型调用都成功时返回 503）。生成开始时源论文存在、模型返回时论文已移入废纸篓且仍是同一次上传时，回复写入 `paid_blocks` 暂存区并照常返回 404；废纸篓期间读取接口保持 404，恢复后可见译文仍为空，再次生成同一段时直接复用暂存回复且不调用模型，原文或目标语言改变时重新调用。论文已永久清除、已进入清除流程或同 id 已是另一次上传（元数据 `created_at` 不同）时不写入任何内容。
- `POST /task/{task_id}/translations/retranslate`：只接受当前用户已上传论文，笔记、他人或不存在的论文返回 404；请求 `{file_name, model, provider?, target_language?, block: {id, text}}`（`provider` 为 Endpoint id 或自部署版的 `agent:<provider_id>`）；空白文本返回 502 且 `detail` 为 `{code: "translation_rejected", message: "Translation block has no text"}`；先在锁内校验已存译文文件与目标块，锁外调用模型翻译该块，再在锁内重新读取最新缓存并只合并目标块与块自带的 `target_language`；文件缺失、文件名不符、块不存在或期间被删除返回 404，请求文件名非法返回 400。模型返回时论文已移入废纸篓且仍是同一次上传时，重译回复写入 `paid_blocks` 暂存区并返回 404，恢复后重译同一块直接取用暂存回复且不调用模型；论文已永久清除、已进入清除流程或同 id 已是另一次上传（元数据 `created_at` 不同）时不写入任何内容。
- `DELETE /task/{task_id}/translations?file_name=`：只接受当前用户已上传论文，笔记、他人或不存在的论文返回 404；当前文件没有可见译文时返回 404。删除整份可见译文只写 `artifact_trash` 标记（kind `translation`），文件留在原处，返回 `{success: true, trash_id}`。`trash_id` 是该层的 `item_id`，第 0 层为 `<task_id>`，第 n 层（n > 0）为 `<task_id>:<n>`。删除和恢复冲突时新建的条目用论文的 `display_name` 命名，读取失败或缺失时依次使用 `file_name`、`task_id`。第 0 层直接用标题，第 n 层（n > 0）追加 ` #<n+1>`，截到 256 个字符时保留编号。已有条目沿用原名。
- `POST /api/html_notes/trash/translation/{trash_id}/restore` 恢复指定层。同一段在两层都有译文时显示恢复的那份。原文哈希、目标语言或译文内容有差异的块，其被换下的版本归入一个新的废纸篓条目，仍可恢复。只在删除后才翻译的段落继续显示。
- `DELETE /api/html_notes/trash/translation/{trash_id}` 永久删除指定层。每层单独计算保留期。配额清理按当前文件大小减去移除该层后写入的 UTF-8 字节数计量，最少计 0 字节。删除整个文件时计入全部字节。论文也在废纸篓时，译文文件整体计入，各层只算一次。每层满 7 天到期，历史占用超额时从最旧的条目开始清理。清理保留当前译文和其他层，文件中没有可见块和废纸篓层时才删除文件。
- `POST /export/html`、`POST /export/pdf`：只接受当前用户在库的上传论文，笔记、废纸篓、他人或不存在的论文返回 404；嵌入论文目录内图片后返回 attachment，图片缺失或嵌入失败 502。

论文解析任务（`parse_tasks.py`、`parse_job.py`、`mineru_client.py`）：

- `locked_paper_parse` 按用户和论文串行化上传、解析保存与删除。它先取进程内可重入任务锁，再取 `paper-parse:{username}:{document_id}` 命名锁。直连 PostgreSQL 时，最外层解析锁通过 `dedicated_lock_engine()` 使用独立连接，应用连接池留给锁内的产物登记与任务写入。同一上下文嵌套的 `named_lock` 复用外层事务。
- PDF-only 上传先写入 PDF 草稿与 `parse_status: "parsing"` 元数据，再创建 `TaskType.PAPER_PARSE`（`paper_parse`）任务，经 `document_parsing/execution.py` 的 `dispatch_paper_parse_task` 派发到当前执行后端：本地 Celery 执行 `paper_parse`。`result.workflow` 记录 `document_id`、`pdf_file_name`、`display_name`、`username`，任务 `short_id` 为 document id。
- worker 的 `current_step` 依次为 `uploading`（10，MinerU 申请上传链接与 PUT PDF）、`parsing`（25，轮询结果并下载 zip）、`saving`（85）、`completed`（100）。在 `uploading` 前读取 `source.paper` 引用指向的 PDF 并核对 SHA-256。缺少 head 或内容变化时先登记当前 PDF，登记失败则任务失败，MinerU 调用次数为零；`MinerUClient(task.clerk_user_id, username=username).parse_pdf(..., on_uploaded=mark_parsing)` 经网关在 PUT 完成后、开始轮询前把进度切到 `parsing`。解析调用 `parse_pdf(pdf_bytes, pdf_file_name, data_id=task.id)`（`data_id` 只使用 MinerU 允许的 `[A-Za-z0-9_.-]{1,128}`，非 ASCII 的 document id 留在本地），由网关的 MinerU 批量协议完成申请上传链接 → PUT 文件 → 轮询 `extract-results/batch/{batch_id}` → 下载结果 zip 并提取 layout JSON 与 Markdown；上传、轮询与下载共用 `MINERU_POLL_TIMEOUT_SECONDS` 总截止时间，协议细节见 [gateway README](../gateway/README.zh-CN.md)。上传、重试与 worker 入口校验 `MINERU_POLL_TIMEOUT_SECONDS < ONEOFF_TASK_TIMEOUT_SECONDS < STALE_PAPER_PARSE_TIMEOUT_SECONDS`（默认 480 < 600 < 1800：整个 MinerU 流程先返回让 worker 记录失败，one-off 硬超时先停止 worker，之后 stale 对账才把无进展任务标为 `timed_out`）；API 根地址为 `MINERU_API_BASE_URL`（默认 `https://mineru.net/api/v4`）。
- `saving` 调用现有 `parse_mineru_payload` 与 `complete_paper_reader_parse`，产物（与 PDF 同基名的 layout JSON、`note.md`、manifest、完成元数据）经 `UniversalFileHandler` 写入，同时登记 `source.paper_json` 与 `paper.layout` 产物，版面血缘指向实际解析的 `source.paper` 版本及原始 JSON（结果登记失败只记日志）；保存期间持解析锁并复查论文仍在库，在 `paper.layout` 投影锁内写入布局文件并登记 `paper.layout` 产物，锁获取超时按统一写入者锁策略有限退避重试，移入废纸篓的论文会等待保存完成或让之后的 worker 失败退出而不重建文件；失败把原因写入 task 和论文元数据（`parse_status: "failed"`、`parse_error`），列表与阅读器据此显示失败并提供重试。
- 付费调用与检查点：从读检查点到写检查点在 `paid_stage_lock` 内，同一论文同一阶段同时只有一个执行者；MinerU 付费结果先写入 `paper_parse_result.json` / `paper_parse_result.meta.json` 检查点（按 PDF 内容匹配），任务被取消时旧任务只把结果写进检查点，论文产物由重试的新任务保存；付费调用期间进废纸篓的论文同样保留检查点，恢复后重试直接采用；重试的新任务直接采用检查点，论文保存完成后删除检查点。取消后重试的并发与等待上限见 [document_parsing](../document_parsing/README.zh-CN.md#取消后重试与付费调用)。
- 记账：MinerU 解析由 [gateway](../gateway/README.zh-CN.md) 记一条用量事件（用途 `paper_parse`，任务号为解析任务 id），单价 0。
- token 解析：自部署版优先读取当前用户保存的 token，再回落到 `settings.MINERU_API_TOKEN`。网关解析 MinerU 批量连接时使用同一 `resolve_mineru_token`。token 不写进日志、响应或产物。

译文文件 `paper_reader_translations.json` 的 `layer` 是当前层号（缺省为 0），`blocks` 存该层的块，`trashed_layers` 按层号保存废纸篓里的译文及其文件名、语言等信息。读取时由 `resolve_layers` 按已提交的标记计算可见内容。恢复时先在同一事务中移除恢复层的标记、为被换下的译文写入标记，提交后再把合并结果写回文件。这样事务失败时两份译文各归原处，写回中断时下次读取仍能按标记重建合并结果。

生成、单块重译、删除、恢复、清理和检查点回溯共用 `translation:{username}:{task_id}` 锁（进程内任务锁加 `persistence/locking.py` 的 `named_lock`）。锁内读取、校验、合并和写入文件及标记，模型调用在锁外执行，跨进程的并发由 PostgreSQL 事务级 advisory lock 串行。论文永久清除在解析锁内依次取译文锁删除译文文件、各层标记与产物，再取 Lens 锁删除 Lens 工作区。晚到的在途翻译回复在译文锁内复查论文仍在废纸篓且可恢复、仍是同一次上传后才暂存，已认领或已清除时放弃写入。笔记清理在译文锁内删除译文文件与各层标记，锁外删除任务文件与目录。

写入可见译文时登记 `paper.translation` 产物（key `translations`，登记失败只记日志）。每层的 `input_lineage` 记录取原文时论文工作区 `users/<username>/PaperReader/<id>` 的 `paper.layout` 与 `source.paper` 引用。恢复到空层时沿用恢复层的来源，合并两层时按产物引用去重后登记双方来源，换下的块保留原层来源。旧层缺失的来源在登记新版本前从当前译文 head 补齐。产物通过血缘元数据记录来源，译文文件内部字段 `input_lineage`、`layer`、`trashed_layers`、`paid_blocks` 均从产物内容和对外响应中排除。检查点回溯将回溯产物的译文及血缘写入当前层，保留废纸篓里的各层和暂存回复。

`POST /task/{task_id}/translations/generate` 与 `retranslate` 使用请求中的模型与来源（`provider`，与目录里的 `source` 字符串相同：Endpoint id 或 `agent:<provider_id>`）。外部 Agent 来源和空值经 `resolve_endpoint_for_dispatch` 解析，空值使用默认 Endpoint，显式 Endpoint id 经 `resolve_endpoint_for_user` 校验。翻译不发送思考强度选择，使用模型默认思考。前端默认取 `translation` 用途默认 Profile（见 [llm](../llm/README.zh-CN.md)），模型菜单按统一模型目录分组显示来源、默认、不可用原因和自部署版计费方式；公式占位、分块、回复判断与公式还原由共用的[翻译引擎](../llm/README.zh-CN.md) `llm/translation.py` 负责。译文按每块原文与目标语言复用：块的语言取自块自带的 `target_language`，缺失时取文件语言，两者都缺失时按 GET 的默认值 `zh-CN` 处理；原文哈希与语言都相同才复用，生成与重译写入块时都记录所用目标语言。生成切换文件语言时，只移除批次首次读取时就可见且版本未变的其他语言块。批次期间从废纸篓恢复的译文同样保留。批次期间新增或更新的块保留自己的语言与译文。轮到这一块时若已看到并发更新，直接采用该版本，省去一次模型调用。单块重译只更新目标块，所有块使用同一种语言时才同步更新文件语言。每次模型调用由网关记录用量（用途 `translation`，任务号为论文 id），自部署版金额为 0，命中缓存不调用模型与计费。只有数字、符号或公式而没有字母的块（去掉公式占位符后没有字母）由引擎直接返回原文，生成时原样写入缓存且不调用模型、不计费；专有名词（如 `BERT`）由模型原样返回即为正常译文，写入缓存后后续生成不再请求、不再计费，需要新译法时用 `retranslate`（如译文旁的“重新翻译此段”）替换，已存译文与原文相同也可重译换新。

`paper.translate_block` 与 `paper.translate` 两个 Goal 共用 `paper.translate` 流程（`exclusive=False`）。`translate` 按请求顺序逐块执行（`concurrency=1`），不同请求可并行。[`SharedCall`](../kernel/README.zh-CN.md#逐个结果加锁的-sharedcall) 的 `scope` 为 `paper:{username}:{task_id}:{block_id}`，`attempt` 另加原文哈希和目标语言。同一输入的重叠请求共享可见译文、暂存回复或已付费的失败。调用中断且结果未知时等待者收到 502 和重试提示，等块锁超时返回 503 与 `Retry-After: 1`。

生成由 `_Generation` 在释放块锁前把新回复写入 `paid_blocks`。批次结束时，`place` 经 `_place_replies` 将本批次的回复放入 `blocks` 并移除对应暂存。若同一块已有并发写入的新版本，只清除本批次被替代的暂存。同一块 ID 下其他原文或语言尚待交付的首译继续留在暂存中。重译由 `_Retranslation` 在目标版本仍匹配时直接替换该块，保存失败时暂存，`place` 读回当前译文。暂存条目含 `source_hash`、`translated_text`、`target_language` 和与 `updated_at` 同格式的 `paid_at`，上传失败时在本机标记 `unsaved: true`。读取时只接受含 `paid_at` 的暂存，本机暂存只合并带 `unsaved` 标记的条目。重译暂存的 `replaces` 必须匹配可见块的 `updated_at`（缺少版本按 `""` 读取）。删除后该块仅在废纸篓中且有版本匹配时，同一段原文和目标语言的生成请求按首译复用已付费回复，旧译文仍可恢复。首译在共享块缺失或早于 `paid_at` 时合并。`_Generation` 在发起模型调用前记下论文元数据的 `created_at`，保存回复和发布批次前都核对当前上传仍是同一次；模型返回时论文在废纸篓且可恢复时，回复写入 `paid_blocks` 后仍返回 404，恢复后再次生成直接取用这份暂存，上游不产生新调用。`_Retranslation` 在发起模型调用前记下同样的上传实例并在保存时核对，论文位于废纸篓且可恢复时把带 `replaces` 的重译回复写入 `paid_blocks` 后返回 404，恢复后重译同一块直接取用这份暂存。

网页点“停止”立即停止该页面的后续派发，已发出的当前块在服务端继续处理并按上述规则共享结局。自部署本地版为每篇论文保存运行记录（来源、模型与失败块）并在页面间广播：同一时刻只有一个页面派发，任一页面点“停止”会删除记录并停掉其他页面的派发；继续翻译或刷新页面沿用记录中的来源与模型，失败块不自动重发，用户点击重试后再请求。并发请求逐块释放锁，块顺序相反时也能各自推进。

上游可能对失败的调用收费，翻译步骤对每个片段只尝试一次（`attempts=1`），失败的块由用户点击重试。生成被拒时返回 200，在 `failures` 按块 id 记录原因，其他块继续。五种被拒原因是空回复、截断、模型拒绝、短块回复过长和公式校验失败。全部被拒时可见译文保持原样，部分被拒时只写入成功的块，废纸篓里的译文和标记均保留。重译被拒返回 502 与 `{code: "translation_rejected", message}`，保留旧译文。上游 HTTP 200 的 `error` 字段存在且不为 `null`（包括 `{}`）时按服务故障处理，返回 502 与 `Upstream returned an error`。服务、Endpoint 或存储故障会中止批次，`_place_after_failure` 尝试保存已完成的块后抛出原错误。废纸篓里有旧层且当前层仍为空，或文件语言尚待切换时，可见块与文件语言保持原样，已付费回复留在 `paid_blocks` 供重试复用。

PDF 渲染（`pdf_render.py`）在导出时加载 WeasyPrint 和 Pango。每个进程同时渲染一篇论文，限制长论文的内存峰值。渲染器只读取 `data:` 资源，跳过外部样式表、图片和附件。公式 SVG 直接绘制为矢量，编号在公式行右侧。

- A4 纸张四周留 42pt，正文 10.5pt。正文与标题保留内容的 `lang`，使用 Liberation Sans 和文泉驿微米黑。图片等比缩放，最大高度 644pt，为图注留出空间。
- 在 WeasyPrint 解析的元素树上逐表计算列数，每个单元格的跨行、跨列数最多为 100。超过 8 列时收紧内边距，按列数缩小字号至最低 6pt。单元格内的长词可断行，超高行可跨页。超过 48 列时，每行按每组 10 个单元格折行。

论文图块按需从原 PDF 裁剪。阅读区、Figures 面板与选区笔记由浏览器端 PDF.js 按视口懒裁剪。`/export/html` 与 `/export/pdf` 从图片标签读取页码索引 `data-pdf-page`、版面坐标 `data-pdf-bbox` 和版面页尺寸 `data-pdf-page-size="宽,高"`。

`PdfDocument.page_clip` 以旋转后的可见页左上角为原点。版面尺寸等于可见页或尺寸缺失、无效时，直接使用 PDF 点坐标。`MediaBox`、`CropBox`、`Rotate` 各自取页对象或最近的上级 `Pages` 声明，框坐标按两角的最小值和最大值归正。页面框无效时使用另一个有效框，两者都无效时使用 PDFium 给出的页面尺寸。`UserUnit` 取自页对象，默认值为 1。页树解析失败时，使用 PDFium 能从页对象读取的 `CropBox` 和默认单位。版面匹配越界的完整 `CropBox` 时，按旋转和 `UserUnit` 换算后减去可见页左上角的偏移，允许版面宽高取整。其余版面按可见页宽高分别缩放。裁图保留与可见页相交的部分，页面框完全分离时使用 `MediaBox`。JPEG 像素尺寸按 PDFium 页坐标和 200 dpi 计算。

导出服务将裁图内联为 JPEG `data:` URI，并移除图片标签上的裁剪属性。静态相对路径从已上传论文目录读取，受信任源按白名单下载。

约束：

- 读取先校验当前用户 owner，再解析相对资源路径；文档 id 与文件名禁止路径片段。
- 论文详情与文件、Lens、导出、译文读取和删除经 `require_paper`，翻译生成与重译经 `_resolve_translate_paper` 校验归属。非法 id 返回 400，`storage_service.is_paper_reader_document(..., strict=True)` 确认当前用户拥有且在库的上传论文，笔记、他人、不存在与废纸篓里的论文一律 404，归属读取故障返回 503、404 只表示确认不在库；`/list` 与 `/lens-annotations` 只从在库论文清单取数。论文路由使用普通 `APIRouter`，只有笔记路由挂 [`LiveNoteRoute` / `NoteRoute`](../notes/README.zh-CN.md#废纸篓)；聚合路由在最后注册 `/task/{path:path}` 兜底：以 `/` 结尾的 DELETE 返回 400，其余未匹配路径返回 404，且不遮蔽 `DELETE /task/{task_id}/translations`。`translation_service.translation_source_exists` 在写前复查复用同一严格判定。
- [Chat 文档读取](../chat/README.zh-CN.md#文档读取)的 `source.document_context` 经 `chat/pi_agent/context_tool.py` 核对论文归属，读取 Markdown 和 MinerU 版面。`source.page_text` 与 `source.page_images` 经 `chat/pi_agent/source_tools.py` 提取版面文字和渲染 PDF 页图。
- `_resolve_parse_paper` 只接受当前用户仍在库的论文 document id 或 `paper_parse` 任务 id，其他用户、笔记、废纸篓里的论文与不存在对象返回 404；`start_paper_parse_upload` / `start_paper_parse_retry` 在派发前检查同一 document id 是否有 `uploading` / `pending` / `processing` 的 `paper_parse` 任务，重复提交返回 409。
- 新增资源类型时同步 `storage_service` 的 owner path、document item、静态文件 media type、manifest 与导出嵌入逻辑。

## 高亮与批注的位置

Lens 工作区里每条高亮或批注的 `anchor` 是论文解析文字里的一段，与页面怎样渲染无关：

```
anchor: { start: Point, end: Point } | null
Point = { blockId: string, part: 'source' | 'translation', offset: number, text: string }
```

- `part: 'source'` 时，`blockId` 是 `mineru-layout` 的块 id，位置落在该块的原文里。原文按块类型取：有 `html` 的 `table` 是 `text`（表题）后直接接 html 的文字，html 部分去掉全部空白；`image` / `chart` / `figure` / `fig` 是 `\uFFFC`（代表图片本身）加 `text`；其余是 `text`。
- `part: 'translation'` 时，`blockId` 是译文条目 id（段落块 id，或 `<块 id>:cell:<行>:<列>`），位置落在该条译文去掉首尾空白后的文字里。
- `offset` 是 UTF-16 下标，`start` 含、`end` 不含。
- `text` 是端点旁的原文：`start` 取其后 24 个字符，`end` 取其前 24 个字符（按 code point 计），到原文边界为止。论文重新解析或译文更换后它与原文对不上，位置即失效。
- `anchor` 为 `null` 表示位置失效；引文、批注和颜色照常保存。`anchor` 是必填字段，其他形状的 `PUT` 返回 422。
- 旧引文定位（迁移命令与浏览器旧副本接口共用）比较渲染后的文字：跳过块原文里的行内 HTML 标签，HTML 实体按解码后的字符比较，普通的小于号（如 `a < b`）按文字处理；命中的 `start` / `end` 下标始终落在原文边界上，不进入标签内部。
- 渲染器给文字相同的段落标同一个块 id，旧 `blockIds` 分不清是第几份。命中的起点或终点所在块若另有按比较字符（字母、数字与 `\uFFFC` 图片占位符，casefold 后）相同的块，视为有歧义，`anchor` 记 `null`。图片块（`image`、`chart`、`figure`、`fig`）和带 `html` 的表格自带正确的块 id，不受此规则影响。

前后端共用的用例在 `tests/paper_reader/fixtures/annotation_source_text.json`。

### 迁移已有数据

早期保存的高亮用 DOM 路径记录位置（`{path, offset}`）。部署新后端后先演练，核对数量，再加 `--apply` 写入：

```bash
python -m app.paper_reader.migrate_annotation_anchors            # 演练，只读
python -m app.paper_reader.migrate_annotation_anchors --apply    # 写入
```

命令在后端容器内运行；`--username <用户名>` 限定用户，可重复，省略时处理全部用户。迁移前该论文的工作区读取返回 503，文件保持原样。

- 每篇有工作区的论文输出一行 `migrated`（已定位）、`lost`（`anchor` 记为 `null`）、`skipped`（已是当前格式）的数量。
- 定位用保存的引文在所属块的原文里查找，原文里没有时查找这些块的译文；比较规则见上一节。唯一命中时采用；多处命中时，端点在块首文本节点的取离旧 `offset` 最近的一处，其余记为 `lost`。重复文字段落有歧义、块或布局不存在、引文对不上、元数据没有 `json_file_name` 或布局文件确认不存在，同样记为 `lost`。
- 布局或译文存储暂时读取失败时，该篇计为失败且文件保持原样；单篇失败时写到 stderr 并继续处理其他论文，最后以退出码 1 结束；修复原因后重跑即可。
- 写入在 Lens 锁内进行，先核对论文当前元数据的 `created_at` 与列表中该论文的 `created_at` 一致，论文已清除重传时跳过不写；随后 `version` 加一并更新 `updated_at`，工作区里 `anchor` 之外的内容逐字保留。重复运行时，全部为当前格式的文件保持不变。
- 浏览器里保存的旧副本由 `POST /task/{task_id}/lens-workspace/locate-annotations` 定位：调用方提交旧副本里的批注，拿到每条的新 `anchor` 或 `null` 后保存工作区；保存成功后才删除本地旧副本，返回 503 时保留旧副本稍后重试。服务端已有工作区用上面的命令一次性迁移。

## 验证

在 `backend-test` 容器内运行，命令前缀见[测试地图](../../../docs/testing.zh-CN.md)：

```bash
pytest tests/paper_reader
```
