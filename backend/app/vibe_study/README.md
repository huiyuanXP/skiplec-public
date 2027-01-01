# Vibe Study

English · [简体中文](README.zh-CN.md)

[Server-side turns](../agent_sessions/README.md) run explanations, deep dives, follow-up questions and retelling assessments. The API and workers share the `vibe_study` purpose registered in [`llm/purpose_registry.py`](../llm/purpose_registry.py). `routes.py` registers the `VibeStudyTurnKind` turn type. The server continues generating and saves the result even after the browser closes. On reopening, the browser loads saved content, resumes active turns and displays any failures or results awaiting a save.

## API

All routes below use the `/api/vibe-study` prefix and are scoped to the current user. See [schemas.py](schemas.py) for request and response types.

| Turn endpoint | Behavior |
| --- | --- |
| `POST /notes/{task_id}/turns` | Submit `turn_id`, document `scope`, model selection and `input`. A new turn returns 201. Resending the same id or submitting an action with an active turn returns 200 and the existing turn. |
| `GET /turns` | Returns the latest turn for each action on visible notes if the turn is queued, running, failed or completed but awaiting a save. |
| `POST /turns/{turn_id}/save` | Saves the completed `output` again. Returns `save_error: null` on success or 503 if storage still fails. |
| `DELETE /turns/{turn_id}` | Stops an active turn or removes a finished turn record. Returns 204 even on repeated calls. |
| `DELETE /turns` | Stops all active Vibe Study turns for the current user and returns 204. |

`requests.py` identifies sessions by user and action. Each session runs one turn at a time. Multiple tabs resume the same steps and text through `GET /api/agent/turns/{id}/events?after=<seq>`. Before starting an explanation, deep dive or follow-up, the server saves any pending result from the previous turn in that session. If saving fails, the server returns 503 with the reason and keeps the result available through `GET /turns`.

| `input.kind` | Action identity | Result |
| --- | --- | --- |
| `explain` | Note | Explanation of the whole note |
| `branch` | Study tree, parent card, quote position and content, question | Deep dive card |
| `follow` | Study tree and card | Follow-up on the card |
| `retell` | Note, mode and target | Retelling or self-test verdict and answer recording status |

`turns.py` uses the built-in `pi` provider and an endpoint model eligible for this purpose in the [model catalog](../llm/README.md#external-agent-sources), and accepts external Agent Providers that declare `Capability.SESSION`. Every new turn is checked with `resolve_endpoint_for_dispatch(..., needs=Capability.SESSION)` before a turn record is created; resending an existing turn id, or resubmitting a retelling whose answer awaits saving, reuses that turn without checking the model. A failed turn in the self-hosted edition stores the gateway, dispatch-selection or endpoint-not-found message; upstream failures set `client_error=false` and keep the raw upstream detail in the gateway log, while the hosted edition keeps the generic message. Explanations, branches, follow-ups and retelling assessments carry all context per turn and keep no Harness session (`TurnPlan.session_id` and `resume` are `None`); for an external source, the thinking level comes only from the request `thinking`, and images also require the Provider handshake to declare `images`. `session_profile` selects the Profile whose Mode and system prompt apply: the Mode of explanations, branches and follow-ups takes effect when the Provider's current `modes` list it, and a non-empty system prompt precedes the format prompt separated by a blank line so the output format requirement stays last; retelling assessment applies only the Mode. The turn record's `provider` is the executing Harness. The gateway records usage under purpose `vibe_study` and plugin `vibe-study`. A negative balance fails the turn with `insufficient_tokens` before the model call.

Users can retry failed generation. A failed turn keeps its source, model and thinking effort in the turn record, and `GET /turns` returns `provider`, `model`, `thinking` and `scope` so a retry sends the same choice. The browser reuses that choice until the user selects another model or thinking effort; when the original source is unavailable, its reason stays in place until the user changes the source and retries. If saving fails after generation, the turn retains `output` and `save_error`. Retrying the save writes the existing result without another model call. Clicking Stop or closing a branch or retelling box stops the corresponding turn. Deleting a note stops its turns. Disabling the plugin or signing out stops all study turns. Stopping discards drafts and keeps saved answers.

## Results and storage

`artifacts.py` reads and writes `users/<username>/vibe_study/` through `UniversalFileHandler`. For explanations and retellings, the lock applies to the note. For branches, it applies to the owning note or knowledge point. Completion and save retries use the same write path. File read, write or deletion errors and invalid deletion ids raise the kernel's `FileArtifactError`.

| Read endpoint | File | Read and write rules |
| --- | --- | --- |
| `GET /notes/{task_id}/explanation` | `explanations/<task_id>.json` | `explanations.py` deduplicates by using the turn id as `generation_id`. `previous` keeps the last complete explanation. Each version uses its own `note_sha256` to determine `stale`, which is null when the digest is missing. |
| `GET /notes/{task_id}/tree` | `note_trees/<task_id>.json` | A note can have multiple roots. |
| `GET /points/{point_id}/tree` | `trees/<point_id>.json` | All notes for a knowledge point share a tree with a single root. |
| `GET /notes/{task_id}/retell` | `retells/<task_id>.json` | Keeps the latest 10 entries per note, newest first. Supports filtering by `mode`. When given a target, returns only records whose reference text still matches. |

[agents/vibeStudy](../../../agents/vibeStudy/README.md) owns prompts, language detection, parsing and concept map layout for explanations and branches. The server calls `cli.ts` and the browser uses the same parser for drafts. New explanations have at most 7 steps, with one automatic rewrite if needed. Stored explanations can have up to 12 steps. Truncated replies keep usable content and carry `output_truncated`.

`branches.py` deduplicates by `reply_id`, appends answers to the latest tree and increments its version. A tree holds up to 200 cards including those in Trash, with up to 8 levels and 20 follow-ups per card. The initial read returns version 0 and an empty list.

For `DELETE /notes/{task_id}/explanation`, `deleted_explanations.py` saves the explanation and its previous version in `deleted_explanations/<delete_id>.json` and returns `delete_id`. Restoring from [Trash](../notes/README.md#trash) within seven days first saves any newer explanation as a separate snapshot. Permanently deleting a note clears explanations, snapshots, retellings and its note tree. Knowledge point trees are purged with their knowledge points.

`trash.py` integrates with Trash, stops turns for deleted notes, registers the turn kind for scheduled cleanup and calculates storage used by study records.

The kernel manages [plugin documents](../kernel/README.md#trash-and-cleanup) through links to notes. Moving the last linked object to Trash hides the document. Restoring any linked object makes it visible again. Independently deleted documents stay in Trash. Permanently deleting a note removes its link. Removing the last link also purges the document, versions and checkpoints.

## Migrating deleted explanations

The one-time migration finds `artifact_trash` markers whose `item_id` is a note task id and moves `explanations/<task_id>.json` to `deleted_explanations/<delete_id>.json`. It assigns a deletion id and preserves the name, `deleted_at` and seven-day deadline. A dry run counts confirmed missing files as `missing` and keeps their markers. `--apply` removes those markers under the explanation lock. Storage read errors are reported and leave the marker intact. The default is a read-only dry run. Use `--apply` to write changes. Both modes can be rerun and print marker and snapshot counts before and after the run. After a write the marker count drops by `missing` and the snapshot count grows by the number migrated. A dry run keeps both counts unchanged. A count mismatch or any failure returns a nonzero exit code.

```bash
python -m app.vibe_study.migrate_deleted_explanations                     # dry run, read-only
python -m app.vibe_study.migrate_deleted_explanations --apply             # write
```

## Retelling assessment

A `retell` turn takes `mode` (`retell` or `self-test`), `target`, `retelling` and `language`. `retell.py` reads the question and reference answer from stored content. Submission returns 409 if the target has been replaced or deleted. The server checks that retelling history is readable before grading.

| `target` | Reference text | Question source |
| --- | --- | --- |
| `{kind: "explanation", created_at}` | `summary` and numbered steps from the current or `previous` explanation | Note title shown in the list (file name) |
| `{kind: "note_branch", reply_id}` | Card or follow-up answer in the note tree | Follow-up or selection and the note title. Self-tests use the card selection. |
| `{kind: "point_branch", point_id, reply_id}` | Card or follow-up answer in the knowledge point tree | Follow-up or selection and the knowledge point term. Self-tests use the card selection. |

`retell_judge.py` builds the grading prompt and checks the model's quotes against the learner's words. After validating the verdict, the server saves the retelling by turn id and records the answer against the knowledge point. A knowledge point tree uses its own point. Note branches and explanations match up to three points by content. The result's `recording.kind` is `recorded`, `already` (already answered correctly), `none` (no match) or `failed` (retelling saved but answer recording failed). If grading completes but saving the retelling fails, resubmitting the same input retries the save directly.

## Deleting branches

`DELETE /notes/{task_id}/tree/{node_id}` and `DELETE /points/{point_id}/tree/{node_id}` take the query parameter `base_version`. Version conflicts return 409. Success returns the new version, `trash_id` and visible nodes. The database stores deletion markers and the file retains the subtree and follow-ups. On reads and deletions, `hidden_count` includes hidden descendants. When a knowledge point tree's root is in Trash, `root_trashed` is true.

- [Trash](../notes/README.md#trash) handles restoration within seven days, emptying and expiry. Restoring reveals the original card and preserves branches created since deletion. When a parent and child were deleted independently, restore the parent first. Purging the parent also clears subtree markers.
- Deletion and restoration each increment the tree version. File write failures roll back the marker transaction. An unreadable tree, a corrupt document or a marker pointing to a missing node returns 503 and preserves the marker. A knowledge point root in Trash blocks generation of a replacement root.

## Verification

From the repository root, run `scripts/backend-test.sh tests/vibe_study tests/notes/test_trash.py tests/persistence/test_trash_migration.py`.
