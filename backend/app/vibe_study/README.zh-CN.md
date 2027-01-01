# Vibe Study

[English](README.md) · 简体中文

讲解、深学、追问和复述批改由[服务端回合](../agent_sessions/README.zh-CN.md)执行。API 和 worker 共用 [`llm/purpose_registry.py`](../llm/purpose_registry.py) 登记的 `vibe_study` 用途。`routes.py` 登记回合类型 `VibeStudyTurnKind`。关闭浏览器后，服务端继续生成并保存结果。重开时浏览器读取已存内容，接上未结束的回合，或展示失败原因和待保存的结果。

## 接口

以下路由以 `/api/vibe-study` 为前缀，限当前用户。请求与响应结构见 [schemas.py](schemas.py)。

| 回合接口 | 行为 |
| --- | --- |
| `POST /notes/{task_id}/turns` | 提交 `turn_id`、文档 `scope`、模型选择和 `input`。新建返回 201。同 id 重发或同一操作已有活动回合时返回 200 和原回合。 |
| `GET /turns` | 返回可见笔记中每个操作的最新回合，限排队中、运行中、失败或完成后待保存的回合。 |
| `POST /turns/{turn_id}/save` | 用已完成的 `output` 补存，成功返回 `save_error: null`，存储仍失败返回 503。 |
| `DELETE /turns/{turn_id}` | 停止活动回合或移除已结束的回合记录。重复调用同样返回 204。 |
| `DELETE /turns` | 停止当前用户全部活动的 Vibe Study 回合，返回 204。 |

`requests.py` 按用户和操作区分会话。同一会话同时只执行一个回合，多个标签页通过 `GET /api/agent/turns/{id}/events?after=<seq>` 续读同一份步骤与正文。讲解、深学和追问在新建回合前先补存同一会话上一回合待保存的结果。补存失败时返回 503 和原因，原结果仍可通过 `GET /turns` 找回。

| `input.kind` | 区分操作的依据 | 结果 |
| --- | --- | --- |
| `explain` | 笔记 | 整篇讲解 |
| `branch` | 学习树、父卡片、引文位置与内容、提问 | 深学卡片 |
| `follow` | 学习树与卡片 | 卡片内追问 |
| `retell` | 笔记、模式与目标 | 复述或自测的判定与作答记录状态 |

`turns.py` 使用内置 `pi` 和[模型目录](../llm/README.zh-CN.md#外部-agent-来源)中可用于该用途的 Endpoint 模型，也接受声明 `Capability.SESSION` 的外部 Agent Provider。每个新回合在创建回合记录前经 `resolve_endpoint_for_dispatch(..., needs=Capability.SESSION)` 核对；重发已有回合 id，或重新提交答案待补存的复述，直接沿用该回合，无需核对模型。自部署版失败的回合把网关、调度选择或 Endpoint 未找到的原文存为错误；上游故障设 `client_error=false`，上游原文只留在网关日志，线上版继续使用通用失败文案。讲解、分支、追问和复述批改每回合自带全部上下文，不保留 Harness 会话（`TurnPlan.session_id` 与 `resume` 为 `None`）；外部来源的思考强度只取请求的 `thinking`，图片还要求 Provider 握手声明 `images`。Profile 的 Mode 与系统提示由 `session_profile` 选出：讲解、分支和追问的 Mode 在 Provider 当前 `modes` 中时生效，非空系统提示接在系统提示词之前并以空行分隔，使输出格式要求保持在最后；复述批改只应用 Mode。回合记录的 `provider` 为实际执行的 Harness。网关按用途 `vibe_study`、插件 `vibe-study` 记录用量。余额为负时，回合在模型调用前以 `insufficient_tokens` 失败。

生成失败可重试。失败的回合在回合记录里保留原来源、模型和思考强度，`GET /turns` 返回 `provider`、`model`、`thinking` 和 `scope`，重试按同一选择提交。浏览器一直沿用该选择，直到用户改选模型或思考强度；原来源不可用时，原因照常显示在原位，用户换来源后再重试才使用新来源。完成后保存失败时，回合保留 `output` 和 `save_error`。补存直接写入已有结果，无需再次调用模型。点停止、关闭分支或复述框会停止对应回合，删除笔记会停止该笔记的回合，停用插件或退出登录会停止全部学习回合。停止时丢弃草稿，已保存的回答保留。

## 结果与存储

`artifacts.py` 通过 `UniversalFileHandler` 读写 `users/<username>/vibe_study/`。讲解和复述按笔记加锁，分支按所属笔记或知识点加锁。服务端在完成和补存时共用同一写入逻辑。文件读写、删除失败或删除编号无效时抛出内核的 `FileArtifactError`。

| 读取接口 | 文件 | 写入与读取规则 |
| --- | --- | --- |
| `GET /notes/{task_id}/explanation` | `explanations/<task_id>.json` | `explanations.py` 以回合 id 为 `generation_id` 去重。`previous` 保留上一份完整讲解。每版按各自的 `note_sha256` 判断 `stale`，缺少摘要时为 null。 |
| `GET /notes/{task_id}/tree` | `note_trees/<task_id>.json` | 一篇笔记可有多个根。 |
| `GET /points/{point_id}/tree` | `trees/<point_id>.json` | 同一知识点跨笔记共用一棵单根树。 |
| `GET /notes/{task_id}/retell` | `retells/<task_id>.json` | 每篇保留最近 10 条，最新在前。可按 `mode` 过滤。指定目标时仅返回参考文本仍匹配的记录。 |

讲解与分支的提示词、语言判断、解析和概念图排版集中在 [agents/vibeStudy](../../../agents/vibeStudy/README.zh-CN.md)。服务端经 `cli.ts` 调用，浏览器用同一解析器显示草稿。新讲解最多 7 步，超限自动重写一次。读取已存讲解支持最多 12 步。模型输出截断时保留可用内容并标记 `output_truncated`。

`branches.py` 在最新的树上按 `reply_id` 去重、追加回答并递增版本。每棵树最多 200 张卡片（含废纸篓中的卡片）、8 层，每张卡片最多 20 条追问。首次读取返回版本 0 和空列表。

`DELETE /notes/{task_id}/explanation` 由 `deleted_explanations.py` 把讲解连同上一版存为 `deleted_explanations/<delete_id>.json`，返回 `delete_id`。七天内从[废纸篓](../notes/README.zh-CN.md#废纸篓)恢复时，已有的新讲解先另存为独立快照。彻底删除笔记时清除讲解与快照、复述和笔记树。知识点树随所属知识点彻底删除。

`trash.py` 对接统一废纸篓，负责停止已删除笔记的回合、为定时清理登记回合类型，并计算学习记录占用的存储空间。

关联笔记的[插件文档](../kernel/README.zh-CN.md#废纸篓与清理)由内核按链接管理。最后一个关联对象移入废纸篓时，文档随之隐藏。恢复任一关联对象后，文档重新可见。单独删除的文档仍留在废纸篓。彻底删除笔记时移除对应链接，最后一条链接移除时一并清理文档、版本和检查点。

## 迁移删除讲解

旧版删除讲解只写 `item_id` 为笔记 task id 的 `artifact_trash` 标记并保留 `explanations/<task_id>.json`。一次性迁移把这类标记换成删除编号，保留名称和 `deleted_at`（7 天期限不变），把当前文件搬成 `deleted_explanations/<删除编号>.json`。当前文件确认缺失的标记没有内容可恢复：演练时单独计为 `missing` 并保留，`--apply` 在讲解锁内删除该标记；存储读取失败仍报错并保留标记。默认只读演练，`--apply` 写入，可重复运行；最后打印迁移前后的标记条数与快照条数，写入后标记数应为迁移前减去 `missing`、快照数应为迁移前加上已迁移数（演练时两者不变），条数对不上或有失败时返回非零。

```bash
python -m app.vibe_study.migrate_deleted_explanations                     # 演练，只读
python -m app.vibe_study.migrate_deleted_explanations --apply             # 写入
```

## 复述判定

`retell` 回合的输入包含 `mode`（`retell` 或 `self-test`）、`target`、`retelling` 与 `language`。`retell.py` 从已存内容取得题干与参考答案，目标已替换或删除时提交返回 409。批改前先确认复述历史可读。

| `target` | 参考文本 | 题干取自 |
| --- | --- | --- |
| `{kind: "explanation", created_at}` | 当前版或 `previous` 版讲解的 `summary` 加编号的步骤 | 笔记清单显示的标题（文件名） |
| `{kind: "note_branch", reply_id}` | 笔记树里该卡片或追问的回答 | 追问或选区、笔记标题；自测用卡片选区 |
| `{kind: "point_branch", point_id, reply_id}` | 知识点树里该卡片或追问的回答 | 追问或选区、知识点术语；自测用卡片选区 |

`retell_judge.py` 构造判定提示词并核对模型引用的复述原话。判定通过校验后，以回合 id 保存复述，再记入知识点作答。知识点树记到当前知识点，笔记分支和讲解按内容匹配至多三个知识点。结果的 `recording.kind` 为 `recorded`、`already`（已答对）、`none`（没有匹配）或 `failed`（复述已保存，作答记录失败）。批改完成但复述保存失败时，重新提交相同输入也会直接补存。

## 删除分支

`DELETE /notes/{task_id}/tree/{node_id}` 和 `DELETE /points/{point_id}/tree/{node_id}` 接收查询参数 `base_version`。版本冲突返回 409。成功返回新版本、`trash_id` 与可见节点。数据库记录删除标记，文件保留子树与追问。读取和删除时 `hidden_count` 包含隐藏的后代，知识点树的根在废纸篓时 `root_trashed` 为真。

- [统一废纸篓](../notes/README.zh-CN.md#废纸篓) 处理七天恢复、清空和到期清理。恢复时重新显示原卡片，删除后新建的分支保持原样。父级和子级先后独立删除时须先恢复父级，永久清除父级时一并清理子树标记。
- 删除与恢复都会增加树版本。文件写入失败时标记事务回滚。学习树读取失败、文档损坏或存在标记但文件缺少对应节点时返回 503，并保留删除标记。知识点树的根仍在废纸篓时禁止生成替代根。

## 验证

在仓库根目录运行 `scripts/backend-test.sh tests/vibe_study tests/notes/test_trash.py tests/persistence/test_trash_migration.py`。
