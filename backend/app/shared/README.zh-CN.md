# Shared

[English](README.md) · 简体中文

文件、路径、S3、日志、响应、状态与保留策略等跨模块基础设施。持久用户文件使用 `UniversalFileHandler`，临时中间文件使用临时目录。

[Vibe Study](../vibe_study/README.zh-CN.md) 的学习树读取采用 `read_file(..., strict=True)`。对象存储模式只读对象存储，所有候选键都明确缺失时返回 `None`。权限、超时、解码错误向调用方抛出。磁盘模式只有文件不存在时返回 `None`。彻底清除学习产物时使用 `remove(..., strict=True)`，要求所有候选键和本地副本都清除，重复删除缺失文件同样成功。

付费调用的输入与结果只走严格读写，缺失与故障分开处理，故障时停止后续付费调用：

- 读取：`read_current_file`、`read_bytes(..., strict=True)` 对象存储严格读取，确认缺失后再读本机副本，两处都没有返回 `None`；`ensure_file(..., strict=True)` 与 `get_file_info(..., strict=True)` 只在确认缺失时返回 `False` / `None`。故障抛 `StorageReadError`。按结果清单继续处理或覆盖的目录列举传 `list_files(..., strict=True)` / `has_any_files(..., strict=True)`。
- 写入：付费结果用 `write_checkpoint(path, content)`，同一结果的多个文件用 `write_checkpoints({path: content})`（全部尝试后再抛错）。上传未确认时本机留一份供同一台机器复用，并抛 `StorageWriteError`；没有对象键的本机临时路径以本机写成功为准。调用方据此清除待重试状态的汇总用 `write_file(..., require_s3_sync=True)` 写入并检查返回值。
- 断点配对与复用：正文加 meta 的结果用 `checkpoint_pair` 生成文件（meta 记 `content_sha256`），经 `load_checkpoint_pair(body, meta, accept)` 读取；两个文件各自上传，只有 meta 与正文哈希一致的一对有效。单文件断点用 `load_checkpoint(paths, accept)`。两者先试对象存储的副本、再试本机副本，`accept` 对匹配当前输入的那份返回结果；采纳本机副本时，用 `write_checkpoints` 把它写回对象存储，写回失败抛 `StorageWriteError`。
- 线程池内的付费调用经 `StorageFaultGate.run` 提交：任一调用遇到存储故障后，排队项直接抛同类错误，已在运行的调用完成并保存结果。
- 应用层把 `StorageReadError` / `StorageWriteError` 统一返回 503。

## 文件

| 路径 | 职责 |
| --- | --- |
| `user_paths.py` | `validate_username`（拒绝保留名 `users`，避免与共享根目录重合）、用户目录、`task_storage_prefixes`（任务文件与版本历史的账户根路径）、`is_task_folder_name`（单段任务目录名）、`resolve_user_task_folder`、`is_path_within_directory`；`get_user_app_path(username, subdir)` 只校验并拼接路径，`get_user_app_dir(username, subdir)` 创建目录 |
| `path_helper.py` | `build_s3_key` / `build_s3_prefix` / `parse_s3_key`（解析当前支持的 key 布局），`UniversalFileHandler` / `UniversalFileHandle`（local 与 S3 统一读写；`write_file` 在目标目录使用短临时名写入并原子替换，要求同步时先确认目标对象上传成功；`list_local_entries_strict` 按字面路径读取本地直接子项（含点开头的名称），跳过符号链接，列举与文件属性错误向上传递。`list_tree` 递归列出目录下的全部文件并合并 local 与 S3，返回 `TreeListing` 路径列表并通过 `.entries` 携带每个文件的 size/modified_at，对象存储列举失败时抛出；`write_bytes(..., require_s3_sync=True)` 在对象存储上传失败时删除本地文件并返回失败；`list_file_stats` 返回目录直接子文件的 size/modified_at，`get_file_info` 返回单文件 size/modified_at（对象存储结果另带命中的 `key`）或 `None`，`read_range(path, start, end)` 按包含两端的字节范围返回分块迭代器，打开本地文件与获取对象存储 Body 延迟到开始迭代时并在迭代器提前关闭时释放；对象存储模式下只读取 S3 对象，没有本地回退），`get_app_path`（只拼接应用数据路径）、`get_app_dir`（创建应用数据目录）、`get_data_dir` |
| `file_saver.py`、`storage_utils.py` | `save_file`（客户端文件名经 `sanitize_filename` 收敛为单个路径段）/ `cleanup_temp_file`；`use_object_storage` 按运行配置选择存储 |
| `byte_range.py` | `parse_byte_range(header, size)`：解析单段 HTTP `Range`，返回包含两端的 `(start, end)`，非法或不可满足返回 `None`；视频与论文静态文件共用 |
| `content_disposition.py` | `content_disposition(file_name, *, fallback, disposition="attachment")`：生成下载响应头 `{disposition}; filename="{ascii}"; filename*=UTF-8''{quote(name, safe='')}`。主名把 `/ \ : * ? " < > |`、控制字符和孤立代理字符替换成 `_`，任意 Unicode 空白连续段收敛成一个空格，保留表情 ZWJ（U+200D）和变体选择符，去掉其他 Unicode Cf 格式字符，去掉首尾空格和点；主名只剩 `_`、空格、点或为空时用 `fallback`。扩展名经 `os.path.splitext` 拆出并保留，只替换其中不允许的字符。整个文件名最多 240 个 UTF-8 字节，超出时按字符截短主名。`filename` 的 ASCII 主名取清理结果去掉非 ASCII 字符并去首尾空格和点，其中没有字母数字时用 `fallback`；结果可直接用 latin-1 编码。 |
| `s3_service/` | `S3Service`（对象读写/list/delete、SigV4 签名 URL，`client.py`；`get_object_metadata(..., strict=True)` 对非 404 存储错误抛出，默认记录并返回 `None`；`get_object_range(key, start, end)` 以单段 `Range` 读取对象，缺失对象与从偏移 0 读取的零字节对象返回 `None`，其他错误抛出）、`PresignSessionStore` / `presign_sessions`（`presign.py`，Redis，不可用时内存）、上传会话 `RedisUploadSessionStore` / `DynamoDBUploadSessionStore`（`upload_sessions.py`，设置 `UPLOAD_SESSION_TABLE` 时用 DynamoDB，否则 Redis） |
| `logger.py`、`structured_logging.py`、`sentry_filtering.py` | `get_logger`、`StructuredJsonFormatter`、`SanitizingLogFilter`。媒体处理事件的 `stderr` 和 `probe_stderr` 在调用处遮盖输入输出路径与文件名，日志过滤器将其余路径、文件名、链接、凭据和邮箱等敏感片段替换为 `[redacted]`。`scrub_pii` / `sentry_before_send` 清理 authorization、cookie、token、email 等敏感字段；`redact_share_credentials` 将 `/shared/` 后 43 位 urlsafe 或 64 位 hex 令牌（含编码路径）与 `token` / `share_id`（含 `_N` 后缀和 Python repr 形式）的凭据值替换为 `[token]`，保留路由模板 `{...}`、源码路径以及 Sentry stack frame 的 `abs_path` / `filename` / `module`；`sentry_before_send` 移除所有 stack frame 的 `vars` 局部变量并保留模块、函数与行号；`ShareTokenLogFilter` 与 `configure_uvicorn_access_log_filter()` 在应用启动时挂到 `uvicorn.access`，清理访问日志路径中的分享令牌并保留常规访问日志字段；`main.py` 与 `core/celery_app.py` 的 Sentry 初始化设置 `include_local_variables=False`，`main.py` 将清理注册为 `before_send` 与 `before_send_transaction`，`core/celery_app.py` 注册为 `before_send` |
| `agents_bridge.py` | `run_agent_stream(payload, on_event, *, timeout=600, node_bin=None, env=None, cancel_event=None)`：以子进程运行 `node agents/runtime/node/cli.ts`（契约见 [agents](../../../agents/README.zh-CN.md#node-cli-契约)），输入加 `"stream": true`，逐行读取 NDJSON stdout，每个 `{"event": ...}` 行在调用线程上交给 `on_event`，返回 `result` 对象。子进程环境由白名单构造：只保留运行所需的 `PATH`、`HOME`、临时目录、locale、Node 与 CA 配置，再合并 `env` 传入的网关回环地址与随机令牌（`GATEWAY_API_KEY`、`GATEWAY_BASE_URL`）；上游 Endpoint 凭据与数据库配置留在后端进程。收到取消信号后 0.5 秒内杀掉 Node 子进程并抛 `AgentBridgeError("Agent run was cancelled", output)`；`run_render_check(payload, timeout=120)` 运行同目录 `renderCheckCli.ts`（[渲染检查 CLI](../../../agents/README.zh-CN.md#渲染检查-cli)），不调用模型。两条 CLI 都经 stdin/stdout 交换 JSON，CLI 报错、超时、取消或非 JSON 输出抛 `AgentBridgeError`（`output` 为 CLI 错误输出里的部分 `final_text`/`steps`/`usage`）。`AGENTS_CLI_PATH`（backend 镜像内为 `/app/agents/runtime/node/cli.ts`）、`AGENTS_NODE_BIN` 覆盖 CLI 路径与 node 可执行文件 |
| `prerequisite_graph.py` | `validate_prerequisites(node_id, prerequisite_ids, known_ids, existing, subject)`：先修边整组替换前的唯一校验（未知节点、自环、成环，DFS），抛 `PrerequisiteError(code)`；课程先修边与知识点的 `prerequisite` 关系共用，`subject` 决定错误信息里的名称 |
| `document_ownership.py` | 笔记与论文两个子系统的唯一归属规则：`paper_document_ids`（已上传论文以 `users/<u>/PaperReader/<id>/paper_reader_metadata.json` 标记，包含废纸篓里的论文；本地模式扫描本地目录，对象存储模式只扫描对象存储 `list_files_strict` 返回用户全部已上传论文 id，归属只由对象存储清单决定；远端结果短 TTL 缓存，论文写入/删除时失效；HTTP 请求内经 `DocumentOwnershipMiddleware` 复用同一 S3 客户端；列举失败抛 `DocumentOwnershipStorageError`，路由返回 503）、论文是否在库由 `paper_reader/storage_service.is_paper_reader_document` 结合 `paper` 废纸篓标记判断（共享层只提供 `paper_document_exists`：对象存储模式只认远端元数据，本地模式使用本地标记）、`PAPER_CHAT_KEY_PREFIX`（论文 Chat 键前缀 `paper/`）、`is_valid_document_id`（论文 id 的唯一校验：单段目录名，首尾无空白；任务目录解析会去掉首尾空白）、`paper_reader_root_dir`；笔记是任务目录根下的 Markdown/HTML 文件 |
| `task_folders.py` | `note_folder` 定位笔记目录。课件页、录屏帧、音频及转换日志的暂存名共用 `MEDIA_STAGING_PREFIX`（`.skiplec-`）。Celery 上传任务目录时跳过相对路径中任一段使用该前缀的文件。 |
| `pdf_manifest.py` | `read_pdf_manifest` 经 `read_current_file` 读取笔记的 PDF 清单。文件缺失或提供的目录清单中没有该文件时返回 `{}`，读取失败抛 `StorageReadError`。`parse_pdf_manifest` 解析 UTF-8 JSON，要求顶层与每条记录都是对象。记录中的以下字段均可省略，提供时 `original_name` 和 `hash_name` 为字符串，`aliases` 为字符串数组，`pages` 为非负整数。清单损坏时抛 `PdfManifestDamaged`。`source_pdf_names` 为材料迁移与旧产物登记识别派生副本，清单损坏时按同目录原 PDF 文件名的 SHA-256 前八位加 `.pdf` 匹配 |
| `stage_inputs.py` | 阶段输入哈希与完成标记：`input_sha256` 对输入字典做稳定 JSON 哈希，`file_sha256` 读取输入文件内容（读取失败在付费调用前抛 `StorageReadError`），`stage_is_current` / `mark_stage_current` 读写带 `input_sha256` 的完成标记，`clear_stage_marker` 在重做阶段前清除标记使中断的半成品不被复用；各阶段的输入组成见 [document_parsing](../document_parsing/README.zh-CN.md#录音管线) |
| `windows_encoding.py` | UTF-8 补丁 |
| `source_markers.py` | `strip_marker_closers(text)`：去掉 `*slides-[...]`、`*frames-[...]`、`*ref-[...]` 标记后误加的收尾 `*`，保留下一个标记的开头星号与 `**` 加粗；幂等 |
| `toolbar_preferences.py`、`toolbar_preferences_routes.py` | 阅读工具栏偏好：`ToolbarPreferences`（`version`、`top`、`floating`、`hidden` 动作 id 列表，唯一 id、每列表至多 200 项、id 1–64 位小写字母/数字/连字符）、`get_toolbar_preferences_path` 指向 `users/<username>/settings/toolbar_preferences.json` 并经 `UniversalFileHandler` 严格读取/对象存储同步写入；`GET /api/settings/toolbar-preferences` 无记录返回 `{"preferences": null}`，`PUT` 保存并返回规范化文档；损坏、类型不符或存储失败返回 503 与 `Retry-After` |
| `suggested_prompts.py` | 建议提问偏好写入 `users/<username>/settings/suggested_prompts.json`。格式版本 `version`、章节开关 `from_chapters` 和有序 `prompts`（最多 20 条，`id` 唯一且符合 `SlugId`，`text` 去首尾空白后 1–300 字）组成 `preferences`。按用户持锁读取和比较 `revision`，旧文件从 0 起，每次保存加 1。 |
| `suggested_prompts_operations.py`、`suggested_prompts_routes.py` | `GET /api/settings/suggested-prompts` 调用 `settings.get_suggested_prompts`（`settings:read`），返回 `preferences` 和 `base_version`，无文件时分别为 `null` 和 0。`PUT` 调用 `settings.save_suggested_prompts`（`settings:write`），请求体为偏好字段加必填的 `base_version`，返回保存后的同结构快照。过期写入返回 409，原文档保持原样。输入非法返回 422，存储失败返回 503 与 `Retry-After`。 |
| `user_documents.py` | 用户设置目录 JSON 文档的共用读写：`user_settings_file(username, file_name)` 拼接 `users/<username>/settings/` 路径，`read_user_document(path, model, label=..., handler=...)` 经 `UniversalFileHandler.read_file(..., strict=True)` 严格读取、解析 JSON、要求顶层为对象并做 Pydantic 校验，缺失返回 `None`，失败抛 `UserDocumentError(reason, message)`；`write_user_document(path, document, label=..., require_s3_sync=..., handler=...)` 规范化后以 UTF-8 缩进排序 JSON 经 `UniversalFileHandler.write_file` 原子写入并要求对象存储同步；工具栏偏好、建议提问与论文顺序（`paper_order.json`）共用；`SlugId` 是 1–64 位小写字母/数字/连字符 id 规则 |

## 接入

- 用户路径先经 `validate_username`、`resolve_user_task_folder`、`is_path_within_directory`，再访问文件或拼接 S3 key。
- 上传会话同时验证 owner 与 namespace；路径越界、对象缺失、会话过期与存储失败保留明确异常。
- 用户偏好文件走 `UniversalFileHandler`；缺失返回 `null` 由调用方使用默认值，读写失败显式报错。
- 对象存储的超时与重试只在 `s3_service/client.py` 顶部定义。后台任务、写请求和已开始输出的下载等待 60 秒、最多尝试 5 次。HTTP GET/HEAD 在响应开始前每次等待 5 秒，单次调用过 10 秒后停止重试，存储不应答时约 11 秒得到结果。
- `s3_service/page_reads.py` 的 `PageReadMiddleware` 统一处理页面 GET/HEAD 读取。存储调用最终因超时、连接中断（含读取错误响应体时）、服务端 5xx 或限流而失败时，同一请求的后续存储调用立即失败，页面返回 503 `Document storage is temporarily unavailable`，处理函数把失败当作“没有数据”时同样如此。对象不存在和无权限的响应照常处理。
- 扩展存储适配器时同步 `UniversalFileHandler` 行为、S3 key 布局、会话作用域与错误分类；路径规则变更同时覆盖本地目录与对象 key。
- `tests/test_no_raw_local_file_access.py` 检查业务代码不直接访问本地文件。

## 验证

在 `backend-test` 容器内运行，命令前缀见[测试地图](../../../docs/testing.zh-CN.md)：

```bash
pytest tests/shared tests/test_no_raw_local_file_access.py   # test_agents_bridge.py 在无 node 的运行时跳过
```
