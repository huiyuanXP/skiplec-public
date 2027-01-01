# Note enrichment（课后丰富）

[English](README.md) · 简体中文

`note.enrich` 用录音转写为已有 Markdown 笔记逐章补充带时间戳的讲解。单写手与分章笔记都可使用。原笔记是改写依据，已有大纲和课件页提供上下文。

## 文件

| 文件 | 职责 |
| --- | --- |
| `operations.py` | `note.enrich` 检查笔记和转写，经 `writer_choice` 解析模型与来源（最新写稿配对、旧笔记 `run.json` 模型搭配默认 Endpoint，或 `note_generation` 用途默认），在提交锁内检查重复任务，创建 `note_enrichment` 任务，释放锁后派发 |
| `pipeline.py` | `load_enrich_inputs` 固定来源快照。`record_original` 登记原稿检查点。`enrich_note` 使用传入的原稿快照准备 `RecipeInputs`、执行流程、在写回前调用 `before_save`、保存正文和清单。`enrichment_progress` 转换进度 |
| `recipe.py` | 登记同名 Recipe 和 Goal，定义四步处理、回复验收、保底结果、`AlignmentCheckpoint` 与 `ChapterCheckpoint`，用 `ChapterEnrichment` 描述章节结果 |
| `align.py` | `build_align_messages` 构造对齐请求。`repair_alignment` 修整时间段，`proportional_alignment` 按章长分配录音，`segments_in` 取与时间段相交的转写 |
| `sections.py` | `split_note` 无损切章，`clean_reply` 清理 Markdown，`problems` 检查长度与引用，`assemble_note` 拼回全文，`missing_protected` 核对引用和图片 |
| `../poml_prompts/enrich_align.poml`、`enrich_chapter.poml`、`enrich_extra.poml` | 对齐、逐章丰富与课堂补充的提示词 |

## 流水线

启动前用 `load_enrich_sources(register=False)` 只读检查转写。[任务入口](../../document_parsing/enrichment_job.py)在 `recipe_run` 内调用 `load_enrich_inputs`，读取转写、页面文本和可选大纲。只有文件的旧任务先登记产物。用于识别重复录音的 SHA-256 与本次模型输入取自同一份转写。缺少转写时抛 `TranscriptMissing`。

任务入口在同一个 `note_store.note_lock` 内读取正文、文件名和版本，并用 `record_original` 登记原稿，然后把这份快照正文传给 `enrich_note`。缺少正文时以 `NoteMissing` 为失败原因。

`enrich_note(run, note_file, *, original, inputs, save_note, recording_files=None, language=None, now=None, checkpoint=True, before_save=None)` 使用传入的 `original` 作为原稿。调用模型前默认经 `record_original` 调用 `note_store.ensure_note_checkpoint_in_folder` 将原稿登记为 `note.final` 检查点，内容与当前 head 一致时复用。登记失败即停止并抛 `EnrichmentFailed`。任务入口在锁内完成登记并传 `checkpoint=False`，独立目录的调用方保持默认登记。语言优先用请求值，其次用 `note_parts/run.json` 记录的语言，缺少记录时按正文中的中文字符占比判断。

切章以代码块外的 H2 为界，保留首章前的全部文字。没有 H2 时，H1 后的正文作为无标题章。大纲按标题匹配，匹配失败且章数相同时按位置匹配。`enrich_note` 将切章和来源组装为 `RecipeInputs` 交给 [Runner](../../kernel/README.zh-CN.md#recipe-与-goal)。`run.execute` 依次执行四步。模型请求已送达上游但结果未知时步骤直接失败，由用户手动重试；明确拒绝按步骤次数退避重试。

1. **`align`** 将章节标题、可用的大纲概述、各章开头最多 300 字和整份带时间戳的转写交给模型。`AlignmentDraft` 按章和补充节给出时间段。去掉未知章、无效时间段，按录音时长裁剪，每项最多留 4 段。最多尝试 2 次，末次回复仍不合格时按原章字数比例分配录音。
2. **`chapters`** 按章并行。每章使用原文、对应时段的转写和大纲或正文引用的课件页。没有对应讲话的章保留原文（`unchanged`）。有讲话时请模型就近插入带时间戳的讲解。去掉回复外层代码围栏，恢复用户的 H2。缺引用或图片、长度不足原章 95% 时要求修订。最多尝试 3 次，末次回复仍不合格时保留原章（`kept`）。
3. **`extra`** 根据章节标题和单独分给补充节的讲话生成“课堂补充”或“Lecture Extras”。无讲话时跳过。最多尝试 3 次，末次回复仍不合格时返回空串。
4. **`assemble`** 在本地按原序合并前言、各章和非空补充节。按 `(data-hash, data-page)` 统计引用 span，按目标路径统计图片，原样统计 `*slides-[…]`、`*frames-[…]`、`*ref-[…]`。任何一项数量减少或任一模型调用最终失败都使组装失败，保留原稿。

组装成功后调用 `before_save(markdown, manifest)` 记录写回检查点，再调用 `save_note(markdown)`，返回 `EnrichResult(markdown, manifest)`。版本、文件名和取消检查见[任务入口](../../document_parsing/README.zh-CN.md#note-generation-api)。`on_progress(step, done, total)` 经 `enrichment_progress` 映射为 `starting` 1%、`backing_up` 5%、`aligning` 10%、`enriching` 20%–85%（按完成章数更新）、`assembling` 90%、`saving` 95%。任务完成时进度为 100%。

## 断点与清单

- `note_parts/enrich/align.json` 保存对齐结果和输入指纹。对齐指纹按 `messages`、`model`、`effort` 的原始键序计算。各章和补充节使用 Runner 默认指纹，正文与元数据分别存为 `ch_NN.md` 和 `ch_NN.meta.json`、`extra.md` 和 `extra.meta.json`。复用时校验指纹和正文摘要。保底原章可复用，跳过项、空补充节与调用失败项跳过写入。读写错误按[断点规则](../../shared/README.zh-CN.md)上抛。
- `note_parts/enrich.pending.json` 在写回前保存产出它的 `task_id`、操作 `group_id`、原稿与写回版本、笔记文件名、输出正文及其 SHA-256 和已完成清单。写回并记录清单与任务完成后删除。同一任务重投，或对同一录音转写指纹新建任务（未带 `force`）时按它续做：清单已完成则只补任务完成状态；已写回则只补清单与当前任务完成状态，保留其后用户编辑；未写回且笔记版本和文件名仍等于记录值时，先把待写结果转给当前任务再写回一次，随后写清单并完成；未写回且笔记已变时，同一任务重投按保存冲突失败，新任务用当前笔记重新丰富。完成时写入的清单 `job_id` 为完成它的任务。续做路径不再发生模型调用；`force` 为真或转写指纹不同的任务重新丰富，复用已有断点。
- `note_parts/enrich.json` 是运行清单。`EnrichManifest` 记录任务、起止时间、模型、effort、语言、笔记、录音和转写文件、转写指纹、对齐保底标记、各章与补充节结果、本次用量和错误。章节记录状态、时间段、转写段数、字数变化、尝试次数、用量和错误。复用项保留历史用量，本次总量只计新调用。跳过补充节时 `extra` 为 `null`。
- 保存成功后记录 `completed`。`enrich_note` 执行或保存失败时记录 `failed` 并抛 `EnrichmentFailed`。原稿登记在任务入口的笔记锁内完成，登记失败时以 `EnrichmentFailed` 使任务失败。清单写入返回失败时记警告，保留正文的保存结果。取消时直接退出，已有断点可供重试。已处于 `completed`、`cancelled`、`failed` 或 `timed_out` 的任务重投直接返回。

## 接入

- [录音补充 API](../../document_parsing/README.zh-CN.md#note-generation-api)说明录音上传、模型选择和重复请求。`force=true` 重做时，已有课堂补充节按普通章节处理，有新补充内容时追加到末尾。录音更换后的转写复用见[录音管线](../../document_parsing/README.zh-CN.md#录音管线)。
- [工作台](../../../../frontend/pages/HtmlNotes/README.zh-CN.md)在工具栏发起补充。[批量脚本](../../../../scripts/README.zh-CN.md)可用 `--force` 重做。笔记文件的识别规则见[笔记存储](../../notes/README.zh-CN.md)。

## 验证

```bash
scripts/backend-test.sh -q tests/kernel/test_recipe_runner.py tests/kernel/test_recipes.py \
  tests/note_generation/test_enrichment.py tests/document_parsing/test_note_enrich_api.py \
  tests/document_parsing/test_enrichment_job.py
```

`test_enrichment.py` 用脚本化的 `recipe_runner.complete` 检查切章、对齐、原稿保护、按章补充和断点复用。任务与接口测试覆盖启动检查、重复请求和保存冲突。
