# Note Generation

[English](README.md) · 简体中文

把转写、幻灯片/帧 `all_pages.json` 和 prompt 模板组合成 Markdown/HTML note。生成路由位于 [document_parsing](../document_parsing/README.zh-CN.md) 的 `note_routes.py`，结果由 task orchestration 写入 task owner 目录，再由 [notes](../notes/README.zh-CN.md) 与 [paper_reader](../paper_reader/README.zh-CN.md) 读取。

## 文件

| 文件 | 职责 |
| --- | --- |
| `generate_note.py` | `generate_note_from_task`：读取转写与页面描述，输出单写手生成的 Markdown 与 `note_with_images.md`，启用 `write_note` 时经 `note_store` 保存；`read_transcription_file` 经 `chaptered.transcript` 把任意格式转写转为 `mm:ss - text`（超过 1 小时为 `h:mm:ss`） |
| `poml_note_generator.py` | POML 路径：`generate_markdown_note_from_task`、`generate_note_with_poml`、`generate_html_note_with_poml`、`generate_markdown_note_stream` |
| `poml_templates.py`、`poml_prompts/` | POML 渲染与模板（`generate_note.poml`、`generate_html_note.poml`；章节模式用 `outline.poml` 与 `generate_chapter.poml`） |
| `enrichment/` | [课后丰富](enrichment/README.zh-CN.md)登记 `note.enrich` 的 Recipe 与 Goal。`enrich_note` 接收任务传入的 `RecipeRun`，用录音转写补充已有笔记 |
| `chaptered/` | 章节并行笔记：`note.generate` 流程的提纲、章节、合并、渲染修复四步，入口 `generate_chaptered_note`，见 [chaptered](chaptered/README.zh-CN.md) |
| `stepwise/` | 分步重新生成：按 plan 保留或重新运行来源解析、提纲、章节、渲染修复或单篇笔记，入口 `run_stepwise_regeneration`，见 [stepwise](stepwise/README.zh-CN.md) |
| `step_inputs.py` | 校验笔记归属，读取页面解析、录音帧描述、转写、大纲和章节的产物 head，按 PDF 清单恢复页序 |
| `step_operations.py` | 构建来源索引、大纲与章节骨架和合并稿。内容与输入血缘均相同时复用 head |
| `note_validator.py`、`acceptance_thresholds.py` | `note_sources` 为验收和评分提供同一份来源快照。验收器核对引用并按 `acceptance_thresholds.py` 中的阈值判定覆盖率 |
| `note_quality.py` | `artifact.score` 经网关请求模型为 `note.final` 评分 |
| `render_operations.py` | `note.render_check` 默认检查当前正文，也可指定合并稿、修复稿或正文版本。返回 Markdown 结构、KaTeX 和来源引用的问题块。检查全程只读，正文尚未登记时 `source.version` 为 0 |
| `step_jobs.py` | 启动和执行[单步生成](#单步生成)任务，在 `note.generate` 流程内只运行所选步骤。`step_slot` 和 `start_step_job` 也供[材料单步处理](../document_parsing/README.zh-CN.md#材料单步处理)检查冲突和创建任务 |
| `prompts.py` | 文本 prompt 构建 |
| `topic.py` | 本篇笔记的侧重点主题：`normalize`、`save_topic`、`load_topic`，见[主题](#主题) |
| `image_analysis.py` | 图片文件枚举（`get_image_files`，严格列举：对象存储列举失败抛 `StorageReadError`） |
| `picture_agent.py` | `PictureProcessingAgent`：LangGraph 多线程逐图分析（线程数 `worker_count` = min(剩余图片数, `PICTURE_AGENT_MAX_CONCURRENCY`)，默认 15（polite），设为 `0` 时全部剩余图片同时分析（full）；每张图经 [gateway](../gateway/README.zh-CN.md) `GatewayChatService` 以 `vision` 能力调用，在首次调用之外以 `PICTURE_AGENT_MAX_RETRIES` 次重试只针对可安全重发的失败（`GatewayError.resend_is_safe` 且请求未送达上游，或 `AgentProviderError.retryable`，或 `UpstreamError` 状态 408/409/429/5xx；已送达后的读超时、上游 504/524 不重发）；回复带错误、截断或拒答（[reply](../llm/README.zh-CN.md) 的 `reply_problem`）时该页记为失败页、不写检查点，模型正常结束而正文为空时写占位文字，`process_folder(..., selected_files=...)` 可只处理指定基名的图片；按 checkpoint 更新 task 进度并汇总失败图片；构造时必传 `attribution`，已完成图片的检查点保留；运行已取消时在图片调用失败后停止继续尝试；每页 JSON 记输入哈希（图片内容 + 提示词，模型不计入，换模型重试时保留已付费的描述），只复用哈希匹配的检查点（规则见 [document_parsing](../document_parsing/README.zh-CN.md#录音管线)）；分步重新生成通过 `checkpoint_dir` 指定[逐图草稿](stepwise/README.zh-CN.md#逐图草稿)目录。每页 JSON 用于续做，调用方通过 `after_overall_saved` 将汇总 `all_pages.json` 登记为页面解析产物 |

## 接入

- 单写手用 `chaptered/merge.py` 的 `finalize_single_note` 转换公式和图片引用，再用确定性规则修复渲染与引用问题。渲染检查和正文验收都用 `chaptered/render_check.py` 的 `iter_citations` 按原文顺序提取课件页、帧和时间戳引用。
- 生成正文的验收与恢复见[保存与版本历史](../notes/README.zh-CN.md#保存与版本历史)。Agent 提交 `note.final` 的类型、键和版本要求见[验收与提交](../kernel/README.zh-CN.md#验收与提交)。
- `generate_note_from_task(task_folder, model, provider, ...)` 返回笔记正文（失败返回 `None`）；task folder 通过 `UniversalFileHandler` 读写，常见输出为 `note.md`、`note_with_images.md`、`note.html`。
- 笔记请求的 `provider` 保存网关来源字符串：Endpoint id 或外部 Agent 来源 `agent:<provider_id>`。自部署版省略时在派发时固定当前默认来源 ID，重试沿用该 ID。网关按来源的 driver 选择协议并检查模型能力；支持外部来源的功能与能力要求见[功能 × Provider 支持情况](../llm/README.zh-CN.md#功能--provider-支持情况)。分章写章与渲染修复需要工具循环，由内置 `pi` 执行；单篇笔记、分章大纲、补充录音、图片说明与课件解析按 Provider 能力支持外部 Agent 来源。
- 模型调用的用量由网关记录。外部 Agent 调用的 token 只记录 Provider 上报值（未报告存 NULL），金额记 0、不写 `token_transactions` 且不估算。笔记生成调用传用途 `note_generation`，逐图分析按来源传 `slides_parse` / `recording_parse`，任务号为 task id（单章重新生成没有 task）。`RunManifest.usage` 等用量统计随产物保存。
- 存储故障：逐图分析列出的原图读不到时在模型调用前上抛，检查点写入未确认时停止排队图片并上抛（请求重做但文件夹里没有图片的页进失败清单，不调用模型）；只在本机的检查点先写回对象存储再复用，写不回时在任何模型调用前停止；单篇笔记任一素材读取失败时在模型调用前失败。严格读写规则见 [shared](../shared/README.zh-CN.md)。
- 生成模式 `single`（单写手）或 `chaptered`：请求参数 `mode`（`POST /generate-note` 表单字段、`generate_note_task(mode=...)`、celery `generate_notes` 的 `mode` kwarg）优先，缺省取 `NOTE_GENERATION_MODE`（默认 `single`），由 `chaptered.pipeline.resolve_generation_mode` 解析。上传触发的整套流程（slides + recording → `generate_notes`）不携带请求参数，读 `NOTE_GENERATION_MODE`；流式生成 `POST /generate-note-stream` 同样接受 `mode`，分章模式实时推送提纲与各章草稿，见 [document_parsing](../document_parsing/README.zh-CN.md#note-generation-api)。local Compose 默认 `NOTE_GENERATION_MODE=chaptered`。流式分章生成可带 `review_outline=true`：提纲就绪后暂停为 `awaiting_outline_review`，用户编辑后经 `POST /notes/{task_folder}/outline-review` 提交，章节按审阅后的提纲生成（见 [chaptered](chaptered/README.zh-CN.md#大纲审阅)）；不带该字段（`/generate-note`、批处理脚本、`skiplec` CLI）直接完整生成。
- [分章生成](chaptered/README.zh-CN.md#接入)、分步重做与单章重写在文件写出后，通过内核保存提纲与来源索引、章节、修复终稿的待登记记录。登记失败时生成继续，读取提纲和章节的 Operation 在使用 head 前补登记，补登记失败即报错。待登记记录写不下时仍直接登记，登记成功即完成；只有记录和登记都失败时按存储故障上抛。
- 生成或保存出错时任务标为 `failed`，由任务路由创建新任务重试。
- 新增 note format 时同步 prompt/模板、输出文件名、stream 事件与 notes search upsert；图片输出沿用 owner path 与 citation manifest 约定。

## 单步生成

- `note.plan_outline` 从解析结果生成大纲，`note.write_chapter` 按当前大纲的 `chapter_id` 写一章；两者分别运行 `note.generate` 的 `outline` 与 `chapters` 步。写入前大纲版本变化会使任务失败。`note.merge` 缺章或章正文为空时返回 409，成功时用 `stale_chapters` 列出血缘未指向当前大纲版本的章号。
- `note.repair_block` 接收渲染检查返回的 `source` 和 1–10 个 `block_ids`，去重后只修所选块。`source.sha256` 是检查时正文的摘要，正文已变化时启动返回 409，已启动的任务在付费前失败，需要重新检查。未知块返回 404，所选块均正常返回 409。至少修好一块才保存候选稿，`result.step` 用 `repaired` 和 `remaining` 按检查时的块 id 列出所选问题块的修复结果。
- 三个单步 Operation 作业在[阶段锁](../document_parsing/README.zh-CN.md#取消后重试与付费调用)内按输入哈希先查 `.note_steps/<步骤键>/` 草稿，再查已完成结果，均未命中才调用模型。`regenerate=true` 只跳过已完成结果。可用结果先存草稿，确认任务仍在运行后登记产物，再写 `note_parts/` 文件，任务标记完成后清理草稿。登记失败时文件保持原稿，写文件失败时恢复原文件与原 head。取消或登记失败后重试命中草稿时沿用已付费结果，`result.step.reused` 为真，本次 `usage` 记零。

## 主题

用户可以为一篇笔记指定侧重点。上传请求的 `topic` 字段经 `topic.save_topic` 写入任务目录根部的 `.note_topic.json`（`{"topic": ...}`）：去首尾空白、连续空白（含换行）合成一个空格、最多 200 字；主题为空时不写文件。文件放在根部，分步重新生成回滚 `note_parts/` 时主题保持不变；复制笔记随任务目录带走，分享与导入只传笔记正文。

生成时 `load_topic(task_folder)` 读取：文件缺失返回 `None`，读取失败或内容损坏时抛错，让生成失败。分章提纲在 `note.generate` 的 `outline` 步、章节在 `chapters` 步、单写手在 `_load_task_context` 与 `generate_note_from_task` 读取，HTML 笔记由 `/generate-html-note` 路由读取后传给 `generate_html_note_with_poml`，因此首次生成、大纲审阅后继续、单章与分步重新生成使用同一个主题。

有主题时 `outline.poml`、`outline_agent.poml`、`generate_chapter.poml`、`generate_note.poml`、`generate_html_note.poml` 与 `prompts.generate_note_prompt` 加入一段“侧重讲解该主题，材料中的其他内容仍完整覆盖”的说明，主题本身放在数据块里。主题为空时各 prompt 与 `tests/note_generation/fixtures/prompts_without_topic/` 逐字一致；提纲与章节的输入哈希只在有主题时随主题变化。

## 验证

`test_note_validator.py` 用 [fixtures/acceptance](../../tests/note_generation/fixtures/acceptance/README.zh-CN.md) 中同一份课件和真实模型生成的中英文笔记，核对正确引用与打乱页码后的验收结果。

在 `backend-test` 容器内运行，命令前缀见[测试地图](../../../docs/testing.zh-CN.md)：

```bash
pytest tests/note_generation tests/notes/test_streaming_note_api.py tests/notes/test_streaming_note_v2.py tests/notes/test_stepwise_regenerate_api.py
```
