# Note enrichment

English · [简体中文](README.zh-CN.md)

`note.enrich` uses a recording transcript to add timestamped explanations to an existing Markdown note chapter by chapter. It works for both single-writer and chaptered notes. The original note is the basis for rewriting, and an existing outline and slide pages provide context.

## Files

| File | Responsibility |
| --- | --- |
| `operations.py` | `note.enrich` checks the note and transcript, resolves the model and source with `writer_choice` (the newest writer pair, the legacy `run.json` model on the default endpoint, or the `note_generation` purpose default), checks for duplicate tasks under the submit lock, creates a `note_enrichment` task, and dispatches after releasing the lock |
| `pipeline.py` | `load_enrich_inputs` pins the source snapshot. `record_original` registers the original draft checkpoint. `enrich_note` prepares `RecipeInputs` from the passed original snapshot, runs the pipeline, calls `before_save` before writing back, and saves the note text and manifest. `enrichment_progress` converts progress |
| `recipe.py` | Registers the same-named recipe and goal, defines the four steps, reply validation, fallback results, `AlignmentCheckpoint` and `ChapterCheckpoint`, and describes chapter results with `ChapterEnrichment` |
| `align.py` | `build_align_messages` builds the alignment request. `repair_alignment` clamps time ranges, `proportional_alignment` splits the recording across chapters by text length, and `segments_in` returns transcript segments that overlap a time range |
| `sections.py` | `split_note` splits chapters without loss, `clean_reply` cleans up Markdown, `problems` checks length and citations, `assemble_note` reassembles the full note, and `missing_protected` verifies citations and images |
| `../poml_prompts/enrich_align.poml`, `enrich_chapter.poml`, `enrich_extra.poml` | Prompts for alignment, per-chapter enrichment and lecture extras |

## Pipeline

Before starting, `load_enrich_sources(register=False)` checks the transcript read-only. The [task entry point](../../document_parsing/enrichment_job.py) calls `load_enrich_inputs` inside `recipe_run` to read the transcript, page text and optional outline. Legacy tasks that only have files register their artifacts first. The SHA-256 used to identify duplicate recordings and this run's model input come from the same transcript. When the transcript is missing, it raises `TranscriptMissing`.

The task entry point reads the note text, filename and version under a single `note_store.note_lock`, registers the original draft with `record_original`, and then passes this snapshot text to `enrich_note`. When the note text is missing, the failure reason is `NoteMissing`.

`enrich_note(run, note_file, *, original, inputs, save_note, recording_files=None, language=None, now=None, checkpoint=True, before_save=None)` uses the passed `original` as the original draft. Before calling the model, it by default calls `note_store.ensure_note_checkpoint_in_folder` through `record_original` to register the original draft as a `note.final` checkpoint, reusing the existing one when its content matches the current head. A registration failure stops the run and raises `EnrichmentFailed`. The task entry point registers inside its lock and passes `checkpoint=False`; callers with a standalone directory keep the default registration. Language comes first from the request, then from the language recorded in `note_parts/run.json`, and when no record exists it is detected from the share of Chinese characters in the note text.

Chapters split at H2 headings outside code blocks, and all text before the first chapter is kept. When there is no H2, the text after the H1 becomes an untitled chapter. The outline matches chapters by title; when matching fails and the chapter counts are equal, it matches by position. `enrich_note` assembles the chapters and sources into `RecipeInputs` and hands them to the [Runner](../../kernel/README.md#recipes-and-goals). `run.execute` runs the four steps in order. When a model request has reached the upstream but its result is unknown, the step fails and the user retries manually; an explicit rejection retries with backoff up to the step's attempt limit.

1. **`align`** sends the chapter titles, any outline summaries, the first 300 characters of each chapter and the whole timestamped transcript to the model. `AlignmentDraft` gives time ranges per chapter and per extras section. Unknown chapters and invalid time ranges are removed, ranges are clipped to the recording duration, and each chapter and the extras section keeps at most 4 ranges. It tries at most 2 times; when the last reply is still invalid, the recording is allocated in proportion to the original chapter lengths.
2. **`chapters`** runs chapters in parallel. Each chapter uses its original text, the transcript of its time ranges, and the slide pages referenced by the outline or the note text. Chapters with no matching speech keep their original text (`unchanged`). When there is speech, the model is asked to insert timestamped explanations near the relevant text. The outer code fence is removed from the reply and the user's H2 is restored. A revision is requested when citations or images are missing or the length is below 95% of the original chapter. It tries at most 3 times; when the last reply is still invalid, the original chapter is kept (`kept`).
3. **`extra`** generates the "课堂补充" or "Lecture Extras" heading from the chapter titles and the speech allocated to the extras section. It skips when there is no speech. It tries at most 3 times; when the last reply is still invalid, it returns an empty string.
4. **`assemble`** locally merges the preface, all chapters and non-empty extras sections in the original order. It counts citation spans by `(data-hash, data-page)`, images by target path, and `*slides-[…]`, `*frames-[…]` and `*ref-[…]` markers by their exact text. A decrease in any count or a final failure of any model call makes assembly fail and keeps the original draft.

After assembly succeeds, it calls `before_save(markdown, manifest)` to record the write-back checkpoint, then `save_note(markdown)`, and returns `EnrichResult(markdown, manifest)`. Version, filename and cancellation checks are in the [task entry point](../../document_parsing/README.md#note-generation-api). `on_progress(step, done, total)` maps through `enrichment_progress` to `starting` at 1%, `backing_up` at 5%, `aligning` at 10%, `enriching` at 20%–85% (updated by completed chapters), `assembling` at 90% and `saving` at 95%. Progress is 100% when the task completes.

## Checkpoints and manifests

- `note_parts/enrich/align.json` stores the alignment result and input fingerprint. The alignment fingerprint hashes the `messages`, `model` and `effort` fields in that key order. Chapters and the extras section use the runner's default fingerprint, with the text and metadata stored as `ch_NN.md` and `ch_NN.meta.json`, and `extra.md` and `extra.meta.json`. Reuse checks the fingerprint and the text digest. Fallback original chapters are reusable; skipped items, an empty extras section and failed items skip the write. Read and write errors propagate as described in the [checkpoint rules](../../shared/README.md).
- Before writing back, `note_parts/enrich.pending.json` stores the `task_id` that produced it, the operation `group_id`, the original draft and write-back versions, the note filename, the output text with its SHA-256, and the completed manifest. It is deleted after the write-back, the manifest record and task completion. When the same task is redelivered, or a new task is created for the same recording transcript fingerprint (without `force`), the run continues from it: when the manifest is already completed, it only fills in the task completion status; when the write-back is done, it only writes the manifest and the current task's completion status and keeps later user edits; when the write-back is not done and the note version and filename still equal the recorded values, it transfers the pending result to the current task and writes it back once, then writes the manifest and completes; when the write-back is not done and the note has changed, redelivery of the same task fails as a save conflict, and a new task enriches the current note again. The manifest's `job_id` written on completion is the task that completed it. The continuation path makes no model calls; a task with `force` set or a different transcript fingerprint enriches again and reuses existing checkpoints.
- `note_parts/enrich.json` is the run manifest. `EnrichManifest` records the task, start and end times, model, effort, language, note, recording and transcript files, transcript fingerprint, alignment fallback flag, results for each chapter and the extras section, usage for this run, and errors. Each chapter records its status, time ranges, transcript segment count, character count change, attempts, usage and error. Reused items keep their historical usage, and this run's total counts only new calls. When the extras section is skipped, `extra` is `null`.
- On a successful save, it records `completed`. When `enrich_note` fails during execution or saving, it records `failed` and raises `EnrichmentFailed`. Original draft registration runs inside the task entry point's note lock, and a registration failure fails the task with `EnrichmentFailed`. A failed manifest write logs a warning and keeps the note save result. Cancellation exits directly, and existing checkpoints remain available for retry. A redelivered task that is already `completed`, `cancelled`, `failed` or `timed_out` returns immediately.

## Integration

- The [recording enrichment API](../../document_parsing/README.md#note-generation-api) describes recording upload, model selection and duplicate requests. On a redo with `force=true`, an existing extras section is handled as an ordinary chapter, and new extra content is appended at the end. Transcript reuse after the recording changes is in [Recording pipeline](../../document_parsing/README.md#recording-pipeline).
- The [workbench](../../../../frontend/pages/HtmlNotes/README.md) starts enrichment from the toolbar. The [batch script](../../../../scripts/README.md) can redo it with `--force`. Note file detection rules are in [Note storage](../../notes/README.md).

## Verification

```bash
scripts/backend-test.sh -q tests/kernel/test_recipe_runner.py tests/kernel/test_recipes.py \
  tests/note_generation/test_enrichment.py tests/document_parsing/test_note_enrich_api.py \
  tests/document_parsing/test_enrichment_job.py
```

`test_enrichment.py` uses a scripted `recipe_runner.complete` to check chapter splitting, alignment, original draft protection, per-chapter enrichment and checkpoint reuse. Task and API tests cover startup checks, duplicate requests and save conflicts.
