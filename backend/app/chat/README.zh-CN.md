# Chat

[English](README.md) · 简体中文

Chat 在服务端按回合运行。浏览器提交问题，按序号订阅事件；会话消息树和回合状态一起落库。

## 文件

| 文件 | 职责 |
| --- | --- |
| `turns.py` | `ChatTurnKind` 组装上下文、绑定工作区、处理标题与引用，在结算事务中写入助手消息 |
| `turn_prompt.py` | 学习助手提示词、阅读位置、选区、文档工具表与分支历史 |
| `routes.py` | 经网关生成会话标题，候选模型均失败时截取首条问题作为标题 |
| `conversation_routes.py` | `/api/conversations`：按笔记分页列出（`note_id`、`limit`≤50、`offset`，消息数与列表同一条查询取得）、创建（可带首轮消息、`resource_scope`、`custom_instruction`）、读取（完整消息树，带 `parent_id`、`usage`、反馈、附件与来源字段）、追加一轮、改标题/模型/范围/指令（`PATCH` 省略字段保持不变，显式 `null` 清空 `resource_scope` 或 `custom_instruction`；改模型时同时保存来源 `provider` 和思考强度 `thinking`，只改来源或思考强度不带 `model` 返回 422）、删除（进废纸篓，见 [notes 废纸篓](../notes/README.zh-CN.md#废纸篓)）；助手消息反馈 `PUT|DELETE /{id}/messages/{message_id}/feedback`；当前分支导出 `GET /{id}/export` 与存为笔记 `POST /{id}/export/note`；时间戳带 UTC 偏移。会话保存 `model`、`provider`（来源字符串：Endpoint id 或 `agent:<provider_id>`，见 [llm](../llm/README.zh-CN.md)）与 `thinking`（空串表示模型默认），`_validate_thinking` 按 `supported_efforts(model)` 校验思考强度；迁移 `0067_conversation_model_source.sql` 按历史消息回填会话来源，无法判定的留空。 |
| `service.py` | `ConversationService`：经 `app.persistence.chat` 与 SQLAlchemy 读写会话和消息，按账户 ID 过滤；`MAX_CONVERSATIONS_PER_USER = 50`，创建时把超出上限的最久未更新的会话移入废纸篓（消息保留，7 天内可恢复），废纸篓里的会话不计数也不被淘汰；恢复会把会话放回最近更新时间的最前，下一次淘汰因此不选它；消息以 `parent_id` 组成分支树，追加时校验父消息属于同一会话，`replace_from` 递归删除该消息及其子树；`set_message_feedback` 只接受当前用户的在线会话里的助手消息；`stamp_messages` 让同一轮的消息按严格递增的时间排序；论文带 `artifact_trash(kind='paper')` 标记时，其 `paper/<id>` 会话不出现在列表与搜索里、不计入 50 条上限也不被淘汰，恢复后重新出现并照常参与上限（SQLAlchemy 与 Data API 同一过滤） |
| `branch_export.py` | `branch_path` 从叶子沿 `parent_id` 取当前分支路径（缺省取最新叶子），`render_branch_markdown` 渲染为 Markdown（标题、User/Assistant 小节、引用上下文、空内容跳过）；`BranchExportError` 表达无效分支 |
| `message_tree.py` | `plan_inserts`：两种持久化后端共用的父链解析——省略 `parent_id` 接在最新消息后、显式 null 创建根分支、校验父属于同一会话并拒绝环；子消息时间戳严格晚于父消息；`TreeParentError` 表达无效父链 |
| `usage.py` | `sanitize_token_count`、`sanitize_token_cost` 归一化模型返回的 token 数与费用（非有限或负数按零处理，费用无效为 None） |
| `retrieval.py` | 笔记与附件分块和排序。每篇笔记经 `UniversalFileHandler.read_range` 读取至多 256 KiB 加一字节来判断截断 |
| `citations.py`、`schemas.py` | 引用 span / marker 转换与通用消息契约（`ChatSourceScope`、`ChatAttachment`、`ChatAttachmentRef`、`UsedSource`、上限常量 `MAX_SCOPE_NOTES = 50`、`MAX_SCOPE_COURSES = 10`、`MAX_CHAT_ATTACHMENTS = 10`、`MAX_CHAT_INSTRUCTION_LENGTH = 4000`） |
| `scope.py` | `validate_source_scope`：显式选择的笔记与课程都必须出现在当前用户可见的笔记列表里（否则 `ScopeAccessError` 404，`detail` 列出 `Note not found: …` / `Course not found: …` 的缺失 id），课程展开成其中的存活笔记并按首次出现去重；整轮最多展开 `MAX_SCOPE_EXPANDED_NOTES = 100` 篇笔记，超出时按标题与问题的相关度取候选并记录被截断的课程；`build_scope_context`：把笔记与附件文本分块、按本轮问题与引用文本相关度排序，在 `SCOPE_CONTEXT_BUDGET_CHARS = 12000` 内拼接并前缀截断，接受 `pre_truncated` 标记整体预截断，返回 `ScopeContext.summary`、`used_sources`（只含实际进入上下文的课程、笔记与附件，含分块数与 `truncated`）与 `truncated`；笔记文件被字节上限截断但没有产出分块时仍计入整体 `truncated`；传入的图片附件 id 才计入 `used_sources` |
| `attachments.py` | 聊天附件接受图片 `.png`/`.jpg`/`.jpeg`/`.webp`、文本 `.txt`/`.md`/`.csv`/`.json` 与 `.pdf`；`MAX_ATTACHMENT_BYTES = 10 MiB`、`MAX_PDF_PAGES = 50`、`MAX_ATTACHMENT_TEXT_CHARS = 20000`，单轮总量上限 `MAX_TOTAL_IMAGE_BYTES = 20 MiB` 与 `MAX_TOTAL_ATTACHMENT_TEXT_CHARS = 60000` 由 `validate_attachment_totals` 校验（413/422）；`sanitize_attachment_name` 清理客户端文件名，图片经 Pillow 验证并拒绝解压炸弹尺寸，PDF 校验 `%PDF-` 头部并通过 `app.shared.pdf` 调用 PDFium 有界抽取文本；抽取被页面/字符上限截断时在 `meta.json` 记录 `text_truncated` 并在 `LoadedAttachment` 与 `/context` 暴露；读取路径经 `get_user_app_path` 拼接不创建目录，仅 `save_attachment` 为每个附件创建 `users/<username>/chat_attachments/<id>/` 并经 `UniversalFileHandler` 写入字节与 `meta.json`（`require_s3_sync=True`）；`load_attachment` 用 `get_file_info` 检查存在并按需只读取一次字节，`read_attachment_with_bytes` / `read_attachment_context` 复用同一次读取，`image_data_url_from_bytes` 生成图片 data URL；`model_accepts_images` 按模型 id 段（`/`、`:`、`-` 之后的段首或开头）匹配 `_TEXT_ONLY_MODEL_MARKERS` 判断是否发送图片内容块，`is_image_rejection_error` 与 `is_image_rejection_failure`（读取网关错误安全分类 `upstream_error_kind` 或错误文本）配合 `IMAGE_REJECTION_MESSAGE` 将上游图片拒绝转为可读错误，对外响应保持通用且不含上游原文；`delete_attachment` 列出目录并删除全部文件后移除空目录，`delete_unreferenced_attachments` 只查询给定候选 id 是否仍被同一 owner 的消息引用（按 `clerk_user_id` 限定的 JSONB/精确 metadata 查询），`reclaim_orphan_attachments` 逐数据库用户列出 `chat_attachments` 前缀并利用 `list_tree` 返回的文件修改时间排除已知未过期附件，再按 owner 每批 200 个查询引用（Data API 每批一个 JSON 参数，SQLAlchemy 每批最多 200 个 LIKE 条件）；只对未被引用且缺少修改时间的附件调 `get_file_info`（HEAD）确认时间，引用查询或用户目录失败时写结构化日志并保留已完成清理；错误类型 `AttachmentValidationError` / `AttachmentTooLargeError`（413）/ `AttachmentNotFoundError`（404）/ `AttachmentStorageError`；附件元数据与内容经严格读取，存储故障在模型调用前返回 503，只有确认缺失才返回 404 或在 `_image_notes` 说明 |
| `attachment_routes.py` | 同步 `def` 路由，缺失 id 的读取/删除不会创建用户或附件目录。`POST /api/chat/attachments`：multipart 上传，最多读取 `MAX_ATTACHMENT_BYTES + 1` 字节（超出 413），保存成功返回 `ChatAttachment`，拒绝与存储失败写结构化日志（不记录文件内容）；`GET /api/chat/attachments/{attachment_id}`：只返回调用人自己的附件字节，带 `X-Content-Type-Options: nosniff`，`Content-Disposition` 对 PDF、JSON 与文本用 `attachment`、对图片用 `inline`，同时带 ASCII 回退与 RFC 5987 UTF-8 文件名，`Cache-Control: private, max-age=300`；`GET /api/chat/attachments/{attachment_id}/context` 返回 pi Agent 路径使用的附件文本（含 `text_truncated`）或单次读取的图片 data URL；`DELETE /api/chat/attachments/{attachment_id}` 删除调用人未被任何消息引用的附件（204；本人任一消息仍引用时返回 409 `detail={code:"ATTACHMENT_IN_USE", message}` 并保留文件，引用查询覆盖废纸篓里的会话；引用查询失败 503 并保留文件、记录结构化日志；缺失或属于他人 404，存储失败 500 并记录日志） |
| `instructions.py`、`instruction_routes.py` | 自定义聊天指令：`DEFAULT_CHAT_INSTRUCTION` 为内置 professor 默认指令；`compose_chat_system_prompt(instruction, guidance, *, has_sources=False)` 始终把共享 `CHAT_SYSTEM_RULES` 放在指令与 guidance 之后，仅在 `has_sources` 时加入 `CHAT_SOURCE_NAMING_RULE`；`normalize_chat_instruction` 做 trim、非空与 4,000 字符上限校验；`get_user_instruction` / `set_user_instruction` / `delete_user_instruction` 按 `PERSISTENCE_BACKEND` 写 `ChatUserInstruction` 或 Data API；`resolve_chat_instruction` 按请求 > 会话 > 用户保存 > 默认返回 `(instruction, is_custom)`；`GET/PUT/DELETE /api/chat/instruction` 返回 `{instruction, default_instruction, is_custom, max_length}`，空串或超长返回 422 |

### pi_agent/

| 文件 | 职责 |
| --- | --- |
| `schemas.py` | 当前文档范围、阅读位置、上下文和原始资料读取工具的请求与响应契约 |
| `document_operations.py` | 登记五个同步、幂等的文档读取 Operation，权限为 `sources:read`。从调用方取用户名与账户 ID，调用读取函数并转换领域错误 |
| `context_tool.py` | `read_current_document_context`：从 paper reader、笔记、转写和图片分析结果构建排序后的上下文全文，按 `offset` 与 `max_chars` 返回一段，`items` 只含本段覆盖的条目；还有剩余时 `truncated=true` 且 `next_offset=offset+max_chars` |
| `source_tools.py` | 原始资料：`read_page_text`、`read_page_images`、`read_video_frames`、`read_transcript`；以 resource scope 的阅读位置为锚，`scope` 从 `current` 扩到 `neighbors` 再到 `lecture` |

## 接入

### 文档读取

Chat 通过回合令牌调用 MCP 上的只读 Operation，权限为 `sources:read`，绑定当前笔记或论文的工作区和阅读位置。浏览器插件也可通过 [SDK](../../../sdk/README.zh-CN.md) 调用同一组 Operation。

| Operation | Chat 工具 | 返回内容 |
| --- | --- | --- |
| `source.document_context` | `read_current_document` | 按 `query` 检索的上下文和续读位置，附笔记文件原文的 `note_sha256`（未去空白、未去标签，只在读到笔记正文时有值，论文为空）。默认读取笔记 Markdown、转写和图片分析，论文默认读取 Markdown 和版面 JSON |
| `source.page_text` | `get_page_text` | 课件页文字或论文版面块文字与引用键 |
| `source.page_images` | `get_page_image` | 原始页图 |
| `source.video_frames` | `get_video_frames` | 带时间戳的帧描述与可选帧图 |
| `source.transcript` | `get_transcript` | 带时间戳的转写片段 |

`source.document_context` 每次读取 1,000–19,500 字符，默认 12,000。其余四项返回 `SourceResponse { content, items[{label, text, page, ref, time}], images[{label, mime_type, data, page, ref, time}], truncated }`。文档缺失或属于他人时返回 404 `not_found`。参数校验失败（包括起始时间晚于结束时间）返回 422 `invalid_input`。页码不存在或取图时缺少页码和当前位置返回 400 `invalid_input`，`detail` 说明原因。

### 聊天路由

- `POST /api/conversations/{conversation_id}/turns` 接收浏览器生成的会话 UUID、`turn_id`（助手消息 ID）、`model`、可选 `provider`（来源字符串：Endpoint id 或 `agent:<provider_id>`；外部 Agent 来源按 `Capability.TOOLS` 校验）、可选 `thinking`（思考强度，空值表示模型默认，按 `supported_efforts(model)` 校验）、`rewrite_of`、`custom_instruction`、`document_scope` 或 `resource_scope`。新问题传 `user_message {id, parent_id, content, quoted_text, attachments}`，重新生成传已有问题的 `parent_id`，重试再传 `replace_from` 指定该问题下要替换的回复；只有仍属于同一问题、没有子消息且状态为失败或停止的回复可被替换，回复已不存在（另一窗口先重试）、已有子消息或已完成时整棵树与回合保持原样并返回 409 `detail={code:"REPLY_NOT_REPLACEABLE"}`。首次可附 `create {note_id, note_id_format, title, resource_scope, custom_instruction}`。会话已存在时沿用其设置，本轮覆盖只作用于当前请求。
- 会话创建、超限淘汰、问题与回合写入、重试子树删除共用同一事务，提交后派发。成功返回 201 `{turn, conversation}`，同 ID 重发返回 200。活动回合冲突返回 409 `detail={code:"TURN_ACTIVE", turn}`，ID 冲突 409，不可替换的重试 409 `detail={code:"REPLY_NOT_REPLACEABLE"}`，父链无效 422，会话不可见 404，关闭中 503。详情 `active_turn` 返回当前回合或 null。事件与停止见 [Agent 回合](../agent_sessions/README.zh-CN.md)。
- 停止或失败保留已生成的正文与步骤。结算以回合 ID 写入助手消息、用量、来源、截断标记和错误，更新会话时间与首轮标题。失联恢复覆盖同一回复并保留反馈。删除会话时停止活动回合，废纸篓中的会话也会收到结算内容。
- `GET/POST /api/conversations/`、`GET/PATCH/DELETE /api/conversations/{conversation_id}`、`POST /api/conversations/{conversation_id}/messages`。浏览器导入无论消息数都在创建时传 `import_id`（UUID v4），作为这次迁移的固定会话 ID。首批的 `import_last_message_at` 取完整历史中最晚的消息时间，按 UTC 计，最多计到服务端当前时间。首批在容量检查前按该时间与批内最后消息时间中的较晚者排序，后续追加保留较新的活动时间。若该导入自身超出账户容量，服务端回滚整个创建请求并返回 409，允许腾出空间后复用原 ID。创建和追加每次至多 100 条消息，重复占用 ID 返回 409，详情仍只对当前账户可见。会话的 `note_id` 存聊天面板使用的精确会话键：工作台笔记为稳定的 `task_id`，论文阅读器为 `paper/<paper_task_id>`；查询与创建上限为 `MAX_CONVERSATION_NOTE_ID_LENGTH`（769 字符），覆盖最大任务号加连字符加文件名与历史长标识。当前客户端在列表查询和创建请求中携带 `note_id_format=canonical`，按文档键精确读写。`stable` 客户端可以使用唯一匹配的字面任务号或论文文档键，省略格式的客户端还可使用完整旧文件键。清理期间旧键仅在仍能唯一核实原文档时可用。旧键有歧义、清理中失去归属证据或已随原文档清理时列表为空、创建返回 409。升级时数据库把需要核对的会话标为 `pending`，首次读取列表、详情、搜索或永久清理笔记时按当前账户的[完整文件键](../notes/README.zh-CN.md#文件)完成一次迁移。唯一匹配的笔记使用稳定任务号，论文使用独立的 `paper/` 命名空间，证据不足的会话保留原键和 `unresolved` 状态。只有归属明确的会话进入文档列表、文档搜索、永久清理与附件回收。待核对和未归属的会话在全局列表、详情和搜索中以 `note_id=null` 呈现，可按 ID 查看、继续讨论和导出。存储读取失败时保留待处理状态，历史请求返回 503。会话 ID、消息与附件保持原值。`POST /` 的 body 可省略；带 `messages`（≤100 条）时与会话在同一事务创建，`created_at` 保留（不晚于当前时间），用于导入；`rebuild: true` 标记从本地树重建的会话，消息时间保持原值，会话的活动时间取服务端当前时间以按 50 条上限参与淘汰；创建与 `PATCH` 可带 `resource_scope`（`{note_ids, course_ids}`）与 `custom_instruction`（≤4,000 字符），`PATCH` 省略字段保持原值，显式 `null` 清空对应字段。追加体 `{messages, title?, model?, provider?, thinking?, replace_from?}`：消息 id 由浏览器给出（`[A-Za-z0-9_-]{1,64}`），已存的 id 重放为空操作，属于别的会话的 id 返回 409；`parent_id` 指向同会话的已有消息或请求内的新消息，否则 422；省略 `parent_id` 的消息接在会话最新消息后，显式 null 创建同级根分支，旧线性会话由迁移一次性回填父链；`replace_from` 删除该消息及其全部后代（重试替换失败的一轮，找不到则只追加）。消息存 `role`、`content`、`quoted_text`、`model`、`provider`、`parent_id`、`usage` 与反馈（`feedback_rating` 为 `up`/`down`），`steps`、`status`（`stopped`/`failed`）、`error`、`error_kind`、`rewrite_of`、`attachments`、`sources` 与 `truncated` 存在 `extra_metadata`，`content`/`quoted_text`/`rewrite_of` ≤200,000 字符、`steps` ≤128 KiB、`attachments` ≤10 个、`sources` ≤200 项。会话有 `model`（所选聊天模型）、`provider`（来源）、`thinking`（思考强度，空串表示模型默认）、`resource_scope` 与 `custom_instruction`。会话的 `updated_at` 跟随消息活动（追加时取现值与最新消息时间的较大者；新建默认取最后一条消息时间，重建取服务端当前时间），改名、换模型、改范围与指令不改变排序。他人的会话一律 404。`PUT /api/conversations/{id}/messages/{message_id}/feedback` 写入或更新负责人自己的助手消息反馈（`{rating: 'up'|'down'|null, reason?}`，`reason` 单行至多 500 字符），`DELETE` 清除反馈；非助手消息 422，他人会话、他人消息或已进废纸篓的会话 404。`GET /api/conversations/{id}/export?leaf_id=` 只渲染从根到指定叶子的当前分支，默认最新叶子，返回 `{file_name, content}`；`POST /api/conversations/{id}/export/note` 接受 `{leaf_id?}`，经 [notes](../notes/README.zh-CN.md) 的 `create_markdown_note` 保存为 Markdown 笔记（`UniversalFileHandler`、版本 1、搜索投影与 task 记录），返回 `{task_id, file_name, title}`；无内容或未知叶子 422。`DELETE /api/conversations/{id}` 把会话移入废纸篓（响应 `restorable: true`，同一会话再次删除返回 404）：废纸篓里的会话不出现在列表、单读、改名与追加消息中，其消息也不再被读取；7 天内可恢复，永久删除时会话行与其消息一起删除。会话的 50 条上限只计不在废纸篓的会话，论文在废纸篓期间其 `paper/<paper_id>` 会话同样不计数也不被淘汰；恢复让数量暂时超出时，下一次新建会话把超出上限的最久未更新的会话移入废纸篓，刚恢复的会话因更新时间刷新而留在列表里。笔记被彻底删除（废纸篓到期或永久删除）时，`ConversationService.delete_note_conversations` 按该用户与纯 `task_id` 精确删除工作台会话，废纸篓里的会话同样删除；删除不按当前文件名或前缀猜测归属。
- `POST /api/chat/attachments` 上传附件并返回 `ChatAttachment { id, name, mime_type, kind, size }`，`GET /api/chat/attachments/{attachment_id}` 返回调用人自己的附件字节，`GET /api/chat/attachments/{attachment_id}/context` 返回 pi Agent 路径的文本或图片 data URL，`DELETE /api/chat/attachments/{attachment_id}` 删除仍未被消息引用的附件（他人或不存在 404，本人任一消息仍引用 409 `detail={code:"ATTACHMENT_IN_USE", message}` 并保留文件，引用查询失败 503）；类型白名单、10 MiB 单文件上限、单轮总量上限、文件名清理、图片与 PDF 校验见 `attachments.py`。
- `GET/PUT/DELETE /api/chat/instruction`：读取、保存或清除当前用户的聊天指令，返回 `{instruction, default_instruction, is_custom, max_length}`；未保存时 `instruction` 为内置 professor 默认指令，`PUT` 空串或超长返回 422。

流程与约束：

- 历史沿当前问题父链取最近 50 条有效消息，跳过欢迎消息、失败与空内容，历史选区以 `[Referenced context from note]` 拼入原问题。当前图片按模型能力送入 Node 或在提示中说明；上游拒绝图片时返回 `IMAGE_REJECTION_MESSAGE` 与 `client_error=true`。历史文本与 PDF 附件按最新优先，至多检查 20 个引用，与所选笔记共用 12,000 字符预算。来源缺失的错误、实际使用的 `sources` 与 `truncated` 由 `scope.py` 生成。
- 文档范围启用工具，论文使用前三个页源工具，笔记另有视频与转写。多选来源使用预取摘录。每轮输出上限按思考强度取 32,768（`high`/`xhigh`/`max`）或 16,384 tokens，模型调用至多 8 次，单次工具结果 20,000 字符，上下文 360,000 字符，温度 0.7。模型调用经 [gateway](../gateway/README.zh-CN.md) 记为 `chat`。文档首轮标题取问题前 40 字，其他首轮使用本轮 Endpoint 的候选模型，每次调用前检查回合仍有效。
- 指令依次取请求、会话、用户、默认指令。`compose_chat_system_prompt` 在指令与助手提示之后附加 `CHAT_SYSTEM_RULES`。有工具、实际使用的来源或非空引用时加入 `CHAT_SOURCE_NAMING_RULE`。
- 附件存储与清理：附件字节与 `meta.json`（含抽取文本）经 `UniversalFileHandler` 写在用户命名空间的 `chat_attachments/<id>/` 下，消息 metadata 只保存 `ChatAttachment` 元数据引用；读取路径使用不创建目录的 `get_user_app_path`，仅上传写入时创建附件目录；下载、上下文读取与删除都只在当前用户目录内按 id 查找并通过 `UniversalFileHandler` 完成（含对象存储），删除后移除空附件目录，文件名响应头保留非 ASCII 名称。会话永久清理（废纸篓到期或永久删除）只收集该会话消息引用的附件 id，在容器删除后经 `delete_unreferenced_attachments` 按 `clerk_user_id` 与候选 id 查询引用并删除不再被该 owner 其他消息引用的附件；删除笔记时先移除任务文件并清理讲解，再按该用户与纯 `task_id` 精确收集会话引用的附件 id 并删除这些会话，随后经 `delete_unreferenced_attachments` 删除不再被该 owner 其他消息引用的附件；讲解清理失败时保留会话供重试。账户删除经 `app.auth.account_deletion.purge_account` 按“本地/S3 存储 → 数据库行”顺序清理，存储步骤删除 `users/<username>/` 前缀（含 `chat_attachments/`）并在失败时保留账户供重试；每小时运行的 `purge_expired_trash_task` 在清理废纸篓后调用 `reclaim_orphan_attachments`，按数据库用户逐个列出 `chat_attachments` 前缀，用 `list_tree` 的文件修改时间判断超过 24 小时的候选，按 owner 每批 200 个查询引用，只对未被引用且时间未知的附件调用 `get_file_info`（HEAD）确认时间，跳过仍被引用的附件；引用查询异常写结构化失败日志并返回 0，保留废纸篓清理结果与日志。移除待发送附件时前端调用 `DELETE /api/chat/attachments/{id}`；该接口按调用人的全部消息（含废纸篓里的会话）查询引用，仍被引用的附件返回 409 `ATTACHMENT_IN_USE` 并保留文件。
- pi 范围：`CurrentDocumentScope.kind` 取 `paper_reader` 或 `html_note`，`task_id` / `file_name` 禁止路径片段，`file_name` 必须是 `.md` / `.html`；context source 取 `markdown`、`document_json`、`transcript`、`image_analysis`。
- 阅读位置：`CurrentDocumentScope` 可带 `current_page`（1–10000）、`current_hash`（8–64 位十六进制）、`current_time`（秒）。页序：lecture 取 `slides_img/all_pages.json` 的 `{hash}_{NNN}` 键，全局页号 = 前面各 PDF 的页数之和 + NNN（多 PDF 时读 `{hash}.pdf` 页数，读不到取该 PDF 出现过的最大页号），对应 `slides_img/page_{全局页号:03d}.png`；paper reader 取 MinerU 页（无 layout 时取 PDF 页数）与 `pdf_manifest.json` 首个键，页图通过 `app.shared.pdf` 调用 PDFium 渲染。`current_page` 与显式 `pages` 都是正在阅读的 PDF（`current_hash`，缺省为第一个 PDF）内的 p.N；返回条目的 `page` 同为 p.N。
- 来源范围：`current` 为当前页/最近帧/当前时间 ±60 s 转写；`neighbors` 为前后一页/一帧/±180 s；`lecture` 为全部并按 `query` 排序；显式 `pages`（文字至多 20、图片至多 3）或 `start`/`end`（`mm:ss`、`hh:mm:ss`）优先。阅读位置未知时文字类工具搜索整节课并在 `content` 开头说明；`get_page_image` 返回 400。文字条目头部写引用键（`*slides-[{hash}_{NNN}]`、`*frames-[mm:ss]`）。图片统一为 JPEG、最长边 1568 px；`frames` 的 `include_images` 至多附 3 帧。转写读 `transcription.vtt`/`.txt`/`.srt`：Whisper JSON 的 `segments`、VTT/SRT cue，或纯文本，按 60 s 分块。
- 新增上下文来源时补充 `CurrentDocumentContextItem`、citation 映射、owner filter 与 retrieval 测试。

## 验证

在 `backend-test` 容器内运行，命令前缀见[测试地图](../../../docs/testing.zh-CN.md)：

```bash
pytest tests/chat
```
