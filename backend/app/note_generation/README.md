# Note Generation

English · [简体中文](README.zh-CN.md)

Combines the transcription, slide or frame `all_pages.json` and prompt templates into a Markdown or HTML note. The generation routes live in `note_routes.py` in [document_parsing](../document_parsing/README.md); task orchestration writes the result to the task owner directory, and [notes](../notes/README.md) and [paper_reader](../paper_reader/README.md) read it from there.

## Files

| File | Responsibility |
| --- | --- |
| `generate_note.py` | `generate_note_from_task`: reads the transcription and page descriptions and outputs the single-writer Markdown and `note_with_images.md`, saving through `note_store` when `write_note` is enabled; `read_transcription_file` converts a transcription in any format to `mm:ss - text` (or `h:mm:ss` past 1 hour) through `chaptered.transcript` |
| `poml_note_generator.py` | POML path: `generate_markdown_note_from_task`, `generate_note_with_poml`, `generate_html_note_with_poml`, `generate_markdown_note_stream` |
| `poml_templates.py`, `poml_prompts/` | POML rendering and templates (`generate_note.poml`, `generate_html_note.poml`; chaptered mode uses `outline.poml` and `generate_chapter.poml`) |
| `enrichment/` | [Enrichment](enrichment/README.md) registers the recipe and goal of `note.enrich`. `enrich_note` takes the `RecipeRun` passed by the task and fills an existing note from the recording transcription |
| `chaptered/` | Chaptered note generation: the outline, chapters, merge and render-repair steps of the `note.generate` workflow, with entry point `generate_chaptered_note`; see [chaptered](chaptered/README.md) |
| `stepwise/` | Stepwise regeneration: keeps or reruns source parsing, outline, chapters, render repair or the single note according to the plan, with entry point `run_stepwise_regeneration`; see [stepwise](stepwise/README.md) |
| `step_inputs.py` | Validates note ownership, reads the artifact head of page parsing, recording frame descriptions, transcription, outline and chapters, and restores page order from the PDF manifest |
| `step_operations.py` | Builds the source index, outline and chapter skeletons, and the merged draft. Reuses the head when both content and input lineage are identical |
| `note_validator.py`, `acceptance_thresholds.py` | `note_sources` provides the same source snapshot for validation and scoring. The validator checks citations and decides coverage against the thresholds in `acceptance_thresholds.py` |
| `note_quality.py` | `artifact.score` asks the model through the gateway to score `note.final` |
| `render_operations.py` | `note.render_check` checks the current body by default, and can target the merged draft, the repaired draft or a body version. It returns problem blocks for Markdown structure, KaTeX and source citations. The check is read-only throughout; when the body is not yet registered, `source.version` is 0 |
| `step_jobs.py` | Starts and runs [single-step generation](#single-step-generation) tasks, running only the selected step inside the `note.generate` workflow; the model and source default through `writer_choice` (the newest writer pair serving the step's needs, the legacy `run.json` model on the default endpoint, or the `note_generation` purpose default). `step_slot` and `start_step_job` also serve [single-step source material processing](../document_parsing/README.md#single-step-material-processing) to check conflicts and create tasks |
| `prompts.py` | Text prompt construction |
| `topic.py` | The focus topic of this note: `normalize`, `save_topic`, `load_topic`; see [topic](#topic) |

## Integration

- The single-writer path uses `finalize_single_note` from `chaptered/merge.py` to convert formulas and image references, then fixes rendering and citation problems with deterministic rules. Both the render check and body validation extract slide page, frame and timestamp citations in source order through `iter_citations` in `chaptered/render_check.py`.
- For validation and recovery of generated bodies, see [Saving and version history](../notes/README.md#saving-and-version-history). For the type, keys and version requirements when an agent submits `note.final`, see [Validation and submission](../kernel/README.md#validation-and-submission).
- `generate_note_from_task(task_folder, model, provider, ...)` returns the note body (or `None` on failure); the task folder is read and written through `UniversalFileHandler`, with the usual outputs being `note.md`, `note_with_images.md` and `note.html`.
- The note request's `provider` stores a gateway source string: an endpoint id or an external agent source `agent:<provider_id>`. When omitted on the self-hosted edition, the current default source ID is fixed at dispatch, and retries reuse that ID. The gateway picks the protocol from the source's driver and checks model capabilities; for which features and capabilities support external sources, see [Feature × provider support](../llm/README.md#feature--provider-support). Chapter writing and render repair need a tool loop and run on the built-in `pi`; single notes, chaptered outlines and recording enrichment support external agent sources according to provider capabilities.
- The gateway records usage for model calls. For external agent calls, it records only the token counts reported by the provider and stores NULL for missing counts. It records a cost of 0 and skips estimates and `token_transactions` entries. Note generation calls pass `note_generation` as the purpose and include the task ID. Regenerating a single chapter has no task. The artifact stores usage statistics such as `RunManifest.usage`.
- If any source material is unreadable, single-note generation fails before the first model call. See [shared](../shared/README.md) for the strict read and write rules.
- Generation mode is `single` (single-writer) or `chaptered`. The request parameter `mode` (`POST /generate-note` form field, `generate_note_task(mode=...)`, `mode` kwarg of celery `generate_notes`) takes priority; otherwise it takes `NOTE_GENERATION_MODE` (default `single`), resolved by `chaptered.pipeline.resolve_generation_mode`. The full workflow triggered by upload (slides + recording → `generate_notes`) carries no request parameter and reads `NOTE_GENERATION_MODE`. Streaming generation `POST /generate-note-stream` also accepts `mode`; chaptered mode streams the outline and each chapter draft in real time, see [document_parsing](../document_parsing/README.md#note-generation-api). Local Compose defaults to `NOTE_GENERATION_MODE=chaptered`. Streaming chaptered generation can set `review_outline=true`: after the outline is ready it pauses as `awaiting_outline_review`, and after the user edits it and submits through `POST /notes/{task_folder}/outline-review`, chapters are generated from the reviewed outline (see [chaptered](chaptered/README.md#outline-review)). Without that field (`/generate-note`, batch scripts, `skiplec` CLI), generation runs the complete note directly.
- After writing the files, [chaptered generation](chaptered/README.md#integration), stepwise regeneration and single-chapter rewrite save pending registration records for the outline and source index, chapters, and the repaired final draft through the kernel. If registration fails, generation continues; the operation that reads the outline and chapters registers them before using the head, and an error is raised if that registration fails. When a pending registration record cannot be written, it registers directly, and a successful registration completes the step; only when both the record and the registration fail does it raise as a storage failure.
- When generation or saving fails, the task is marked `failed`, and the task route creates a new task to retry.
- When adding a note format, update the prompts and templates, output file names, stream events and the notes search upsert together; image output follows the owner path and citation manifest conventions.

## Single-step generation

- `note.plan_outline` generates the outline from the parse result, and `note.write_chapter` writes one chapter for the current outline's `chapter_id`; they run the `outline` and `chapters` steps of `note.generate` respectively. If the outline version changes before the write, the task fails. `note.merge` returns 409 when a chapter is missing or a chapter body is empty; on success, `stale_chapters` lists the chapter numbers whose lineage does not point to the current outline version.
- `note.repair_block` takes the `source` returned by the render check and 1–10 `block_ids`, and after deduplication repairs only the selected blocks. `source.sha256` is the digest of the body at check time; when the body has changed, starting it returns 409, and a task already started fails before billing and needs a new check. An unknown block returns 404; when all selected blocks are fine it returns 409. A candidate draft is saved only when at least one block is repaired; `result.step` uses `repaired` and `remaining` to list the repair result of the selected problem blocks by the block ids from the check.
- Within the [stage lock](../document_parsing/README.md#retry-after-cancellation-and-paid-calls), the three single-step operation jobs look up the draft under `.note_steps/<步骤键>/` by input hash first, then a finished result, and call the model only when neither hits. `regenerate=true` skips only the finished result. An available result is stored as a draft first; after confirming the task is still running, it registers the artifact and then writes the `note_parts/` file, and clears the draft once the task is marked complete. If registration fails, the file keeps its original content; if writing the file fails, the original file and head are restored. When a retry after cancellation or registration failure hits the draft, it reuses the paid result, `result.step.reused` is true, and this run records zero `usage`.

## Topic

You can set a focus topic for a note. The upload request's `topic` field is written by `topic.save_topic` to `.note_topic.json` at the root of the task folder (`{"topic": ...}`): leading and trailing whitespace is trimmed, consecutive whitespace (including line breaks) collapses to one space, and the length is at most 200 characters; when the topic is empty, no file is written. The file sits at the root, so the topic stays unchanged when stepwise regeneration rolls back `note_parts/`. A copied note carries it along with the task folder, while sharing and import pass only the note body.

At generation time, `load_topic(task_folder)` reads it: a missing file returns `None`, and a read failure or corrupted content raises an error so generation fails. The chaptered outline reads it in the `outline` step of `note.generate` and chapters in the `chapters` step; the single-writer path reads it in `_load_task_context` and `generate_note_from_task`, and HTML notes read it in the `/generate-html-note` route and pass it to `generate_html_note_with_poml`. First generation, continuing after outline review, single chapters and stepwise regeneration therefore all use the same topic.

When a topic is set, `outline.poml`, `outline_agent.poml`, `generate_chapter.poml`, `generate_note.poml`, `generate_html_note.poml` and `prompts.generate_note_prompt` add a note to focus the explanation on that topic while still covering the rest of the material fully, and the topic itself goes in the data block. With no topic, every prompt matches `tests/note_generation/fixtures/prompts_without_topic/` verbatim; the input hash of the outline and chapters varies with the topic only when a topic is set.

## Verification

`test_note_validator.py` uses the same slides and Chinese and English notes generated by a real model in [fixtures/acceptance](../../tests/note_generation/fixtures/acceptance/README.md) to check validation results with correct citations and after shuffling page numbers.

Run inside the `backend-test` container; for the command prefix, see [test map](../../../docs/testing.md):

```bash
pytest tests/note_generation tests/notes/test_streaming_note_api.py tests/notes/test_streaming_note_v2.py tests/notes/test_stepwise_regenerate_api.py
```
