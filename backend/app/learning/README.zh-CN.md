# Learning

[English](README.md) · 简体中文

笔记里的术语成为用户的知识点：每个知识点有 0–100 的掌握度、答题证据与复习计划。笔记正文只对仍需关注的知识点做轻量高亮；识别、掌握度、排期与选择题和数值题的判分全部是确定性代码，知识点之间有先修、包含、相似三种关系，模型提出的关系由用户接受后生效。章末小测（Quick Check）的出题、开放题批改与知识点详细解释和从笔记[建议知识点](#建议知识点)共用网关。用户的定义和模型写的详细解释分别保存。路由在 `/api/knowledge`、`/api/progress` 与 `/api/quiz` 下。

## 文件

| 文件 | 职责 |
| --- | --- |
| `source_match.py` | 唯一的文本定位核心：`locate(source, needle, whole_word, ignore_case)` 先精确匹配，再经 NFKC 全半角、组合符与空白归一化匹配，返回原文偏移与方式；`find_terms(text, terms)` 一次正则扫描找出所有整词、不区分大小写的术语出现（同位置取最长术语）；`normalize_key` 是术语身份。整词边界只针对拉丁/希腊/西里尔字母，中文正文中的英文术语照常命中。 |
| `point_names.py` | `find_names(text, items, meanings)` 按名称和别名匹配知识点或建议。`is_abbreviation` 和 `is_common_word` 识别需要[按笔记判断含义](#建议知识点)的名称。`merge_aliases` 为每个知识点保留最多 8 个别名。匹配、进度、小测、知识地图、速查表与复述共用 `service.py` 的 `PointNames`。 |
| `mastery.py` | `compute_mastery`：最近 5 次作答按新旧权重 `(0.5, 0.7, 0.85, 0.95, 1.0)` 加权，再受证据上限约束（1 次长期证据最多 50，2 次最多 80，达到 100 至少 3 次）；距上一次计入证据不足 6 小时的作答不计入长期证据（`consolidated_times`）。`WEAK_BELOW`（60）与 `MASTERED_AT`（100）是 `mastery_level(mastery)` 的分档界线，返回 `MasteryLevel`：低于 `WEAK_BELOW` 为 `low`（详细解释），低于 `MASTERED_AT` 为 `partial`（简介），达到 `MASTERED_AT` 为 `mastered`（正文不高亮直到复习到期）；速查表共用 `WEAK_BELOW`。 |
| `scheduling.py` | 复习阶梯 `INTERVAL_DAYS`（memory 0/1/3/7/14/30/60 天，concept 3/7/14/30，procedure 3/7/14，design 同 concept）；`advance` 按 again（回到第 0 级）、hard（重复当前级）、good（升一级）、easy（升两级）排下次复习；`after_answer` 对 6 小时内的成功重复不推进；`needs_attention` 是正文是否高亮的唯一判定（未掌握或复习到期）。 |
| `grading.py` | `grade_choice`（标签集合相等，忽略顺序、大小写、全半角）与 `grade_numeric`（解析可选正负号（含 Unicode `−`）、千分位或普通小数、分数（`a/b`、`½`）、`e`/`E` 指数与科学计数（系数可选，`x`、`×`、`*` 或 `·` 连接 `10`，后接 `^`、`**`、上标或花括号次幂，指数绝对值至 300），全角数字与标点折叠为半角；单位经 NFKC 归一化，常见 SI 单位可换算，单位不兼容判 `unit_mismatch`；数值按 `Fraction` 精确比较，`decimals` 两侧四舍五入（半数远离零）后比较，`tolerance` 允许绝对误差；数字后继续接算式（如 `2×100`、`2 100`）或其他无法解读的写法判 `unparseable_answer`）；`grade_closed` 是作答入口：空答案判错，选择题按分隔符拆标签，数值题里不带单位的数按答案键的单位读（题干与输入框展示该单位）；`key_unit` 取答案键的单位；`question_fingerprint` 给出题目的身份（同知识点、同来源、同题干、同答案相同），存储按它判定复述题。答案键不可用抛 `GradingInputError`。 |
| `explanations.py` | `PointExplanations` 每个知识点有两把命名锁：写作锁经 `share_attempt` 让同时到达的请求共用一次模型调用及其结果或失败；文件锁只在读写解释文件时短暂持有，写作期间可以恢复旧版、合并、删除和清理历史。合并时按 id 顺序同时持有目标与来源的锁；经 `UniversalFileHandler` 读写用户目录下的 `knowledge/explanations/<explanation_key>.json`。每次新建知识点都会分配独立的随机 UUID，废纸篓恢复与导入重新激活同一行时沿用原键。文件含递增的 `revision`、当前版 `current` 与 `earlier` 列表（最新在前，每项带 `replaced_at`），每版记录 id、Markdown 正文、模型、生成时间和 `point_version`。重新生成把当前版放进 `earlier` 头部；换回把 `earlier` 第一项升为当前版并把换下的当前版放到 `earlier` 末尾，连续换回会走遍各版再回到最新。账户清理由 `kernel/retention.py` 按每项的 `replaced_at` 执行 7 天与配额策略。`list_earlier` 先补存本机较新的副本，按旧版 JSON 的 UTF-8 字节数计量。知识点进入废纸篓后，解释文件整体计入，旧版只算一次。`prune_earlier` 在知识点锁内复核文件键、条目 id 和换下时间，一次移除同一文件内待清理的旧版，保留当前版。生成用知识点自己的内容，调用模型前经 `UniversalFileHandler.reserve_local_space` 在同目录写入现有文档大小加 64 KiB 的真实字节，空间不足时不调用模型，保存前释放；上传失败后同机重试优先补存本地较新的结果。生成、换版与删除只操作解释文件。生成提示词要求写中文 200–300 字或英文 120–200 词的 Markdown 讲解：知识点已有定义时读者已经看过，从用法写起、不复述定义；没有定义时首行用一两句话说清它是什么，单独成段；随后写两段，每段前用独占一行的加粗小标题（中文 `**怎么用**` 和 `**例子**`，英文 `**How to use it**` 和 `**Example**`），第一段讲它解决什么问题、怎么运作或怎么用，第二段给数字或步骤写完整的具体例子，数学公式用 `$…$`。提示词只写所请求语言的字数和小标题，未指定语言时说明两种。保存时在整行只有加粗文字的行后补一个空行，使小标题单独成段。响应带 `summary`，为当前正文按空行分段、跳过以 `#` 开头的标题行和整行只有加粗文字（`**…**` 或 `__…__`）的小标题行后的第一段（没有这样的段落时为空串）；保存的文件格式保持原样。 |
| `models.py` | `KnowledgeKind`、`Grade`、`ErrorCause`（结构缺口、理解偏差、应用错误、元认知错误）、`QuestionType`、`MasterySource` 与 `KnowledgePoint`、`AnswerRecord`、`MatchPoint`（匹配所需的精简列，不含定义）数据类。`KnowledgePoint.version` 是术语、类型、定义与所属课程的内容指纹（SHA-256 前 32 个十六进制字符），编辑靠它发现内容已被别处改过，作答、复习与掌握度变化时保持原值，表里没有对应的列；`content_version` 只含术语、类型与定义，供详细解释和复习卡片判断内容是否变化。`explanation_key` 仅供内部定位文件。`KnowledgePoint` 与 `AnswerRecord` 的 `writer` 为可选的 `OpContext`，`writer_columns` 和 `stored_writer` 负责与存储列互转。 |
| `card_import.py` | CSV / Anki 文本卡片解析：`decode_import` 接受 UTF-8（含 BOM）；首行是 `#separator`、`#html`、`#notetype`、`#deck`、`#columns` 或 `#notetype column` / `#deck column` / `#tags column` / `#guid column` 等 Anki 元数据时跳过，按 `#separator` 声明或引号外的制表符/逗号检测分隔符，并按声明的额外列映射出正面、背面与标签；`#columns` 中的 `kind`、`course`、`course_id` 列分别读入类型和课程名、课程 id，`ParsedCards.has_kinds` 与 `has_courses` 标明文件带有这些列；普通两列/三列为 `term, definition[, tags]`，空术语或空定义（文件带 `kind` 列时定义可为空）、列数越界、含 NUL 字节、超长字段、未知类型、同术语不同内容按行报错，同文件完全重复的行标记 `duplicate`；上限 `MAX_IMPORT_BYTES`（16 MiB，16,777,216 字节）、`MAX_IMPORT_ROWS`（2000）、术语 256 字符、定义 2000 字符、标签 512 字符，超限抛 `ImportTooLargeError` / `ImportInputError`。解析按严格 CSV 规则进行：引号没有闭合或闭引号后还有字符时整份文件以 `ImportInputError` 拒绝，消息写明该条记录在文件里的起始行号，多行引号字段和跳过 Anki 元数据头后的行号都按原文件计。 |
| `card_export.py` | `export_cards(points, course_names)` 生成可被 `parse_cards` 原样导入的 UTF-8 CSV：文件头为 `#separator:Comma`、`#html:false`、`#columns:front,back,tags,kind,course,course_id`，行按 `term_key` 排序，字段全部加引号，`course` 写课程名、`course_id` 写课程 id，找不到课程时两列都为空串。 |
| `answer_log.py` | `AnswerLog.search(user, point_id, wrong_only, limit, offset)` 读取用户在世知识点的作答，最新在前并包含已作废的作答；`LoggedAnswer` 带术语与 `counts_toward_mastery`（未作废且晚于 `reset_at`），每页最多 `MAX_PAGE`（20）条，返回匹配总数。 |
| `review_stats.py` | `summarize_reviews(counts, today)`：按用户时区自然日生成截至今天的 365 天 `ReviewDay`，计算 `current_streak`（允许今天尚未复习时从昨天起算）、`longest_streak` 与窗口内总复习数。 |
| `relations.py` | 知识点关系的类型、存储接缝与每一种写入的规则。`RelationKind`：`prerequisite`（`to` 要求 `from`）、`contains`（`from` 是整体、`to` 是部分）、`similar`（无方向，较小的 id 存为 `from`，`RelationKey.of` 归一化）；`RelationState`：`suggested`、`accepted`、`rejected`；`RelationSource`：`manual`、`model`。一条关系的全部生命周期是 `(from_id, to_id, kind)` 上的一行，所以被拒绝的建议不会再次出现。`RelationStore` 协议：`list_rows`（不带支持句；默认两端都在世，`include_trashed` 供成环与上限检查读全部边）、`list_relations`（带支持句，按知识点或来源笔记筛选）、`latest_trash_ids`（在写事务内按关系键的传入顺序读取用户仍可撤销的最近一次删除 id）、`update`（锁定用户的在世知识点、读出全部关系、由 `decide` 给出 `RelationChange`、写入后以打开的事务和 `decide` 的结果运行 `confirm` 再提交，`confirm` 在该事务里写的内容与关系一起提交或一起回滚；回调抛出的异常原样传出并回滚，存储失败抛 `KnowledgeStoreError`；给出 `trash_id` 时一并锁定那条已删除的关系，作为 `trashed` 交给 `decide`）。读出的每行带 `version`：置信度、来源笔记与支持句的指纹。`plan_merge` 把来源知识点的关系（含废纸篓里的）改接到目标：两点之间的关系消失；两行落在同一键上时已接受胜过已拒绝、已拒绝胜过待确认，同级保留目标的那行；先修与包含各自无环，合并会造成环时抛 `RelationCycleError`。上限 `MAX_RELATIONS_PER_USER`（3000 行）、`MAX_PREREQUISITES_PER_POINT`（50）、支持句 `MAX_QUOTE_CHARS`（500 字符）。 |
| `relation_service.py` | `RelationService`：每个写入是 `RelationStore.update` 里的一条规则，检查与写入看到同一份加锁数据。整组替换先修（基线过期且目标集合已生效时只读回移除关系的废纸篓 id，当前集合与基线、目标均不同时抛 `StalePrerequisitesError`；留下的边保持来源与支持句，新边为手动，手动加边覆盖同键的待确认或已拒绝行，移除的边进废纸篓）、删除已接受关系（进废纸篓，返回 trash id）、恢复（`restore_relation`：两端须在世，重新检查成环与上限，取代同键的待确认或已拒绝行；放不下时抛 `RestoreRefusedError`，关系留在废纸篓）、待确认建议（按置信度从高到低，附 `blocked_reason`：`cycle` / `too_many_prerequisites`，与接受时一样按含废纸篓知识点在内的全部已接受边判定）、逐条接受与拒绝（先修与包含按置信度逐条校验成环，其余照常写入；不再待确认或 `version` 与调用方看到的不同的键归入 `stale`）、保存一次抽取的结果（替换来自完整读过的笔记的待确认建议，已决定的关系保持原样，超出上限时保留置信度最高者，`confirm` 抛错时什么都不写）。两个上限按写入后的实际行数计算：待确认、已拒绝和指向废纸篓知识点的行都计入，已超限的数据可以减少或等量替换。 |
| `sqlalchemy_relations.py` | `SqlAlchemyRelationStore`，以及供知识点合并在同一事务里调用的 `lock_relations` 与 `apply_relation_change`。 |
| `relation_trash.py` | `knowledge_relation_trash` 的移入、锁定读取、按关系键批量查询删除记录、移出与合并改接。两个存储共用一份 SQL，`latest_trash_ids` 按用户和保留期筛选，每个键取 `deleted_at` 最新的一条；列表、到期清理与永久删除由[废纸篓](../notes/README.zh-CN.md#废纸篓)负责。 |
| `relation_routes.py` | 关系与先修的 `/api/knowledge` 端点、`get_relation_store`（按 `PERSISTENCE_BACKEND` 选择存储）与 `get_relation_service`。 |
| `store.py` | `KnowledgeStore` 协议（`record_answer` 的 `close=` 在记录证据的同一事务里关闭对应的小测题）：所有方法限定 `clerk_user_id`，他人的知识点与废纸篓里的知识点等同不存在；`search_points(user, PointQuery)` 返回一页 `PointSummary`（定义只带前 `DEFINITION_EXCERPT_CHARS`（160）个字符，附最近作答时间）与匹配总数，`PointQuery` 的文本匹配是术语或定义的不区分大小写子串（`like_pattern` 转义 `%` 与 `_`），可按类型、掌握度区间、复习到期与课程（`course_id`，或用 `outside_courses` 选不属于这些课程的点）筛选，返回行带 `course_id`，按术语、掌握度、下次复习、最近作答排序（缺失值总在最后）；`create_point` 只插入新知识点：持有同一归一化术语的知识点（含废纸篓里的）保持原样并抛 `TermTakenError`（带持有者与 `trashed`），在世且 id 等于本次 `point_id` 的持有者视为重试、原样返回，达到 `limit` 抛 `PointLimitError`；`update_point` 在锁定知识点的事务里依次处理：要写的内容已是当前内容则返回 `PointEdit(point, None)`、`base_version` 过期抛 `StalePointError`（带最新内容）、改名撞上已被持有的术语抛 `TermTakenError`，写入后把改动字段记成一条编辑记录并返回 `PointEdit(point, change_id)`，`course_id` 用 `UNSET` 区分保留与显式清空；`delete_points` 把列出的在世知识点移入废纸篓并返回实际移入的 id（行、作答与关系保留给恢复，到期由废纸篓清理），`restore_points` 在保留期内的废纸篓知识点恢复为在世并返回实际恢复的 id，`trashed_point` 读取指定用户的废纸篓知识点；`import_points` 在一个事务里锁定各术语的持有者并与 `expected`（计划时的持有者）核对，新建或更新每一行、从废纸篓恢复被更新的行，再写 `ImportReceipt` 回执；输入 `term_key` 必须唯一，任一行失败整批回滚，持有者有变化或回执编号已存在抛 `ImportChangedError`；返回 `ImportCounts(created, updated)`，恢复的行计入 `updated`；`import_receipt` 读取一次确认的回执；`merge_points` 在一个事务里锁定用户的知识点、写入调用方的 `MergePlanner` 对关系给出的 `RelationChange`、在写入前记录合并快照、把来源的作答转给目标并按目标重算这些作答的题目指纹、把来源的小测题目改挂到目标、补齐目标缺失的 `source_task_id`，在 `adopt_explanation=True` 时把来源的解释文件键交给目标，再删除来源，返回 `PointEdit(target, change_id)`；`explanation_key` 在删除行前返回知识点当前的文件键，含废纸篓中的行；`change_state` 在同一事务内锁定知识点，把当前行交给 `decide`，再写回返回的 `PointState`，供手动标记、重置与撤销共用；`get_answer` 按用户和作答 id 读取在世知识点的作答（含已作废的作答），供提交去重。`record_answer` 在一个事务里锁定知识点、读取 `AnswerHistory`、由调用方给出的 `decide` 算出新作答与状态（`PointState`）并写入，同一知识点的并发作答依次生效；`void_answer` 按 `voided` 在同一锁内给作答写或清空 `voided_at`，同一事务给引用这条作答的小测题写或清空 `voided_at`，只把未作废的作答读进 `AnswerHistory`，由 `decide` 重算掌握度，重复操作幂等（`changed=False`），知识点不存在返回 None、作答不存在抛 `AnswerNotFoundError`。`AnswerHistory` 只含掌握度算法需要的内容：重置之后且未作废的最近 `EVIDENCE_LIMIT`（200）条作答的 `(answered_at, correct)`，以及按题目指纹判定的 `restated`；`answered_points` 返回给定知识点中有有效作答（未作废且晚于 `reset_at`）的集合，`counted_answers` 按点批量读取最新 `limit` 条有效作答（旧的在前）；`list_answers` 返回最新 `ANSWER_PAGE_LIMIT`（20）条并标注 `truncated`；`list_match_points` 只读匹配所需列；`list_due_points` 找出 `deleted_at IS NULL` 且 `next_review_at` 已到的知识点（可按 `course_id` 过滤，按到期时间、术语排序，最多 `limit`）；`list_new_points` 找出 `deleted_at IS NULL` 且 `next_review_at IS NULL` 的新卡（可按 `course_id` 过滤，按 `created_at`、术语排序，最多 `limit`）；`term_holders` 按归一化术语批量查持有者（含废纸篓里的）供导入做计划；`record_review` 在一个事务里锁定知识点并写入 `knowledge_reviews`，按评分前的 `next_review_at` 记录 `was_new`，同一 `review_id` 重复提交时同一用户、同一知识点、同一评分返回已存结果（`created=False`），跨用户抛 `ReviewNotOwnedError`，知识点或评分不同抛 `ReviewConflictError`；评分前由调用方的 `decide` 核对卡片版本（`CardChangedError`），新卡在用户级咨询锁内检查请求时区当天引入的新卡数（`DailyLimitReachedError`）；`review_days` 只按 `clerk_user_id` 聚合复习记录（知识点被永久删除后 `point_id` 为 NULL，历史仍计入），`new_cards_introduced` 统计 `[since, until)` 内 `was_new` 的复习行数。这些上限使每次读取都远小于 Data API 的 1 MiB 响应上限。 |
| `sqlalchemy_store.py` | `SqlAlchemyKnowledgeStore`（本地 Compose 与 Railway）：知识点读写带 `deleted_at IS NULL`，按 id 读取与恢复废纸篓行是显式例外；与 Data API 共用 `point_changes.py` 的改动记录和 `answer_log.py` 的作答日志 SQL，课程筛选支持 `course_id` 与 `outside_courses`，批量删除与恢复只处理传入 id，编辑写编辑记录，合并前写合并快照。 |
| `service.py` | `KnowledgeService`：知识点新建（`create_point`，知识点 id 由用户、`submission_id`、归一化术语、类型、定义与可选的 `course_id` 推导，重试找到自己建的知识点）、分页检索（`search_points`）、按版本编辑（`update_point`，返回知识点与可撤销的 `change_id`，废纸篓里的点抛 `PointInTrashError`）、批量修改（`update_points` 改类型或课程并记编辑记录）、单个与批量删除（`delete_points` 返回实际移入与缺失的 id）、恢复（`restore_points` 返回实际恢复与缺失的 id）、合并（`merge_points`：关系按 `plan_merge` 改接到目标，目标保留自己的掌握度与复习计划，来源的作答作为证据并入，来源的小测题目改挂到目标，仅在目标缺少解释且来源有解释时接收来源的文件键，返回知识点与可撤销的 `change_id`）、撤销改动（`undo_change` 撤销编辑或合并记录，合并撤销先持两点的解释锁）、仍可撤销的最近编辑（`undoable_edits`）、导出（`export_points` 返回全部或所列的在世知识点与缺失 id）、作答日志（`list_answers` 返回在世知识点的作答与总数）、作答（`submit_answer` 用用户 id 和 `submission_id` 推导作答 id，核对重复提交的内容，首次提交经 `record_answer` 写入带判定结果 `verdict` 和写入者的证据）、作废或恢复计入作答（`void_answer` 按 `voided` 重算掌握度，手动已掌握标记保持不变）、手动调整与撤销掌握度（`mark_mastered`、`reset`、`undo_mastery`）、正文匹配、复习会话（`due_reviews` 返回到期卡片和当天新卡：到期卡片按到期时间排序、`limit` 封顶；新卡是 `next_review_at IS NULL` 的知识点，按创建时间排序，课程过滤同样生效，按请求时区的自然日最多引入 `NEW_CARDS_PER_DAY`（20）张，评分过的今日新卡消耗名额；每张卡片生成 `review_id`、`card_version` 与 `is_new`；`grade_review` 核对请求的 `card_version`（卡片已变抛 `CardChangedError`），用 `scheduling.advance` 排期并保留掌握度与重置字段，新卡评分在用户级锁内检查请求时区当天名额（用满抛 `DailyLimitReachedError`））、复习统计（`review_stats` 用 `zoneinfo.available_timezones()` 白名单校验 IANA 时区并排除 `localtime` / `posixrules` / `Factory`，按本地日汇总 365 天）与卡片导入（`import_cards` 解析文件，有 `course_id` 时全部行进入该课程，否则按文件里的 `course_id`、再按去首尾空白后唯一同名的课程归课，找不到的新知识点归为无课程、已有知识点保留原课程，未匹配的课程标签列入 `unknown_courses`，文件没有课程列且没有 `course_id` 抛 `InvalidInputError`；按 `on_existing` 给每行定状态并逐行报错，预览列出全部行（上限 2000）并返回 `plan_version`、`unknown_courses` 与每行课程、类型；确认带 `import_id` 与 `plan_version`，经 `import_points` 一次写入恰好预览过的行，计划变化抛 `ImportPlanChangedError`，同一编号重发返回回执、内容不同抛 `ImportIdReusedError`，见[复习、统计与导入](#复习统计与导入)）；掌握度、判分、排期与存储在这里汇合。 |
| `knowledge_backend.py` | `get_knowledge_store` 按 `PERSISTENCE_BACKEND` 选择 SQLAlchemy 或 Data API 存储，`get_knowledge_service` 据此构建 `KnowledgeService`，`get_answer_log` 与 `get_change_store` 分别按后端构建作答日志和改动记录存储。 |
| `point_changes.py` | `knowledge_changes` 的编辑与合并改动记录及撤销，两套存储共用 SQL。`record_edit` 保存每个知识点的改动字段前后值并清理该用户过期的编辑记录；`record_merge` 在合并写入前快照来源行、关系、作答、复习、小测题、扫描记录与目标字段；`PointChangeStore.update_points` 批量改类型或课程并记一条编辑记录，`undoable_edits` 返回某点在保留期内、改过该点且当前仍可撤销的编辑记录（记录里该点 `after` 的每个字段都等于知识点当前值，知识点在世，按改动时间最新在前，最多 5 条；只取该点自己的一项与改动涉及的点数，整条 payload 留在数据库），`undo` 处理两类记录：编辑撤销在锁定知识点后只还原当前仍等于改动后值的字段，删除原记录并写一条反向编辑记录供再次撤销；合并撤销恢复来源行、原关系与关系废纸篓、作答与复习归属、目标别名/来源笔记/解释键、扫描记录，并按作答重算掌握度，冲突为 `target_missing`、`term_taken`、`merged_again` 或 `relation_cycle`，成功后不写新记录；记录保留 `RETENTION_DAYS`（7）天，撤销成功即删除。 |
| `knowledge_change_operations.py` | 登记批量修改、删除、恢复、合并、撤销、导出与作答日志相关的 Operation：`knowledge.bulk_update`（`write`、幂等、`undo="change"`）、`knowledge.delete`（`write`、幂等、`undo="trash"`）、`knowledge.restore`（`write`、幂等、`undo="none"`）、`knowledge.merge`（`write`、非幂等、`undo="change"`）、`knowledge.undo`（`write`、非幂等、`undo="change"`）、`knowledge.export`（`read`、幂等、`undo="none"`）、`knowledge.list_answers`（`read`）与 `knowledge.void_answer`（`write`、幂等、`undo="void"`）。批量请求最多 `MAX_BULK_IDS`（2000）个 id，无效或已不在目标状态的 id 按输入顺序列入 `missing`，其余照常完成；`undo_change_for` 合并撤销前先持两点的解释锁，撤销编辑返回新的 `change_id` 并可再次撤销；导出使用 `knowledge-points-YYYYMMDD.csv` 文件名。 |
| `knowledge_previews.py` | 为 `knowledge.update`、`knowledge.create`、`knowledge.bulk_update`、`knowledge.delete`、`knowledge.restore`、`knowledge.merge` 和 `knowledge.undo` 生成提案预览：更新与批量更新显示术语、类型、课程和定义的 unified diff（批量最多 `MAX_BULK_SECTIONS`（20）段），删除与恢复列出术语（最多 `MAX_TERM_LINES`（50）行），合并显示目标加分来源到目标的 diff，编辑撤销显示改动后到改动前的 diff，合并撤销显示 `来源 → 目标` 名称；创建同名知识点时先显示同名知识点与拟建内容的 diff，并带 `notice`：持有者在废纸篓为 `term_in_trash`，否则为 `term_exists`。 |
| `knowledge_operations.py` | 登记 `knowledge.match`、`knowledge.list`、`knowledge.get`（`knowledge:read`）和 `knowledge.create`、`knowledge.update`、`knowledge.decide_suggestion`、`knowledge.explain`、`knowledge.restore_explanation`、`knowledge.record_answer`、`knowledge.suggest_from_note`（`knowledge:write`），定义输入与响应；`knowledge.list` 支持 `course_id` 筛选，`knowledge.get` 返回还能撤销的最近改动 `changes`，`knowledge.update` 可改课程且返回 `change_id`（`undo="change"`），`knowledge.create` 可带 `course_id`；创建与编辑冲突返回 409，`details` 带 `reason` 与 `point`。 |
| `routes.py` | `/api/knowledge` 下的 `POST /match`、`GET /points`、`GET /points/{point_id}`、`POST /points`、`PATCH /points/{point_id}`、`DELETE /points/{point_id}`、`POST /points/bulk-delete`、`POST /points/bulk-restore`、`POST /points/bulk-update`、`POST /points/{point_id}/merge`、`POST /changes/{change_id}/undo`、`POST /export` 和 `GET /answers` 分别调用对应 Operation，写冲突的响应体为 `{"detail": {message, reason, point}}`。详细解释、作废作答与掌握度端点见[接入](#接入)。复习会话、统计与 multipart 导入端点见下文“复习、统计与导入”。 |
| `completion.py` | 完成度模型（纯函数）：`chapter_completion`、`aggregate`、`assess_point`、`effective_mastery`，常量 `READ_DONE_AT`、`WEIGHTS`、`UNVERIFIED_CAP`、`DONE_AT`、`AT_RISK_WINDOW`、`DECAY_FLOOR`；`chapter_completion(..., manual_complete=True)` 把章节完成度记为 1.0、状态 `done`，`to_verify` 仍按作答证据判断；公式见下文“学习进度”。 |
| `chapters.py` | `split_chapters(markdown, fallback_title)`：按二级标题把 Markdown 切成编号 0..n-1 的章节（最多 60 章，标题按 Markdown 行内规则去掉强调等标记，代码与公式内容保留原符号，公式保留定界符，折叠空白后最多 200 字符）；没有二级标题的笔记是一个整体章节。二级标题是缩进至多 3 个空格的 `## ` 行，或下一行是短横线下划线的段落（一级标题同理，下划线是等号）；代码、行间公式、HTML 块、列表、引用和表格里的内容不开章节，没有文字的 `##` 不计。标题切分样例见 `tests/learning/chapter_heading_cases.json`，两端可能数出不同章数的样例见 `tests/learning/chapter_count_cases.json`。`note_chapters`（读正文前 `MAX_NOTE_CHARS` = 300000 字符）与 `chapter_terms`（章节标题和正文里出现的术语）供进度与小测共用。 |
| `progress_merge.py` | `merge_report` 先将 `ReadBatch` 中匹配已存正文的读数合并到原章，再按 `NoteStructure` 归章，最后合并新正文的读数。`baseline` 保存首次归章时有正文依据的旧章节。`reset_reading` 清空全部读数和手动标记并保留章节结构。`set_complete` 核对正文摘要和章数后按章节序号设置或清除手动标记。 |
| `progress_store.py` | `ProgressStore` 按用户和任务读写进度。`NoteProgressRecord` 含章节汇总 `ChapterRecord`，`NoteProgressState` 还包含独立的 `ReadRecord` 和归章依据。`update` 在事务中锁定笔记进度行，读取状态并写回纯回调 `change` 返回的状态。返回 `None` 时结束事务，并发首次插入冲突时可再调用一次。 |
| `sqlalchemy_progress_store.py` | `SqlAlchemyProgressStore` 和 [Data API 实现](../persistence/README.zh-CN.md) 复用调用方的命名锁事务，按变化写入章节汇总与独立读数。`list_note_progress` 仅读取笔记与章节汇总，Data API 每批最多 4 篇。`delete_note` 清除这篇笔记的三张进度表记录。 |
| `progress_service.py` | `ProgressService.save_reading` 合并阅读上报。刷新时从正文提取章节和每章最多 40 个知识点，并在笔记写锁内完成进度和小测归章。`reset_reading` 和 `set_chapter_complete` 校验归属后在进度行锁内更新。`note`、`course` 和 `courses` 通过 `QuizStore.chapter_results` 取得小测成绩。一次请求最多汇总 300 个课时，复习队列最多 20 条。 |
| `progress_operations.py` | 登记 `progress.get`（`progress:read`），按当前用户与 `task_id` 读取单篇笔记进度，供 `GET /api/progress/notes/{task_id}` 调用。论文进度由 `GET /api/progress/papers/{paper_id}` 调用 `progress.get_paper`（`progress:read`），`PUT /api/progress/papers/{paper_id}/reading` 调用 `progress.report_paper_reading`（`progress:write`）。两者核对论文归属与在库状态，上报标记已打开并保存历次 `furthest_fraction` 的最大值。 |
| `progress_routes.py` | `/api/progress` 路由与 `get_progress_store` / `get_progress_service`；`UserNotes` 适配器复用 `kernel.note_source.UserNoteSource`（以 `strict=True` 读笔记正文，对象存储读取失败走 `StorageReadError` 返回 503，真实缺失仍为 404）、课程存储、`note_store.note_lock` 和 `note_store.text_at`（按时刻取可信正文）。阅读上报与完成标记的字段见[学习进度](#学习进度)。 |
| `quiz_store.py` | `QuizStore` 协议与题组、题目、结案（`Settlement`）数据类。每章保留最新一套题和最新一套仍在计分的题（有已作答且 `voided_at` 为空的题目）；题目只结案一次（作答或看答案）；作废作答证据时在同一事务给对应题目写 `voided_at`，知识点永久删除后该题仍不计分；`chapter_results` 取每章最新一套有计分题组的对错数，已作答且 `voided_at` 为空的题目才计入。 |
| `quiz_backend.py`、`sqlalchemy_quiz_store.py` | `get_quiz_store`（按 `PERSISTENCE_BACKEND` 选择）与 SQLAlchemy 实现；Data API 实现是 [`persistence/quiz.py`](../persistence/README.zh-CN.md)。 |
| `model_call.py` | `note_generation_model` 为小测和详细解释解析 `note_generation` 用途默认 Profile 的模型与 Endpoint 并检查权限。`call_model` 经网关补全一次（默认超时 50 秒，可另传整次调用的截止时刻 `deadline`），以 `purpose`、`plugin`、`task_id` 归因，权限与用量事件由网关统一处理；`parse_json_object` 从回复里取 JSON（非法转义如 `\alpha` 按字面反斜杠补全后再解析），`tagged_data` 把不可信文本放进它自己闭合不了的标签。 |
| `quiz_generation.py` | 出题的提示词与回复校验（纯函数）。 |
| `quiz_arithmetic.py` | `evaluate`：用白名单 `ast` 遍历计算模型给数值题写的算式（`+ - * / **`、括号、`sqrt`、`log`、`log2`、`log10`、`exp`、`sin`、`cos`、`pi`，最多 500 字符，中间值与结果都是有限浮点数）。 |
| `quiz_judge.py` | 开放题批改的提示词与证据校验（纯函数）。 |
| `quiz_placement.py` | 题组与阅读进度归属哪一章（纯函数）：`Placeable` 是两者的公共形状；`chapter_digest` 遍历 Markdown 解析结果，文字去掉全部空白，行内代码、代码块与公式保留原符号和内容，链接记录目标地址，图片与 `<img>` 标签去掉，其余 HTML 文字去掉空白后保留，结果带 `2:` 前缀后取 SHA-256；旧版摘要由 `legacy_digests.py` 重建，旧题组在这篇笔记下次归章时换算一次，题组原文摘要与章节目录一起升级为新版；`title_mark` 是标题的短摘要；`outline_of` 给出整篇笔记的章节目录；`place` 只在唯一确定是同一章时归位（正文相同；标题相同且同名章数没变、其他同名章都在原位；标题和正文都换时其他每一章都在原位），其余没有章节。 |
| `legacy_digests.py` | 按旧版规则重建已存章节目录：`legacy_title` 去掉强调与链接等标记，`legacy_digest` 去掉图片、列表符号和转义，再去掉 `*`、`_`、反引号和 `~` 以及全部空白；`is_legacy` 以 64 位长度识别旧摘要；`UpgradedOrigin` 标记一次升级归位，使章节目录与题组、进度记录的原文摘要一起更新为新版。 |
| `quiz_service.py` | `QuizService`：读取各章当前题组、出题、作答、看答案。 |
| `quiz_routes.py` | `/api/quiz` 路由与 `get_quiz_service`，通过 `model_call.note_generation_model` 选择模型。 |
| `suggestions.py`、`suggestion_store.py` | 建议、`MatchSuggestion`（id、term、term_key 与别名）、每篇笔记的抽取记录与百科条目的数据类，以及读写它们的 `SuggestionStore`：`list_match_suggestions` 只读待决定建议的轻量匹配列，对关闭标注的笔记（`enabled`）返回空，正文和导图因此同时不显示建议，`get_waiting` 为命中的 id 读定义，`scan`、`set_enabled` 与 `NoteScan.enabled` 保存每篇笔记的自动标注选择（没有记录按打开）。两种持久化后端共用一份 PostgreSQL SQL。 |
| `term_extraction.py` | 抽取的纯函数：切段与增量判断、提示词、回复校验、与已有知识点归并、条目核对。 |
| `encyclopedia.py` | `lookup(titles, chinese=, store=)`：按精确标题批量查 Wikipedia，取条目首句与链接，中文首句转成简体；结果存共用缓存 `term_lookups`，90 天后重查。 |
| `suggestion_tasks.py`、`suggestion_job.py` | `request_scan` 判断一篇笔记是否需要抽取并创建 `term_extraction` 任务；它在调用模型前判断这篇笔记的自动标注选择（`suggestions_enabled`、`disable_suggestions`），关闭时返回 `off`，`enable=true` 打开选择；`run_term_extraction` 是三种运行时共用的任务入口。 |

Data API 实现是 [`persistence/knowledge_points.py` 与 `knowledge_relations.py`](../persistence/README.zh-CN.md)；表 `knowledge_points`（含 `course_id` 索引与 `tags` 长度 CHECK）、`knowledge_answers` 由 `persistence/sql/0014_knowledge_points.sql` 与 Alembic revision `d0e1f2a3b4c5` 创建，`knowledge_points.course_id` / `tags` 与复习记录表 `knowledge_reviews`（`id` 主键、可空 `point_id` 外键 `ON DELETE SET NULL`、`clerk_user_id`、`grade`、`reviewed_at`、`review_step`、`next_review_at`、`was_new` 及 CHECK 与索引）由 `0032_knowledge_reviews_and_import.sql` 与 revision `d1e2f3a4b5c6` 添加；`knowledge_answers.voided_at` 由 `0041_checkpoints_retention.sql` 与 revision `b9c0d1e2f3a4` 添加，作废作答保留在历史中但不再计入掌握度与题目复述判断；知识点被废纸篓永久删除后复习记录保留且 `point_id` 置空，连续天数与热力图历史不变；关系表 `knowledge_relations`（主键 `(from_id, to_id, kind)`、`to_id` 索引、两端外键 `ON DELETE CASCADE`；`state`、`source`、`confidence`（0–100）、`quote`、`quote_task_id`、`created_at`、`updated_at`；CHECK 覆盖自环、三个枚举、`similar` 的 `from_id < to_id`、数值与长度范围，以及 `model` 行三项来源齐全、`manual` 行三项为空）由 `0046_knowledge_relations.sql` 与 revision `a3d5e7f9b1c2` 创建，两条迁移先对 `knowledge_point_prerequisites` 取独占锁再复制，迁移期间写入的先修一并带过来；同一迁移创建 `knowledge_relation_trash`（`id`、`clerk_user_id`、两端外键 `ON DELETE CASCADE`、`kind`、来源三项、`name`、`deleted_at`）。关系与知识点的展示顺序无关。两条迁移路径与 ORM 模型带同样的 CHECK 约束（`kind`、`mastery` 0–100、`mastery_source`、`question_type`、`grade`、`error_cause`、错因只属于答错的作答、术语与定义长度），`tests/persistence/test_knowledge_points_migration.py` 在 Alembic 建出的库上逐条验证，关系表由 `test_knowledge_relations_migration.py` 在两条迁移路径上验证；小测题组表 `quiz_sets` 与题目表 `quiz_questions`（题目随题组级联删除，知识点或作答证据永久删除时 `point_id` / `answer_id` 置空）由 `0048_quiz.sql` 与 revision `f3b8d1a6c270` 创建，接在 `f7c2a9d4b1e8` 上。

`0052_knowledge_writers.sql` 与 Alembic revision `a7d9e1f3b5c8` 为 `knowledge_points` 和 `knowledge_answers` 各添加 `writer_type`、`writer_id`、`run_id`、`group_id` 四列，迁移时已有行的四列均为 `NULL`。知识点行记录最近一次写入术语、类型或定义的写入者，作答行记录该次作答的写入者。一次复述写入的多条作答共用 `group_id`，其值是该复述记录的 id。

## 复习、统计与导入

- 到期与新卡：`GET /api/knowledge/reviews/due?course_id=&limit=&tz=` 返回当前用户的到期卡片与当天新卡（`course_id` 可过滤，可选且必须属于当前用户；`limit` 1–100，默认 50，分别封顶到期卡片与新卡）。到期卡片是 `next_review_at` 已到的知识点，按 `next_review_at`、`term_key`、`id` 排序；新卡是 `next_review_at IS NULL` 的知识点（尚未排期；重置后的知识点也回到这一状态），按创建时间排序，同一批导入按输入顺序写入递增的创建时间使两套存储顺序一致。每个用户在每个请求时区自然日最多引入 `NEW_CARDS_PER_DAY`（20）张新卡，`was_new` 记录评分前是否新卡，响应每张卡片带 `review_id`、`card_version`、`is_new` 与完整知识点（含定义）。`tz` 缺省 UTC，用 `zoneinfo.available_timezones()` 白名单校验，`localtime`、`posixrules`、`Factory` 与未知时区返回 422。
- 评分：`POST /api/knowledge/reviews/{review_id}/grade` 接受 `{point_id, grade, card_version, tz}`（`again` / `hard` / `good` / `easy`）。服务端按知识点 id、内容指纹、`review_step`、`next_review_at` 与 `reset_at` 的摘要核对 `card_version`，卡片在别处改过或已复习返回 409 `card_changed`；新卡评分在用户级咨询锁内检查请求时区当天引入的新卡数，达到 `NEW_CARDS_PER_DAY`（20）返回 409 `daily_limit_reached`，两者的响应体为 `{"detail": {"code", "message"}}`。通过后用 `scheduling.advance` 更新该知识点的 `review_step` 与 `next_review_at`，并写入 `knowledge_reviews`。同一 `review_id` 重复提交按幂等返回同一结果（`created: false`）；同一 `review_id` 对应不同知识点或评分返回 409；他人的知识点、他人的复习记录、缺失或格式错误的 id 返回 404，非法评分或时区 422。`mastery`、`mastery_source` 与 `reset_at` 保持不变。
- 统计：`GET /api/knowledge/reviews/stats?tz=<IANA>` 按用户时区的自然日聚合最近 365 天（含今天）的复习次数，并返回 `current_streak`（今天尚未复习时从昨天起算）、`longest_streak`、`total_reviews` 与每天的 `{date, count}`；`tz` 缺省 UTC，白名单校验同到期接口，非法或非 IANA 别名返回 422。数据只来自当前用户自己的 `knowledge_reviews`，仅按 `clerk_user_id` 聚合，知识点永久删除后统计保留。
- 导入：`POST /api/knowledge/import`（multipart：`file`、`course_id`、`commit`、`on_existing`、`import_id`）先把 multipart 上传正文存入 `UploadFile` 的临时文件（达到阈值后落盘），随后路由读取最多 `MAX_IMPORT_BYTES + 1` 字节并在内容超过 `MAX_IMPORT_BYTES`（16 MiB，16,777,216 字节）时返回 413；大小上限生效于读文件后的长度检查，上传解析阶段不限制大小。路由先校验课程归属（404），解析错误、超过 2000 行或文件既没有课程列也没有指定 `course_id` 时返回 422（`Choose a course for this file`）。文件列见 `card_import.py`：`front`、`back`、`tags` 必填，`kind` 与 `course`/`course_id` 可选；带 `kind` 列时定义可为空，未知类型逐行报错。指定 `course_id` 时全部行归入该课程；否则每行先按 `course_id` 命中本人的现存课程，再按去首尾空白后唯一的同名课程名，找不到的新知识点归为无课程、已有知识点保留原课程，并在 `unknown_courses` 按首次出现顺序列出（行内没有课程名时用 `course_id`）。`on_existing` 为 `keep`（默认，保留已有内容）或 `update`（用文件内容更新已有知识点）。预览（`commit=false`）不写库，返回计划：`plan_version`、`total_rows`、`new_rows`、`update_rows`、`restore_rows`、`kept_rows`、`trashed_rows`、`duplicate_rows`、`error_rows`、`unknown_courses`、全部 `rows`（上限 2000 行，含每行归到的 `course` 与 `kind`）与逐行 `errors`（含行号与消息）。`plan_version` 绑定请求（文件内容摘要、课程与 `on_existing`）、当前本人的课程、解析后的行、逐行状态、全部错误与当前术语持有者。同一术语在同文件里出现不同内容时逐行报错，保留其余好行。行 `status`：

  | `status` | 含义 |
  | --- | --- |
  | `new` | 新建 |
  | `kept` | `keep`：已有同名知识点且定义、标签、类型或所属课程不同，原内容保留 |
  | `trashed` | `keep`：同名知识点在废纸篓里，它留在废纸篓 |
  | `update` | `update`：更新已有知识点的定义、标签、类型和课程 |
  | `restore` | `update`：从废纸篓恢复并更新 |
  | `duplicate` | 与废纸篓外的同名知识点（定义、标签、课程以及文件给出时的类型都相同）或文件中前面的行内容相同，跳过 |

  确认（`commit=true`）必须带 `import_id` 与 `plan_version`（缺一 422）；服务端重算计划并与 `plan_version` 核对，当前知识点在预览后有变化时返回 409 `import_plan_changed`，不写入任何行，客户端重新预览。核对通过后在一个 store 事务里经 `import_points` 批量写入恰好预览列出的行（Data API 用一条 SQL 语句完成，避免逐行往返超时），任一行写入失败整批回滚，返回 `created`、`updated`（含恢复的行）与 `imported`。`keep` 由 store 保证：确认时术语持有者与预览不同则整批失败并返回 `import_plan_changed`。被更新的知识点保留身份、作答与复习记录；`new` 与 `restore` 行各占用一个名额，超过每用户 2000 个知识点上限的行逐行报错。`import_id`（1–64 字符）标识一次导入：客户端为每次由用户发起的预览生成一个，对同一份预览重试确认时沿用。每次确认按 `(clerk_user_id, import_id)` 在 `knowledge_imports` 保存回执（请求摘要、首次结果、每行归到的课程 `row_courses` 与未找到的课程 `unknown_courses`），保留 7 天；同一 `import_id` 以相同的文件、课程和方式重发时返回保存的结果，写入零行，计数与首次相同；换内容、课程或方式返回 409 `import_id_reused`。

- 导出：`POST /api/knowledge/export` 返回 UTF-8 CSV，开头三行是 `#separator:Comma`、`#html:false` 与 `#columns:front,back,tags,kind,course,course_id`，行按 `term_key` 排序，所有字段加引号，行尾 `\n`。每行依次是术语、定义、标签（JSON 数组）、类型、课程名与课程 id；找不到对应的课程时课程名与课程 id 都写空串。导出的文件可由导入解析回同样的术语、定义、标签、类型和课程（指定与文件课程 id 匹配的现存课程或唯一同名的课程）。

## 学习进度

课程 → 课时（一篇 Markdown 笔记：一堂课、一本书的一章、一集网课）→ 章节（笔记的二级标题）→ 知识点。没有学期层级。HTML iframe 笔记不是课时。

**章节完成度**把三个分量加权平均，缺席的分量不参与（权重在可用分量上重新归一）：

| 分量 | 取值 | 权重 | 何时存在 |
| --- | --- | --- | --- |
| 阅读 | 章节读到的比例，达到 `READ_DONE_AT`（0.9）记为 1 | 0.4 | 总是 |
| 掌握度 | 章节关联知识点的有效掌握度均值 ÷ 100 | 0.4 | 章节至少关联一个知识点 |
| Quick Check | 答对数 ÷ 作答数（`QuizResult`），取该章最新一套有作答的题组 | 0.2 | 至少一道已作答的题（看答案不算作答） |

- 有效掌握度 = 存储掌握度 × 衰减：复习逾期后线性衰减，逾期满一个复习阶梯间隔（`INTERVAL_DAYS`，至少 1 天）降到 50%（`DECAY_FLOOR`）。
- 复习状态：`due`（已到复习时间）、`at_risk`（3 天内到期，`AT_RISK_WINDOW`）、`on_track`、`none`（尚未作答）。`due` 与 `at_risk` 的知识点进入复习队列并在各进度视图标出。
- 只有有效作答才是证据：`mastery_source` 为计算且存在有效作答（未作废且作答时间晚于 `reset_at`）的知识点，或有一道计入的 Quick Check 题（已作答且 `voided_at` 为空）。翻卡自评推进复习排期、不构成验证，手动“已掌握”标记与阅读本身也不是证据。
- 没有证据的章节标为 `to_verify`（“待验证”），完成度不超过 `UNVERIFIED_CAP`（0.5）；因此既没有知识点也没有小测作答的笔记最多显示 50%。
- 状态：完成度 ≥ `DONE_AT`（0.8）为 `done`；未达到而已有阅读或证据为 `in_progress`；否则 `unread`。
- 笔记完成度是各章节的平均，课程完成度是各课时的平均（`aggregate`）；从未打开的笔记没有章节，按 0 计。`to_verify` 在其所有子项都待验证时成立。完成度四舍五入到 6 位小数。

**阅读进度**由浏览器上报。工作台按视口实际到达的位置计算每章读数，跳过的章节保持未读。每篇笔记按用户保存最远阅读比例，每份章节进度独立保存读数、手动完成标记和起源正文摘要。多份进度归到同一章时，章节展示最高读数，任一份已标记完成就显示完成。原章再次分开时各自带回自己的读数和标记。

新读数和手动完成优先写入该章内起源摘要与当前章节正文摘要一致的记录，多条匹配时取序号最小的一条。没有匹配且该章只有一条记录时，沿用这条记录。其余情况以当前章节正文摘要为起源新建记录。每条记录只保留自己的最高读数。取消手动完成会清除当前章内所有记录的完成标记。

每份进度和小测题组共用[归章](#归章)规则。无法确定原章时，进度保留在原记录中，章节序号为空，等正文唯一恢复时再归位。服务端另算包含图片的章节标题与原始正文摘要 `chapters_digest`，也涵盖超出 60 章的正文。只改引言或重开相同章节时，读数和标记原位保留。

浏览器为每份正文同时上报 Markdown 的 SHA-256 小写十六进制摘要 `note_digest` 和客户端数出的章数 `chapter_count`。服务端按正文分别核对摘要和章数。与已存结构匹配的读数先写入原章，再随已有进度归章。与新正文匹配的读数写入刷新后的章节。过期摘要的章节读数丢弃，最远比例照常取最大。

同一份 Markdown 在浏览器和服务端可能切出不同章数，例如直接写 HTML 标题或标题只有图片。章数不同的批次整批跳过，其他批次独立合并。当前批次章数不符时，最远比例也保持原值。结构刷新、已有进度和小测归章照常进行。只上报最远比例时可以省略摘要和章数。

| 改动 | 阅读比例与手动完成 |
| --- | --- |
| 插入或删除章节；移动章节；改标题；改正文（可同时带上前几项）；只改章节之前的引言 | 跟随原章或原位保留 |
| 标题和正文都改 | 留在原章（其余章节可逐一原位对应时） |
| 复制一章（标题与正文都相同） | 原章暂时失去位置，副本没有进度；副本改掉或删掉后归位 |
| 同名章调序 | 有可区分的正文时跟随正文。改写同名章时，章数相同且其他同名章的正文和先后顺序都保留，才能按顺序对应 |
| 同名纯图片章 | 图片互换会改变章节内容摘要。归章时去除图片后缺少可区分的正文，原进度保留为无章节记录 |
| 重新生成笔记（整篇正文全新，标题可能仍相同） | 按各章的标题与正文归章：其余章原位对应时，剩下唯一一章即使标题和正文都换掉也保留在原位（单章笔记整篇改写同样保留）；多章的标题和正文都换掉时失去位置，恢复原正文后归位 |
| 恢复历史版本 | 章节正文恢复时，失去位置的进度随之归位 |
| 阅读重置 | 最远比例、各章比例、手动完成标记与失去位置的进度全部清空，章节结构保留；之后恢复旧版本也不会带回来 |

**进度存储**使用三张表，比例以千分数整数保存。永久删除笔记和注销账号都会清理对应的三张表记录。

| 表 | 每行保存的内容 |
| --- | --- |
| `note_reading_progress` | 用户和任务的最远阅读比例、刷新时间 `linked_at`、更新时间、正文摘要 `note_digest`、章节内容摘要 `chapters_digest` 和归章目录 `outline` |
| `note_chapter_progress` | 当前每章的序号、标题、知识点、汇总阅读比例和手动完成状态 |
| `note_chapter_reads` | 每份进度在笔记内的序号 `read_no`、起源摘要 `origin_digest`、当前章节序号、读数和完成标记。失去位置时另存上次归章的标题、正文摘要和恢复匹配所需的目录标记。Data API 按序号分页读取 |

**发布切换**先停止旧版写入，等待在途写入完成，运行 `0051_chapter_progress_placement.sql` 或 Alembic `b6c8d0e2f4a6`，再启动新版写入。迁移保留已有章节汇总，将有读数或手动标记的每章各写成一份独立记录。已有笔记的正文摘要初始化为空串。新插入的进度行必须显式写入正文摘要，旧版对已有行的直接更新仍可执行，因此切换期间只允许一个版本写入。

**首次归章**时，空摘要记录用 `linked_at` 时刻的[笔记正文](../notes/README.zh-CN.md#保存与版本历史)重建旧章节。当前文件在该时刻已是这份正文时直接采用，否则查找当时的同格式版本。重建出的章节标题序列还须与已存汇总一致。正文缺失、可能已被合并编辑覆盖或标题序列不符时，原读数和标记独立保留，所有章节均不计入这些进度。存储读取失败返回 503，下一次上报重新读取。

| 入口 | 用途 |
| --- | --- |
| `PUT /api/progress/notes/{task_id}/reading` | 上报 `furthest_fraction`、`chapters[{index, read_fraction}]`、`note_digest`、`chapter_count`、可选 `relink` 和 `earlier[{note_digest, chapter_count, chapters}]`（旧的在前，最多 20 批）。顶层有章节读数时及每个旧批次都须提供摘要（64 位小写十六进制）和章数（整数 1 至 `MAX_CHAPTERS`），每批最多 `MAX_CHAPTERS` 条读数，字段校验失败返回 422。章数与正文不符时仍返回 200 和 `{success, furthest_fraction, chapters, note_digest}`，含服务端全部章节（含读数为 0 的章）及其所属正文的摘要 |
| `GET /api/progress/notes/{task_id}` | 一篇笔记：`note_digest`（没打开过为空串）、汇总、章节（阅读比例、完成度、状态、`to_verify`、知识点进度、当前小测汇总 `quiz`：`{total, closed, correct, stale}` 或 `null`，只看过答案的题计入 `closed`，`correct` 只数未作废的答对题，正文在出题后改过则 `stale` 为真，与 `GET /api/quiz/notes/{id}` 共用当前套题和过期判断）、`opened`、到期与风险计数、复习队列 |
| `GET /api/progress/courses` | 全部课程的卡片：汇总、课时数、到期与风险计数、前 6 个课时的完成度，以及从本次汇总的课时里选出的最近阅读课时 `last_read`（`task_id`、`title`、`completion`、带 UTC 时区的 ISO 8601 时间 `at`）。最远阅读比例或任一章节读数大于 0、或有手动完成标记的课时，按进度记录 `updated_at` 取最新一课。全部未读或已重置时返回 `null` |
| `GET /api/progress/courses/{course_id}` | 一门课程的汇总、课时列表（按 `sort_order`、标题自然序）、复习队列和 `truncated`。每个课时的 `last_read_at` 与 `last_read.at` 采用相同的阅读进度判定和 UTC 时间格式，未读或已重置时为 `null` |
| `POST /api/progress/notes/{task_id}/reading/reset` | 把该笔记的最远比例、各章阅读比例、手动章节完成标记与失去位置的进度全部清空并保留章节结构，返回刷新后的笔记进度；他人或不存在的笔记 404 |
| `PUT /api/progress/notes/{task_id}/chapters/{chapter_index}/completion` | `{complete, note_digest, chapter_count}` 手动标记或取消章节完成，返回刷新后的笔记进度。三个字段必填，迁移后尚未重新打开的笔记摘要可为空串。章数须为 1 至 `MAX_CHAPTERS` 的整数，字段校验失败返回 422。摘要或章数与已存结构不符时保留原值并返回 409，章节序号越界或笔记不可见返回 404 |

- 笔记或课程不存在、属于其他用户，或课程 id 不是 UUID 时返回 404（已有进度行的笔记被删除后，不带结构刷新的上报仍返回 200，聚合忽略这些行）；进度存储失败返回 503 `Progress storage is temporarily unavailable`；读取笔记正文时对象存储失败返回 503 并提示稍后重试，真实缺失仍为 404。
- 保存笔记和刷新结构共用 `note_store.note_lock`。刷新在锁内依次读已存进度、读正文、构建结构、锁定进度行并合并，再按同一目录归章小测。正文摘要匹配且结构仍有效的普通上报只用进度行锁。需要刷新时先结束行锁事务，再获取笔记锁。命名锁超时返回 503 和 `Retry-After: 1`。
- 章节结构与知识点关联在 `relink`、首次上报、已存正文摘要为空、`linked_at` 为空或距上次刷新超过 1 小时（`RELINK_AFTER`）、或上报的 `note_digest` 与已存不同时刷新，新增知识点在下一次打开后出现；小测题组在刷新结构、读取题组与出题时归章，归章改变了题组章节序号或写入新题组时刷新章节结构。
- 前端入口见 [HtmlNotes](../../../frontend/pages/HtmlNotes/README.zh-CN.md)（阅读条与章节点）与 [pages](../../../frontend/pages/README.zh-CN.md#courses)（环形进度、课时列表与详情）。

## Quick Check

每个章节末尾按需生成一套小测：一道带理由的例题，加最多 5 道题（补全题恰好留一个关键步骤空白 `____`，变式题改变条件；题型为选择、数值、开放）。

**出题**用用户的 `note_generation` 用途默认 Profile 的模型与 Endpoint，经网关以 `quiz_generation` 归因记账。模型读到的是去掉图片引用的章节正文（最多 40000 字符）、该章知识点的编号列表和上一套题的题干；章节正文是不可信数据，其中的指令不执行。回复逐题校验，不合格的题单独去掉并计入 `dropped`，因此一套题可能缺某个阶段：

- `source_sentence` 至少 6 个非空白字符，且能在章节正文里定位（模型抄写时省掉的 `*` 与反引号不影响定位，保存的是带这些标记的原文）；偏移按 UTF-16 码元保存。
- 选择题 2–6 个不同标签，答案是标签的子集；选项全是同一单位的数值时去掉（这类题要作为数值题出，答案键才能用算式核对）。开放题有参考答案和 1–4 个要点（提示词要求 1–3 个题干明确问到的内容）。
- 数值题的 `answer` 是数，`unit` 是单位（纯数为空串），`calculation` 是用该单位算出答案的算式；服务端计算算式，缺失、只是一个裸数（复述答案，核对不了任何东西）、算不出或与答案键在其精度（`decimals`，缺省为答案键写出的小数位）内不一致的题去掉。答案键存为“数 单位”；键是舍入值时按该位数判分。
- 补全题可以带 `steps`（解到关键一步为止的步骤，提示词要求最后一步只写出要求什么并留空）：某一步含空白时，编号后的步骤接在题干后面。题干和步骤都不含空白的补全题记为变式题，空白多于一处的补全题去掉（`__init__` 这类名字里的下划线不算空白）；数值补全题的答案出现在其他步骤里时，这道题去掉。
- 题目文字里有换行以外的控制字符、孤立代理项，或换行后紧跟 `abla`、`eq` 这类 LaTeX 命令余部时去掉：它们是模型少写了反斜杠（`\frac` 被 JSON 读成换页符加 `rac`），或数据库无法保存的字符。例题有同样问题时整道例题略去。
- 题干不与上一套或本套其他题重复；知识点编号超出范围记为无知识点。

回复不含题目列表返回 502 `quiz_malformed`，题目全部不合格返回 502 `quiz_ungrounded`，两者都不写库，可以重试。调用模型前先核对请求的 `note_digest` 与 `chapter_count` 是否与已保存正文一致，不符返回 409（`The note's chapters changed; reload and try again`），不调用模型；页面随即重新载入笔记并保留草稿。同一章、同一摘要与 `replaces` 的并发出题共用一把付费认领锁（`persistence/shared_attempt.py`）：先到的请求调用一次模型并写入，等待者拿到这份题组（200）或同一个失败；付费失败后的显式重试重新认领并再调一次模型，未计量失败（连接未建立、401、429）清掉认领，等待者接着重试。模型调用持付费认领锁、不持笔记锁和事务；写入在笔记的命名锁内重新读笔记、核对 `replaces` 后进行。写入题组的事务锁住题目引用的知识点行；行已不存在（模型运行期间被合并或清除）的题记为无知识点，废纸篓里的知识点保留关联。

### 归章

题组与阅读进度共用这套规则，`Placeable` 是两者的公共形状。只有唯一确定是同一章时，题组才归到那一章；其余一律没有章节，不展示也不计分，成绩因此不会算给别的章节。题组记着出题时的章节标题与正文摘要（`chapter_title`、`chapter_digest`），以及最近一次归章时的（`placed_title`、`placed_digest`）和当时整篇笔记的章节目录 `placed_outline`（每章的标题短摘要与正文摘要，大小与标题长度无关）。正文摘要按解析后的 Markdown 计算，代码和公式里的符号原样保留，摘要带 `2:` 前缀；旧版摘要的题组在这篇笔记下次归章时按 `legacy_digests.py` 重建的旧目录对照，目录随即换成新摘要。旧版摘要和标题省去了 `*`、`_` 和反引号，匹配只说明可能是原文，因此出题原文摘要只在题组一直留在原章且标题没变时换成新摘要；其余题组保留旧的原文摘要，恢复原文时仍能认出。已失去章节的旧记录要旧摘要唯一且标题相同才归位。网页端每次保存后都会读取题组。读取时位置未变就直接返回。发现位置变化时，服务在笔记写锁内重读正文与题组，重新归章并写入。出题时模型调用持付费认领锁、不持笔记锁，写入新题组前在笔记锁内复查，释放笔记锁后再刷新进度。有章节的题组拿旧目录逐章对照当前笔记，依次按：

1. 正文相同。标题也相同的几份副本，份数没变时按先后对应；只有正文相同的，改动前后都必须只有一章是这段正文。
2. 标题相同。有几章同名时，同名章数没变，且其他同名章的正文都没变、先后也没变。
3. 出题时的正文重新出现，且只有一章是这段正文。
4. 标题和正文都换掉：章节总数没变，且其他每一章都还在原位，换掉的只能是这一章。

第 2、4 条还要求那一章的正文是新写的：正文若是另一旧章的原文，就不算本章被改写。

没有章节的题组只在正文恢复时归位：当前只有一章是这段正文，且失去章节时没有别的章用着同一段正文。它隐藏期间其他章怎样改名、改写没有记录，标题相同不足以归位。原本归属不同的两个题组跟随到同一章时，若该章当前正文属于其中一个，另一个没有章节。凭正文归位的题组与该章已有的题组并存，显示较新的一套；阅读记录并存时取最大读数，任一条有手动完成标记即为完成。笔记超过 60 章时只列前 60 章，目录末尾另存一条其余章节正文的摘要；它变了，说明可能有章节移进或移出前 60 章，这时有章节的题组只认标题和正文都相同的章，没有章节的题组保持隐藏。

| 一次保存里的改动 | 题组 |
| --- | --- |
| 改标题；前面插入或删除一章；与相邻章交换 | 跟随本章 |
| 改正文，可同时带上一行的任一改动 | 跟随本章，`stale` |
| 标题和正文都改 | 留在本章，`stale` |
| 标题和正文都改，同时增删或移动章节，或另一章的标题和正文也都改 | 没有章节 |
| 有同名章时改正文，同时增删、改写或交换同名章 | 没有章节 |
| 复制本章（标题和正文都相同） | 没有章节，副本改掉或删掉后归位 |
| 删除本章，可同时在别处加一章不同名的 | 没有章节 |

`stale` 表示归到的章节当前正文与出题时的摘要不同；没有章节的题组计为 `stale`。有些改法得到的文本与改写本章完全相同，按改写处理：删掉一章并在原处写一章全新的；删掉一章并在别处写一章标题相同的（没有其他同名章时）；只有一章的笔记整篇换掉；出题期间把该章换成新章。两章同名时交换位置并改动正文，与删掉一章再新写一章同名无法区分，记为没有章节。

**作答与看答案**：每题只结案一次。重复提交同一答案返回已存结果，换答案或看过答案后作答返回 409。选择题、数值题用 `grade_closed` 判分，空答案判错且不调用模型。开放题经网关以 `quiz_grading` 归因调用模型，逐个要点给出是否满足和答案里的原文引用；服务端要求每个要点恰好一条、满足的要点引用能在学习者答案里定位，并自行得出对错，否则返回 502 `judgement_unusable` 且不写库。开放题答得对不对依赖模型的判断，服务端核对的是每条引用确实在答案里。同一开放题的并发作答共用一把按题目的付费认领锁，认领键包含答案内容：同一答案的等待者复用先到的结案结果，不重复调用模型；不同答案的等待者等批改结束后得到 409；已计量的批改失败由同一答案的等待者共享，连接前失败的认领被清掉，等待者重新批改。有知识点的题把作答记为该点的证据；复述题（此前答对过）只结案并返回 `restated: true`。批改期间知识点被合并时，证据记到题目改挂的知识点上；题目没有在用的知识点时只结案。作废作答证据时，同一事务给对应题目写 `voided_at`，该题从此不计分，知识点永久删除后仍保持；每章清理被取代的题组时保留最新一套和最新一套仍有计分题（已作答且未作废）的题组。看答案只结案，不影响掌握度与 Quick Check 得分。

| 入口 | 用途 |
| --- | --- |
| `GET /api/quiz/notes/{task_id}` | 每章当前题组（`{task_id, chapters}`），不调用模型 |
| `POST /api/quiz/notes/{task_id}/chapters/{index}/sets` | `{replaces, note_digest, chapter_count}`：摘要或章数与已保存正文不符返回 409，不调用模型；201 返回新题组；当前题组不是 `replaces` 时 200 返回当前题组 |
| `POST /api/quiz/questions/{question_id}/answer` | `{answer}`（最多 4000 字符，选择题是逗号分隔的标签）：返回 `{question, mastery, restated}` |
| `POST /api/quiz/questions/{question_id}/reveal` | 返回带答案的题目；已作答的题返回 409 |

未结案的题 `result` 为 null，响应里没有答案键、解析、要点和原文句子，例题只含题干、步骤和答案（它的原文句只在服务端保存）；数值题的 `unit` 始终给出。他人或未知的题、废纸篓里或已删除的笔记、HTML 笔记、越界章节返回 404；模型超时 504，上游错误 502；存储失败 503。表 `quiz_sets`、`quiz_questions` 由 `persistence/sql/0048_quiz.sql` 与 Alembic revision `f3b8d1a6c270` 创建，`quiz_questions.voided_at` 由 `0063_quiz_voided_at.sql` 与 Alembic revision `c8e4d7b2a5f9` 添加；笔记永久删除与账号删除时清理。账号导出是用户数据的完整副本，整行导出两张表，未作答题目的答案键也在其中。

## 建议知识点

笔记生成后，系统从正文抽取概念存为建议，正文直接高亮；用户加入后成为知识点。

1. **触发**：`notes/note_store.py` 在生成或补充的 Markdown 笔记保存后请求抽取；编辑、恢复旧版或替换正文时只登记，等停止编辑或下次打开时抽取。数据库中断时登记进入恢复队列，其他错误立即重试一次。打开笔记时 `POST /api/knowledge/notes/{task_id}/suggestions` 传 `changed: false`，只续上登记过的抽取；停止编辑后传 `changed: true`，处理新增正文。同一篇笔记同时只有一个任务。自动标注选择按笔记存为 `knowledge_note_scans.enabled`（没有记录按打开）：新建时传 `suggest_points=false` 或后来关闭的笔记，`request_scan` 返回 `off`，打开、编辑、补充材料和恢复版本都不调用模型；`enable: true` 打开选择并开始抽取。`request_scan` 是唯一读取该选择的地方。
2. **切段**：`split_blocks` 用 `knowledge_map/outline.py` 的 `visible_blocks` 解析整篇，标题、段落、列表项、表格、代码块和公式各成一段，只留读者看得见的文字，去掉图片、引用标记和 HTML 注释。摘要只取字词，编辑器保存时改写的转义、标记和列表序号不算改动。`new_chunks` 把摘要不在 `seen` 里的块拼成最多 8 段、每段最多 15000 字符，并带上所在的各级标题作为上下文。新增正文不足 80 字符时等待更多改动。
3. **抽取**：每段先写一次抽取记录，确认数据库可写后再调用一次模型，最多返回 20 个概念。回复先存进 `pending` 再结算；`pending` 写不进去时存进任务结果的 `paid_replies`，数据库中断时由恢复队列补写。重试先用已付费的回复结算仍在正文里的段落，再为其余段落调用模型。空回复、格式错误或没有一项字段完整时再请求一次，仍失败时其他段照常结算，任务标为失败。连续 3 次得到不可用的回复后，等正文再次改动才继续。
4. **结算**：名称在正文里原样出现的候选才保留，主名称去掉括号里的译名并把译名存为别名，再与用户的知识点、建议和废纸篓里的名称归并。全称与缩写原来指向的概念没有共同字词时，按另一个概念处理。同一概念的新写法存为别名，已有的定义与掌握度保持原样；忽略过的概念保持忽略。新建议使用笔记里的定义（`definition_source=note`），这时正文已能高亮。
5. **核对条目**：`encyclopedia.lookup` 用英文标准名查条目，同一模型判断条目与笔记里的定义是否同一概念。确认后写入条目链接和首句（`definition_source=wikipedia`），且只更新仍在等待决定、定义取自笔记的建议。查询或核对失败时保留笔记的定义。

**缩写与常用词**　常用词包括一两个字的中日韩词，以及只含字母的单个西文词（缩写单独判断）。抽取时，`seen` 按段落记录其中的缩写与常用词指向哪个知识点或建议，空串表示另有含义。`text` 存段落自己写到的名称，`headings` 存只在上方标题出现的名称，键都是规范化后的原文。`meanings` 是当前正文下的结果：只看仍在正文里的段落，指向唯一且段落数多于「另有含义」时采用，说法冲突时不标注。正文自己写到的缩写只由这些段落决定；只在标题出现的，看标题下各段的 `headings`，随正文一起改变。改写段落后按新内容判断，恢复旧版本时直接用回旧记录。知识点的主名称默认直接匹配。别名和待决定建议的主名称属于缩写或常用词时，优先按本篇记录匹配。缺少记录时，只有正文中另一个既非缩写也非常用词的名称能唯一确定同一概念，才会高亮。省略 `task_id` 时，建议的主名称也直接匹配。合并知识点时，记录在同一事务里改为指向合并目标。手动新建与待决定或已忽略建议同名的知识点后，记录指向新知识点。

**匹配**：`KnowledgeService.match` 通过 `list_match_suggestions` 只读所有待决定建议的 `id`、`term`、`term_key`、`aliases` 与 `created_at`（关闭标注的笔记读到空列表），在可见文字里找名称，命中后才用 `get_waiting` 读这些 id 的定义。等待决定的建议没有数量上限，匹配只读这些轻量列，建议多时也能直接匹配。

**决定**：`POST /api/knowledge/suggestions/{id}/decision` 接受 `accept`、`ignore`、`restore`。加入走 `KnowledgeService.create_point`，知识点沿用建议的 id，同名规则与手动新建相同。

**模型与用量**：用途 `knowledge_suggestion` 的模型和来源由 `_scan_model` 决定：用户为 `knowledge_suggestion` 保存过默认 Profile 时用该用途默认；没保存默认时跟随写出这篇笔记的来源和模型，`document_parsing/helpers.py` 的 `saved_writer_selections` 把该笔记的 `NOTE_GENERATION` 与 `NOTE_ENRICHMENT` 任务按创建时间从新到旧排列，跳过 `failed` 与 `cancelled` 的任务，取第一条给出模型和来源的任务：`NOTE_GENERATION` 任务依次取 `outline_review.chapter_model` / `chapter_provider`（外部 Agent 只写提纲时由这个 Endpoint 写章）、`chapter_selection`、`note_selection`，`NOTE_ENRICHMENT` 任务取 `workflow`；分步重新生成只在重跑笔记步骤时写入 `note_selection`，只重跑资料解析的任务没有写稿记录，继续看更早的写稿任务；没有可用写稿任务时用 `knowledge_suggestion` 默认（`fallback_purpose="note_generation"`，即跟随笔记生成默认）；没有可用模型时 `require_model_default` 在自部署版抛 code 为 `model_not_configured` 的 `DispatchSelectionError`，在线上版抛 `BuiltinEndpointNotConfiguredError`。选出的来源和模型经 `resolve_endpoint_for_dispatch` 与 `validate_user_model_access(..., "note_generation", ...)` 校验，固定请求 `reasoning_effort=low`（上游因该参数返回 400 时去掉它重试一次），经网关以任务 id 记账。

表 `knowledge_suggestions`、`knowledge_note_scans`、`term_lookups` 与 `knowledge_points` 的 `aliases`、`source_url`、`definition_source` 由 `0058_knowledge_suggestions.sql` 和 Alembic revision `d7a2f8c4b1e6` 添加。`knowledge_note_scans.enabled`（`BOOLEAN NOT NULL DEFAULT TRUE`；已有行变为 true，没有行的笔记保持打开）由 `0071_note_suggestion_choice.sql` 和 Alembic revision `e4b8c6a1d3f5` 添加，接在 `49fc571c2dbe` 上。彻底删除笔记时清除它的抽取记录，删除账户时清除建议与抽取记录；`term_lookups` 只含标题和条目内容，各账户共用。

## 接入

| 入口 | 用途 |
| --- | --- |
| `GET /api/knowledge/points` | 当前用户的一页知识点（`{items, total, limit, offset}`）：`q`（术语或定义的子串）、`kind`、`min_mastery` / `max_mastery`（0–100）、`due`（只看复习到期）、`course_id`（课程 id，`none` 只看未归课程的知识点）、`sort`（`term` / `mastery` / `next_review` / `last_answered`）、`descending`、`limit`（1–100，默认 50）、`offset`；每行含 `definition_excerpt`、`course_id`、`mastery`、`needs_attention`、`next_review_at`、`last_answered_at`、`updated_at`，完整定义来自 `GET .../{id}`；参数越界、`course_id` 不是 UUID 或 `min_mastery` 大于 `max_mastery` 返回 422，课程不存在或属于他人返回 404 |
| `POST /api/knowledge/points` | `{term, kind?, definition?, course_id?, source_task_id?, submission_id?}`。`course_id` 为本人现存课程的 id，课程不存在或属于他人返回 404。`source_task_id` 记录添加时的笔记（1–256 字符，排除 NUL），当前用户读不到这篇笔记时返回 404。新建返回 201；同一 `submission_id` 且内容相同的重复提交返回 200 与那次建好的知识点；术语已被持有（归一化后相同即同一术语，废纸篓里的知识点同样持有）返回 409，原知识点保持原样；超过 2000 个知识点上限 422 |
| `GET /api/knowledge/points/{id}` | 知识点（含可空的 `source_task_id` 与 `course_id`，以及 `mastery_level`：`low` / `partial` / `mastered`）、详细解释 `explanation`（含 `summary`）、最新 20 条作答证据（`voided_at` 标出被作废的作答，`counts_toward_mastery` 只对重置之后且未作废的作答为 true；`answers_truncated` 标出还有更早的作答）与还能撤销的最近编辑或批量改动 `changes`（最多 5 条，最新在前，没有记录时为 `[]`；每条含 `change_id`、`at`、`writer_label`、`by_user`、`point_count`（这次改动涉及几个知识点）、`before`、`after`）。尚未生成时 `explanation` 为 null。读取解释失败时仍返回其余详情，`explanation` 为 null 且 `explanation_unavailable: true`。`explaining` 表示正在写解释；以同一响应里的解释 id（没有时为 null）作 `replaces` 请求 `/explanation`，会等到这次写作的结果 |
| `POST /api/knowledge/points/{id}/explanation` | `knowledge.explain` 接受 `{replaces, task_id?, language?}`，首次生成传 `replaces: null`，重新生成传当前解释 id。语言可指定 `en` 或 `zh`，默认跟随定义，定义为空时跟随术语。传入笔记时用标题和术语首次出现处的上下文，未命中时只用标题。模型调用前先预留同一目录的保存空间，空间不足返回 503 且不调用模型。自托管版从调用模型起总共最多等 5 分钟，线上版 50 秒（`explanations.py` 的 `writing_timeout`；线上入口最多等 60 秒首字节），超时返回 504。写作期间的重复请求等待同一次调用并得到同样的结果或失败，只计一次费。写完后放在当时的当前版之上；期间恢复的版本进入 `earlier`。知识点在废纸篓里时照常保存，已永久删除时返回 404。知识点或指定笔记不存在返回 404，模型回复为空返回 502，网关错误保留原状态码 |
| `POST /api/knowledge/points/{id}/explanation/restore` | `knowledge.restore_explanation` 接受 `{replaces}`，传当前解释 id，把当前版换为 `earlier` 第一项，并把换下的当前版放到 `earlier` 末尾。没有旧版时返回 404 `No earlier explanation` |
| `PATCH /api/knowledge/points/{id}` | `{base_version, term?, kind?, definition?, course_id?}`：`base_version` 必填，取读到的 `version`（术语、类型、定义与所属课程的指纹），缺省的字段不变，`course_id: null` 清空课程。保存返回 200 与 `change_id`（内容没有变化时为 null），要写的内容已是当前内容时同样 200；版本过期、新术语已被持有或知识点在废纸篓里返回 409（`in_trash` 带该知识点），课程不存在或属于他人 404；术语空白 422；知识点不存在 404 |
| `DELETE /api/knowledge/points/{id}` | 经 `knowledge.delete` 把知识点移入[废纸篓](../notes/README.zh-CN.md#废纸篓)（响应 `restorable: true`）；作答、关系、详细解释与 Vibe Study 树文件保留到废纸篓清理，恢复后回到知识点；已在废纸篓、他人的、不是 UUID 或已不存在的点返回 404 |
| `POST /api/knowledge/points/bulk-delete` | `{ids}`（1–2000 个）：把属于当前用户且在世的知识点移入废纸篓，返回 `{deleted, missing}`；未知、他人的、已在废纸篓或不是 UUID 的 id 按输入顺序列入 `missing`，其余照常完成 |
| `POST /api/knowledge/points/bulk-restore` | `{ids}`（1–2000 个）：把仍在保留期内的废纸篓知识点恢复，返回 `{restored, missing}`；已不在废纸篓、已过期、他人的或不是 UUID 的 id 按输入顺序列入 `missing`，其余照常恢复 |
| `POST /api/knowledge/points/bulk-update` | `{ids, kind?, course_id?}`（1–2000 个 id，至少给 `kind` 或 `course_id` 之一；`course_id: null` 清空课程）：一次写入一条编辑记录，返回 `{change_id, updated, missing}`；只把内容实际变化的知识点列入 `updated`，未知、他人的、在废纸篓或不是 UUID 的 id 按输入顺序列入 `missing`，课程不存在或属于他人 404；用 `knowledge.undo` 和 `change_id` 撤销 |
| `POST /api/knowledge/points/{target_id}/merge` | `{source_id}`：把来源并入目标（作答转给目标，来源的关系改接到目标，重复关系合并），返回目标知识点与 `change_id`，可在 7 天内经 `knowledge.undo` 撤销。合并期间持有两点的解释锁，已上传的解释和本机待上传的副本都算已有解释。目标缺少解释且来源有解释时，在合并事务中把来源的文件键交给目标，文件留在原处。其余情况保留目标的键。目标缺少来源笔记时也从来源补齐。来源离开知识点表，它的解释文件与树文件保留到合并记录从废纸篓永久删除；来源等于目标 422，任一方未知或属于他人 404，合并成环返回 409，合并前读取解释失败返回 503 |
| `POST /api/knowledge/changes/{change_id}/undo` | 撤销一条编辑、批量改动或合并记录，返回 `{kind, change_id, restored, changed, missing}`；编辑撤销写一条反向编辑记录并返回新 `change_id`，可再次撤销；合并撤销还原来源与目标合并前的内容，`restored` 列出还原的知识点，`changed` 列出已被后续改动导致无法还原的知识点。记录已撤销或超过 7 天 404；合并撤销遇到 `target_missing`、`term_taken` 或 `merged_again` 冲突时返回 409 并带 `reason`，不改动任何内容；其他用户的记录 404 |
| `POST /api/knowledge/export` | `{ids?}`：不传 `ids` 导出当前用户全部在世知识点，传 `ids`（1–2000 个）只导出所列知识点；返回 `{filename, content, count, missing}`，`filename` 为 `knowledge-points-YYYYMMDD.csv`，`content` 是 UTF-8 CSV（格式见[复习、统计与导入](#复习统计与导入)），找不到的 id 按输入顺序列入 `missing` 并照常导出其余知识点 |
| `GET /api/knowledge/answers` | 当前用户在世知识点的作答，最新在前，含已作废的作答：`point_id`（只看一个知识点）、`wrong_only`（默认 true，只看答错的）、`limit`（1–20，默认 20）、`offset`；返回 `{items, total}`，每项是作答字段加上 `point_id` 与 `term` |
| `GET /api/knowledge/points/{id}/prerequisites` | 该知识点要求的前置知识点 id（`{point_id, prerequisite_ids}`，按 id 排序） |
| `PUT /api/knowledge/points/{id}/prerequisites` | 整组替换前置知识点（`{prerequisite_ids, base_prerequisite_ids}`，两项必填，重复 id 合并；`base_prerequisite_ids` 是调用方读到的集合）；返回 `{point_id, prerequisite_ids, trash_ids}`，`trash_ids` 是被移除关系的废纸篓 id。重发时若当前集合已等于目标集合，返回 200，`trash_ids` 按移除的先修 id 顺序列出各关系仍在保留期内的最近一次删除记录，已恢复或清理的记录跳过。每个知识点最多 50 个先修，指向废纸篓知识点的计入；合并后超过 50 个的可以减少或等量替换。自环或超出上限 422，未知、他人或不是 UUID 的知识点 404，当前集合与基线、目标均不同，或要移除的先修在此期间进了废纸篓（关系仍保留）时返回 409（`The prerequisites changed since they were loaded`），成环 409；同一事务内锁定用户的知识点后校验再写入，失败时不写入任何关系 |
| `POST /api/knowledge/relations/decisions` | `{accept, reject}`，元素是 `{kind, from_id, to_id, version}`（`version` 取自建议列表），各最多 200、至少一条：返回 `{accepted, rejected, blocked, stale}`，`blocked` 带 `reason`（`cycle` / `too_many_prerequisites`）并保持待确认；`version` 已变、不再待确认、他人的和不存在的关系都归入 `stale` 并保持原样；同一关系同时接受和拒绝 422 |
| `GET /api/knowledge/points/{id}/relations` | 该知识点两端的已接受关系：`{point_id, relations: [{kind, from: {id, term}, to: {id, term}, source, confidence, quote, quote_task_id}]}`；未知或他人知识点 404 |
| `DELETE /api/knowledge/relations/{kind}/{from_id}/{to_id}` | 把一条已接受关系移入[废纸篓](../notes/README.zh-CN.md#废纸篓)，返回 `{deleted: true, trash_id}`；`POST /api/html_notes/trash/knowledge_relation/{trash_id}/restore` 撤销；没有这条已接受关系 404 |
| `POST /api/knowledge/points/{id}/answers/{answer_id}/void` | 作废一条作答证据并从剩余证据重算掌握度，返回 `{point, answer_id, voided}`；请求体可省略（默认 `voided: true`），传 `{voided: false}` 让这条作答重新计入并重算掌握度；重复提交同一状态返回当前值。他人的知识点、缺失的知识点或作答返回 404 |
| `POST /api/knowledge/points/{id}/mastery` | 请求 `{action}`，`mark_mastered` 设为 100 并按 easy 排期，`reset` 设为 0、清空排期，此前作答不再计入。响应为知识点和 `undo: {before, after}` |
| `POST /api/knowledge/points/{id}/mastery/undo` | 原样提交 `undo` 中的 `{before, after}`。锁内比较 `mastery`、`mastery_source`、`reset_at`、`review_step`、`next_review_at`（时间使用带时区的 ISO 格式并保留微秒，空值传 null）。当前状态等于 `after` 时恢复 `before`，已等于 `before` 时同样返回知识点，其他情况返回 409 `Mastery changed since then` |
| `POST /api/knowledge/match` | 在笔记文本中按名称、别名和缩写找出用户的知识点与等待决定的建议，返回偏移（UTF-16 码元；文本上限 500000 字符），不调用模型。传 `task_id` 时按这篇笔记的缩写含义判断。知识点在 `matches`，每项的 `point` 只含 `id`、`term`、`kind`、`mastery`、`needs_attention`，并带 `occurrences`；建议在 `suggestions`，每项的 `suggestion` 带定义、别名与来源，并带 `occurrences`。`point_count` 与 `suggestion_count` 都为 0 时客户端无需扫描 |
| `POST /api/knowledge/notes/{task_id}/suggestions` | `{changed, enable?}`：自动标注打开时，需要的话启动[建议知识点](#建议知识点)的抽取；`enable: true` 打开这篇笔记的自动标注并在余额检查后开始抽取。返回 `{state: idle / running / off, job_id, error?}`，`off` 表示这篇笔记关闭了自动标注；任务进度用 `GET /api/file_parser/task/{job_id}` 查询 |
| `POST /api/knowledge/suggestions/{id}/decision` | `{decision}`：`accept` 加入知识点，`ignore` 忽略并且以后不再建议，`restore` 恢复刚忽略的建议；同名知识点已存在时返回与新建相同的 409 |

单个知识点的响应带 `version`。创建与编辑的 409 响应体是 `{"detail": {"message", "reason", "point"}}`：

| `reason` | `point` | `message` |
| --- | --- | --- |
| `term_exists` | 持有术语的知识点 | `You already have a knowledge point with this term; it was left unchanged` |
| `term_in_trash` | 持有术语的废纸篓知识点 | `A knowledge point in the trash holds this term; restore it or choose another term` |
| `version_changed` | 最新内容 | `This knowledge point changed since it was loaded` |
| `in_trash` | 废纸篓里的这个知识点 | `This knowledge point is in the trash` |

详细解释的两个写入端点按知识点 id 加锁，拿到锁后重新读取知识点，按当前文件键核对 `replaces`。等待期间原知识点被删除或并入其他知识点时返回 404，即使已重新添加同名词也会跳过模型调用。已有解释的 id 与请求不同就直接返回当前版。只有首次生成和明确替换当前版才调用模型，换版复用已保存的内容。解释读写或空间预留失败返回 503。两端点与详情中的 `explanation` 共用 `{id, text, summary, created_at, stale, has_previous}`。`stale` 表示生成时的知识点内容指纹与当前版本不同，`has_previous` 表示 `earlier` 非空即还有可换回的旧版。

`knowledge.create` 只新建知识点，`created: false` 表示这次提交已经记录过。`created: true` 时可将新建的知识点移入废纸篓撤销（`undo: trash`）。修改已有知识点用 `knowledge.update`：先经 `knowledge.get` 读到 `version` 作为 `base_version`，返回知识点与 `change_id`（`undo: change`），内容没有变化时 `change_id` 为 null。省略 `submission_id` 时，知识点 id 仍由术语、类型、定义与课程推导，内容相同的重复提交返回 `created: false`。

`knowledge.bulk_update`（`undo: change`）、`knowledge.delete`（`undo: trash`）、`knowledge.restore`（`undo: none`）各接受 1–2000 个 id，只处理当前用户有效的知识点并返回实际处理的与 `missing` 的 id，其余照常完成。`knowledge.merge`（`undo: change`）返回目标知识点与 `change_id`；`knowledge.undo`（`undo: change`）按 `change_id` 撤销编辑、批量改动或合并。`knowledge.export` 与 `knowledge.list_answers` 是只读操作；`knowledge.void_answer` 作废或恢复计入一条作答（`undo: void`）。提案预览见 `knowledge_previews.py`，`knowledge.create` 遇到已持有术语时预览同名知识点与拟建内容的 diff，并带 `notice`（`term_exists` 或 `term_in_trash`）。

### 改动记录与撤销

知识点编辑、批量改类型或课程与合并写入 `knowledge_changes` 记录，`id` 是 32 位十六进制字符串，存入写入者与写入组列。编辑记录 `kind = 'edit'`，保存每个知识点改动字段的 `before` 与 `after`（`term`、`term_key`、`kind`、`definition`、`definition_source`、`course_id`），`name` 是术语或空串；合并记录 `kind = 'merge'`，`name` 是 `来源术语 → 目标术语`，在合并写入前快照来源知识点行、两点之间的关系、改接与去掉的关系、来源的关系废纸篓、作答、复习记录、小测题、命中来源术语的笔记扫描与目标字段。记录在写入 7 天内可撤销，写入编辑记录时清理本人过期的编辑记录；撤销成功即删除记录。某点还能撤销的编辑记录是保留期内、改过该点、记录里该点 `after` 的每个字段都等于知识点当前值且在世的编辑记录，按改动时间最新在前最多列出 5 条；查询只带出该点自己的一项与改动涉及的点数，完整 payload 留在数据库。

撤销编辑记录时锁定涉及的在世知识点，只还原当前字段仍等于记录 `after` 的那些知识点，当前字段已变成其他值的知识点列入 `changed`，已删除或在废纸篓的知识点列入 `missing`；还原涉及术语冲突时返回 409 `term_taken`。撤销后删除原记录并写一条反向编辑记录（前后值互换），返回新 `change_id`，可再次撤销。撤销合并记录时先检查目标知识点存在、来源术语未被占用、两点之后没有再次合并，分别对应 `target_missing`、`term_taken`、`merged_again`，再恢复来源知识点行、原关系与关系废纸篓、作答、复习记录、小测题归属、目标别名/来源笔记/解释键、扫描记录，并按作答重算两点的掌握度；恢复后的关系成环返回 409 `relation_cycle` 且不改动任何内容。合并记录在[废纸篓](../notes/README.zh-CN.md#废纸篓)中列为 `knowledge_merge`（知识点合并），恢复即撤销合并。

`knowledge.record_answer` 通过注册表调用，没有专用 REST 路由。调用方提供题干 `stem` 和答案键 `expected_answer`，选择题和数值题由服务端判分，开放题由调用方提供 `correct`。同一用户用相同 `submission_id` 重试同一作答时只记一次，返回 `created: false`。同一编号提交不同内容，或用新编号重述已答对且仍有效的题，返回 409。撤销通过上表的作废端点完成（`undo: void`）。

章末小测、Vibe Study 复述与 `knowledge.record_answer` 共用 `KnowledgeService.record_answer` 写入证据。`error_cause` 只属于答错的作答，掌握度与下次复习按服务器时间计算，有来源句时，其偏移（UTF-16 码元）与 `task_id` 一起保存。

- 手动标记已掌握后，答对保持 100，答错回到由作答计算的掌握度。
- 重置之后，此前答对的题目可以重新作答；复述题只与重置之后的作答比较。
- 存储失败返回 503 `Knowledge storage is temporarily unavailable`；Data API 响应超限时服务端日志中的错误信息写明“too large”。
- 每个用户最多 2000 个知识点；`find_terms` 先用子串检查筛出文本中出现的术语，再进入正则。
- 另一个用户的知识点、不是 UUID 的 id 都返回 404。
- 个性化速查表读取同一个 `KnowledgeStore`（`list_points`、`list_answers`）与 `PointNames`，规划规则见 [cheatsheet](../cheatsheet/README.zh-CN.md)。
- 正文高亮的前端入口见 [HtmlNotes](../../../frontend/pages/HtmlNotes/README.zh-CN.md)。

## 验证

在 `backend-test` 容器内运行，命令前缀见[测试地图](../../../docs/testing.zh-CN.md)：

```bash
pytest tests/learning tests/persistence/test_knowledge_points_migration.py tests/persistence/test_knowledge_writers_migration.py tests/persistence/test_knowledge_relations_migration.py tests/persistence/test_knowledge_changes_migration.py tests/persistence/test_quiz_migration.py tests/persistence/test_reading_progress_migration.py tests/persistence/test_review_sessions_migration.py
```

`tests/learning/test_explanations.py` 覆盖并发生成去重、读写失败、付费前空间预留、多版换回与过期清理、按随机键读写与本地补存；`test_point_management.py` 与 `test_store_contract.py` 在两个存储后端覆盖同名重建隔离、待上传副本保留、合并失败不变与永久删除按键清文件。`tests/learning/test_knowledge_operations.py` 与 `test_progress_routes.py` 覆盖 Operation 的权限、输入校验、用户隔离及与 REST 的响应一致性。知识点写入测试还覆盖写入者、判分、重复提交和撤销。`test_point_changes.py` 覆盖编辑与合并记录的写入、7 天保留、编辑撤销与反向记录、合并撤销还原及冲突；`test_data_api_point_edits.py` 在 Data API 存储上覆盖批量改动、删除恢复、合并与撤销；`test_answer_log.py` 覆盖作答日志的筛选、分页与作废计入；`test_card_export.py` 覆盖 CSV 头、排序、引号转义与导入往返；`test_knowledge_previews.py` 覆盖各操作的预览差异、截断上限、同名 `notice` 与撤销预览。`tests/persistence/test_knowledge_writers_migration.py` 验证两套迁移保留已有行、Alembic 降级与 Data API SQL 重复执行，`test_knowledge_changes_migration.py` 覆盖 `knowledge_changes` 在两套迁移上的表、约束与索引。

`tests/learning/test_store_contract.py`、`test_service.py`、`test_routes.py`、`test_relations.py`（建议的接受与拒绝、并发写入、成环与上限、保存与回滚、合并改接、废纸篓、HTTP）、`test_prerequisites.py`、`test_point_management.py`（检索筛选与分页、改名冲突、批量删除、合并及其回滚）在 SQLAlchemy 与 Data API 两个存储上各运行一遍；Data API 存储在由 `tests/learning/conftest.py` 的 `MIGRATIONS` 建出的临时 PostgreSQL schema 上执行真实 SQL，并把 UUID 形状的字符串参数按 Data API 的 `UUID` type hint 绑定以验证 TEXT 列显式 CAST；`test_completion.py`、`test_chapters.py` 覆盖完成度公式与章节切分，`test_quiz_store_contract.py`（两个存储）覆盖题组保留、单次结案与章节得分，`test_quiz_generation.py`、`test_quiz_judge.py`、`test_quiz_placement.py` 覆盖回复校验、批改证据与归章，`test_quiz_routes.py` 在真实存储、网关与账本上覆盖 `/api/quiz`（只替换模型回复），`test_progress_store_contract.py`（两个存储）、`test_progress_service.py`、`test_progress_routes.py` 覆盖进度持久化、聚合、归属、阅读重置与手动章节完成，`test_progress_merge.py` 覆盖阅读进度的合并、按内容归章、重置、手动完成与随机编辑序列（进度从不落到别的章），`tests/persistence/test_reading_progress_migration.py` 覆盖 `0051` 独立进度的迁移回填与原有汇总保留；`test_review_sessions.py`、`test_review_routes.py`、`test_card_import.py` 与 `test_review_sessions_migration.py` 覆盖导入卡片进入新卡会话、每日新卡上限与按请求时区自然日重置、新卡评分进入排期、评分幂等、越权拒绝、时区白名单与连续天数、删除知识点后统计保留（`point_id` 置空）、批量 upsert 成功、输入顺序与整批回滚、Anki 元数据头与额外列、CSV 坏行/重复/超限与迁移；`test_point_management.py` 合并测试覆盖复习记录转到目标知识点。
