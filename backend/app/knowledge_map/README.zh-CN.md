# Knowledge map

[English](README.md) · 简体中文

知识地图的数据：把用户的笔记、知识点与已接受的知识点关系投影成三张图，供前端的笔记 MindMap 面板、课程地图页与全局图页使用。地图投影是确定性代码，同样的输入得到同样的图。关系抽取由用户触发并调用模型：它从一篇笔记或一门课程里找出知识点之间的关系建议，用户接受后才进入地图。路由在 `/api/knowledge-map` 下。

三张图：

- 单篇笔记：`sections` 按文档顺序列出除主标题（首个 H1）外的全部标题，包括没有知识点的章节。笔记里出现的知识点按章节（标题）分组，带 `definition`、`definition_source` 与 `source_url`；标出每个知识点是本篇首次出现（`new`）还是同课程更早的笔记里已出现（`reviewed`，带 `learned_in` 指向那篇笔记与章节），并带上这些知识点的直接先修（只来自先修关系；不在本篇出现的先修以 `in_note: false` 加入，更早的笔记里见过为 `reviewed`，没见过为 `unmet`）。`suggestions` 列出正文里标出的待决定建议及其出现位置，`suggestions_enabled` 表示这篇笔记是否自动标注知识点。地图通过 `list_match_suggestions` 按名称和别名匹配建议；较长的建议名称可以在阅读器里优先命中同一处，地图仍保留正式知识点，命中后才用 `get_waiting` 读定义。
- 课程：课程内所有 Markdown 笔记的知识点并集，每个知识点带它在每篇笔记里的出现位置，`first_task_id` 是学习顺序里最早出现它的笔记。
- 全局：课程与课程先修边（来自 `courses` 的先修关系）；知识点留在各课程自己的地图里。

知识地图与知识点详情共用同一套出现次数统计。`outline.visible_text` 按 Markdown 块提取读者看到的文字，连接同一块内的加粗、斜体、删除线、高亮、行内代码、链接文字和成对 HTML 行内标签中的文字，解析反斜杠转义。强调和删除线按阅读器的中日韩文字与标点规则识别，例如 `虚拟**内存：**操作系统的抽象。` 中的“虚拟内存”连续匹配。两端用[同一组样例](../../tests/knowledge_map/fixtures/visible_text.json)核对可见文字。

段落、标题、列表项和表格单元格各自匹配，公式与代码块保留字面内容。`PointNames` 按名称、别名和每篇笔记的缩写含义匹配，对用户的全部术语和可见文字做 NFKC、大小写与空白折叠，按整词匹配，重叠时取最靠左的最长术语。每次命中按所在块的原文位置归入章节。

## 知识点出现过的笔记

`GET /api/knowledge-map/points/{point_id}/notes` 返回 `PointNotes`。知识点不存在、属于他人或 id 格式无效时返回 404。

- `notes` 只含当前用户可读的 Markdown 笔记。来源笔记（`is_source: true`）排第一，正文已改写时仍可显示 `count: 0` 和空的 `sections`。其余按修改时间从新到旧排列。
- 每篇带 `task_id`、`title` 和命中总数 `count`。`sections` 按文档顺序给出 `section_id`（阅读器的 `sec=`）、标题 `title` 和本节次数 `count`。开头及笔记主标题下的命中用 `section_id: null` 和空标题。
- `UserNotes` 分批补建全文索引，用规范化术语里最长的非空白片段检索候选，兼查原文和全角写法。候选检索也会去除行内标记，链接地址可含一层括号。索引仍在补建时 `index_building: true`。服务复核最近的 40 篇候选正文，超出时 `truncated: true`。来源笔记单独保证读取，与候选去重。

## 关系抽取

1. `POST /relation-searches` 依次做归属检查（404）、同一范围在途任务查找（返回该任务，`existing: true`），然后取用户的笔记生成默认模型与 Endpoint，创建 `relation_extraction` 任务（`short_id` 为空，`result.workflow` 记 `scope_type`、`scope_id`、`model`、`provider`）并经 `dispatch_relation_extraction` 分发；分发失败任务置 `failed` 并答 500。同一范围的查找与建单在 `named_lock` 里进行，并发请求只产生一个任务。
   - `pending` 表示排队中。自创建起 24 小时内（`RECOVERY_WINDOW_HOURS`）同一范围的请求复用该任务。超过恢复窗口后可以发起新查找，查询旧任务状态或 worker 收到旧任务时，旧任务转为 `timed_out`。排队时可经 `POST /api/file_parser/task/{task_id}/cancel` 取消，取消成功后任务为 `cancelled`，即使随后送达也不会调用模型或产生用量。
   - `processing` 表示 worker 已开始处理。连续 30 分钟没有进度更新时，查询状态、读取建议或再次发起查找会将失联任务转为 `timed_out`，并返回可重试的 `error_message`。
2. worker 读范围内的笔记（`note` 读本篇；`course` 按学习顺序读至多 `MAX_COURSE_NOTES` 篇 Markdown 笔记），去掉图片引用，每篇至多 40000 字符、合计至多 150000；范围内的知识点是 `PointNames` 在这些文本里命中的在世知识点，至多 200 个（按首次出现顺序）。任何上限生效时 `sources_truncated: true`。任何一篇笔记或笔记列表读取失败时任务失败，不调用模型（不产生用量，原有建议不变）。
3. 知识点少于 2 个时任务直接完成，不调用模型、不产生用量，待确认建议保持原样。
4. 经网关 `get_chat_service` 调用模型：传 `attribution=CallAttribution("relation_extraction", task_id=task_id)`，网关按用途 `relation_extraction` 记录每次调用的用量。知识点与笔记用短编号 `P1…` / `N1…`，放在声明为只读资料的 JSON 数据块里；`response_format` 是 JSON schema，单次超时 180 秒。回复整体不可用（空、被截断、不是带 `relations` 数组的 JSON 对象）时带着原因再请求一次，两次调用各自记一条用量；仍不可用则任务失败；超时与网关错误直接失败。
5. 每条建议单独校验：编号已知且两端不同、种类与置信度（0–100 整数）合法、支持句非空且不超过 500 字符，并能用 `learning/source_match.locate` 在所引笔记原文里找到。保存的是原文切片；不合格的单条丢弃并计入 `dropped`。
6. `RelationService.save_suggestions` 用本次结果替换来自完整读过的笔记的待确认建议；被截断的笔记只更新本次再次找到的关系，知识点超出上限时所有笔记都按未读完整处理。已接受或已拒绝的关系保持原样（计入 `already_decided`）。
7. 模型回复解析校验完成后、进入保存事务前，模型回复（`items` 与 `tokens`）写入任务 `result` 的内部字段；重投或续跑时任务记录已有该回复便不再调用模型，直接校验并进入保存，完成后清空内部字段。建议与任务从 `processing` 到 `completed` 的转换在同一数据库事务提交；任务已取消、超时、被另一个 worker 完成或提交失败时建议与完成一起回滚。模型调用由网关记录用量，任务之后失败、取消或超时不会回滚已发生的用量记录；两个 worker 同时执行同一任务时各调用一次模型、各记一条用量，建议由任务转换事务保证只写入一次。

任务完成时 `result` 包含 `scope_type`、`scope_id`、`suggested`、`dropped`、`already_decided`、`point_count`、`note_count`、`sources_truncated`、`total_tokens`；内部字段 `paid_reply` 保存待复用的模型回复，任务完成后为 `null` 或不存在；`current_step` 依次为 `starting`、`reading_notes`、`finding`、`saving`、`completed`；失败时 `error_message` 是可读原因。

建议列表里的来源标题取自笔记列表的名称（与侧栏一致，不读正文）；名称是生成笔记的默认文件名 `note` 时，读这篇有建议的来源笔记，用它的 H1。标题临时读不到时用任务 id 标识来源。

## 文件

| 文件 | 职责 |
| --- | --- |
| `outline.py` | `parse_headings` 读出 Markdown 的 ATX 标题（跳过围栏代码），为每个标题生成与前端 `headingAnchorSlug`（`frontend/lib/headingAnchor.ts`）一致的锚点 slug：清理行内标记后的小写文本、空白连成连字符、重复标题追加出现序号；`section_at` 给出某个位置所属的标题。slug 就是 URL 的 `sec=`。 |
| `source.py` | `UserNotes` 通过 `list_user_notes` 读取笔记清单，通过 `kernel.note_source.UserNoteSource` 在调用者的命名空间严格读取 Markdown。对象存储读失败抛出 `StorageReadError`。`lesson_order`：学习顺序；`course_notes`：一门课程按学习顺序排列的 Markdown 笔记。 |
| `service.py` | `KnowledgeMapService` 提供 `note_map`、`point_notes`、`course_map`、`global_map`，读取知识点、已接受关系、课程与笔记。`note_map` 通过 `get_points` 读知识点定义，用 `list_match_suggestions` 匹配待决定建议，命中的用 `get_waiting` 读定义，并给出 `suggestions_enabled`。 |
| `models.py` | 响应模型包括 `NoteMap`、`NotePoint`（带 `definition`、`definition_source` 与 `source_url`）、`NoteSuggestion`、`PointNotes`、`CourseMap`、`GlobalMap` 及其节点与边；`NoteMap` 带 `suggestions` 与 `suggestions_enabled`。 |
| `routes.py` | 地图的 `/api/knowledge-map` 路由与 `get_map_service`。 |
| `relation_routes.py` | 关系抽取的两个路由：发起与读取建议。 |
| `relation_tasks.py` | 创建并分发 `relation_extraction` 任务；`find_in_flight` 按范围找在途任务，`expire_lost` 分别检查排队期限和 worker 的最后更新时间。 |
| `relation_job.py` | 三种运行时共用的 `run_relation_extraction(task_id)`：检查排队期限与终态，读范围、经网关调用模型、保存模型回复，在一个事务里保存建议并完成任务。 |
| `relation_search.py` | 上限常量、提示词（`SYSTEM_PROMPT`、`REPLY_SCHEMA`）、回复解析与逐条校验。 |

## 约定

- 节点 id 稳定：知识点用它的 UUID，课程用课程 UUID，章节用标题 slug；前端把它们放进 URL 的 `node=` / `sec=`，所以同一份数据反复请求得到相同的 id。
- 笔记地图与课程地图的边是 `{from_id, to_id, kind, source, confidence}`：`kind` 为 `prerequisite`（`from` 是先修）、`contains`（`from` 是整体、`to` 是部分）或 `similar`（无方向）；`source` 为 `manual` 或 `model`，`confidence` 是 0–100 的整数，手动关系为 `null`。全局图的课程边是 `{from_id, to_id}`，`to_id` 要求 `from_id`。节点的展示顺序由各自的位置（笔记里的出现顺序、学习顺序、课程 `sort_order`）决定。
- 学习顺序（决定“更早的笔记”）：用户在侧栏手动排过序的笔记（`sort_order` > 0）按该顺序在前，其余按修改时间从旧到新在后。
- 读取有上限，达到上限时在响应里标出：单篇笔记最多读 `MAX_EARLIER_NOTES`（25）篇更早的笔记（`earlier_truncated`）；课程地图最多读 `MAX_COURSE_NOTES`（40）篇（`notes_truncated`）。
- 笔记不存在、属于他人、已移入废纸篓或只有 HTML 时，笔记地图返回 404。课程不存在、属于他人或 id 格式无效时，课程地图返回 404。地图所需的笔记正文、笔记清单、论文归属或知识点暂时读不到时，全局异常处理器返回 503，恢复后可重试同一请求。课程中一篇笔记读取失败，整张课程地图返回 503。

## 接入

| 入口 | 用途 |
| --- | --- |
| `GET /api/knowledge-map/notes/{task_id}` | 单篇笔记地图：`sections`（按文档顺序列出除首个 H1 外的全部标题，主标题的直接子标题以 `parent_id: null` 作为根节点，知识点直接出现在主标题下时，对应的出现记录标为 `section_id: null`）、`points`（本篇出现的在前，按首次出现顺序；其后是 `in_note: false` 的先修；每项带 `definition`、`definition_source` 与 `source_url`）、`suggestions`（正文里标出的待决定建议及其出现位置）、`suggestions_enabled`、`edges`（指向本篇知识点的先修边，以及图中知识点之间的包含与相似边）、`earlier_truncated`。笔记不可见时返回 404，读取失败时返回 503。 |
| `GET /api/knowledge-map/courses/{course_id}` | 课程地图：`notes`（学习顺序）、`points`（含 `first_task_id` 与各笔记里的 `occurrences`）、`edges`（两端都在课程里的已接受关系）、`notes_truncated`。课程不可见时返回 404，读取失败时返回 503。 |
| `GET /api/knowledge-map/global` | 全局图：`courses`（含 `note_count`、`prerequisite_ids`）、`edges`、`uncategorized_note_count`。笔记清单读取失败时返回 503。 |
| `POST /api/knowledge-map/relation-searches` | `{scope_type: "note"\|"course", scope_id}` → 202 `{task_id, status, existing}`；他人或不存在的笔记与课程 404，笔记暂时无法读取 503，分发失败 500。同一范围已在排队或运行时返回原任务。 |
| `GET /api/file_parser/task/{task_id}` | 查看排队、执行进度与最终状态，超时后可重新发起查找。 |
| `POST /api/file_parser/task/{task_id}/cancel` | 取消查找。排队时取消不产生用量，运行中已发生的模型调用按实际用量记账。 |
| `GET /api/knowledge-map/relation-suggestions?scope_type=&scope_id=` | 来自范围内笔记的待确认建议，置信度从高到低：`{suggestions: [{version, kind, from, to, confidence, quote, note: {task_id, title}, blocked_reason}], running_task_id}`；`version` 随接受或拒绝一起送回；404 与 503 同上。接受与拒绝见 [learning](../learning/README.zh-CN.md) |

前端入口见 [HtmlNotes](../../../frontend/pages/HtmlNotes/README.zh-CN.md) 的 MindMap 面板与 [pages](../../../frontend/pages/README.zh-CN.md#courses) 的课程地图页。

## 验证

在 `backend-test` 容器内运行，命令前缀见[测试地图](../../../docs/testing.zh-CN.md)：

```bash
pytest tests/knowledge_map tests/notes tests/learning tests/cheatsheet
```

`test_outline.py` 覆盖标题 slug（重复标题、CJK、行内标记、围栏代码）；`test_service.py` 在内存里的笔记、知识点与课程上覆盖章节层级与知识点分组、知识点定义、待决定建议与 `suggestions_enabled`、阅读器里较长建议名称优先而地图保留正式知识点的匹配、更早笔记的标记与学习顺序、先修的 `reviewed` / `unmet`、其他课程与未归类笔记不算更早、读取上限、稳定 id、课程并集与全局图；`test_routes.py` 在真实数据库与对象存储上覆盖鉴权、归属 404、聚合、单篇地图的知识点定义与建议、单篇读取超时后重试、课程单篇读取失败和全局清单失败时的 503。`tests/notes/test_html_notes_api.py` 覆盖笔记清单与论文归属读取失败时的 503。`test_relation_search.py` 覆盖提示词数据块、截断与逐条校验；`test_relation_routes.py` 与 `test_relation_settlement.py` 把替身放在网关向上游发请求的 HTTP 层，真实网关完成授权、归因（漏传归因或成功调用记零金额时测试失败）、`usage_events` 与 `token_ledger` 记账，覆盖两种范围、三种关系、每次调用一条用量与一笔扣费、402、404、排队取消后零用量、超过恢复窗口的状态查询与迟到投递、运行中取消与超时、拒绝后不再出现、提交失败后重投复用已付费回复、已完成任务重复投递、失联 worker 的任务超时、自部署版记零金额不写账本；`test_relation_settlement.py` 在 SQLAlchemy 与 Data API 两个后端上验证这些结算行为；`test_relation_dispatch.py` 覆盖各运行时的分发。
