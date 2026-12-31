# Notes

[English](README.md) · 简体中文

Markdown/HTML 笔记的列表、读取、版本化保存与版本历史、重命名、删除，文件夹，搜索 projection，公开分享，来源材料库与更换状态，以及 PDF/视频 manifest、视频 Range 流与 MinerU layout 读取。`routes.py` 聚合子路由，在 `/api/html_notes` 下提供统一入口。`source_routes.py` 在 `/api/notes` 下提供来源材料接口。笔记与论文是两个独立子系统：归属规则在 [`shared/document_ownership.py`](../shared/README.zh-CN.md)，笔记只包含用户任务目录根下的 `.md` / `.html` 文件，已上传论文由 PaperReader 管理。

## 文件

| 文件 | 职责 |
| --- | --- |
| `routes.py` | `GET /list`（清单由 `list_user_notes(current_user)` 提供，路由为可见笔记补充 `heading`）：只取 task 根目录的 note 文件（见下文），按 task 去重并优先 Markdown，`display_name` 为文件名 stem；识别 S3 key 布局 `users/<owner>/tasks/`、`users/<owner>/task/`、`<owner>/task/`；`list_user_notes` 经 `paper_document_ids(username)` 一次取出已上传论文 id 集合并从清单中排除 |
| `chat_identity.py` | `GET /chat-note-ids` 为当前账户返回旧完整文件键到当前会话键的映射。任务根文件（含废纸篓与 `short_id` 目录）、`note.final` 已接受及历史版本中的完整文件名、快照、导出任务的原始标题和有效索引提供归属依据；已认领目录按同一规则读取根文件及改名快照，论文依据 PaperReader 元数据使用 `paper/<paper_task_id>`。本地磁盘和对象存储的归属核对读取所有格式的改名快照，版本面板按当前文件扩展名展示。存储与版本历史共用 `users/<user>/tasks/`、`users/<user>/task/`、`<user>/task/` 三种账户根路径，包含 `.week` 这类可读目录。归属单调：每次核对在独立事务里用一条语句写入 `chat_note_conflicts`（旧键的 SHA-256 指纹与归属文档键的指纹），唯一认领的旧键记下归属，两个文档认领过的旧键记为空值，永久返回 `null`。版本保留期、编辑或清理让文件名证据消失后，已记录的旧键仍只属于原文档，其他文档认领同名键时映射返回 `null`、旧键创建返回 409。永久清理在删除文件前先完成核对，中途失败时旧键仅在证据仍唯一指向原文档时可用。删除笔记文件后，以及论文永久清除时，按账户及文档键指纹停用该文档的全部旧键；论文在废纸篓期间旧键仍解析为 `paper/<id>`。清单读取失败返回 503。本地目录或快照清单中断、已认领的旧存储拒绝读取时，待迁移记录保持 `pending`，永久清理在删除文件前中止。服务端迁移、搜索、浏览器旧会话与草稿共用此规则。 |
| `crud_routes.py` | HTML/Markdown/content 读取、版本化保存、标题重命名、删除（已完成笔记移入废纸篓；没有已完成正文的材料写入已认领的 `note_trash` 行并取消 task，由后台清扫）；保存与重命名经 `note_store`，路由以同步函数在线程池执行，锁等待超时返回 503 与 `Retry-After` |
| `note_store.py` | 笔记正文的保存与投影模块。`read_current_note` 在 `note_lock` 内一次读出文件名、正文与版本，供正文接口、改名、副本、分享重建、预览与课后丰富使用；`current_note_version` 供生成任务记录起始版本。`save_note` 在 `note_lock` 内执行乐观版本检查与递增、正文写入、`note.final` 产物版本与 OpRecord 记录及搜索 projection 更新（写正文前用独立短事务提交 dirty 标记，正文、旧文件与版本完成后 upsert 并删除旧 projection，失败保留标记待补建）；`restore_snapshot` 恢复指定 artifact 版本并保留当前正文为版本；`apply_rewind_head_for_workspace` 在 `artifact.submit`、回溯或撤销后把新的 `note.final` head 写回正文、`.note_version` 与搜索 projection；保存与 `note.final` 登记同成同败，登记完成前的任何失败都先恢复原正文、再恢复版本；同一写入者在 `NOTE_EDIT_COALESCE_SECONDS`（默认 300 秒）窗口内的连续 `source="edit"` 保存在 head 上原地合并内容；`text_at(username, task_id, when)` 返回 `when` 时刻或之前最新一版当前格式的正文，没有可靠版本时为 None；`ensure_note_checkpoint_in_folder`、`save_note_in_folder` 供只持有 task folder 的生成器使用；`register_legacy_note_final` 在旧笔记首次读取时迁移旧快照并登记 `note.final`；`reindex_note` 供废纸篓恢复重建索引；`note_body_already_saved` 按版本与正文内容识别已写好的保存；`save_note(..., before_replace=...)` 在保存锁内写正文前执行回调，回调异常原样抛出且正文与版本保持原状；带 `resume_from_version` 的 `save_note` 只替换该版本的正文，或补完已存为下一版本的同一正文，其他版本抛 `NoteVersionConflict`；`finish_note_save` 只补完已写好正文的产物登记、旧文件名清理与搜索索引，不再次递增版本或重写正文，条件不成立时保持存储不变；见下文“保存与版本历史” |
| `note_history.py` | 版本历史仓储：从 `note.final` 非 head 版本生成版本列表与读取正文，`text_at` 查找指定时刻的同格式版本，对用户编辑版本核对内容文件的修改时间；`migrate_legacy_note_history` 把旧 `note_history/` 文件一次性迁移为带 OpRecord 的 superseded `note.final` 版本、删除旧文件并用 `workspace_migrations` 标记 `note_history_to_checkpoints` 保证只执行一次；见下文“保存与版本历史” |
| `history_routes.py` | 版本历史 API：列出 `note.final` 非 head 版本、读取单个版本正文、恢复版本；路由继承 `trash.NoteRoute`，以同步函数在线程池执行，校验任务归属、task/version id 与请求体；见下文“保存与版本历史” |
| `highlight_routes.py` | 笔记高亮的列表、创建、改色、锚点更新、批量删除与整组撤销接口，共用 `trash.NoteRoute`、请求校验和错误响应。见下文“笔记高亮” |
| `highlight_store.py` | 经 `UniversalFileHandler` 读写任务目录的 `note_highlights.json`，在笔记锁内处理分段、重叠拆分和成组改动。通过 `highlight_undo.py` 登记 `note.highlights` 检查点并撤销，提供通用回溯写回钩子。 |
| `highlight_undo.py` | 笔记与论文共用的高亮检查点与撤销核心。`record_change` 为一次操作登记改动前后两个版本，`undo_change` 按 id 与当前高亮三方比对后返回撤销结果，后续改动与撤销冲突时返回 `None`。`HighlightTrack` 描述产物 kind、快照格式、随正文移动的位置字段与重叠判定。 |
| `placement.py` | 新建与移动单篇笔记时校验并写入归属，SQLAlchemy 与 Data API 共用 SQL。批量移动复用文件夹归属校验 |
| `folder_routes.py` | 文件夹 CRUD 与笔记排序，移动单篇笔记时调用 `placement.place_note` |
| `course_routes.py`、`course_store.py` | 课程 CRUD、排序、先修边与文件夹整体移动。路由调用 `placement.place_note` 将单篇笔记移入课程或未分类。`course_store` 的 `SqlCourseStore` 与 `persistence/courses.py` 的 `DataApiCourseStore` 同一接口，`get_course_store()` 按 `PERSISTENCE_BACKEND` 选择；先修边写入经 [`shared/prerequisite_graph.validate_prerequisites`](../shared/README.zh-CN.md)（自环/未知节点/成环，DFS）校验 |
| `operation_routes.py` | 笔记上的操作：`PATCH /task/{task_id}/pin` 置顶/取消置顶，`POST /task/{task_id}/duplicate` 创建副本（同步路由，命名锁等待超时返回 503 与 `Retry-After: 1` 并清理已写副本），`POST /batch` 移动、软删除或恢复多篇笔记；SQLAlchemy 与 Data API 双实现 |
| `source_materials.py` | 来源材料服务：读取笔记目录的 `.source_materials.json` 枚举 slides、media、subtitle 材料（首次访问时按迁移规则生成状态），提供课程 → 笔记 → 材料清单、替换（校验通过后、改动文件前经 `ensure_task_artifacts` 登记旧目录产物，再以预签名暂存上传替换文件并更新状态文件、任务 inputs 与 PDF 旧哈希 → 新哈希映射，笔记正文保持不变）、补充录音（在文件夹锁内取不冲突的根目录文件名，复制暂存或内联上传，字幕同样取不冲突名，更新材料清单，旧文件不动，写入失败清理本次新文件）、删除与恢复（`meta.json` 记录进度，支持中断重试）和彻底清理；来源材料更换状态持久化在笔记目录的 `.source_change.json`，`clear_source_change(user, task_folder, expected_changed_at=...)` 在文件夹锁内比较时间戳并清除状态，供重新生成入口调用；见下文“来源材料与更换状态” |
| `source_materials_state.py` | 来源材料状态文件 `.source_materials.json` 的读写与一次性迁移（从规范任务 inputs 或任务根目录文件分类），文件中的 `pdf_hash_aliases` 记录替换时显式写入的旧哈希 → 新哈希映射；通过[共用读取器](../shared/pdf_manifest.py)解析原文件名与别名，读取失败或清单损坏时在调用生成模型前停止。重新解析幻灯片时按当前 PDF 来源重写 `pdf_manifest.json`（`sync_pdf_manifest` 遇到读取故障时保留原文件，遇到损坏时记录警告并重建，写入失败时按原始字节回滚。重写时按存储 PDF 的实际页数写入 `pages`，按记录的映射链把被替换 PDF 的旧哈希及其既有别名记入新条目的 `aliases`，丢弃与活跃哈希冲突或等于自身活跃哈希的别名，供旧哈希引用与 `all_pages` 查找解析到当前 PDF，章节生成与 repair 的引用哈希规则见 [chaptered/README.md](../note_generation/chaptered/README.zh-CN.md#替换-pdf-后的引用哈希)） |
| `source_operations.py` | `source.list` 按课程与笔记列出当前用户的来源材料。`source.read` 按 `task_id` 和 `material_id` 校验归属并返回材料信息、`workspace` 与下载路径，大小不超过 2 MiB 的 UTF-8 字幕同时返回正文 |
| `submission_kinds.py` | 登记 `note.final` 的[提交流程](../kernel/README.zh-CN.md#验收与提交)，核对笔记归属和 Markdown 格式，按需为已有正文补登记可撤销的版本 |
| `generated_notes.py` | `save_generated_note(..., base_version=...)`：整篇生成写回用户笔记的入口，见下文“保存与版本历史” |
| `edit_operations.py` | `note.propose_edit` 只读预览差异，`note.apply_edit` 调用 `note_store.save_note` 保存。编辑器 PUT 经 `ApplyEdit.from_editor` 把 `version` 映射为 `base_version` |
| `source_routes.py` | `/api/notes` 下的 `GET /materials` 调用 `source.list`。其他来源材料路由包括 `GET /{task_folder}/source-change`、`POST /{task_folder}/source-change/dismiss`、`POST /{task_folder}/materials/{material_id}/replace`、`DELETE /{task_folder}/materials/{material_id}`；继承 `trash.NoteRoute` 拒绝废纸篓与已上传论文 |
| `trash.py`、`trash_store.py`、`trash_kinds.py`、`trash_routes.py`、`trash_tasks.py` | 废纸篓：软删除规则与服务（`trash.py`）、按内核注册表工作的 SQL 存储（`trash_store.py`）、内置 kind 注册（`trash_kinds.py`）、`/trash` 路由、周期清理 Celery 任务（同时执行内核保留清理）；见下文“废纸篓” |
| `note_creation.py` | `create_markdown_note`：把 Chat 导出的 Markdown 经 `share_helpers.save_imported_note` 与 `UniversalFileHandler` 写成 `.md` 笔记，初始化版本 1、搜索投影与 `task_jobs` 记录（SQLAlchemy 与 Data API 两个后端），失败时清理文件、版本与搜索投影；`display_name` 经 `sanitize_note_display_name` 去掉控制字符与双向覆盖字符。 |
| `note_cleanup.py` | `purge_note`：清扫一篇已认领的笔记并返回本轮删除的文件、任务行与产物 workspace 数（清理干净时为 0），可重复执行。持进程内 per-task 锁，在 `note:{username}:{task_id}` 数据库命名锁（10 秒超时）内清除分享、在 `locked_translation` 下删除遗留的论文译文文件与翻译标记、清除该笔记已移入废纸篓的来源材料文件与 `artifact_trash` 标记、删除任务文件与任务目录内的 sidecar（含 `note_highlights.json`）并停用已删除笔记的旧键；随后清理 Vibe Study 讲解与该笔记的分支树、阅读进度、小测、按该用户与纯 `task_id` 精确收集的会话附件与工作台会话、不再被引用的附件、搜索墓碑、任务行以及对应产物 workspace 的产物索引（含暂存 workspace）。严格列举和删除存储对象，任一步失败时抛错并保留 `note_trash` 行、清理任务及会话供重试。 |
| `export_routes.py` | task 静态文件、经[共用读取器](../shared/pdf_manifest.py)加载的 `pdf-manifest`、`mineru-layout`；静态文件路由挂 `LiveNoteRoute` 并跳过论文归属扫描（只读文件解析在笔记任务目录内，论文文件位于 `PaperReader/<id>`），其余路由挂 `NoteRoute` |
| `video_routes.py` | 任务视频清单 `GET /task/{task_id}/video-manifest`（按修改时间倒序）与 `GET|HEAD /task/{task_id}/video/{file_name}`：经 `NoteRoute`（废纸篓与已上传论文 id 返回 404）、路径边界校验与所有权检查；`Content-Type` 来自 `VIDEO_EXTENSIONS` 的显式扩展名映射；本地磁盘模式代理单段 HTTP Range（200/206/416，响应带 `Cache-Control: private`），对象存储模式对 `HEAD` 直接返回 200 与 `Content-Length`、`Accept-Ranges: bytes`（`Cache-Control: private`），对 `GET` 返回 302 到 900 秒有效的预签名 GET（`Cache-Control: private, no-store`） |
| `search_routes.py`、`search_index.py` | 搜索路由；projection 写入、墓碑与查询 |
| `unified_search_routes.py` | `GET /api/search`：一次认证查询按类型分组返回笔记、文件夹、知识点、会话、论文与课程，每组独立游标 |
| `heading.py` | 提取 Markdown 正文的首个一级标题 |
| `search_backfill.py` | 分批补建历史笔记的搜索索引和列表标题 |
| `search_filters.py` | 统一搜索的日期边界解析（`parse_date_range`，含亚秒精度的半开区间） |
| `search_sources.py` | 统一搜索各类型组的数据源（`search_notes/folders/courses/knowledge/conversations/papers`）与组级 `SearchGroup` 结果 |
| `share_routes.py`、`share_helpers.py` | 分享状态、公开读取、导入、PDF 附件、媒体/citation 重建与内容净化 |
| `note_helpers.py` | `NoteItem`、版本模型与 `.note_version` 读写、per-task lock、owner path 与 S3/local 存储辅助。`load_acceptance` 汇总[正文接口](#正文文件与文件夹)的验收问题与恢复目标。正文写入统一经 `note_store` |

笔记文件是任务目录根下的 `.md` / `.html`；`/list`、`_find_note_md_file`（编辑器读写的 Markdown，取根目录下最新修改的 `.md`）与 `_is_note_file` 共用 `note_helpers` 的辅助文件判定，忽略子目录与单篇生成写出的 `note_with_images.md` sidecar，`note_parts/`（分章断点）里的 Markdown 不作为笔记；管理员工作流与材料列表、课后丰富前置检查、欢迎笔记检查、笔记复制与重命名都走同一判定。只有 `note_with_images.md` sidecar 的目录保留在磁盘上，不出现在笔记列表，也不进入未完成材料。

`NoteItem` 字段：`task_id`、`file_name`、`mtime`、`size`、`display_name`、`heading`、`note_type`（`html` / `markdown`）、`folder_id`、`course_id`、`sort_order`、`pinned`、`created_at`（task 行的创建时间，epoch 秒；没有 task 行的旧笔记为 `null`）、`shared_source_task_id`。

`GET /api/html_notes/list` 的 `heading` 来自 Markdown 正文的首个顶层 ATX 一级标题（`# 标题`）。提取时跳过开头的 YAML 元数据和围栏代码块，去掉行内格式，保留链接文字和公式内容，合并空白后取前 200 个字符。`display_name` 和搜索标题仍取文件名去掉扩展名的部分。

保存或重建搜索索引时，`upsert_note` 从原文提取标题，写入 `note_search_documents.heading`。`NULL` 表示待提取，空字符串表示已确认没有一级标题（含 HTML）。列表过滤废纸篓后，一次查询当前用户的索引，只采用有效且干净的标题。每次请求最多为 20 篇待补齐的 `note.md` 读取正文。已有干净索引的只补标题，缺失或标为 dirty 的按文件修改时间补建索引。接口对无标题、待补齐和补齐失败的条目返回 `heading: null`，失败时记录日志。搜索和 Chat 直接复用内部清单 `list_user_notes`。

## 接入

### 正文、文件与文件夹

| 入口 | 用途 |
| --- | --- |
| `GET /api/html_notes/list` | 当前用户清单 |
| `GET /task/{task_id}/content`、`GET /task/{task_id}/note` | 返回正文、版本、`updated_at` 与 `chaptered`（任务有 `note_parts/outline.json` 时为 true）。`transcript_coarse_seconds` 返回转写只含整段文字时的跳转精度（秒，取自 `transcript.input.json` 的 `coarse_seconds`），否则为 `null`。`acceptance` 汇总当前正文（`note.final`）、课件（`slides.*`）与录音（`recording.*`）的验收错误，见[验收提示](#验收提示)。`screenshot_failure` 返回当前用户该笔记最近一次抽帧失败的原因（`reason`）和可读、预期时长（`readable_seconds`、`expected_seconds`）。已有 `frames/all_pages.json`、缺少有效失败信息或查询失败时为 `null`。 |
| `PUT /task/{task_id}/note` | 携带 `version` 与可选 `source`（`edit` 默认，`replace` 表示全部查找替换/Chat 写回，`generate` 表示单章重写并附验收结果）保存，其他值返回 422；可选 `in_flight_sha256`（64 位小写十六进制，格式错误返回 422）用于在途保存时关页的提交，当前版本为 `version + 1` 且当前正文按 UTF-8 计算的 sha256 等于该摘要时接受；版本冲突返回 409 与 `X-Server-Version`，锁等待超时返回 503 与 `Retry-After`；保存经 `note_store.save_note`，执行锁、版本检查、版本记录与搜索 projection 更新 |
| `PATCH /task/{task_id}/title` | 更新首个 H1，文件名 stem 保持标题原文（仅去除路径分隔符与控制字符、客户端对文件名做 URL 编码，合并连续空白和点、限 250 字节），并递增版本 |
| `DELETE /task/{task_id}` | 有已完成正文的笔记：在同一事务中写入 `note_trash` 并取消未完成的 task，再写 search 墓碑，响应 `restorable: true`；没有已完成正文的材料：在一个事务里写入已认领的 `note_trash` 行（`deleted_at` 推过保留期）并取消活跃 task，再写墓碑，响应 `restorable: false`，由 `BackgroundTasks` 经 `trash.sweep_notes` 清扫。带 `note_trash` 行的笔记从所有列表隐藏；已认领的行使其不能读取、重试、上传材料、生成或恢复。任务已在废纸篓时返回 404 |
| `GET /task/{task_id}/html/{file_name}` | 注入 `<base>` 后返回 HTML |
| `GET /task/{task_id}/markdown/{file_name}` | 返回 Markdown 文本 |
| `GET /task/{task_id}/file/{file_path:path}` | 读取图片、PDF、JSON 等任务文件。对象存储读取失败返回 503。文件缺失返回 404，缺失的 `slides_img/all_pages.json` 和 `frames/all_pages.json` 返回 200 与 `{}` |
| `GET /task/{task_id}/pdf-manifest` | 返回 PDF 清单。文件缺失返回 200 与 `{}`，读取失败返回 503 并提示稍后重试，清单损坏返回 503 并提示重新解析幻灯片 |
| `GET /task/{task_id}/video-manifest` | 返回任务根目录的视频列表 `{videos: [{file_name, content_type, size, modified_at}]}`，最新录制在前，无视频时为空列表 |
| `GET\|HEAD /task/{task_id}/video/{file_name}` | 读取任务视频，缺失 404，非视频扩展名或路径穿越 400。本地磁盘模式流式代理字节，带 `Accept-Ranges: bytes`；单段 `Range` 返回 206 与 `Content-Range`，非法、超长数字或不满足的范围返回 416。对象存储模式 `HEAD` 直接返回 200，带 `Content-Length`、`Accept-Ranges: bytes` 与 `Cache-Control: private`（不跳转、不签发 URL）；`GET` 返回 302，`Location` 为 900 秒有效的预签名 GET URL，并带 `Cache-Control: private, no-store` |
| `GET /task/{task_id}/mineru-layout` | 返回整理后的 MinerU layout；每块带 `isTranslatableText`，被跳过的块另带 `translationSkipKind`（hard/soft）与 `translationSkipReason`，由 `export_routes.py` 一处判断章节（精确匹配的 References/References and Notes/References Cited/Bibliography/参考文献/Acknowledgments/Acknowledgements 或 致谢，到 Appendix 标题或同级或更高级别的受信任标题）、块类型、仅链接/DOI/邮箱、纯公式与纯编号；块可选带 `markdown`（公式包成 `$…$` 或 `$$…$$`，字面 `$` 转义为 `\$`，与 `text` 不同时才出现），`text` 保持纯文本 |

文件名、task id 与相对路径先经路径边界校验；`UniversalFileHandler` 与 `S3Service` 分别承载 local 与 S3 读写。带 `{task_id}` / `{task_folder}` 的笔记路由使用 `trash.NoteRoute`，通过 `paper_document_ids(username)` 的缓存集合判断并拒绝已上传论文（返回 404）；`/reorder-notes` 与生成表单里的 `task_folder` 同样经该集合拒绝论文。`GET /task/{task_id}/file/{file_path:path}` 是只读静态资源路由，使用 `LiveNoteRoute` 跳过论文扫描，因为任务文件解析只读取笔记任务目录，论文文件位于 `PaperReader/<id>`。论文归属列举失败时返回 503，不静默放行。已上传论文的 Lens sidecar 与翻译 sidecar 保持原样。已上传论文不出现在笔记清单、搜索、课程与进度视图中。

`PERSISTENCE_BACKEND=data_api` 且设置 `S3_LEGACY_BUCKET_NAME`（`S3_LEGACY_REGION` 默认 `us-east-2`）时，`/list` 与读取回退额外读取当前账户已认领的 legacy 命名空间（`find_claimed_legacy_namespace`），未设置则不读取。

对象存储模式下，笔记正文经 `note_store._read_note_content` / `note_helpers._read_file_content` 调用 `S3Service().s3_client.get_object` 只读 S3 对象，Chat 检索经 `UniversalFileHandler.read_range` 只读 S3 对象，都没有本地回退：刚生成、尚未同步到 S3 的笔记暂时读不到。

文件夹入口：`GET/POST /folders/`、`PATCH/DELETE /folders/{folder_id}`、`PATCH /task/{task_id}/folder`、`PATCH /reorder-notes`。删除文件夹把它移到废纸篓，其笔记保留并显示在顶层；owner scope 使用 账户 ID。

#### 验收提示

正文接口的 `acceptance` 只汇总验收未通过的当前版本。没有错误或读取失败时返回 `null`。完整生成结果成为当前版本，验收失败时上一份通过验收的版本仍可恢复。见[内核保留策略](../kernel/README.zh-CN.md#产物与检查点)。

- `issues` 只列 `error`，每项含 `kind`、`code`、`severity`、`message` 和 `location`。
- `report_id` 由这些版本的 ID 和内容摘要生成，供笔记页记住已关闭的提示。
- 当前正文验收失败时，`acceptance.previous_version_id` 指向最近一个 `superseded` 且没有验收失败记录的正文版本，供“恢复上一版”使用。验收失败期间，7 天清理和配额清理都会保留这个版本。只有材料报错、没有合适版本或历史读取失败时，该字段为 `null`。恢复接口见[保存与版本历史](#保存与版本历史)。

### 笔记高亮

以下接口使用前缀 `/task/{task_id}/highlights`。响应中的 `highlights` 是当前笔记的完整高亮列表。每段包含 `{id, color, quote, start, prefix, suffix, group_id, revision, created_at}`。多段高亮共用一个 `group_id`，单段为 `null`。新建段和缺少 `revision` 的旧记录默认取 `null`。每次实际改色的各段共用一个新的随机 `revision`，锚点移动和重复选用当前颜色时保留原值。`undo_group_id` 是一次操作的撤销凭据。

| 入口 | 用途 |
| --- | --- |
| `GET` | 返回 `{highlights}`。文件缺失时列表为空，旧记录缺少的 `prefix` 和 `suffix` 默认为空字符串，`group_id` 默认为 `null`。 |
| `POST` | 创建高亮，请求体为 `{color, quote, start, prefix?, suffix?, more?}`，`more` 是其余各段的 `[{quote, start, prefix?, suffix?}]`。返回 201 和 `{highlight, highlights, replaced_ids, undo_group_id}`，`highlight` 为第一段。新范围覆盖旧条目时，保留范围外的片段，分配新 id，更新上下文并保留原分组。`replaced_ids` 只含操作前存在、操作后消失的 id。 |
| `PATCH /{highlight_id}` | 请求体为 `{color?, start?, prefix?, suffix?}`，至少给一项。颜色作用于同组各段，锚点只作用于指定段。返回 `{highlight, highlights, undo_group_id}`，颜色未变时凭据为 `null`。指定段缺失返回 404。 |
| `PATCH /anchors` | 请求体为 `{updates: [{id, start, prefix, suffix}]}`，各项提供完整锚点。按 id 批量更新指定段，返回 `{highlights, skipped_ids}`，列出已跳过的缺失 id。 |
| `POST /delete` | 请求体为 `{ids: [...]}`，含 1–2000 个 id。一次删除所有选中段及其同组各段，跳过缺失 id。返回 `{highlights, undo_group_id}`，全部未命中时凭据为 `null`。 |
| `POST /undo` | 请求体为 `{group_id}`，值取自操作返回的 `undo_group_id`。返回 `{highlights, undone}`。撤销恢复整组的原 id、颜色、`revision` 和顺序，保留已更新的锚点和无关改动。重复撤销返回 `undone=true`，文件和检查点保持不变。 |

后续改动与撤销冲突时保留当前列表并返回 `undone=false`。冲突包括改色后又改回原色、在原范围全部或局部重画、同组其他段被改色或删除，以及待恢复段与后来新增段重叠。凭据不存在、版本已清理、快照缺失或损坏时返回 410，`detail` 为 `This highlight change can no longer be undone`。快照读取暂时失败返回 503，可用原凭据重试。

颜色限 `yellow/green/blue/pink/purple`。高亮 id 与撤销凭据为 1–64 个字符。每段 `quote` 含非空白字符，一次创建的引文合计至多 2000 个字符。各段 `[start, start + UTF-16 长度)` 互不重叠，`start` 在 `0..MAX_NOTE_CONTENT_LENGTH`，前后文各至多 32 个字符。批量更新至多 2000 项，创建和撤销后每篇至多 2000 段，含拆分出的片段。参数超限或无效返回 422。撤销超限时文件与检查点保持原样，腾出名额后可用原凭据重试。

高亮独立保存在任务目录的 `note_highlights.json`，笔记正文保持原样。所有写操作与笔记保存、清理共用进程内任务锁和 `note:{username}:{task_id}` 命名锁。一次创建、改色、删除或有效撤销先登记一个 `note.highlights` 检查点，再写一次文件。单条或批量重定位只写文件。首次改动或文件内容与当前版本不同（如锚点移动、上次写文件失败）时，先按文件内容补记独立基线。通用检查点回溯在同一笔记锁内校验并写回高亮列表。

所有路由经 `trash.NoteRoute` 和归属校验，他人的笔记、缺失或已进废纸篓的笔记及上传论文 id 返回 404。对象存储下 `task_exists` 以目录列表元数据判断笔记是否存在。锁超时、读写失败或检查点登记失败返回 503。笔记恢复后高亮继续可用，`purge_note` 永久删除时清除高亮文件和产物记录。账户导出包含 `files/tasks/<task_id>/note_highlights.json`。

`tests/notes/test_note_highlights.py` 覆盖上述接口、并发写入、失败重试、历史清理及通用回溯。`tests/notes/test_highlight_undo.py` 覆盖分组快照与冲突合并。`tests/notes/test_note_store.py`、`tests/notes/test_trash.py` 和 `tests/auth/test_account_export.py` 分别覆盖对象存储存在性检查、废纸篓恢复与高亮随永久删除清理、账户导出。

### 笔记块译文

早先保存的译文在笔记任务目录的 `note_translations.json` 里，随笔记保留：废纸篓、恢复、复制和账户导出都带上它，永久删除时随任务目录清除。正文、接口和界面只使用 `note.md`。

### 保存与版本历史

编辑 Operation 的输入三选一：全文 `content`、顺序替换 `edits`（每步的 `old_text` 须恰好匹配一次）或同一笔记的 `artifact`（`note.merged`、`note.repair` 或 `note.final` 的 `kind`、`key`、`version`）。预览返回 `diff`、`changed` 和正文版本 `base_version`。应用时提交相同输入与该正文版本，默认 `source=replace`。冲突返回 409 和 `details.server_version`，可重新预览。

`note.apply_edit` 仅允许登录用户的编辑器会话提交 `before_replace_content`，也仅在该会话提交完整正文时使用 `in_flight_sha256`。令牌提交 `before_replace_content` 时，在提案创建或直接保存前返回 422。所有非会话调用（含用户确认的令牌提案）均按 `source=replace` 保存，每次写入返回独立的 `checkpoint_group_id`，可单独撤销。这类调用的 `base_version` 与当前版本不同时一律返回 409，正文相同也一样；续完丢失回执的保存只用于编辑器会话和内部任务（`save_note` 的 `finish_lost_save`）。

`note_store.note_lock(username, task_id)` 先取进程内可重入任务锁，再取同一用户和任务的数据库命名锁。笔记保存、恢复、回滚投影、学习进度结构刷新和小测归章写入共用这把锁。

`save_note`、`save_note_in_folder` 和 `finish_note_save` 接受可选参数 `language`，供验收器核对正文的目标语言。只有生成（`source="generate"`）和课后丰富（`source="enrichment"`）的 Markdown 正文在获取笔记锁前验收。续存时正文摘要与当前版本相同即可复用已有报告。验收失败或验收器暂不可用时照常保存正文，报告随 `note.final` 写入 `validation_report.acceptance`。手动编辑和导入跳过验收；恢复沿用目标版本的验收失败记录，标题改名沿用当前版本的验收失败记录。

笔记正文写入（编辑器保存、标题重命名、分享导入与重建、废纸篓恢复、课后丰富、生成/分章保存、查找替换、Chat 写回）经 `note_store`。编辑器保存只改写编辑过的块，其余正文逐字不变，规则见 frontend/README.md 的 noteSource.ts。`save_note(username, task_id, content, source=..., expected_version=None, file_name=None, expected_file_name=None, now=None, remove_file_names=(), before_replace_content=None, in_flight_sha256=None, resume_from_version=None, before_replace=None, language=None)` 在进程内 `_get_task_lock` 与数据库命名锁 `named_lock("note:{username}:{task_id}")` 内完成：比对 `expected_version`（不一致时，只有当前版本恰为 `expected_version + 1`、带 `in_flight_sha256` 且当前正文按 UTF-8 计算的 sha256 与它相等才接受，否则抛 `NoteVersionConflict`；只有版本恰好差 1 且带摘要时才读取正文计算摘要）和 `expected_file_name`（文件名已变抛 `NoteFileChanged`）；以独立短事务提交 `notes.search_index.begin_update` 的 durable dirty 标记；写正文前调用可选 `before_replace()`，其异常原样抛出且正文与版本保持原状；当前正文与 head 不同且历史中没有时先登记为一个版本；先递增 `.note_version` 再写正文，使新正文始终对应新版本，然后登记 `note.final` 版本；当前版本恰为 `expected_version + 1` 且正文与本次相同时，视为上次保存的重试并补完登记；删除 `remove_file_names` 指定的旧文件；全部可失败步骤完成后 `upsert_note` 新正文的搜索 projection，再 `delete_file` 旧文件的 projection；正文、旧文件清理或版本写入失败时再经独立事务补写 dirty 标记，保存回滚或进程终止后下一次搜索仍按存储正文补建 projection。笔记文件发现经 `note_helpers` 统一跳过单篇生成写出的 `note_with_images.md` sidecar。正文写入按扩展名带 `text/markdown; charset=utf-8` 或 `text/html; charset=utf-8` 的 S3 Content-Type；笔记正文读取保留原文换行（本地与对象存储一致）。`source` 取 `edit`、`enrichment`、`restore`、`rename`、`generate`、`import`、`replace`（生成时按来源产物记血缘，其他保存沿用当前 head 血缘，恢复沿用被恢复版本血缘）；`PUT /task/{task_id}/note` 的 `source` 接受 `edit`、`replace` 或 `generate`，缺省为 `edit`，可选 `before_replace_content` 与 `replace` 或 `generate` 同时提交（非法组合 422）。

整篇生成在创建任务时把正文版本记入 `result.note_base_version`，完成后经 `save_generated_note` 写回：版本未变时生成稿成为当前正文；期间用户改过正文时，用户正文保持当前版本，生成稿带验收结果进入版本历史，任务按成功完成并带 `kept_current: true`。回溯与撤销在投影前先登记尚未入历史的正文，投影后清理改名前的旧文件，笔记只留一份正文。

`note_body_already_saved(username, task_id, content, resume_from_version=..., file_name=..., current_version=None)` 在目标版本恰为 `resume_from_version + 1` 且目标正文等于 `content` 时返回真。`save_note` 带 `resume_from_version` 时，命中该判断则经 `_finish_resumed_save` 只补完 `note.final` 登记（head 的文件名与正文摘要已匹配时只标记已检查）、严格删除 `remove_file_names` 中的旧文件名、upsert 新正文的搜索条目并删除旧文件 projection，不再重写正文或递增版本，任一步失败补写 dirty 标记并抛出；未命中时版本等于 `resume_from_version` 才替换正文，其他版本（例如用户在等待期间保存了编辑）抛 `NoteVersionConflict`，用户编辑与存储中的笔记保持不变。`finish_note_save(username, task_id, content, source=..., file_name=..., resume_from_version=..., remove_file_names=(), language=None)` 在同样的任务锁与命名锁内对已写好的正文执行这份收尾；条件不成立（例如用户在新稿写好后又编辑过）时保持存储中的笔记与版本不变。`save_note` 的两条续存路径（当前版本恰为 `expected_version + 1` 且正文与本次相同，以及 `resume_from_version` 命中已写好的下一版）在 `_finish_resumed_save` 补完当前正文的 `note.final` 登记后，把尚未入库的替换前草稿记入历史：`source` 为 `replace` 或 `generate`、`before_replace_content` 非空、与当前正文不同且版本历史中尚无该文件与内容时，以 `producer="user:replace"` 登记一个 `superseded` 的 `note.final` 版本，head、当前正文与版本号保持不变；草稿登记失败向上抛错，保存不返回成功。

移除旧文件名的保存会先核对当前 `note.final` 的完整文件名和正文摘要。任一项不匹配或尚无版本时，先提交保留原名与原文的版本，登记失败即中止，原文件保持可恢复。重命名同时移除任务目录里同格式、且文件名与正文都已在版本历史中的其他笔记文件，因此旧文件删除失败后重试重命名会收敛到一个文件。

同一作者连续保存 `edit` 时，从当前编辑版本创建时刻起算，间隔小于 `NOTE_EDIT_COALESCE_SECONDS`（默认 300 秒）且窗口启用时，正文变化会原地更新该版本并保留 `created_at`，正文相同则沿用版本；这两种情况下 `note.apply_edit` 返回的 `checkpoint_group_id` 都为空（见[内核契约](../kernel/README.zh-CN.md#产物与检查点)）。其余保存调用 `record_note_final`，在同一事务中追加 `note.final` 版本和 OpRecord 检查点（`workspace` 为任务目录，`validation_report.file_name` 记录文件名）。登记失败抛 `NoteWriteError`，正文与版本回滚到保存前。重命名或换文件写入覆盖已有不同内容时，把被覆盖的目标内容记录为中间版本；`source=replace` 或 `generate` 带 `before_replace_content` 时，除当前 head 已有的服务器正文外，把非空、与服务器正文和最终结果都不同且历史中尚无的 `before_replace_content` 记录为 `replace` 版本（正常保存中为中间的 `replace` 版本，续存路径中为 `superseded` 版本且 head 与版本号保持不变），正常保存的两个顺序版本都在同一个保存版本号下完成。生成冲突时的生成稿与续存路径登记的草稿只进入版本历史，从未成为当前正文：撤销与按时刻查正文（`text_at`）只认实际生效的版本。正文或版本记录写入失败时抛错，保存中止且版本不递增；旧文件清理排在版本与版本记录提交之后，清理失败向上抛错（500），新正文与新版本号保持生效；durable dirty 标记已独立提交，下一次搜索按存储正文补建 projection。课后丰富在调用模型前经 `ensure_note_checkpoint_in_folder` 为当前正文登记 `note.final` 检查点（已有相同 head 时不重复），保存补全后的正文时再追加新版本。`note.final` 的输入血缘：`source="generate"` 且没有章节和提纲时记 `slides.page_analysis`、`recording.page_analysis`、`recording.transcript` 的当前 head；编辑、改名、替换、课后丰富等其他保存沿用当前 `note.final` head 的 `input_lineage`；恢复旧版本沿用被恢复版本的 `input_lineage`；没有 head 的旧笔记保持默认血缘。`save_note_in_folder` 给只持有 task folder 的生成器使用：位于 `users/<username>/tasks/<task_id>` 布局时映射到 owner 后走 `save_note`；独立目录（如临时目录）写正文并把保存前旧内容与当前内容依次记录为 `note.final` 版本，不带 `.note_version` 与搜索 projection。

版本历史由 `note.final` artifact 版本与 OpRecord 统一提供，`GET /api/html_notes/task/{task_id}/history` 以 `limit` / `offset` 分页返回非 head 版本与 `has_more` / `next_offset`。版本的 `source` 按写入者得出：`artifact.submit` 为 `agent`（界面显示“Agent 提交”），撤销和回溯为 `restore`（显示“恢复”）。`note_history.py` 的 `migrate_legacy_note_history(task_folder)` 在旧任务首次读取、保存、查看历史或恢复时运行一次：解析历史遗留的 `note_history/` 文件（`{timestamp}~{source}~{note_file}` 与 `{timestamp}-{note_file}` enrichment 命名），跳过内容 sha256 与文件名都已在 `note.final` 历史中的快照（文件名记录笔记用过的名称，旧 Chat 键的归属依赖它），其余按快照时间为 `created_at` 写入 superseded 的 `note.final` 版本与同时间 OpRecord（producer `user:{source}`，`validation_report` 记录 `file_name` 与 `migrated_from`），删除旧文件与空目录，并在 `workspace_migrations` 表写 `(workspace, "note_history_to_checkpoints")` 标记；标记存在时不再扫描或重复写入。旧快照列表或正文读取失败会中止迁移，保留快照供下次重试。迁移来的版本保留原快照 `created_at`，以快照时间为 7 天起点，超过 7 天的版本由统一保留策略清理。列表与单版本读取都走 artifact 版本接口，单版本读取校验版本 id 路径字符。

学习进度通过 `note_store.text_at(username, task_id, when)` 查找上次归章时可确认的正文。当前文件的修改时间不晚于 `when` 时，直接读取当前正文并保留原始换行。否则按创建时间倒序分页查找同格式的 `note.final` 版本（含 head），只检查 `created_at <= when` 的最新一版。`producer == "user:edit"` 的版本可被连续编辑原地改写，只有内容文件的修改时间确定不晚于 `when` 时才采用。其他来源的版本按创建时间确定正文。当前文件和版本内容文件的修改时间为整秒时，都加一秒再与 `when` 比较，以覆盖对象存储的整秒精度。版本缺失或正文无法确定时返回 `None`。文件元数据和正文使用严格读取，存储错误抛出 `StorageReadError`，由进度接口返回 503 供下次上报重试。

`_read_note_content` 每个进程首次读到旧任务时以 `producer="legacy"` 登记当前正文（同一 workspace 之后的读取不再查询 head；已检查集合是有界 LRU，容量 1024），登记失败只记录 warning，读取照常返回。写入过程中补登记的原有正文与迁移历史使用独立的检查点组，按组撤销首次保存即恢复原文。

| 入口 | 用途 |
| --- | --- |
| `GET /task/{task_id}/history` | 返回 `{versions: [{id, created_at, source, size, note_file}]}`，来自 `note.final` 的非 head 版本（`id` 为 artifact id，`source` 取版本 producer 的 `user:<source>` 后缀，legacy 记 `import`，按时间从新到旧），只包含与当前笔记同格式的版本；任务不存在或属于他人返回 404，存储错误返回 503 |
| `GET /task/{task_id}/history/{version_id}` | 返回单个版本（artifact id）的元数据与 `content`；非法 version id 返回 400，不存在、已被清理或属于他人返回 404，存储错误返回 503 |
| `POST /task/{task_id}/history/{version_id}/restore` | 可选请求体 `{"version": n}` 作为乐观锁；读取目标版本正文后以 `source="restore"` 保存为新的当前版本（原当前正文作为上一版本留在历史中），返回 `{success, version, content, saved_at}`；版本冲突返回 409 与 `X-Server-Version`，版本不存在返回 404，非法 version id 或版本文件格式与当前正文不一致返回 400，请求体字段类型错误返回 422，命名锁等待超时返回 503 与 `Retry-After: 1` |

恢复后的正文与搜索 projection 同步更新，笔记仍保留当前文件名。跨进程写入（API worker、Celery）由 `persistence/locking.py` 的 `named_lock` 串行化：SQLAlchemy 引擎方言为 PostgreSQL 时用事务级 advisory lock，Data API 后端用数据库事务锁，笔记写锁、投影锁与译文锁向 `named_lock` 显式传 10 秒超时（其余调用方不设置超时并等待持有者释放），嵌套锁只对自己的获取应用 `timeout` 并恢复外层设置；超时抛 `NamedLockTimeout`，保存、恢复、学习进度刷新、小测归章、重命名、分享状态更新、共享媒体重建、附加 PDF、共享导入、笔记副本、checkpoint rewind/undo 与论文写入路由返回 503 与 `Retry-After: 1` 供客户端重试，这些路由均为同步函数在 FastAPI 线程池执行；手动生成任务的后台保存不在请求响应期，锁超时把 task 标为 FAILED 并在 `result` 中带 `retryable: true` 与 `retry_after: 1`。SQLite 等其他方言退化为进程内可重入锁，同进程线程串行并且不跨进程，每个方言首次使用时记录一条 `named_lock_fallback` 警告。同一进程内的嵌套保存由可重入 `_get_task_lock` 支持；保存与 highlight 的进程内任务锁持续等待直到获得，10 秒超时作用于数据库命名锁；投影锁与译文锁的进程内锁和数据库锁都按 10 秒超时获取。`purge_note` 的 `note:` 数据库锁也以 10 秒超时等待，超时保留 `note_trash` 行由周期清理重试。没有数据库命名锁的独立目录（`save_note_in_folder` 的 临时目录）只保证单进程内写入顺序。

### 批量操作

`POST /api/html_notes/batch` 接收 `task_ids`（1–100 项，每项最长 256 字符，按首次出现顺序去重）、`action`（`move_folder`、`move_course`、`delete`、`restore`）及移动目标 `target_id`（最长 256 字符，空值表示顶层或未分类）。进入循环前校验一次移动目标：缺失、已移入废纸篓或属于他人时整批返回 404 `Folder not found` / `Course not found`。随后读取一次当前用户的任务目录清单、论文集合和任务归属，排除论文、未完成与他人的任务。批处理按 50 项分片，并设 20 秒时间预算：超出预算的未处理项返回 `ok: false, error: failed, retryable: true`；单个分片存储失败时记录带任务 ID 的异常并上报 `capture_error`，其余分片继续。移动、删除、恢复与搜索索引更新均按集合 SQL 一次处理一个分片，删除与恢复在同一事务中先执行写入（`INSERT ... ON CONFLICT DO NOTHING RETURNING` / `DELETE ... RETURNING`）再读取有效状态，并发的重复请求返回一致的 `changed` 幂等结果，只有首次删除的请求拿到可撤销的已变更 ID，恢复被拒时仍报告仍在废纸篓的 ID；恢复后重建搜索投影。

每个分片在一个事务中提交，`results` 逐项返回 `task_id` 和 `ok`，缺失、无权访问或类型不符统一返回 `error: "not_found"`，执行异常返回 `error: "failed"`。重复操作收敛到相同归属或回收状态。删除返回 `changed`，只有本次新增的回收站条目供整批撤销。恢复遵循回收站的保留期限。欢迎笔记的 `welcome` 目录名由每个用户各自拥有，删除与恢复按调用者自己的任务目录和 `(clerk_user_id, task_id)` 回收站行处理，不读写他人的 `task_jobs` 行；移动仍要求该用户的 task 行归属。

### 置顶与副本

`PATCH /task/{task_id}/pin`（`{"pinned": bool}`，非布尔 422）写 `task_jobs.note_pinned`；没有 task 行的旧笔记先建最小行。`POST /task/{task_id}/duplicate` 返回 201 与新笔记的 `NoteItem`：

- 源笔记必须存在于调用者自己的任务目录且没有被他人的 task 行占用 id，否则 404（不存在与他人的笔记都是 404）；`..`、`/`、`\` 的 task id 返回 400。
- 副本是新 task（`copy-<12 位十六进制>`），与源笔记同文件夹、同课程（无 task 行的旧笔记落在顶层、未分类），经 `share_helpers.save_imported_note` 写入并进入搜索索引，版本从 1 起。
- 副本文件名在 250 个 UTF-8 字节内为 ` (copy)` 和扩展名预留空间。响应、任务记录和刷新后的列表都以实际文件名主干为标题。已命名 Markdown 的副本和笔记改名都只替换首个顶层 ATX 一级标题所在行（含空标题），围栏代码保持原样，缺少一级标题时在开头补上。HTML 副本保留原文。
- 默认名 `note.md` 的副本始终保留原文。文件名取首个有效一级标题的前 50 个可见字符，清洗后为空或缺少标题时用 `note`。字符和字节截断都将组合记号、肤色修饰符、ZWJ 连接序列和成对的地区指示符与所属字符一起保留或舍去。
- 任务目录里的其他文件（材料、`slides_img/`、`pdf_manifest.json`、`note_parts/` 等）经 `UniversalFileHandler.list_tree` / `read_bytes` / `write_bytes(require_s3_sync=True)` 逐个复制；不复制 `.note_version`、`.source_change.json`、`.source_materials.json`、`note_history/`、`.staging/`、`.regenerate/`、`.note_steps/`、`.artifacts/`、`slides_img/previous_decks/`、`note_with_images.md` sidecar 与任务目录根下的笔记文件；副本首次访问时按任务目录独立迁移来源材料状态。
- 复制中途或写 task 行失败时，已写入的文件与搜索索引条目被清掉，返回 500，列表里不出现副本；等待命名锁超时时清理部分副本并返回 503 与 `Retry-After: 1`。

依赖 SQL 迁移 `0021_note_operations.sql`（Data API）或 Alembic revision `a2b3c4d5e6f7_add_note_operations.py`。

### 课程

`placement.py` 在新建时按当前账户核对归属。可用的文件夹决定课程，文件夹缺失、在废纸篓或属于其他账户时使用所选课程的顶层，课程也不可用时回到未分类。归属按任务目录首次写入，多个来源共用一个位置，重试或重新生成沿用用户当前的位置。笔记列表以存储中的正文文件为准。

课程是用户的顶层容器：`task_jobs.course_id` 与 `note_folders.course_id` 引用 `courses`（NULL = 未分类）。笔记在文件夹内时其 `course_id` 等于文件夹的课程：`PATCH /task/{task_id}/folder` 把文件夹的课程复制到笔记，`PATCH /folders/{id}/course` 带着文件夹内的笔记换课程，`PATCH /task/{task_id}/course` 把笔记放进课程（或 `null` 回未分类）并移出文件夹。

| 入口 | 用途 |
| --- | --- |
| `GET/POST /courses/` | 列表（含 `prerequisite_ids`）与创建（名称去空白后 1–256 字符，否则 422） |
| `PATCH/DELETE /courses/{course_id}` | 改名/`sort_order`；删除：课程移到废纸篓，其笔记与文件夹显示为未分类，先修边随课程保留，笔记不删除 |
| `PUT /courses/order` | `course_ids` 的位置写入 `sort_order`，不读写先修边；含他人或不存在的 id 返回 404 且不改任何顺序 |
| `PUT /courses/{course_id}/prerequisites` | 整组替换先修课程：自环 422、未知或他人课程 404、成环 409；同一事务内锁定用户的课程后校验再写入 |

课程 id 是 UUID，非 UUID 一律 404；跨用户访问同样 404。`POST /folders/` 接受 `course_id`，`FolderResponse` 与 `NoteItem` 返回 `course_id`。依赖 SQL 迁移 `0013_courses.sql`（Data API）或 Alembic revision `c9d0e1f2a3b4_add_courses.py`。

### 来源材料与更换状态

`/api/notes` 的来源材料清单按课程分组、课程内按笔记列出 `materials`。来源材料持久化在笔记目录的 `.source_materials.json`（`version: 1`，`materials` 每项含 `role`、`relative_path`、`original_name` 与 `keys`；有替换记录时另含 `pdf_hash_aliases`，把旧 PDF 哈希映射到替换后的哈希，供来源步骤与 `pdf_manifest.json` 的别名重写使用；章节生成与 repair 的引用哈希规则见 [chaptered/README.md](../note_generation/chaptered/README.zh-CN.md#替换-pdf-后的引用哈希)），清单、替换与分步重新生成都读取这份状态。没有状态文件的笔记在任务锁与命名锁内一次性迁移并写入状态文件作为标记：有解析任务 inputs 的笔记读取规范字段（幻灯片 `keys`、录音 `file_key`、字幕 `subtitle_key`），忽略 stepwise 来源任务；没有 inputs 的笔记按任务根目录扩展名分类 slides/media/subtitle，忽略笔记、辅助文件、`pdf_manifest.json` 中与原文件名不同的哈希副本、`transcription.*` 与 ffmpeg 派生的同名 `.mp3`。清单读取失败时返回 503，保留待迁移状态。清单损坏时，目录中同时存在 PDF 原件及其文件名哈希副本才排除该副本，用户仍可选择原件重新解析。旧任务 inputs 指向这类副本时，迁移将它归入原件，保留旧键供替换时更新。替换时同一材料的多个键合并为一个新键，位置取首次出现处。存储的既有 `task_jobs.result.inputs` 由 `0039_source_material_inputs.sql`（Data API）与 Alembic revision `e1c2d3e4f5a6`（SQLAlchemy）一次性规范为 `keys` / `file_key`；新上传的组合来源直接写入规范字段。每个材料有稳定的 `id`（`sha256("{role}:{relative_path}")[:24]`）、`name`、`role`（`slides` / `media` / `subtitle`）与对外的 `kind`（字幕归入 `media`，其余与 role 相同）。

- `GET /api/notes/materials`：只列当前用户有已完成笔记且有来源材料的课程/笔记，未归课程的在最后且 `id`/`name` 为 `null`；`list_user_notes` 负责排除已上传论文与废纸篓，`NoteRoute`（`LiveNoteRoute`）对废纸篓里的笔记返回 404。
- `POST /api/notes/{task_folder}/materials/{material_id}/replace`：只替换存储的文件并更新匹配的任务 inputs 键，笔记正文保持不变。接受经 `/api/file_parser/upload/presign/material-replacement` 上传到笔记专用暂存前缀 `users/<username>/tasks/<task_folder>/.staging/materials/<material_id>/<32 位 hex token>/<文件名>` 的 `uploaded_s3_key` + `uploaded_filename`；该前缀由服务端按当前用户、任务目录和材料 id 生成，暂存键必须位于该前缀，已存在的材料键或任务 inputs 引用的键返回 400。请求先校验上传键位置与目标文件名，再读取任务目录、检查对象是否存在与大小，全部校验通过后才检查重名并写入，被拒绝的请求不写入目标文件或来源变更状态，也不登记旧目录产物；替换与删除经 `require_note` 校验归属与已完成笔记存在，路径不合法返回 400。PDF 换成 PDF 时先查清单确定原哈希。读取失败返回 503，保留文件、任务 inputs 与状态。清单损坏时从原文件名计算哈希。全部校验通过后、改动文件前经 `ensure_task_artifacts` 登记旧任务目录的产物（旧笔记成为 `note.final` 等 v1，来源文件成为对应 `source.*` v1；`pdf_manifest.json` 登记的派生哈希副本不登记为 `source.*`）。替换成功后把目标文件登记为对应 `source.*` 产物（`slides` → `source.slides`、`media` → `source.recording`、`subtitle` → `source.subtitle`，按目标文件名作 key，经 `best_effort_record` 登记，失败只记 warning；同名替换成为同 key 的下一版本，改名替换登记新 key 并把旧 key 的 head 经 `supersede_artifact_head` 标为 `superseded` 且移除 head 行；历史版本引用读取按记录的 size 与 sha256 校验，内容变化抛 `ArtifactContentChanged`）。校验文件名、角色扩展名（slides 只接受 `.pdf`，media 为音视频扩展，subtitle 为 `.srt/.vtt/.txt`）、空文件与大小上限；目标重名返回 409。替换同步更新 `.source_materials.json`（目标相对路径、原文件名、规范键以及 slides PDF 替换时记录的旧哈希 → 新哈希映射；同 role 中占着目标名、文件已在废纸篓的条目一并移除）及引用旧键的任务 inputs，笔记正文保持不变。同名替换先写 source-change 状态、再更新任务 inputs、保存状态文件与文件，任一步失败恢复已修改的任务 inputs、状态文件与 source-change 快照；改名替换先保存新文件、更新任务 inputs 与状态文件，再写 source-change 状态，失败时恢复任务 inputs 与状态文件并删除新文件。任务 inputs 只修改引用旧键的字段，多行更新中任一行失败会把已更新的行恢复为原 inputs；本地模式下预签名下载先写临时文件再原子替换目标文件。成功后删除旧文件与本次替换的暂存对象；仍留在活跃笔记暂存前缀下的对象保留到该笔记永久清理为止。
- 向已有完成笔记补充录音经 `POST /api/file_parser/recording`：预签名上传先经 `/api/file_parser/upload/presign/material-addition` 签发 `users/<username>/tasks/<task_folder>/.staging/materials/added/<32 位 hex token>/<文件名>` 暂存键，内联上传或该暂存键随后交给 `source_materials.add_recording`。该函数在文件夹锁内取任务根目录文件名与 `.source_materials.json` 条目相对路径（含废纸篓条目）之外的下一个可用名（如 `lecture.mp3` 存为 `lecture (2).mp3`），字幕同样取不冲突名，把录音和字幕复制到正式键并在清单中追加 `media` 与 `subtitle` 条目；旧录音、清单已有条目和任务 inputs 保持不变。新文件写入失败返回 503 且不保留新文件，清单写入失败删除本次新文件并返回 503，成功后尽力删除暂存对象。
- `DELETE /api/notes/{task_folder}/materials/{material_id}` 先把原件复制到 `.trash/materials/<trash_id>/`，提交 `artifact_trash` 的 `material` 标记，再在材料锁内复核标记并比对原件与副本，记录来源变更后移除原件。成功返回 `trash_id` 供 Undo 或废纸篓恢复。记录变更失败或移除中断后路径上仍是同一份原件时，先撤销标记，提交后清理副本并返回 503；移除中断后路径上露出内容不同的另一份文件时按删除成功处理，标记和副本保留，该文件留在笔记中；无法核对时返回 503 并保留标记和副本。
- `meta.json` 的 `phase` 记录进度，`deleting` 表示正在删除，`trashed` 表示已移入废纸篓，`restoring` 表示正在恢复；进入 `restoring` 时在同一文件写入本次恢复的目标名 `restored_as`（没有该字段的旧记录按原文件名）。中断后重试同一操作即可继续。恢复时先核对归属、路径和目标文件：`phase` 为 `restoring` 且 `restored_as` 处的文件与废纸篓副本哈希相同时，按该名字完成已写好的恢复，无论本次请求是否给出新名字；其他情况目标为本次请求的新名字，没给时用原文件名，目标已有另一份文件返回 409（未完成的删除在原名处留下同一份文件时按恢复原文件处理）。恢复时，改名恢复在复制前固定目标名的来源版本；复制后确保 `.source_materials.json` 里有目标文件的条目：按原名恢复且清单（没有清单时为迁移得到的条目）已有同 role 同名条目时清单保持不变，其他情况写入以目标名为相对路径、原文件名和规范键的条目（放在原名条目之后，同 role 同名的旧条目先移除，写入失败返回 503 并可重试）。改名恢复或本次写入了条目时，把目标文件登记为对应 `source.*` 产物；占用原名的文件、它的条目与任务 inputs 保持不变。目标位置查询失败返回 503，保留目标文件和废纸篓副本。材料写回目标位置、删除标记的事务提交后，才清理废纸篓副本。
- `GET /api/notes/{task_folder}/source-change`、`POST /api/notes/{task_folder}/source-change/dismiss`：校验文件夹名后按当前用户直接读取或清除该用户笔记目录下的 `.source_change.json`，不扫描任务清单；对象存储模式下严格读取和删除权威存储中的 sidecar。替换、删除或恢复材料会把对应 `kind` 合并进 `kinds` 并写入 UTC `changed_at`；替换与删除写入失败返回 503，恢复已写回材料后写入失败只记录错误并返回成功；清除幂等并返回空状态。

分步重新生成的任务创建成功后，`document_parsing/note_routes.py` 的 `_on_regeneration_started` 读取当前 `changed_at`，调用 `source_materials.clear_source_change(user, task_folder, expected_changed_at=changed_at)` 清除状态；读取失败时在文件夹锁内直接清除。清除失败时记录警告，流发送 `done` 前按同一个观察值重试一次。任务失败后，用户从重新生成页的“继续重新生成”接着做。该函数验证文件夹名、在笔记文件夹锁内比较当前 `changed_at` 与预期值并在对象存储模式严格删除文件；运行期间来源又有更换时时间戳不匹配，状态保留。笔记顶部来源材料条幅的“重新生成”经 `WorkspaceExitContext` 先保存当前编辑再进入该分步页，返回笔记时重新读取状态，已清除时条幅隐藏。既有任务 inputs 的规范化迁移是 [0039_source_material_inputs.sql](../persistence/sql/0039_source_material_inputs.sql)（Data API）与 Alembic revision `e1c2d3e4f5a6`（SQLAlchemy）。

### 废纸篓

用户删除的笔记、论文、笔记文件夹、论文文件夹、课程、Endpoint、Chat 会话、知识点以及速查表、讲解、论文翻译等 AI 产物和笔记的来源材料先进入废纸篓，保留期内可以恢复。存储配额只算历史版本和废纸篓独占的字节：当前内容引用的文件不计入，共用文件只算一次。条目满 `RETENTION_DAYS`（7）天后永久删除。超额时与历史版本一起从最旧开始清理，每清理一个废纸篓条目后重新测量，达标即停。测量失败时暂停本轮配额清理，已到期的条目照常清理。`trash.py` 是废纸篓规则的唯一执行处，`trash_store.py` 是唯一的 SQL；kind 来自内核注册表（[`kernel`](../kernel/README.zh-CN.md) 的 `trash_registry`），内置 kind 由 `trash_kinds.py` 在启动时注册，未知 kind 在路由返回 422。SQLAlchemy 与 Data API 两个后端共用这份 SQL（`CURRENT_TIMESTAMP` 由数据库计算，年龄与到期不经过 Data API 的 datetime 参数；`TrashStore.trash()` 只对 `artifact_trash` 标记类型传 `name` 参数，其余类型只传 SQL 使用的 `id` 与 `clerk_user_id`）。

| 类型 | 废纸篓状态存放处 |
| --- | --- |
| 文件夹、论文文件夹、课程 | 所属行的 `deleted_at` 列（`note_folders`、`courses`）。`folder` 只管 `note_folders.kind='note'` 的笔记文件夹，`paper_folder` 只管 `note_folders.kind='paper'` 的论文文件夹，两类按 `kind` 列区分、互不操作对方的行。论文的归属保留在论文自己的 `paper_reader_metadata.json`，文件夹进废纸篓时不变；读取论文列表时失效的 `folder_id` 显示为 `null`，恢复文件夹后论文自动归位 |
| Endpoint | `llm_provider_configs.deleted_at`，条目 ID 为 `provider_id`（Endpoint ID），名称取 `display_name`。保留配置与 Key，从废纸篓恢复时保留启停状态和当前默认选择。彻底删除时连同 Key 清除整行 |
| Chat 会话 | `chat_conversations.deleted_at`；消息行保留，恢复后回到会话 |
| 插件文档（规则见[内核 README](../kernel/README.zh-CN.md) 的“插件文档”） | 单独删除的文档以 `plugin_document` 入篓，状态记在 `plugin_documents.deleted_at`，恢复时若所有链接对象都已隐藏，返回 409，提示先恢复其中一个。其余文档在链接的笔记、知识点和课程全部隐藏时随之隐藏，恢复任一对象后重新可见。彻底删除对象时解除对应链接，最后一条链接解除时一并清除文档。 |
| 知识点 | `knowledge_points.deleted_at`；作答与知识点关系保留，恢复后回到知识点 |
| 知识点关系 | `knowledge_relation_trash` 保存整条已接受关系（来源、置信度、支持句）；删除与恢复经 [learning](../learning/README.zh-CN.md) 的 `RelationService`，恢复时重新检查归属、成环与上限 |
| 知识点合并 | `knowledge_changes` 中 `kind = 'merge'` 的记录，`deleted_at` 是写入时间，名称是来源与目标术语；编辑记录 `kind = 'edit'` 不进废纸篓。恢复即撤销合并，冲突返回 409 `{message, reason}`；永久删除记录行后，来源知识点不在任何知识点行（含废纸篓）时清除其学习树，来源讲解 key 没有知识点行使用时清除讲解文件 |
| 学习分支 | `study_branch_trash` 标记某位用户的笔记树或知识点树中的一个分支，完整子树和追问保留在[学习树](../vibe_study/README.zh-CN.md)文件中。 |
| 笔记 | `note_trash(clerk_user_id, task_id, deleted_at)`：笔记是存储里以 task id 命名的目录，不一定有自己的 task 行（欢迎笔记的 id 由所有用户共用），状态因此按（用户, task id）记录；`deleted_at` 为 8 天前或更早的已认领行是彻底删除的唯一标记，带这一行的笔记从所有列表隐藏，已认领后不能读取、重试、上传材料、生成或恢复 |
| 论文 | `artifact_trash(clerk_user_id, kind='paper', item_id, name, deleted_at)`：`item_id` 是上传论文 task id，`name` 是删除时的 `display_name`；论文文件、译文、Lens 工作区与同 id 笔记都留在原处，论文在库清单、论文路由、统一搜索、导出及 `paper/<id>` 会话的列表与搜索中隐藏；恢复删除保留期内的标记，到期或永久删除经 `paper_reader.trash_service.purge_paper` 清除论文自己的文件、产物、译文与 Lens 工作区、`paper_parse` 任务行、Chat 会话与未引用附件及各层 `translation` 标记后再删 `paper` 标记，同 id 笔记的文件、版本与任务行保留。`trash.item_files` 调用 `paper_reader.trash_service.paper_trash_files` 列出论文目录、译文缓存、Lens 工作区、翻译与标注产物，再补入在用会话未引用的论文会话附件 |
| 速查表、讲解、论文翻译 | `artifact_trash(clerk_user_id, kind, item_id, name, deleted_at)`：文件留在用户命名空间中，`kind` 为 `cheatsheet`、`explanation`、`translation`，`item_id` 分别是速查表 id、讲解删除编号 `<task_id>.<12 位小写 hex>`、论文译文层的 `trash_id`（第 0 层为 `<task_id>`，第 n 层为 `<task_id>:<n>`，n > 0）；`name` 是废纸篓里显示的名称。每次删除讲解都把这整份讲解（含 `previous`）写入 `vibe_study/deleted_explanations/<删除编号>.json` 并删除当前讲解文件，重新生成只写当前文件，旧讲解保留在废纸篓直到标记到期或彻底删除。论文翻译取论文标题，取不到时依次用文件名、任务 id。第 0 层沿用标题，后续层追加 ` #<n+1>`，截断标题时保留编号 |
| 来源材料 | `artifact_trash` 中 `kind='material'` 的标记，`item_id` 是 32 位 hex 的 trash id；用户的 `.trash/materials/<item_id>/` 存放材料副本和 `meta.json`（原任务目录、相对路径、`phase` 与恢复目标名 `restored_as`）。恢复提交后清理副本，笔记永久删除时一并清理该笔记的废纸篓材料 |

已进废纸篓的项目从所有列表、搜索、知识地图、进度、课程/文件夹视图中消失：笔记清单（`list_user_notes`）、文件夹与课程存储在读取时过滤，搜索查询排除 `note_trash`，分享链接（读取与导入）对废纸篓里的笔记返回 404；论文清单排除 `paper` 标记的论文，论文路由经 `require_paper` 按不在库返回 404，统一搜索的论文与会话组、会话列表与搜索跳过它们；知识地图、学习进度、Vibe Study 的 `/notes/{task_id}` 路由同样经 `NoteRoute`，速查表、知识地图和学习进度共用的 `kernel.note_source.UserNoteSource.note` 对废纸篓里的笔记与已上传论文返回空，Chat 来源范围拒绝废纸篓里的笔记。`LiveNoteRoute` 对路径含 `{task_id}` / `{task_folder}` 的路由在笔记处于废纸篓时返回 404；笔记侧 router（`crud_routes`、`folder_routes`、`course_routes`、`share_routes`、`export_routes`、`highlight_routes`、`history_routes`、`source_routes`、`video_routes`、`operation_routes`、`document_parsing/note_routes`、`knowledge_map/routes`、`learning/progress_routes`、`learning/quiz_routes`、`vibe_study/routes`）使用它的子类 `NoteRoute`，额外用 `paper_document_ids` 的缓存集合拒绝已上传论文；`document_parsing/note_routes` 把 `task_folder` 放在表单里的生成入口同样拒绝论文；`export_routes` 的只读静态资源路由使用 `LiveNoteRoute` 跳过论文扫描；只有笔记路由挂 `LiveNoteRoute` / `NoteRoute`，论文路由（`document_routes`、`lens_routes`、`translation_routes`、`export_routes`）自行经 `require_paper` 调 `storage_service.is_paper_reader_document` 只接受在库论文，笔记、废纸篓里的论文、他人与不存在的论文返回 404。`document_parsing/task_routes` 的 `{task_id}` 是 job UUID，按该 job 的 `short_id` 判定：单个任务路由经 `trash.ensure_live_task` 返回 404，`/tasks` 与 `/tasks/active` 经 `trash.visible_tasks` 过滤。再次导入同一份分享时，用户已移入废纸篓的导入副本被恢复。

| 入口 | 用途 |
| --- | --- |
| `GET /trash/` | 保留期内的项目（`kind`、`id`、`name`、`deleted_at`、`expires_at`、`days_left`），新近删除的在前；笔记条目与名称跳过已上传论文 id，同时在后台清理该用户新到期的未认领项目（已认领的笔记留给定时清理） |
| `POST /trash/{kind}/{id}/restore` | 恢复；不在废纸篓、已过保留期或不属于该用户返回 404，放不回去的知识点关系返回 409 并说明原因。来源材料可带可选请求体 `{"name": "新名字"}`（最长 255）换名恢复：名字先经文件名校验并保持原扩展名（不合法或扩展名不同返回 400），其他 kind 带 `name` 返回 422 `Only source materials can be restored under a new name`，目标名已被占用时返回 409 |
| `DELETE /trash/{kind}/{id}` | 永久删除一个项目（按类型清除笔记、学习子树或容器行）：笔记只认领它的 `note_trash` 行（`deleted_at` 设为 8 天前或更早，恢复随即返回 404），接口随即返回成功，文件、产物与任务行由 `BackgroundTasks` 经 `trash.sweep_notes` 清扫，失败留给定时清理重试；其他类型立即清理，`FileArtifactError` 返回 503，其他未处理的清理错误返回 500，失败项保留待重试 |
| `DELETE /trash/` | 清空：认领并永久删除用户废纸篓里的全部项目（含已到期未清理的），未认领的笔记先认领后由 `BackgroundTasks` 经 `trash.sweep_notes` 清扫，已认领的笔记留给定时清理，其他类型立即清除，错误状态码与单项永久删除一致；返回的 `purged` 按项目计数，与知识点一起清掉的每条废纸篓关系各计一项 |

`kind` 取 `note`、`plugin_document`、`folder`、`paper_folder`、`course`、`endpoint`、`study_branch`、`conversation`、`knowledge_point`、`knowledge_merge`、`knowledge_relation`、`cheatsheet`、`explanation`、`translation`、`material`、`paper`。学习分支用删除时返回的 `trash_id` 恢复。父分支或笔记仍在废纸篓时返回 409，恢复父级后可以重试。`trash_routes.py` 的路由用同步函数，FastAPI 在线程池执行其中的数据库与存储清理。

**Endpoint。** 自部署版在 [Endpoint 配置接口](../llm/README.zh-CN.md#配置接口)中软删除并交接默认选择。撤销和手动恢复都用 `POST /api/html_notes/trash/endpoint/{id}/restore`，彻底删除用 `DELETE /api/html_notes/trash/endpoint/{id}`。在设置页直接撤销删除默认 Endpoint 时，界面还会把它重新设为默认。Profile 和用途默认保存原 ID，Endpoint 恢复并启用后继续生效。

**成员关系。** 文件夹或课程进废纸篓时，笔记与文件夹上的 `folder_id` / `course_id` 保持不变；废纸篓里的文件夹或课程在读取时视为不存在，所以文件夹的笔记显示在顶层（未归文件夹，仍属于文件夹所在的课程），课程的笔记显示在“未分类”，删除不会让任何笔记消失。恢复文件夹或课程后，仍指向它的笔记回到其中；用户在期间把笔记移到别处的，保持用户的选择。永久删除文件夹或课程时数据库外键（`ON DELETE SET NULL`）清空这些指向。论文文件夹同理：文件夹进废纸篓时论文 `paper_reader_metadata.json` 中的 `folder_id` 不变，读取论文列表时失效的 `folder_id` 显示为 `null`，恢复文件夹后论文回到其中。课程的先修边留在表里，恢复后继续有效；写入新的先修关系时的成环校验覆盖含废纸篓课程在内的全部边，恢复不会造成环。

**未完成材料。** 只有任务目录根下有已完成笔记文件的笔记进废纸篓，删除时取消其活跃 task，恢复时回到删除时的状态（重新生成中被取消的 task 保持 `cancelled`，已完成的 task 保持 `completed`）。没有已完成正文的材料（还在生成、失败、等待大纲审阅）没有可恢复的内容，不进废纸篓：删除时在一个事务里写入已认领的 `note_trash` 行（`deleted_at` 推过保留期）并取消其活跃 task，接口随即返回成功，`BackgroundTasks` 经 `trash.sweep_notes` 清理文件、产物、任务行与索引。

**永久删除。** `trash.purge_expired` 是唯一的到期清理函数，按项目类型清除过期的学习子树，调用 `note_cleanup.purge_note`（持进程内 per-task 锁；在 `note:{username}:{task_id}` 数据库命名锁（10 秒超时）内清除分享、在 `locked_translation` 下删除译文文件与各层翻译标记、经 `source_materials.purge_task_materials` 在材料锁内逐项清除该笔记的材料副本与标记、删除任务文件和目录并停用已删除笔记的旧键；随后由 `purge_note_study` 在讲解、复述和笔记树的锁下删除对应文件与标记，清理阅读进度与小测、按该用户与纯 `task_id` 精确收集会话附件并删除工作台会话、删除不再被引用的附件、搜索墓碑、任务行与产物 workspace 索引）、删除文件夹/课程行，清理 AI 产物后删 `artifact_trash` 行（速查表 Markdown 与 JSON、讲解快照、复述文件、论文翻译的指定层；讲解由 `deleted_explanations.purge` 在讲解命名锁内先认领标记、删快照、再删标记，笔记清理经 `purge_note_study` 同时删除当前讲解文件和该笔记全部讲解快照文件与标记），或先删除知识点行再删它的学习树与详细解释文件（两份文件计入废纸篓用量，解释文件内的旧版只算一次，解释文件删除失败记录告警；作答与先修边随外键级联删除；并发恢复导致行删除未命中时保留两份文件）、删除会话行（消息级联删除）；笔记的 `note_trash` 行仅在认领满 24 小时（`SETTLE_HOURS`）且一轮清扫没有删除任何文件、任务行或产物 workspace 时才移除。永久删除一个笔记时先认领它（把 `deleted_at` 设为 8 天前或更早，之后恢复请求返回 404），再清理文件，因此恢复与永久删除不会交错；接口随即返回成功，清扫在后台执行，失败、锁超时或进程被杀后由周期清理重试，失败只记录日志。仍在运行的任务晚写的文件、产物、索引和任务行由下一轮清扫清掉。

论文翻译的永久删除、到期与配额清理都由 `purge_trashed_translations` 在译文锁内复查 `artifact_trash` 标记，只清除认领的层，保留当前译文和其他废纸篓条目。清理按移除该层前后的文件字节差计量，下限为 0。没有可见块和其他层时删除译文文件，计入整个文件大小。

`purge_expired` 接受可选的 `deadline`（`time.monotonic()` 值）：到达后做完当前项目就停止，其余留给下一次运行；传入 `clerk_user_id` 时只清理该用户新到期的未认领项，不传时清理所有用户的到期项（含已认领笔记，按删除时间从旧到新）。触发方式：

- Celery beat（`core/celery_app.py` 的 `beat_schedule`，每小时一次的 `purge_expired_trash` 任务，`trash_tasks.py`，同时调用内核保留策略清理各账户的历史版本、OpRecord 与配额），只运行在带 `-B` 的 worker 上：本地 Compose 的 `worker-default`；
- 用户自己的 `GET /trash/` 与恢复请求提交一次该用户的 `purge_expired` 后台任务，只清理新到期的未认领项；已认领的笔记由定时清理重扫。

**对话与知识点。** 两者的删除接口把行移入废纸篓：`DELETE /api/conversations/{id}` 与 `DELETE /api/knowledge/points/{id}` 响应 `restorable: true`，缺失或已在废纸篓时返回 404；`POST /api/knowledge/points/bulk-delete` 与 `POST /api/knowledge/points/bulk-restore` 接受 1–2000 个 id，返回实际处理的 `deleted` / `restored` 与按输入顺序的 `missing`，部分失效时其余照常完成。废纸篓里的会话按不存在处理：会话列表里没有它，单个读取、改名与追加消息返回 404，消息读取为空；废纸篓里的知识点从清单、检索、匹配、单读、改名、作答与掌握度写入中消失，知识点关系只要有一端在废纸篓就不出现。成环校验与合并读取全部关系，所以恢复回到原来的关系，合并保留指向废纸篓知识点的关系。Vibe Study 的讲解树在永久删除时才清除，恢复后讲解仍在。合并记录同样出现在废纸篓里，名称是“来源术语 → 目标术语”，恢复操作在知识点讲解锁下撤销这次合并，[learning](../learning/README.zh-CN.md) 的冲突检查失败时返回 409 和 `{message, reason}`；永久删除记录行时，来源不在任何知识点行中则清除学习树，讲解 key 没有任何知识点行使用时清除讲解文件。会话的 50 条上限只计不在废纸篓的会话，论文在废纸篓期间其 `paper/<id>` 会话同样不计数也不被淘汰；恢复导致暂时超出上限时，下一次新建会话把超出上限、最近更新最旧的会话移入废纸篓，单独恢复的会话因更新时间刷新而保留，随论文恢复的会话保持原更新时间。

**新增一种可删对象。** 数据库行型对象给它所在的表加 `deleted_at` 列（SQLAlchemy 模型 + Alembic + `persistence/sql/` 迁移），向内核注册表调用 `register_trash_kind(TrashKindSpec(...))`（表名、id 列、名称列、`keeps_updated_at`，多类共用一张表时用 `kind_value` 指定区分的列值），并在 `trash.py` 注册对应的 `register_trash_purge` 彻底删除处理；在该对象的读取处过滤 `deleted_at IS NULL`。`/trash` 的列表、恢复、永久删除与清理任务随之覆盖。文件型产物（速查表、讲解、论文翻译、论文、来源材料）在 `artifact_trash` 按 `(clerk_user_id, kind, item_id)` 写删除标记，注册时用 `marker=True`、`kind_value` 与 `artifact=True` 共享该表：速查表等保留原文件并写入标记，读取处按标记过滤，恢复时删除仍在保留期内的标记，永久删除经 `trash._delete_artifact_files` 严格删除对应文件后再删标记。讲解的删除标记指向 `vibe_study/deleted_explanations/<删除编号>.json` 的独立快照，当前讲解文件在删除时移除；恢复与彻底删除经 `vibe_study.deleted_explanations` 在讲解命名锁内处理。来源材料经注册的 `_purge_material` 调用 `source_materials.purge_material` 严格删除废纸篓目录，论文经注册的 `_purge_paper` 调用 `paper_reader.trash_service.purge_paper` 清理论文自己的文件与行，论文翻译经 `_purge_translation` 清理指定层；文件删除失败会抛错让标记留下待下次重试。删除账号时同步清除 `artifact_trash` 行。

依赖 SQL 迁移 `0020_trash.sql`、`0023_chat_conversation_trash.sql`、`0024_knowledge_point_trash.sql` 与 `0025_artifact_trash.sql`（Data API），或 Alembic revision `a0b1c2d3e4f5_add_trash.py`、`c2d3e4f5a6b7_add_conversation_trash.py`、`d3e4f5a6b7c8_add_knowledge_point_trash.py` 与 `e4f5a6b7c8d9_add_artifact_trash.py`。

### 搜索

`GET /api/search`（`unified_search_routes.py`）是工作台统一搜索入口：`q`（≤256，strip 后为空时各组跳过查询）、`types`（逗号分隔，缺省全部六类）、`course_id` / `folder_id`（空串表示未分类）、`note_id`、`modified_after`（含）、`modified_before`（不含）、`limit`（默认 5，上限 `MAX_GROUP_LIMIT`）与 `cursors`（每组的 JSON 偏移，如 `{"note":5}`）。响应含 `query`、`limit`、`applied_filters` 与 `groups`。

- 每组携带 `status`：`ok`、`failed`（组内存储等故障，`items` 为空、其他组照常回答；404 作用域如检索中途入废纸篓的笔记按 `ok` 空组返回）与 `skipped`（该组不支持当前筛选，带 `unsupported_filters` 列表）。组之间相互隔离，一组失败不影响其余组。
- 日期过滤 `parse_date_range` 返回 float epoch 秒，支持亚秒 ISO 8601；`modified_after` 为含边界、`modified_before` 为不含边界。
- 笔记组索引补建中返回 `index_status: "building"` 且不发 `next_cursor`（游标基于旧排序时不可靠）；客户端等 ready 后再从首页分页。已有笔记分批补建由 `search_backfill.py` 驱动，见下文笔记搜索补建。
- 会话命中的 `note_id` 是目标任务或论文的 ID，`note_kind` 为 `note` 或 `paper`。独立会话的两个字段均为 null。搜索时按当前用户的索引、任务 ID、`short_id` 和废纸篓键识别已归属的会话，兼容唯一匹配的完整文件键作为筛选条件，在分页前按解析后的文档筛选。仅有存储文件的笔记在首次搜索会话时按可见笔记清单补登记缺失的索引行，保留已有投影与删除标记。文件改名后可按所属任务找到会话。`/api/conversations/?note_id=` 列表按存储值精确匹配，工作台新会话存稳定的 `task_id`，论文会话存 `paper/<paper_task_id>`。
- 修改时间适用于六组。课程过滤适用于笔记、文件夹、会话、论文和课程。文件夹过滤适用于笔记、会话与论文，当前笔记过滤适用于笔记与会话。指向已删除课程或文件夹的笔记按未分类匹配，论文按未分类、未归档匹配。文件夹组合并笔记文件夹与论文文件夹，按更新时间降序统一分页，每条带 `folder_kind`（`note` 或 `paper`）：笔记文件夹带 `note_count`，论文文件夹带 `paper_count`。论文条目带 `course_name`、`folder_id` 与 `folder_name`；筛选论文文件夹时，论文会话跟随其论文的文件夹，和课程过滤的做法相同。会话结果通过 `note_id` 与 `note_kind` 导航。

`GET /api/html_notes/search`（`search_routes.py`）：`q`（≤256）、`scope=file|folder|all`（默认 `file`）、`task_id`、`file_name`、`offset`、`limit`（默认 20，上限 50）。`file` 与 `folder` 需要 `task_id`（缺失返回 422）。响应含 `results`、`has_more`、`index_status`、`indexed_remaining`。

- 首次搜索经 `indexed_tasks` 读取状态与失败记录，每次最多读取 20 篇历史 note，顺序为 anchor task、未尝试的 note、读取失败的 note（首次失败时间早者优先）；全部补建后 `mark_ready`。
- 存储确认不存在（404/NoSuchKey、NoSuchBucket、InvalidObjectState、无法 UTF-8 解码）的 note 由 `mark_unreadable` 写 tombstone，之后的正文写入会恢复索引。其他读取错误（含 403/AccessDenied）经 `record_backfill_failure` 在 `note_search_documents.backfill_failed_at` 记录首次失败时间，该 note 保持 pending，本次搜索照常返回 `index_status=building`；自首次失败起超过 `BACKFILL_RETRY_WINDOW_SECONDS`（15 分钟）仍失败时写 tombstone，索引得以完成。任何正文写入或 tombstone 清除失败记录。
- 搜索只覆盖笔记：一次查询经 `paper_document_ids(username)` 取出已上传论文 id 集合，SQL 在 `LIMIT` / `OFFSET` 分页前排除这些 task id：已上传论文 id 序列化为单个 JSON 参数（Data API 参数个数不随论文数量增长），PostgreSQL/Data API 用 `jsonb_array_elements_text(CAST(:paper_ids AS jsonb))`、SQLite 用 `json_each(:paper_ids)`；分页槽位只计笔记。查询 `scope=file|folder` 指向已上传论文时返回 404；`upsert_note`、`begin_update`、`delete_note`、`mark_unreadable` 与 `delete_file` 对缓存集合中的已上传论文直接返回，搜索 projection 与补建只包含笔记。归属由 `shared/document_ownership.py` 的 `paper_document_ids` 判定。
- `upsert_note` 写入 `note_search_documents`（HTML 先去除 script/style 文本，内容按 100000 字符分块写入）；分享导入、共享媒体重建与共享 PDF 关联经 `note_store` 写入并在同一保存路径内完成：独立事务 `begin_update` 写 durable dirty → 写正文 → 删除旧文件 → 递增版本 → `upsert_note` 投影，失败保留 dirty 标记供下一次搜索按正文补建；`delete_note` 写 tombstone；`delete_file` 为同 task 的替代文件保留空间；`begin_update` 记录 dirty 状态。
- 写路径统一经 `sync_projection` 调用上述函数：projection 失败只记录 warning，不影响笔记写入与删除，dirty 行由下一次搜索补建。
- 管理员 `delete_user` 在删除账户前后各经 `search_index.delete_user` 删除该 username 的 `note_search_documents` 与 `note_search_states`（第二次清除删除期间并发写入的行），再删除数据目录。
- 排序：标题包含查询词（casefold 子串）的 note 在前，其余在后；同组按 `note_search_documents.modified_at`（最近修改）降序，再按标题与 task id，分页稳定。`upsert_note` 在每次正文写入时把 `modified_at` 写为当前时间；历史补建改用存储里的 mtime，补建的旧笔记不会排到刚编辑的笔记之前。迁移前已有的 projection 行 `modified_at` 为 0，在下一次正文写入前只按标题排序。
- 搜索以 `username` 隔离 projection，以 `clerk_user_id` 校验 task/folder 归属，使用 Unicode casefold、bounded snippet 与数据库分页。SQLAlchemy 与 `DataApiDatabase` 各有事务实现；projection 复用命名锁事务时在 savepoint 内执行，失败只回滚 projection 的写入并保留外层事务可用。
- 普通笔记搜索按字面子串比较。知识点详情的候选检索保留字面命中，并启用 `ignore_inline_markup`，额外比较去掉星号、下划线、波浪号、等号、反引号、转义符、链接标记和 HTML 标签的查询片段与 `search_text`。实际出现次数由[知识地图](../knowledge_map/README.zh-CN.md)读取原文后按可见文字统计。
- 依赖 SQL 迁移 `0010_note_search.sql`、`0011_note_search_backfill_retry.sql`（Data API，见 [persistence](../persistence/README.zh-CN.md)）、`0021_note_operations.sql`（`modified_at` 列）与 `0056_note_heading.sql`（`heading` 列），或 Alembic revision `f6a7b8c9d0e1_add_note_search.py`、`a7b8c9d0e1f2_add_note_search_backfill_retry.py`、`a2b3c4d5e6f7_add_note_operations.py` 与 `d4a6b8c2e5f7_note_heading.py`。

### 分享与共享 PDF

- `GET /shares` 取当前用户启用的分享，按任务 ID 以与状态查询、公开读取相同的文件选择从文件名元数据取标题（对象存储一次列出 `users/<username>/tasks/` 前缀，覆盖本次涉及的全部任务），保留归属、废纸篓隐藏与论文过滤，按创建时间倒序返回标题、链接、访问统计和有效状态。过期记录可续期；`expires_at` 为 NULL 的永久记录显示永不过期，管理页与分享对话框不提供续期和时长选项。废纸篓恢复后再次可见，彻底删除时清除分享。
- `GET/POST/DELETE /task/{task_id}/share` 查询、创建或续期、撤销。管理页与笔记对话框续期在 POST 请求体传 `share_id`，撤销在 DELETE 请求体传 `share_id`（无请求体时按任务停用）。路由按当前用户匹配分享归属，他人的创建、查询、续期与撤销返回 404；数据库同时匹配所有者、任务、令牌和启用状态，旧页面操作返回 404。重复创建按（所有者、任务）幂等：当前记录仍启用且未过期（`expires_at` 为 NULL 或晚于当前时间）时保留令牌、创建时间和访问统计，到期时间取原到期时间与 `now + duration` 的较晚者；`expires_at` 为 NULL 的永不过期旧记录保持 NULL。已停用或已过期的记录按普通创建生成新令牌并重置访问统计，令牌复用只发生在显式带 `share_id` 的续期；显式续期把到期时间在原到期时间（NULL 保持 NULL）与当前时间的较晚者上累加 `duration`。撤销重发会重新生成令牌并重置访问统计。状态查询和创建从任务笔记文件名元数据取标题，不读取正文；标题与公开读取共用同一文件选择：顶层可见的最近修改 Markdown，其次 HTML，排除隐藏文件与子目录，创建分享不读正文；对象存储只列正式 `users/<username>/tasks/<task_id>/` 前缀，与公开读取位置一致，旧 `task/` 前缀不参与选文件；列表与单项元数据读取使用严格列表，对象存储列表失败统一返回 503。两种后端使用相同的 PostgreSQL 冲突更新语句，创建、续期、撤销与停用均按应用 UTC 时间写入 `updated_at` / `expires_at`。创建与续期在进程内 per-task 锁外再持按用户和任务命名的数据库锁（`note:{username}:{task_id}`），与 `purge_note` 清除分享的临界区共用同一把锁，API 多实例与定时清理进程之间串行；废纸篓里的笔记不能创建分享。所有硬删除路径都由 `purge_note` 清除分享。
- `GET /shared/{share_id}` 与 `POST /shared/{share_id}/import` 仅按随机令牌解析。迁移为已有记录补发令牌，旧任务 ID 地址直接返回 404，避免持有旧地址的人取得新令牌。公开响应只提供令牌、标题、受限正文、类型、到期时间和作者显示名。SQLAlchemy 读取与导入在当前会话检查废纸篓。Data API 后端的首次分享查询在数据库恢复期间返回与账户库相同的 503 `Database is resuming`（`Retry-After: 2`），该查询发生在任何写入前，客户端可重发同一请求。公开读取成功时数据库原子累加 `visit_count` 并记录 `last_visited_at`。导入以用户和来源任务去重，恢复废纸篓内的已有副本。
- 导入后 `POST /task/{task_id}/shared-media/pdf` 校验已上传 `%PDF-` 对象并写入 hash reader copy 与 `pdf_manifest.json`；`POST /task/{task_id}/shared-media/rebuild` 从当前用户的 manifest、slide images 与 frame images 重建 citation/media 引用。清单读取失败或损坏返回 503，正文与版本保持原样。重新附加 PDF 时直接使用新清单恢复引用。公开内容中的原始资源被转换为受限 placeholder。

## 验证

在 `backend-test` 容器内运行，命令前缀见[测试地图](../../../docs/testing.zh-CN.md)：

```bash
pytest tests/notes tests/persistence/test_courses.py tests/persistence/test_courses_migration.py tests/persistence/test_trash_migration.py
```

`tests/notes/test_course_routes.py` 与 `tests/notes/test_trash.py` 的主流程、跨用户隔离和主要 SQL 事务用例在两个后端各运行一次，其余用例默认走 Data API 存储。两个后端是 SQLAlchemy 存储，以及把 `persistence/courses.py` 的真实 SQL 跑在按 `sql/*.sql` 迁移出的临时 Postgres 库上的 Data API 存储。`tests/notes/test_stream_database_outage.py` 覆盖生成笔记保存以替换 `note.md` 为提交点、按版本与正文续做以及 `finish_note_save` 保留期间的用户编辑。
