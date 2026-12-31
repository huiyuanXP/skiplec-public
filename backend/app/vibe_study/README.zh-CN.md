# Vibe Study

[English](README.md) · 简体中文

Vibe Study 保存每篇笔记的讲解、笔记各处选区生成的分支和每个知识点的学习树。浏览器端 pi Agent 通过模型代理 `/api/chat/pi` 生成讲解与分支并使用课程材料工具，见 [agents/vibeStudy](../../../frontend/agents/vibeStudy/README.zh-CN.md)，后端校验和保存已完成的结果。复述与自测由后端判定：题目和参考答案取自已存内容。

## 文件

| 文件 | 职责 |
| --- | --- |
| `schemas.py` | `ExplanationStoredBody` 校验已存讲解与快照（`steps` 最多 12 步，兼容旧的 8–12 步讲解；未截断至少 2 步，`output_truncated` 为真时至少 1 步；`diagram` 可为空）；`ExplanationBody` 用于 PUT 写入并把步骤限制为最多 7 步，可带 `note_sha256`（64 位小写 hex）、`generation_id`（1–64 位字母数字和连字符）与只用于校验的 `base_created_at`；`snapshot_explanation` 的快照含 `created_at`、`note_sha256` 与 `generation_id`；`ExplanationVersion`/`ExplanationResponse` 基于 `ExplanationStoredBody`，`stale` 为 `bool \| None`，响应带 `previous` 上一版快照。`CardAnswer`（`BranchNode` 与 `FollowUp` 的基类）可带 `output_truncated` 标记截断回答。`RetellRequest` 校验复述请求及其目标（`RetellTarget`），`RetellEntry` 是保存的复述与判定（`MAX_RETELL_ENTRIES=10`），`RetellResult` 带记录结果；复述比较标签最长 200 字符、标题 120 字符。`TreeBody` 校验知识点树，`NoteTreeBody` 校验笔记分支。两者共用 `BranchNode` 和 `FollowUp`。 |
| `artifacts.py` | `VibeArtifacts(username)` 通过 `UniversalFileHandler` 和 `require_s3_sync` 读写用户自己的 `users/<username>/vibe_study/`。当前讲解在 `explanations/<task_id>.json`，删除的讲解按删除编号 `<task_id>.<12 位小写 hex>` 整份保存在 `deleted_explanations/<删除编号>.json`（含 `previous`），复述在 `retells/<task_id>.json`（`{version: 1, entries: [...]}`，最新在前，最多 10 条），笔记分支在 `note_trees/<task_id>.json`，知识点树在 `trees/<point_id>.json`。`read/write/delete_deleted_explanation` 读写删除快照，`delete_explanation`、`delete_retells` 与 `delete_note_tree` 分别删除当前讲解、复述与笔记分支文件，`new_deleted_explanation_id` 生成删除编号，`deleted_explanation_task_id` 从删除编号取笔记 task id（非法编号抛 `FileArtifactError`）；保存讲解时把旧讲解写入 `previous`（只保留最近一份）。`locked_explanation(username, task_id)` 与 `locked_retells(username, task_id)` 用进程内任务锁加 `named_lock` 串行每个短读-合并-写（键 `explanation:{username}:{task_id}`、`retell:{username}:{task_id}`）。 |
| `deleted_explanations.py` | 删除讲解的完整生命周期，均在 `locked_explanation(username, task_id)` 内执行：`delete` 先写快照、再写删除标记、最后删除当前文件（任何一步失败抛 `FileArtifactError`，回滚标记和快照，当前讲解保持可读）；`restore` 只在保留期内恢复，读取失败时标记和快照都保留，当前已有新讲解时先把新讲解作为一次新的删除放入废纸篓再写回旧快照，标记移除成功后恢复即完成，随后删除恢复出的快照文件属于收尾、失败只记日志并保留文件，事务正常提交；标记移除失败时写回原来的当前讲解（原本没有当前讲解则删除刚写回的当前文件），写回成功后再清掉本次新建的快照和标记并抛 `FileArtifactError`，写回失败则保留新建快照供再次恢复；`purge` 先认领标记、删除快照、再删标记；`purge_all_of_note` 按 `<task_id>.` 前缀清除一篇笔记的全部快照文件和标记，包括标记已移除的残留快照。 |
| `migrate_deleted_explanations.py` | 一次性迁移命令：把旧格式讲解标记（`item_id` 为 task id）换成删除编号，保留 `name` 与 `deleted_at`，把当前文件搬成快照，见[迁移删除讲解](#迁移删除讲解)。 |
| `retell.py` | 按目标取已存内容（`resolve_subject`）、生成题干和参考文本、经网关判定、保存复述并记入知识点作答。 |
| `retell_judge.py` | 判定的提示词与回复校验，纯函数。 |
| `branches.py` | `open_tree` 统一读写、版本与可见性，`owned_point` 校验知识点归属。`change_trashed_branch` 恢复或彻底删除子树，`purge_note_study` 在笔记清理时持讲解、复述和笔记树的锁移除标记、当前讲解文件、全部讲解快照和关联文件。 |
| `routes.py` | 路由前缀 `/api/vibe-study`，模块加载时注册 `vibe_study` 用途。笔记经 `NoteRoute` 过滤废纸篓并拒绝已上传论文 id，`find_note_file` 在当前用户的任务目录读取 Markdown 或 HTML。讲解的当前文件存在即为当前讲解；`PUT` 先按 `generation_id` 返回已存内容，再按 `base_created_at` 校验冲突；`DELETE` 把当前讲解连同上一版写成新的删除快照移入废纸篓并返回 `{success: true, delete_id}`；`GET/POST /notes/{task_id}/retell` 提供复述列表与判定；笔记在废纸篓时讲解返回 404。知识点归属经 `owned_point`（`KnowledgeService.get_point`）校验。 |

## 接口

讲解、复述和分支接口读取存储内容（含笔记正文）出错时返回 503，只有确认当前用户的可见范围内不存在所请求的资源时才返回 404。

| 路由 | GET | PUT |
| --- | --- | --- |
| `/notes/{task_id}/explanation` | 读取当前讲解，正文的 SHA-256 与记录的 `note_sha256` 不同时 `stale` 为 `true`、相同为 `false`、没有记录摘要为 `null`；响应带 `output_truncated` 与 `previous`（上一版内容及其自己的 `created_at`、`stale`（按其快照的 `note_sha256` 计算），最多保留一份；旧文件缺少标记按未截断读取；已存 8–12 步旧讲解按原步数返回）。没有当前讲解返回 404。 | 保存 `draw` 单图或 `steps` 白板（`diagram` 可为空）；请求可带 `note_sha256`（生成时读到的笔记摘要，保存时原样记录，省略则不写该字段）与 `generation_id`（当前版或 `previous` 已有同一 id 时直接返回已存响应、不写文件）；显式给出 `base_created_at` 且与当前讲解的 `created_at`（没有当前讲解时为 `null`）不同时返回 409 `{code: "EXPLANATION_CHANGED", created_at}`、不写文件，先判断 `generation_id` 再判断 `base_created_at`。保存新讲解时把当前讲解移入 `previous`，若当前是截断版本则沿用它的 `previous`，避免挤掉上一份完整讲解；旧 8–12 步讲解也保留在 `previous`。白板写入需要 2–7 步（`output_truncated` 为真时至少 1 步），每步有讲解 `say` 和可选术语 `term`（1–80 字）。已删除的讲解保持在自己的快照里。 |
| `/notes/{task_id}/explanation`（DELETE） | 把当前讲解连同 `previous` 整份写成新的删除快照移入废纸篓，返回 `{success: true, delete_id}`；`delete_id` 为 `<task_id>.<12 位小写 hex>`，可直接用于废纸篓恢复，快照保留到到期清理；没有当前讲解返回 404。 | |
| `/notes/{task_id}/retell` | 返回 `{task_id, entries}`，最新在前；`mode=retell\|self-test` 按模式过滤，`kind` 加目标字段（`created_at` / `point_id` / `reply_id`）只返回按该目标当前参考文本判定的记录（[复述判定](#复述判定)）。 | `POST` 判定、保存并记录一条复述，超过 10 条时删除最旧一条。 |
| `/notes/{task_id}/tree` | 返回 `task_id`、`version`、`nodes`。 | 每篇笔记可有多个根。根的 `anchor_source` 可以是 `note`、`explanation`、`diagram` 或 `question`。 |
| `/points/{point_id}/tree` | 返回 `point_id`、`version`、`nodes`。 | 每个知识点的非空树有一个根。 |

- 首次读取分支返回版本 0 和空列表。保存整棵树时提交 `base_version` 和 `nodes`。进程内的任务锁和 PostgreSQL 事务级 advisory lock 按用户和所属笔记或知识点串行处理读写，保存成功时版本加一，版本过期返回 409。归属校验失败返回 404，结构非法返回 422，存储写入失败返回 503。
- 讲解保存与删除、讲解恢复与彻底删除、复述保存、笔记彻底删除以及产物彻底删除共用对应的命名锁（`explanation:{username}:{task_id}` 或 `retell:{username}:{task_id}`，进程内任务锁加 `persistence/locking.py` 的 `named_lock`）：锁包住读取当前讲解、写或删删除快照、读写标记和文件的短临界区，跨进程由 PostgreSQL 事务级 advisory lock 串行，后到者读到前一次写入的结果；标记改动加入锁所在事务，异常回滚。笔记彻底删除分别在 `locked_explanation`、`locked_retells` 和笔记清理的 `locked_translation` 下删除文件与标记，并发保存等待清理完成后发现笔记已不存在。
- 树最多 200 张卡片（含尚未彻底移除的隐藏卡片）、8 层，子卡片必须排在父卡片后面。每张卡片保存 `anchor_text`、可选的 UTF-16 偏移 `anchor_start`、可选的首次问题 `question` 和回答。卡片内后续问答按顺序保存在 `follow_ups`（默认空列表，最多 20 条），每次提问为 1–2000 字。选中某次追问的回答再开分支时，子节点的 `anchor_turn_id` 指向父卡片内唯一的追问 ID。
- SVG 由存储层限制形状和长度（24,000 字符），浏览器在渲染前按严格的 SVG 白名单清理。
- 恢复笔记时讲解、复述和笔记分支同时可见，彻底删除时随 [笔记清理](../notes/README.zh-CN.md#废纸篓) 逐一在对应命名锁下清除当前讲解、全部讲解快照与标记、复述和笔记分支。讲解也可单独移入七天废纸篓并从 Trash 恢复；恢复时若笔记已有一份新讲解，先把新讲解作为一次新的删除放进废纸篓，再把旧快照写回当前讲解，两份可互换恢复；标记移除成功后恢复即完成，删除旧快照文件失败只记日志，接口仍返回成功，残留快照没有标记，随笔记彻底删除由 `purge_all_of_note` 按文件清理；恢复失败时写回原来的当前讲解并清理本次新建的快照，当前讲解与废纸篓保持原样，之后仍可再次恢复。删除知识点只把它移入废纸篓，学习树与分支在废纸篓期间和恢复后都保留；彻底删除或到期清理知识点时 `delete_trees` 清除对应的知识点树，合并后来源知识点的学习树随合并记录保留，撤销合并后可继续使用，合并记录彻底删除或到期清理时由 `delete_trees` 清除。

## 迁移删除讲解

旧版删除讲解只写 `item_id` 为笔记 task id 的 `artifact_trash` 标记并保留 `explanations/<task_id>.json`。一次性迁移把这类标记换成删除编号，保留名称和 `deleted_at`（7 天期限不变），把当前文件搬成 `deleted_explanations/<删除编号>.json`。当前文件确认缺失的标记没有内容可恢复：演练时单独计为 `missing` 并保留，`--apply` 在讲解锁内删除该标记；存储读取失败仍报错并保留标记。默认只读演练，`--apply` 写入，可重复运行；最后打印迁移前后的标记条数与快照条数，写入后标记数应为迁移前减去 `missing`、快照数应为迁移前加上已迁移数（演练时两者不变），条数对不上或有失败时返回非零。

```bash
python -m app.vibe_study.migrate_deleted_explanations                     # 演练，只读
python -m app.vibe_study.migrate_deleted_explanations --apply             # 写入
```

## 复述判定

`POST /notes/{task_id}/retell` 的请求体是 `mode`（`retell`/`self-test`）、`target`、`retelling`（去空白后 1–4000 字）、`language`（`zh`/`en`）、`provider`（Endpoint id 或自部署版的 `agent:<provider_id>`）与 `model`。`target` 指向已存内容：

| `target` | 参考文本 | 题干取自 |
| --- | --- | --- |
| `{kind: "explanation", created_at}` | 当前版或 `previous` 版讲解的 `summary` 加编号的步骤 | 笔记清单显示的标题（文件名） |
| `{kind: "note_branch", reply_id}` | 笔记树里该卡片或追问的回答 | 追问或选区、笔记标题；自测用卡片选区 |
| `{kind: "point_branch", point_id, reply_id}` | 知识点树里该卡片或追问的回答 | 追问或选区、知识点术语；自测用卡片选区 |

- 题干与界面显示的文案一致（`retell.py` 的 `_STEMS` 与 `frontend/public/locales`），作答指纹据此识别重复题。
- 判定经 [learning](../learning/README.zh-CN.md) 的 `call_model` 走网关，按用途 `vibe_study`（插件 `vibe-study`）记账；`vibe_study` 用途由 `vibe_study/routes.py` 注册，浏览器默认 Profile 的路由见 [llm](../llm/README.zh-CN.md)。模型调用期间不持有锁和事务。自测把题干交给模型限定判定范围，讲解图随参考文本一起给模型。
- 模型逐项返回理解对照。服务端要求对照齐全、每条 `correct`/`wrong` 项引用的原话出现在复述里，并由各项状态得出 `correct`。
- 保存时在复述锁内确认笔记仍在；随后记入知识点开放题作答：知识点树记到当前知识点，笔记分支按卡片选区加参考文本、讲解按参考文本匹配知识点，记至多三个，需要关注的优先。响应 `201 {entry, recording: {kind, count}}`，`kind` 为 `recorded`、`already`（已答对过同一题）、`none`（没有匹配知识点）或 `failed`（复述已保存，作答写入失败）。
- 失败时不写任何记录：笔记或知识点不属于该用户 404，目标已替换或删除 409，网关错误沿用其状态码（超时 504），回复无法核对返回 502 `{detail: {code: "judgement_unusable", message}}`，存储失败 503。复述和自测批改前先读取已存历史，读取失败时返回 503 且不调用模型。

## 删除分支

`DELETE /notes/{task_id}/tree/{node_id}` 和 `DELETE /points/{point_id}/tree/{node_id}` 接收查询参数 `base_version`。成功返回 `version`、`trash_id` 与仍可见的 `nodes`，知识点树的根在废纸篓时另有 `root_trashed: true`。树的 GET、PUT 和分支 DELETE 响应在有隐藏卡片时返回 `hidden_count`，包括被间接隐藏的所有后代，每张卡片只计一次。

- 数据库记录被删除分支的根和删除时间等元数据。整棵树和追问保留在原文件内。保存可见节点时，服务端合并隐藏节点并校验完整结构。用普通 PUT 省略已保存的卡片或重新提交隐藏的卡片会返回 409。
- [统一废纸篓](../notes/README.zh-CN.md#废纸篓) 处理七天恢复、清空和到期清理。恢复时重新显示原卡片，删除后新建的分支保持原样。父级和子级先后独立删除时须先恢复父级，永久清除父级时一并清理子树标记。
- 删除与恢复都会增加树版本。文件写入失败时标记事务回滚。学习树读取失败、文档损坏或存在标记但文件缺少对应节点时返回 503，并保留删除标记。知识点树的根仍在废纸篓时禁止生成替代根。

## 验证

在 `backend-test` 容器内运行，命令前缀见[测试地图](../../../docs/testing.zh-CN.md)。

```bash
pytest tests/vibe_study tests/notes/test_trash.py tests/persistence/test_trash_migration.py
```

`test_explanations.py` 覆盖鉴权、讲解覆盖、按生成时摘要标记 `stale`、缺摘要的 `stale` 为 `null`、`generation_id` 幂等重发、`base_created_at` 冲突、已存 12 步兼容读取、旧 10 步的 `previous` 在重新生成后保留、写入 7 步上限、上一版保留与过期标记、删除后保存失败时仍留在废纸篓；恢复与彻底删除由 `tests/notes/test_trash.py` 覆盖。`test_migrate_deleted_explanations.py` 覆盖演练与写入、名称与删除时间保留、缺失当前文件的标记删除与读取失败保留、失败与条数不一致的返回码以及迁移后恢复。`test_retells.py` 覆盖复述列表、按模式和目标过滤、上限淘汰、写入失败、并发保存、读回比较结果与跨用户隔离。`test_trees.py` 覆盖多根选区、追问、父子锚点、旧版数据、版本冲突、写入失败、跨用户隔离、结构限制和知识点树随废纸篓保留与清理。`test_retell_answers.py` 覆盖三类目标与中英题干、判定校验、错因、重复作答、超时与余额、目标失效和知识点记录（只替换网关对话服务）。`test_trash.py` 覆盖两个持久化后端的 Markdown 笔记分支移入废纸篓、恢复与彻底删除。
