# Chaptered note generation

[English](README.md) · 简体中文

按提纲并行写笔记。`note.generate` 流程把讲座切成章，每章由一个写手独立生成，合并后统一做渲染检查与定点修复。整篇只有一个 H1（讲座标题），每章是一个 H2。流程由 [Runner](../../kernel/README.zh-CN.md#recipe-与-goal) 执行，定义在 `recipe.py`。

## 文件

| 文件 | 职责 |
| --- | --- |
| `models.py` | 各阶段共享的 Pydantic 契约：`Generation`、`TranscriptSegment`、`SourceItem`、`SourceIndex`、`Chapter`、`Outline`、`ChapterResult`、`Usage`（`Usage.from_provider(model, usage)` 给 provider 返回的用量计价，`Usage.from_agent(model, usage)` 给 Node agent CLI 的用量计价，均按 [llm pricing](../../llm/README.zh-CN.md)）、`StageTiming`、`RenderStats`、`RunManifest` |
| `transcript.py` | `load_transcript_segments(task_folder) -> list[TranscriptSegment]`：按内容识别 `transcription.*` 的 WebVTT / SRT（`webvtt-py`）/ Whisper JSON（`segments[].start/end/text`）/ 纯文本；cue 解析后的文本少于非时间行文本的 90%（单 cue 内含空行，如 Voxtral 分片拼接）时按纯文本读取；折叠 ≤1000 字符的段内连续重复 ≥4 次的短语，合并间隔 ≤30 s 的相邻重复或近似重复段（相似度 ≥0.9）。`parse_transcript(content)`、`format_transcript(segments)`（`mm:ss - text`，超过 1 小时为 `h:mm:ss`，无时间的纯文本按行输出） |
| `source_index.py` | `build_source_index(task_folder) -> SourceIndex`：幻灯片按 `slides_img/all_pages.json` 的文件顺序（即多 PDF 的全局阅读顺序）编号，帧按 `frame_MM_SS` 时间排序，录音时长取转录与帧的最大时间；`load_source_texts_with_aliases(task_folder)` 读取全部来源文本与 `pdf_manifest.json` 条目的 `aliases`，按别名给被替换 PDF 的旧哈希展开页文本键供保留的旧内容解析；`load_source_texts(task_folder)` 只返回展开后的文本；引用哈希规则见[替换 PDF 后的引用哈希](#替换-pdf-后的引用哈希) |
| `outline.py` | 提纲提示词与解析：`build_outline_messages`、`validate_and_repair_outline`、`repair_outline_with_report`、`outline_has_usable_chapters`、`deterministic_outline`、`slice_for_chapter`、`max_chars_band`、`is_short_input`；用户审阅后的提纲：`normalize_edited_outline`、`OutlineEditError`，见[大纲审阅](#大纲审阅) |
| `writer.py` | 章节写手：`build_chapter_messages`、`fallback_section`、`save_chapter`、`prune_chapter_parts`；每次尝试的草稿写到 `note_parts/drafts/ch_NN/attempt_XX/draft.md` 并登记 `note.chapter.draft`，最终章节登记 `note.chapter`；章节断点读写 `ch_NN.md` / `ch_NN.meta.json`，引用按 PDF 哈希别名处理，规则见[替换 PDF 后的引用哈希](#替换-pdf-后的引用哈希)；`CHAPTER_TEXT_INTERVAL_S`、`MAX_TURNS`、`AGENT_TIMEOUT_S` 是章节流式快照与工具的间隔、轮数和超时 |
| `merge.py` | 确定性合并：`merge_chapters`（纯函数）、`merge_chapter`（某一章在整篇合并结果中的那一节）、`finalize_note`（LaTeX 定界符与图片引用转换） |
| `render_check.py` | 渲染检查与定点修复：`check_markdown`（Node `run_render_check` 与引用检查）、`ask_round`（构造一次带 `render_check` 与 `edit_block` 工具的 Runner 提问）、`repair_with_ask`（按 `ask_round` 的结果更新块并重查，`fallback=False` 时记 `repaired_ids` / `remaining_ids`）、`repair_without_model`（确定性兜底）、`persist_repair_state`、`load_citation_sources`、`check_citations`、`fallback_block`。`repair` 步用 `StepWork` 执行 `repair_with_ask`，经 `run.timeout` 限制检查与每轮修复的剩余时间；轮次完成后 `persist_repair_state` 写 `note_parts/repair/round_NN.md`，终稿写 `note_parts/repair/final.md` 并登记 `note.repair`（key `final`）。单章重写与分步重做的断点由 `RepairCheckpoint` 读写 |
| `recipe.py` | `note.generate` 的 Recipe 与 Goal：`NoteInputs`、`NoteObserver`、`ChaptersFailed`、`outline_input_sha256`、`OutlineCheckpoint`、`ChapterCheckpoint`、`RepairCheckpoint`、`RepairScope`、`outline_fallback`、`describe`、`reuse_active`、`begin_generation` / `pause_generation` / `finish_generation` / `resume_language`、`save_outline`、`merge_note`、`RECIPE`、`GOAL`。四步依次为 `outline`、`chapters`、`merge`、`repair` |
| `pipeline.py` | 入口 `generate_chaptered_note`；`note_run`（持有 `note.generate` 流程锁，可传 `scope` 取 `note.generate:<scope>` 锁）；`plan_outline`（只运行 `outline` 步，返回 `OutlinePlan(index, texts, outline, usage, reused, aliases, fallback, input_sha256, generation)`；`provider` 指定提纲来源（Endpoint id 或 `agent:<id>`），其 Agent id 计入输入哈希；`should_stop` 传入停止检查，`deadline` 限制每次提纲调用的剩余时间；`save=False` 时不替换 `note_parts/`，`draft_dir` 把已付费的提纲与来源索引保存在其他目录，先取该目录中输入哈希一致的提纲（草稿目录 `ch_*.meta.json` 使用严格列举，存储故障向上抛出；草稿中的 fallback 提纲只在草稿目录已有 `ch_*.meta.json` 时复用），新生成的 `source_index.json`/`outline.json`/`outline.meta.json` 先写草稿目录再写 `note_parts/`）、`plan_reviewed_outline`、`save_outline_plan`、`outline_event`、`finish_chaptered_note`、`EventObserver`、`write_run_manifest`、`stage_timings`、`chapter_results`、`chapter_warnings`、`resolve_generation_mode` |
| `regenerate.py` | 单章重新生成：`load_outline`、`resolve_chapter`、`run_writer_model`、`saved_language`、`regenerate_chapter`，见[单章重新生成](#单章重新生成) |
| `../poml_prompts/outline.poml` | 内置 `pi` 的提纲 prompt：全部幻灯片、帧、带 `[mm:ss]` 的转录整段送入，输出 `OutlineDraft` JSON |
| `../poml_prompts/outline_agent.poml` | 外部 Agent Provider 的提纲 prompt：与 `outline.poml` 同结构，课件文本按 JSON 数据信封送入并标明只作资料 |
| `../poml_prompts/generate_chapter.poml` | 章节 prompt：讲座标题/概述/术语表、本章标题与概述、上一章概述、下一章标题、可回指章节、`slice_for_chapter` 的材料与 `max_chars` |

## 步骤与断点

| 步骤 | 产物 | 断点文件 | 指纹 | 各入口写入目录 |
| --- | --- | --- | --- | --- |
| `outline` | `note.outline`（`Outline`） | `outline.json`、`outline.meta.json`、`source_index.json` | `outline_input_sha256`：来源索引去掉 `task_folder`，加 model、effort、language、lecture_name（缺省取目录名，读取时也接受旧空值指纹）、由 provider 得出的 Agent id（内置来源为 null）与主题 | 首次生成 `note_parts/`；分步重做先写 `.regenerate/` 再写 `note_parts/`；单步作业 `.note_steps/outline/`；单章重写读取 `note_parts/outline.json` |
| `chapters` | `note.chapter`（每章 `WrittenChapter`，保存为 `ChapterResult`） | 每章 `ch_NN.md`、`ch_NN.meta.json`；尝试稿 `drafts/ch_NN/attempt_XX/draft.md` | Runner 默认指纹 `call_fingerprint(messages, model, effort)`，`messages` 是渲染后的章节 prompt | 首次生成 `note_parts/`；分步重做先写 `.regenerate/` 再写 `note_parts/`；单步作业 `.note_steps/ch_NN/`；单章重写先写 `.staging/chapter_rewrite/`，交付时写 `note_parts/` |
| `merge` | `note.merged`（Markdown 字符串） | 无，本地计算 | — | 合并结果直接交给 `repair` 步；单步块修复经 `given={"merge": markdown}` 提供输入 |
| `repair` | `note.final`（`RepairedNote` 与 `RenderStats`） | 整篇 `repair/final.md`、`repair/final.meta.json`；轮次快照 `repair/round_NN.md`；单章 `repair/ch_NN.md`、`repair/ch_NN.meta.json` | `_repair_fingerprint(markdown, model, effort)`；单步块修复另按正文、块 id、引用与模型计算输入哈希 | 首次生成 `note_parts/repair/final.*`；分步重做 `.regenerate/repair.md`、`repair.meta.json`，命中时补写 `note_parts/repair/final.md` 与 `note.repair/final`；单步作业 `.note_steps/repair/.regenerate/repair.md`、`repair.meta.json`（只保存有修复块的草稿）；单章重写 `note_parts/repair/ch_NN.*` |

`merge` 的产物由 `merge_note` 与 `finalize_note` 生成，`note.merged` 不单独落盘断点。各步骤的 `Checkpoint.load(fingerprint)` 按指纹返回可复用结果，`save` 写入断点，`done` 完成流式快照与产物登记。

整篇生成在第一次调用模型前经 `begin_generation` 写入 `note_parts/generation.json`。记录包含随机编号 `id`、当前请求的 `task_id`、`language` 与 `model`。大纲、章节、整篇修复终稿随各自正文配对写入元数据，`generation` 保存这一轮的编号，`content_sha256` 校验对应正文。

`reuse_active` 给出各步骤共用的复用规则。断点先校验正文和输入指纹，章节还须为 `done`。

1. 后台任务（`reuse=True`）与等到前一轮成功的重叠请求（`run.overlapped`）按指纹复用。
2. 主动生成（`reuse=False`）续跑未完成的轮次，沿用编号并更新任务号、语言和模型，只接受属于该轮的断点。各步骤按输入指纹判断模型、语言等变化是否需要重做。正文保存成功后，`finish_generation` 核对编号与任务号并关闭本轮。生成按钮遇到已完成、等待审阅的任务或暂停记录时开启新一轮。任务表读取失败会记录警告并保留续跑机会。
3. 旧目录缺少生成记录和 `note.md`，且有无编号的已完成章节或校验通过的无编号大纲配对时，续跑先为正文校验通过的旧断点配对补写编号，再按指纹复用。迁移期间记录临时携带 `legacy: true`，中断后可继续补号，完成后记录只保留上述四个字段。已有 `note.md` 的旧目录按主动重做处理。
4. 等待审阅时 `pause_generation` 给本轮记录加上 `paused: true`。审阅页主动重试提纲会调用模型。提交审阅结果时，任务号匹配就沿用编号并清除暂停标记，其他情况开启新一轮。外部提纲的指纹保留原 Agent 和提纲模型，记录中的模型更新为写章模型。保存审阅结果失败时恢复暂停。单章、分步和单步作业各自使用对应的断点范围。

`NoteInputs.draft_dir` 的草稿读取按输入哈希命中，命中后仍经 `save_chapter` 或 `save_outline` 写入 `note_parts/`。单章重写在同一章的流程锁内按正式章节版本续用未交付稿与修复进度，等待到成功运行的重叠请求复用正式章节与修复终稿。

整篇、分步和单章生成每轮渲染和引用检查后，`*.meta.json` 的 `progress` 都记录已用轮数和按原文块 id 累积的合格编辑。当所有块仍需修复时，编辑集合为空。重试时先核对输入指纹，整篇还核对本轮 `generation`。修复从原文划分块，复查通过的编辑沿用原 id，即使编辑增加段落也能对准其余块。剩余轮次只允许模型修改尚未修好的块。轮次用尽后直接按本步规则处理剩余块。检查终稿后用 Markdown 与元数据配对替换进度。单步块修复先按指定版本核对原文哈希，只为有合格编辑的轮次保存进度。所有编辑都未通过时作业失败，用户可重新发起修复。重试优先续用草稿，完整结果保留该版本的来源记录。

取消与 Endpoint：

- `note_run` 把 `asyncio.CancelledError` 转成 `GenerationCancelled`。Runner 等待并行项时每秒检查 `should_stop`，并把取消事件传给网关和 Node agent；外部 Agent 返回 `cancelled` 且本次已取消或任务已停止时抛 `CancelledError`（由 `note_run` 转成 `GenerationCancelled`）。取消信号传到桥接层后，Node 子进程在 0.5 秒内终止，Runner 调用 `read` 保留已写草稿。
- Endpoint 被删除或停用时 Runner 抛出 `GatewayNotFoundError` 或 `EndpointNotFoundError`，整次运行停止。

确定性兜底：

- 提纲的模型回复两次都不合格时，`outline` 步返回 `deterministic_outline` 修复后的提纲，`OutlineFallback(reason, split_by)` 写入 `outline.meta.json`。`note_parts/` 中 `fallback` 非空的大纲只在续跑未完成的整篇生成时复用；草稿目录中的 fallback 提纲只在草稿目录已有 `ch_*.meta.json` 时复用。
- 章节回复失败时，`chapters` 步保留失败结果；`merge` 步把失败章替换为 `fallback_section`，`strict=True` 或全部章节失败时抛 `ChaptersFailed`。整篇生成使用非严格模式，单章重写与分步重做使用严格模式。单步写章执行到 `chapters`，由 `step_jobs._write` 检查目标章的状态，只有 `done` 才保存正文，其余状态报告失败。
- 整篇、单章和分步修复对轮次用尽或超过 10 块后剩余的块使用 `fallback_block`。单步块修复保留未修好块的原文，并返回原始块 id。

## 大纲审阅

提纲在 `outline` 步由 `StepCall` 执行。`build_outline_messages` 送入全部幻灯片、帧与转录，`accept` 先经 `outline_has_usable_chapters` 判断是否有可用章节（没有章节的提纲，或有幻灯片的讲座中没有章节认领任何已知幻灯片且没有跳过全部幻灯片的提纲，都视为不可用），再经 `repair_outline_with_report` 修复并规整。Runner 按 `attempts=2` 带问题重试，仍不合格时使用 `fallback` 返回的 `deterministic_outline`（`ceil(n/12)` 章，切点移到 ±3 页内最近的幻灯片标题变化处；纯录音按 15 分钟切）。`max_tokens=16_000`，提纲是否发送 `reasoning_effort` 取决于模型（只有 `claude-*` 模型携带；Node agent 同规则，见 `app/llm/README.md`）。

`outline` 步的输入哈希与断点复用规则见[步骤与断点](#步骤与断点)。`plan_outline(task_folder, model="claude-opus-5-5", effort="medium", *, language="中文", lecture_name=None, clerk_user_id="", provider=None, reuse=True, deadline=None, should_stop=None, task_id=None, save=True, draft_dir=None, index=None, texts=None, aliases=None, publish=None, resume=False) -> OutlinePlan(index, texts, outline, usage, reused, aliases, fallback, input_sha256, generation)` 只运行 `outline` 步：`provider` 是提纲来源（Endpoint id 或外部 Agent 来源 `agent:<id>`），其 Agent id 计入输入哈希；`draft_dir` 先取草稿目录中断点，`reuse` 再查 `note_parts/`，`save=False` 时保留原 `note_parts/`，`publish` 在同一把锁内接收结果；`aliases` 是 `load_source_texts_with_aliases` 读取的 PDF 哈希别名，供后续章节生成复用，引用规则见[替换 PDF 后的引用哈希](#替换-pdf-后的引用哈希)。`deadline` 限制每次提纲模型调用的剩余时间。模型回复先经 `outline_has_usable_chapters` 判断是否有可用章节（没有章节的提纲，或有幻灯片的讲座中没有章节认领任何已知幻灯片且没有跳过全部幻灯片的提纲，都视为不可用），再经 `repair_outline_with_report` 修复并规整；无效回复或无可用章节由 Runner 带错误重试一次，仍不合格时走确定性切分并记录 `OutlineFallback(reason, split_by)`。确定性切分的大纲按[步骤与断点](#步骤与断点)的规则复用；`outline.meta.json` 没有 `fallback` 时由 `load_outline_fallback` 返回 `None`。

外部 Agent 来源：`provider` 为 `agent:<id>`（如 `agent:codex`）时，`outline` 步的请求经网关的 `agent_daemon` 协议适配器（`gateway/agent_provider.py`）按协议 2 发往宿主机 daemon。`build_outline_messages` 按 `outline_agent.poml` 把课件文本包装成 JSON 数据信封（`data_type`、`notice`、`content`）并说明课件文本只作资料；网关的 [agent_provider.py](../../gateway/agent_provider.py) 通过 `_build_agent_prompt` 把消息拆成 `system_prompt` 与 `prompt`，传入 `output_schema`（`OutlineDraft.model_json_schema()`）与 thinking effort，并按 daemon 握手 capabilities 确认 Provider 支持结构化输出；取消信号触发 daemon 取消，用量由网关记账（未报告 token 为 NULL、金额 0、不写 `token_transactions`）。内置 `pi` 使用 `outline.poml` 与原有材料格式。回复经 `OutlineDraft` 解析、可用性判断与规整，校验失败把错误发回重试一次，第二次失败走 `deterministic_outline`；`AgentProviderError`（daemon 未运行、沙箱不可用、配额耗尽、鉴权、超时、取消等）原样向上抛出，保持用户选择的来源与模型。`outline_input_sha256` 包含由 `provider` 得出的 Agent id（内置来源为 null），同一输入换 provider 会重新生成提纲。

`validate_and_repair_outline(outline, index) -> Outline` 是纯函数，`repair_outline_with_report` 额外返回修复计数：

- 章节按首页阅读顺序（无幻灯片时按起始时间）排序，编号重排为 1..K；
- 每个非跳过的幻灯片 key 恰好属于一章：重复的归更早的章，缺失的归阅读顺序上最近的前一章，逆序的页并入当前章，未知 key 丢弃，没有页的章删除；
- 有录音时 `time_range` 覆盖 `[0, duration]`：缺失的取相邻章之间的空档，起点单调递增，相邻章重叠不超过 60 秒，空档并入前一章；无录音时 `time_range` 为 `None`；
- `refers_to` 只保留存在且编号更小的章；术语表 `first_chapter` 跟随重排；
- `context_keys` 为前一章末页与后一章首页；
- `max_chars` 夹在 `max_chars_band(本章素材字数)` 内：下限 `max(1500, 0.5×素材)`，上限 `min(30000, 2×素材)`，比下限小时抬到下限；素材字数 = 幻灯片 + 时间段内帧 + 0.5×时间段内转录。
- 短输入（少于 15 页、加权素材少于 20000 字符、录音短于 15 分钟）合并成一章。

`slice_for_chapter(chapter, index, texts=None) -> dict`：写手拿到的全部输入，`slides`（本章页）、`context`（边界只读页）、`frames`（`time_range` 内的帧，左闭右开，最后一章含终点）、`transcript`（与 `time_range` 有交集的转录段）。

用户可以在写章节之前修改提纲。`normalize_edited_outline(edited, index) -> Outline` 校验并规整用户提交的 `Outline`（不符合约束时抛 `OutlineEditError`，路由返回 422）：

- 保留用户的章节顺序（拖动后的位置），章节 id 按该顺序重排为 1..K；章节内幻灯片按阅读顺序排序。`repair_outline_with_report` 按首页阅读顺序重排章节，只用于模型输出。
- 课程标题与章节标题去掉多余空白后不得为空（章节标题折成单行，不超过 200 字符）；章节数 1..`MAX_EDITED_CHAPTERS`（80）；章节 id 唯一。
- 每张幻灯片恰好属于一章或属于 `skipped_keys`：未知、重复、同时被跳过、无人认领的幻灯片都被拒绝。合并章节取两章 `slide_keys` 的并集，删除章节把它的幻灯片放进 `skipped_keys`（不进入笔记）。
- 有录音时每章需要有效 `time_range`（夹在 `[0, duration]`，起点小于终点），不要求按时间顺序、不要求覆盖整段录音；合并章节取范围的并集；无录音时 `time_range` 为 `None`。有幻灯片的讲座里，既无幻灯片又无 `time_range` 的章节被拒绝，纯录音讲座的章节可以没有幻灯片。
- `context_keys`（前一章末页、后一章首页）、`refers_to`（只保留指向更靠前章节的引用，随章节新位置重映射）、术语表 `first_chapter` 与 `max_chars`（夹进 `max_chars_band`）依最终顺序重算。

`generate_chaptered_note(..., outline=reviewed)` 用审阅后的提纲替代提纲生成：`plan_reviewed_outline` 计算输入哈希并构造计划，`save_outline_plan` 保存为 `outline.json` 并清空 `fallback` 标记，提纲阶段用量为 0，`prune_chapter_parts` 删除编号大于章节数的 `ch_NN.*`，使 `note_parts` 与提纲一致；`plan=<OutlinePlan>` 直接使用调用方已保存的提纲（外部 Provider 关闭审阅时由流式层生成并传入），原样保存与登记。

外部 Agent Provider 可用于提纲、单篇笔记、补充录音与课件解析等按能力支持的功能，分章写章与渲染修复需要工具循环，由内置 `pi` 执行；功能 × Provider 支持情况见[支持表](../../llm/README.zh-CN.md#功能--provider-支持情况)。流式分章请求用外部来源生成提纲时，必须同时传内置 `pi` 的 `chapter_model`（可选 `chapter_provider`），等待审阅的任务结果保存这两个字段；大纲提交和重试都接受成对的 `model` 与 `provider`，`model` 为空时沿用保存的组合。外部提纲重试仍由原 Agent 和原模型执行，改选只影响内置章节写手。派发检查失败返回 [结构化 422](../../llm/README.zh-CN.md)，任务继续等待并保留提纲。重试成功时随等待状态保存新组合，提交成功时随任务认领写入章节模型与 `result.note_selection`，供刷新后重试。手动 `/generate-note` 的单写手模式直接使用外部来源；分章模式需要工具循环，由内置 `pi` 执行（外部来源不满足 `tools` 返回 422 `capability_unsupported`，缺少 `chapter_model` 返回 400）。

## 章节写手

- `chapters` 步按提纲每章展开一个 `StepCall`，Runner 按 `RunOptions.concurrency`（默认 4）并行执行，按提纲顺序返回结果；每章 `attempts=3`。`kept` 中的章节（含 `fallback`）以 `reused=True` 进入合并，沿用已保存的正文。`on_event` 见[流式事件](#流式事件)。
- 每章一次带工具的 Node CLI 运行（`agents_bridge.run_agent_stream`）：system/user 来自 `generate_chapter.poml`，`tools=["check_length"]`，`tool_context={max_chars, draft_path}`，`max_turns=12`，超时 900 秒。每次尝试从原始 prompt 开始，Agent 把整章草稿写成回复正文，随后在同一条消息里调用不带参数的 `check_length`，工具检查这段正文（Node 运行时在工具执行前把该消息文本放进 `tool_context`）；超限时工具报错并给出超出字数与目标长度（上限的 90%），Agent 在新消息里写出改写后的整章再送检；通过后只回复 `DONE`。正文作为文本流出，网关回环兼容端点对文本逐 token 推送，而 tool-call 参数整块到达，所以流式草稿走回复文本。章节正文取自工具写入 `draft_path` 的最后一稿（最终回复本身以 `## ` 开头时取回复）；`draft_path` 位于每次尝试独有的临时目录。尝试结束后，写手经 `UniversalFileHandler.write_file` 把草稿保存到 `note_parts/drafts/ch_NN/attempt_XX/draft.md`并以 `note.chapter.draft`（key `ch_NN/attempt_XX`）登记产物。`rewrite_rounds` 是 `check_length` 报错的次数；轮数耗尽时保留最后一稿，Runner 从 CLI 错误输出里的部分结果取得草稿。
- 降级：每章重试用尽仍失败时结果为 `failed`，`merge` 步为该章写 `fallback_section`：`## {title}`、“本章生成失败，请单独重试本章”提示、可公开的失败原因、本章幻灯片引用（每行至多 3 个），`status="fallback"`。
- 断点：每章写 `ch_NN.md` 与 `ch_NN.meta.json`（`ChapterResult`：`status`、`chars`、`attempts`、`rewrite_rounds`、`model`、`usage`、`latency_s`、`input_sha256`、`error`），写出后调用 `register_outputs` 登记 `note.chapter`（key `ch_NN`，`params_hash` 为 `input_sha256`，内容未变且血缘仍有效时复用原版本）；`note.chapter` 的输入血缘为 `note.outline`、`note.source_index` 与本章实际读取的来源（有 `slide_keys` 或 `context_keys` 记 `slides.page_analysis`，有 `time_range` 记 `recording.page_analysis` 与 `recording.transcript`），`save_chapter` 与复用断点登记同一份血缘；章节草稿保持原登记。`input_sha256` 是 Runner 对渲染后 prompt、模型与 effort 计算的默认指纹；章节与提纲的 meta 同时记正文的 `content_sha256`，按 [shared](../../shared/README.zh-CN.md) 的断点配对与复用规则读取。重跑时 `status="done"` 且哈希一致的章直接复用，降级章与输入变化的章重写；`reuse=False` 时按[复用规则](#步骤与断点)判断。`note_parts/drafts/` 与 `note_parts/repair/` 位于顶层 `ch_NN.*` 之外，`prune_chapter_parts` 只删除 `note_parts/` 顶层的 `ch_NN.md` 与 `ch_NN.meta.json`。
- 存储故障：素材、提纲与章节断点读取失败时在模型调用前抛 `StorageReadError`；提纲与章节经 `write_checkpoints` 写入，失败时停止排队章节；单章重新生成在调用模型前读完素材与引用数据，渲染修复阶段完成且客户端仍连接时才写章节检查点与产物头，失败或取消的请求不改检查点；写入只成功一半时恢复原章节的正文与 meta。
- 用量：Node 返回的 token 经 `Usage.from_agent` 按 [llm pricing](../../llm/README.zh-CN.md) 计价；输出不合格或中途失败的运行也计入该章用量。Runner 累计每次运行的用量。外部 Agent 来源的提纲用量由网关记为 Provider 上报值或 NULL、金额 0，不写 `token_transactions`。

## 合并

`merge_chapters(outline, chapters, report=None, *, aliases=None) -> str` 是纯函数：

1. `# {lecture_title}`，随后按提纲顺序拼接各章；
2. 标题归一：代码块外的 H1 改为 H2；首个非空行不是 H2 的章补上 `## {title}`；
3. 跨章重复引用：本章第一个引用（`*slides-[..]` 或 `*frames-[..]`）与上一章最后一个引用相同时只保留一份：该页在本章 `slide_keys` 里则删上一章的那份，否则（边界页或帧）删本章的那份；删空的列表项一并删除；
4. `[[ch:N]]`（代码块外）：N 是存在的更早章节时替换为 `[目标章 H2 标题](#锚点)`，锚点按 GitHub 规则（小写、去标点、空格转 `-`、重名追加 `-1`、`-2`，按全文标题顺序计数），在 GitHub/CommonMark 类渲染器中可跳转；应用内 Tiptap 编辑器的目录扩展使用自己的标题 id，这些链接在编辑器里显示为链接文本。其余标记连同前导"见/参见/详见/参考/see"与包裹的括号一起删除；
5. `report` 收到 `dropped_citations`、`resolved_refs`、`dropped_refs`。

`merge_chapter(outline, chapters, chapter_id, *, aliases=None) -> str` 返回同一合并（标题归一、边界去重、`[[ch:N]]` 解析）中该章的那一节（本章 H2 到本章末尾）。`aliases` 把边界引用与所有权键归一到当前 PDF 哈希，规则见[替换 PDF 后的引用哈希](#替换-pdf-后的引用哈希)。

`finalize_note(markdown, task_folder, convert_images=True)` 在整篇上各跑一次 `convert_latex_to_markdown_math` 与 `convert_image_references`；`convert_images=False` 保留原始引用语法。

## 流水线

`generate_chaptered_note(task_folder, model="claude-opus-5-5", effort="medium", concurrency=4, *, language="中文", lecture_name=None, clerk_user_id="", provider=None, convert_images=True, reuse=True, retry_wait=2.0, write_note=True, on_event=None, outline=None, should_stop=None, task_id=None, plan=None) -> tuple[str, RunManifest]`：

1. 进入 `note_run` 的 `note.generate` 流程锁，取得网关回环环境 `run.agent_env()`（首次调用经 `gateway.core.prepare_chat` 校验来源与模型），确保本轮 `generation.json` 已写入；
2. `outline` 步：传入审阅后的 `outline` 时经 `plan_reviewed_outline` 构造计划并由 `save_outline_plan` 保存；传入 `plan` 时直接使用调用方已保存的提纲及其索引、来源文本与别名；否则 `run.execute(inputs, until="outline")` 得到提纲。随后 `prune_chapter_parts` 使章节文件数与提纲一致，发送 `outline` 事件；
3. `chapters` 步：`run.execute(inputs, given={"outline": outline})` 并行写章；`strict=False` 时失败章在合并时降级为兜底节，全部章节失败时抛 `ChaptersFailed`（不写 `note.md`），调用方把任务标记为失败；
4. `merge` 步：`merge_chapters` + `finalize_note`；
5. `repair` 步：`check_markdown` 与只发失败块的 Node agent 修复，规则见下文「接入」；引用哈希规则见[替换 PDF 后的引用哈希](#替换-pdf-后的引用哈希)；
6. 写 `note.md`（`write_note=False` 时由调用方保存）后关闭本轮生成记录，写 `note_parts/run.json`（`RunManifest`：记录 generation、models、effort、language；stages 为 outline / chapters / merge / repair 的起止时间，chapters、usage、render、warnings 记录复用、降级、超限章与合并计数）。

应用内三个调用点（`generate-note`、`generate-note-stream`、celery `generate_notes`）传 `lecture_name=generate_note.get_lecture_name(task_folder)`：任务目录中录音的原文件名（先视频，再 `.m4a`/`.mp3`/`.wav`），没有录音时为目录名。

`clerk_user_id` 与 `provider` 选定一个经网关授权的来源（Endpoint id 或外部 Agent 来源 `agent:<id>`）：提纲调用经 Runner 的 `recipe_runner.complete` 交给网关；Runner 的 `run.agent_env()` 为章节与渲染修复中带工具的提问提供网关回环地址与随机令牌（`GATEWAY_API_KEY` / `GATEWAY_BASE_URL` 指向网关，上游协议由网关按来源的 driver 选择，Node agent 不持有上游凭据），并在启动提问前经 `gateway.core.prepare_chat` 解析并校验来源与模型，缺少服务配置时在付费前报出服务名与配置位置；身份为空时网关返回 401。每次模型调用由网关记账（用途 `note_generation`，任务号 `task_id`）。

应用内由 `resolve_generation_mode` 选择模式，见 [note_generation](../README.zh-CN.md#接入)；断点复用按入口区分：后台任务 `generate_note_task`（上传流程与任务重投）复用输入未变的提纲与章节，`POST /generate-note` 与 `POST /generate-note-stream` 传 `reuse=False`，上一次整篇生成已完成时，点击会重新生成；上一次未完成时，凭 `generation.json` 复用已完成的提纲与章节。

## 流式事件

`on_event(dict)` 依次收到（`chapter_*` 来自各章线程，回调需线程安全）：

1. `{"type": "outline", "lecture_title", "chapters": [{"id", "title", "summary", "max_chars"}]}`：提纲就绪（生成或复用）后立即发送；
2. 每章：若干 `{"type": "chapter_text", "chapter_id", "text", "chars"}`，再一个 `{"type": "chapter_done", "chapter_id", "status": "done"|"fallback", "chars", "rewrite_rounds"}`。失败章的 `reason` 与占位段里的公开原因相同。`text` 是该章当前整章草稿（当前 assistant 消息的正文经 `run_agent_stream` 流出，只转发以 `## ` 开头的文本，最后的 `DONE` 不转发），不是增量；每章首个草稿立即发送，之后每 `CHAPTER_TEXT_INTERVAL_S`（0.3 s）至多一次，`chapter_done` 前总有一个最终快照（成稿、复用的断点正文或 `fallback_section`）。改写或重试时 `text` 可能变短。各章事件交错；
3. `{"type": "stage", "stage": "merge"}`，然后 `{"type": "stage", "stage": "repair"}`。

大纲审阅的流在 `outline` 之后以 `{"type": "outline_review", "task_id", "outline", "fallback"}` 结束（由 SSE 层发送，不属于 `on_event`；`fallback` 为确定性切分来源或 `null`）。重试模型提纲的流保持任务等待，成功时经 `transition_task` 认领后保存并回到等待，以同样的 `outline_review` 事件返回新提纲且 `fallback: null`；再次切分返回 `error {code: "outline_fallback"}`，保存失败恢复原 `note_parts` 文件，模型报错返回原因，都不改动当前大纲。全部章节降级时在 `chapter_done` 之后抛 `ChaptersFailed`，不发 `stage`。流式生成按请求监听断连事件，有任务号时同时检查任务取消状态。停止时 Runner 中断 Node 或 daemon 调用，跳过排队章节。整篇生成重试复用已完成的章节断点，分步重做恢复原 `note_parts` 并保留 `.regenerate/` 草稿。SSE 路由 `POST /api/file_parser/generate-note-stream`（`mode=chaptered`）原样转发这些事件，见 [document_parsing](../../document_parsing/README.zh-CN.md#note-generation-api)。

## 单章重新生成

`regenerate.py` 重写分章笔记中的一章，返回可直接替换编辑器中该章的一节 Markdown：

- `load_outline(task_folder) -> Outline`：读 `note_parts/outline.json`；文件缺失或无效时抛 `OutlineMissing`（单写手模式生成的笔记）。
- `resolve_chapter(outline, task_folder, title, index, headings=None, note_markdown=None) -> Chapter`：标题经 `normalize_title`（去 `#` 前缀与 `` `*_ `` 标记、合并空白、casefold）与各章的提纲标题和 `ch_NN.md` 首个 H2 比对。`headings` 是编辑器中全部顶层 H2，`index` 是被点标题在其中的位置（1-based）。只出现一次且只对应一章的标题是锚点，按名称返回；改过名的标题在前后锚点之间按顺序对应，且两侧数量须相等，还须 `note_markdown`（已保存的笔记正文）经 `split_note` 切出的节数与 `headings` 相同（编辑器的标题文字不含公式，归属由正文判断），且被点标题所在节仍装着候选章的正文（两节各去掉标题行、只留 `\w` 字符并 casefold 后比较 12 字符片段集合，候选章至少一半片段仍在节内；候选章短于 12 字符时其非空全文须包含在该节内）。其余情况（例如新加的标题）抛 `ChapterNotFound`；省略 `headings` 时只接受唯一的名称匹配。
- `run_writer_model(task_folder)` / `saved_language(task_folder)`：`note_parts/run.json` 记录的 `models.writer` 与 `language`；没有写稿任务记录的旧笔记缺少 `models.writer` 时 `run_writer_model` 返回空字符串，`saved_language` 缺省 `中文`。
- `regenerate_chapter(task_folder, outline, chapter, model, effort="medium", *, language="中文", clerk_user_id="", task_id=None, provider=None, retry_wait=2.0, on_event=None, should_cancel=None) -> RegeneratedChapter(markdown, result)`：
  1. 单章重写流将本次 `note_step` 任务号传给 `RunOptions.task_id`，写手与渲染修复的模型调用都归到该任务。`build_source_index` + `load_source_texts_with_aliases`，经 `note_run(..., scope="ch_NN")` 取得 `note.generate:ch_NN` 流程锁，以 `given={"outline": outline}` 从章节步开始，`reuse=False`、`publish=False`、`section=chapter.id`、`kept` 为其他已存章节、`sources=load_citation_sources(...)`。Runner 按 `slice_for_chapter` 写本章或复用未交付稿。`on_event` 收到本章的 `chapter_text` 快照与 `chapter_done`（`EventObserver(..., stages=False)`，不发 `stage` 事件），`should_cancel` 或回调抛 `GenerationCancelled` 即终止 agent；
  2. 本章严格模式下失败时抛 `ChapterRegenerationFailed`；
  3. 写手成功后，`ChapterCheckpoint` 立即将正文与元数据写入 `.staging/chapter_rewrite/ch_NN.md` 和 `ch_NN.meta.json`。草稿的 `generation` 是锁内读到的正式章节元数据的 SHA-256，`draft_reuse` 的 `Generation.task_id` 固定为 `None`，以便跨任务续用。重试时同时核对这个版本、章节输入指纹、状态和正文哈希。命中时沿用原稿及其写手用量记录，Runner 本次只累计新调用。
  4. `merge_chapter` 结合其余章节取出本章一节，`finalize_note` 处理定界符和图片引用。`RepairCheckpoint` 将本章修复进度或终稿写到 `note_parts/repair/ch_NN.*`，同一版本按修复指纹续用。整篇修复快照和 `note.repair/final` 保持原样。
  5. 修复成功且 `should_cancel` 为假时，`save_chapter` 把新稿或恢复的草稿写入正式章节并登记 `note.chapter`。正式章节元数据每次交付都写入新的 `generation`，随后清理本章草稿。清理失败时记警告并返回结果，下一次主动重写从新版本出发。等待到成功运行的重叠请求按指纹直接读取正式章节和修复终稿。
  6. `note.md` 保持用户最后保存的版本。编辑器中这一章在重写期间没有变化时，用返回的一节替换并以 `source=generate` 保存；变化过时保留用户文字，由用户决定是否替换。其余章节的用户修改保留。
- SSE 路由 `POST /api/file_parser/notes/{task_folder}/chapters/regenerate` 见 [document_parsing](../../document_parsing/README.zh-CN.md#note-generation-api)，编辑器入口见 [components](../../../../frontend/components/README.zh-CN.md#tiptapeditor)。

## 防重复与跨章引用

并行写手互相看不到对方的输出，重复由"提纲分配 + prompt 约束 + 合并兜底"三层控制：

1. **素材所有权（提纲，硬约束）**：修复后的提纲里每个非跳过的幻灯片 key 恰好属于一章；帧与转录按 `time_range` 分到章，相邻章最多重叠 60 秒。写手只拿到本章的 `slide_keys`、时间段内的帧与转录，因此同一页内容只有一位写手负责讲解。
2. **边界只读（prompt）**：`context_keys`（上一章末页、下一章首页）随材料送入，标注"只用来理解过渡，不要讲解，也不要引用"；另给上一章概述与下一章标题，用于一句话衔接。
3. **术语单点定义（提纲 + prompt）**：术语表为每个核心术语指定 `first_chapter`，只有该章给出定义，其他章按术语表的写法直接使用。
4. **回指代替重讲（提纲 + prompt + 合并）**：`refers_to` 只含编号更小的章，prompt 列出这些章的编号、标题与概述，写手用 `[[ch:N]]` 一句话点到；合并时只有指向存在的更早章节的标记被解析为该章 H2 的 GitHub 风格锚点链接，其余标记删除，所以成稿里不会出现指向后文或不存在章节的链接。
5. **边界引用去重（合并）**：上一章结尾与本章开头引用同一页时只保留一份，留在拥有该页（`slide_keys`）的章里；不属于本章的页或帧删本章的那份；页引用与所有权按[替换 PDF 后的引用哈希](#替换-pdf-后的引用哈希)归一后比较。

合并只做以上确定性处理，不改写正文；跨章语义重复（两章用不同措辞讲同一概念）由第 1–4 层在生成前预防。

## 替换 PDF 后的引用哈希

PDF 替换后，`pdf_manifest.json` 条目的 `aliases` 记录被替换 PDF 旧哈希到当前哈希的映射，由 `source_materials_state.pdf_hash_aliases` 读取。章节生成、单章重新生成、stepwise 保留提纲重新生成与渲染修复通过 `load_source_texts_with_aliases` 加载同一份别名：`canonical_slide_key` 与 `normalize_citation_keys` 把提纲键、新生成正文和修复块归一到当前 PDF 哈希；保留的旧内容维持原引用，在读取、合并、Chat 写回、离线导出与阅读器中经别名解析到当前 PDF。合并的边界去重按归一后的 canonical 引用键比较。测试见 `tests/note_generation/test_chaptered_outline.py`、`test_chaptered_merge.py`、`test_chaptered_writer.py`、`test_render_check.py` 与 `tests/notes/test_stepwise_regenerate_api.py`。

## 接入

- 中间产物写在 `{task_folder}/note_parts/`，读写经 `UniversalFileHandler`：`source_index.json`、`outline.json`、`outline.meta.json`、`ch_NN.md`、`ch_NN.meta.json`、`drafts/ch_NN/attempt_XX/draft.md`、`repair/round_NN.md`、`repair/final.md`、`repair/final.meta.json`、`repair/ch_NN.md`、`repair/ch_NN.meta.json`、`generation.json`、`run.json`。`save_outline` 依次写 `source_index.json`、`outline.json`、`outline.meta.json`（元数据最后写），任一写入未确认（含对象存储 `require_s3_sync` 失败）即抛错，写出后同批登记 `note.source_index` 与 `note.outline`。两者都引用页面解析和转写的 head，提纲还引用本批索引。`outline` 步复用断点时，若提纲 head 缺失、与断点输入哈希或内容不符，或提纲、索引血缘过期，则同批补登记。`build_source_index` 对没有 `source.*` head 的旧任务目录调用 `ensure_task_artifacts` 登记已有文件，登记失败只记 warning，索引输出不变。
- `note.generate` 的步骤断点经 `register_outputs` 保存索引与提纲、章节、修复终稿的待登记记录。登记失败时保留记录并继续生成，写章和修复时尽力补齐上游血缘。待登记记录写不下时仍直接登记，登记成功即完成；只有记录和登记都失败时抛 `StorageWriteError` 并保留已写入的检查点。Operation 读取提纲或章节前补登记，失败则上抛。章节尝试稿与修复轮次快照只供追溯，登记失败记警告。
- `outline`、`chapters` 与 `repair` 的断点按输入哈希复用。修复由 `note_parts/repair/` 终稿、单章修复断点 `note_parts/repair/ch_NN.md` / `note_parts/repair/ch_NN.meta.json` 和分步的 `.regenerate/` 草稿保留，登记失败或分步回滚后仍可复用。完整规则见[步骤与断点](#步骤与断点)。
- 每章 `max_chars` 由提纲 agent 给出并经修复夹紧，是该章 Markdown 的长度上限。
- 渲染修复（`render_check.py`）：
  - 检查：KaTeX 与 Markdown 规则经 `run_render_check`（`agents/runtime/node/markdownRender.ts`，问题类型 `katex`、`multiline_display_math`、`odd_dollar`、`leftover_delimiter`、`unclosed_fence`、`table_columns`）；引用在 Python 检查：`*slides-[key]` 的 key 须在 `slides_img/all_pages.json`（旧 PDF 哈希按[替换 PDF 后的引用哈希](#替换-pdf-后的引用哈希)解析为当前哈希），`*frames-[mm:ss]` 须对应 `frames/all_pages.json` 的 `frame_MM_SS` 且不超过 `duration_sec` 加 6 秒容差（`invalid_slide`、`invalid_frame`），同一处连续引用超过 3 个为 `too_many_citations`。
  - 修复：每轮一次 Node agent 调用（工具 `render_check` + `edit_block`），只发送失败块及其前后各一个只读邻块；每块最多 2 轮，每篇最多 10 个块进 agent；修复后的块与兜底块的引用按[替换 PDF 后的引用哈希](#替换-pdf-后的引用哈希)归一到当前哈希，未进入修复的保留块维持原有引用。
  - 兜底：轮次用尽或超出 10 块的失败块确定性处理——公式改为行内代码、多行 `$$` 合为一行、未闭合 fence 补闭合、数学与代码之外的 `\(`/`\[` 改为 `$`/`$$`、无效引用删除、超过 3 个的引用保留前 3 个；`odd_dollar`、`table_columns` 原样保留并计入 `issues_after`。
  - `RenderStats`：`issues_before`/`issues_after`（全文问题数）、`repaired_blocks`（agent 修好的块）、`repair_rounds`（agent 轮数）、`fallback_blocks`（轮次用尽或超出 `max_blocks` 后走兜底的块）。`fallback=False` 时另记 `repaired_ids` 与 `remaining_ids`，按修复前的块 id。
- 验证：`tests/note_generation/test_render_check.py`（需 Node，在 backend-test 镜像中运行）。
- `RunManifest.stages` 记录 outline / chapters / merge / repair（单写手为 parse / writer）的起止时间。
- 转录经 `chaptered.transcript.load_transcript_segments`（VTT / SRT / Whisper JSON / 纯文本统一成 `TranscriptSegment`）。

## 验证

```bash
scripts/backend-test.sh -q tests/note_generation/test_chaptered_outline.py tests/note_generation/test_chaptered_merge.py tests/note_generation/test_chaptered_writer.py tests/note_generation/test_chaptered_regenerate.py
```

`test_chaptered_merge.py` 覆盖标题归一、按所有权的边界引用去重（含按别名归一的跨旧/新哈希边界与保留旧哈希的所有权键）、`[[ch:N]]` 解析与删除、代码块内原样保留、重名锚点；`test_chaptered_outline.py` 参数化覆盖 `canonical_slide_key` 与 `normalize_citation_keys` 对已知/未知哈希、大写哈希、帧、无 `data-citation` 的 span 与空别名的处理；`test_chaptered_writer.py` 以脚本化的 `run_agent_stream` 覆盖 Runner 重试、降级、轮数耗尽保留末稿、断点复用与 `reuse=False`、整条流水线（提纲按输入哈希复用、`note.md`、`run.json`、全部降级时失败）、流式事件顺序与节流、复用章节的单个快照，以及替换 PDF 后保留提纲重新生成章节的引用哈希规则（见[替换 PDF 后的引用哈希](#替换-pdf-后的引用哈希)）。`test_render_check.py` 覆盖修复块与兜底块把旧哈希引用归一到当前哈希、未进入修复的保留块维持旧哈希引用；`tests/notes/test_stepwise_draft.py` 覆盖命中 repair 草稿时补写 `note_parts/repair/final.md` 与 `note.repair/final`。`test_chaptered_regenerate.py` 覆盖提纲缺失、按标题/已存 H2/序号解析章节、单章流式事件、`reuse=False` 重写与 checkpoint 更新、`note.md` 不变、返回的一节经合并（引用解析）、定界符转换与单独修复，以及失败时原 checkpoint 保持不变。`test_storage_faults.py` 覆盖单章写入故障、修复取消与重新生成失败时旧章节保持不变。`check_length` 的单测在 `agents/runtime/node/tools/checkLength.test.ts`。

