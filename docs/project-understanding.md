# Skiplec system architecture

English · [简体中文](project-understanding.zh-CN.md)

This document describes how the system works. For where to start reading, see [documentation navigation](README.md).

## System boundaries

Skiplec parses user material into intermediate artifacts and then generates notes; reading, editing, citations, Q&A and export reuse those artifacts. The frontend owns workbench state, editing and timeline display. The backend owns identity, material ownership, persistence, task dispatch, Chat turns, the model gateway and usage accounting.

| Boundary | Entry point | Responsibility |
| --- | --- | --- |
| Application routing | `frontend/App.tsx`, `frontend/index.tsx` | Account loading, permissions, page navigation, global providers |
| API | `backend/app/main.py` | Route aggregation, CORS, exceptions, health and runtime environment |
| Persistent user files | `backend/app/shared/path_helper.py` | User/task files under the app data root and object storage access |
| Artifact index | `backend/app/kernel/artifacts.py`, `backend/app/persistence/artifacts.py` | Immutable artifact versions in the task folder workspace, heads, content references, legacy format migration and dual-backend storage |
| Agent sessions | `backend/app/agent_sessions/`, `backend/app/chat/` | Turn dispatch, event resume, stop, Chat context and message tree |
| Task execution | `backend/app/document_parsing/execution.py` | Runtime selection, parse/generate dispatch, cancel and retry |
| Database | `backend/app/core/db.py`, `backend/app/persistence/` | SQLAlchemy and Data API adapters, transactions and user scoping |
| Model gateway | `backend/app/gateway/` | Endpoint authorization, protocol adapters, capability checks, `call_id`, compatible endpoints and call catalog |
| Model configuration | `backend/app/llm/` | Endpoint configuration, the agent provider registry, profiles, per-purpose defaults and the `GPTHandler` facade |

## Interactive learning

Vibe Study explanations and branches run `pi` in the browser, call models through `/api/chat/pi/api/stream`, and read the courseware through the TypeScript SDK. The server judges retellings and self-tests. Notes and knowledge points each own a study tree; a selection creates a branch, and follow-up questions append to their card. The server validates versions within the user and tree boundary, saves full content through the unified file service, and stores deletion markers in the database. Branch, Trash and restore operations are serialized per tree. See [study tree storage](../backend/app/vibe_study/README.md) and [model interaction](../frontend/agents/vibeStudy/README.md).

## Runtime composition

| Environment | Compute and scheduling | Data | Authoritative entry |
| --- | --- | --- | --- |
| Local personal instance | Nginx + FastAPI + Celery workers | PostgreSQL, Redis, SeaweedFS | [local Compose](../deploy/docker-compose.local.yml), [local mode](local-mode.md) |
| Isolated test stack | `backend-test` runs pytest | Separate PostgreSQL, Redis and object storage | [test Compose](../deploy/docker-compose.test.yml), [test map](testing.md) |

Local Compose uses `APP_MODE=local`, SQLAlchemy, Celery and in-process agent turns (`AGENT_TURN_BACKEND=inprocess`). The runtime switches are defined in `backend/app/core/config.py`; callers select adapters through facades.


## Accounts and ownership

1. `AuthProvider` uses `DeveloperAuthProvider` in local builds.
1. `CurrentUser` gives routes the identity, role and server-controlled storage owner. Persistent files go through the user path helper and `UniversalFileHandler`; database queries are scoped to the account/owner.
1. In `APP_MODE=local`, `ensure_local_user()` creates `local_user`. The personal instance is free: the gateway only writes `usage_events`.

The `/api/auth/warmup` probe runs a fixed `SELECT 1` and returns `ready` or `warming`. `/api/health` only reports service health; the warmup probe and business read operations confirm database readiness.

Module contracts are in [auth](../backend/app/auth/README.md); domain vocabulary is in [CONTEXT](../CONTEXT.md).

## Operation calls

At startup, `backend/app/operation_catalog.py` loads each domain's declarations. The [kernel](../backend/app/kernel/README.md#operation) validates input, permissions and target ownership in one place. `POST /api/operations/{name}`, integrated domain routes and the [Skiplec MCP server](../backend/app/mcp_server/README.md) all share `execute_operation`. MCP provides tools and artifact resources according to the permissions of a personal, run or session token. The [SDK](../sdk/README.md) generates TypeScript and Python call types from the same contract, and Vibe Study's browser document tools and the [skiplec CLI](../scripts/README.md#skiplec-cli) share the TypeScript client. The CLI uses that client to query tasks and translate paper blocks, and exports the full note body and page analysis through the note body and file routes.

## Material → parsing → notes

```text
NewNoteDialog / PaperReaderUploadDialog
  → Upload session or upload API validates user and material
  → Original file and TaskJob in the user's task folder
  → execution facade dispatches by runtime
  → Slide PDF pages / video frames / audio extraction
  → Image analysis / STT / intermediate descriptions
  → checkpoint and state persistence
  → Note generation: POML + model stream / background generation task
  → UniversalFileHandler saves the body and artifacts
  → Frontend polling/stream events, manifest refresh, open note
```

- Parsing entries live in `backend/app/document_parsing/`: `slides_processor.py`, `recording_processor.py` and `processors.py` handle slides, recording/video and note generation orchestration respectively; paper parsing calls MinerU through `mineru_batch_parse_pdf` in the [gateway](../backend/app/gateway/README.md) from `parse_job.py` in [paper_reader](../backend/app/paper_reader/README.md). Recording tasks are orchestrated by `recording_processor.py` in two independent pipelines: `screenshot_pipeline.py` (ffmpeg extracts a frame every 30 seconds → phash deduplication → describe retained frames) and `transcript_pipeline.py` (MP3 conversion → STT or subtitles). The requested `selected_sources` decides which pipelines run; parameters for each task type are defined once in `task_specs.py` and written to `result.workflow`, and task execution and retry read them through the same reader function.
- The backend reads PDFs, extracts text and renders slide and paper page images through `app.shared.pdf`, which calls PDFium (pypdfium2). When PDFium reports a format error while opening a file, the system rebuilds the PDF in memory with pikepdf (qpdf) and gives it to PDFium to read. Paper export lays out HTML as PDF with WeasyPrint and Pango. The rendering image provides WenQuanYi Micro Hei for CJK text whose fonts are not embedded in the original. Licenses are in the [third-party notices](../backend/THIRD_PARTY_NOTICES.md).
- The `celery` backend completes parsing and generation with `default_queue`/`video_queue` workers.
- STT goes through `backend/app/transcription/`: the self-hosted edition uses the connection, model and language the user selects in Settings → Models → Transcription (stored in `transcription_settings`) and calls the gateway's `stt` operation. Recording transcription calls the upstream in chunks and saves each successful chunk to `.artifacts/transcript_chunks/` in the task folder; after a failure, cancellation or a killed process, a retry calls only chunks without a result, and the full transcript is saved and then the chunks are cleaned up. When a note is read, `chaptered/transcript.py` normalizes VTT, SRT, Whisper JSON and plain text into `TranscriptSegment`.
- Image description and note generation live in `backend/app/note_generation/`; their artifacts support resume-after-failure retry and incremental skipping.
- Each stage's output is also registered as an artifact: `ArtifactStore` in `app.kernel.artifacts` uses the task folder as its workspace and records version, content reference, schema version, status (`staged`/`accepted`/`rejected`/`superseded`), producer, input lineage and parameter hash in the `artifacts` / `artifact_heads` tables. Content is stored through `UniversalFileHandler` in `.artifacts/structured/` (a new file per write) or `.artifacts/blobs/` (page images/frames deduplicated by sha256). Source files and `recording.audio` use a reference to the original task key and record sha256 and size without copying. Every write is a new immutable version; the head points to the current accepted version; batch writes happen in one transaction. SQLAlchemy and the Data API use the same interface, with Alembic `f1a2b3c4d5e6` and `persistence/sql/0037_artifacts.sql` as migrations. Page images, page parses (`all_pages.json` is a mirror of the head; slide parsing writes one version directly with PDF hash page keys), frame lists, transcripts, paper layout and translation, chapter drafts and repair intermediate states, outlines and note bodies (`note.final`) all register versions and lineage. Through `register_outputs` in `app.kernel.pending_outputs`, pipelines first write pending registration records and then register artifacts for page and screenshot descriptions, transcripts, source indexes, outlines, chapters and repaired final drafts. When registration fails, `settle_outputs` registers them from the pending records at generation teardown or before reading related inputs. It raises an error when both writing the pending record and registering the artifact fail. Optional artifacts are registered through `best_effort_record`, which only logs a warning on failure. When saving the body, a failed `note.final` registration rolls back the body and version; legacy task folders are scanned and registered when they have no matching head, and legacy schemas migrate on read. The system keeps every frame file and provides both full and selected lists, and describes and indexes only `selected` frames. Account export skips derived content under `.artifacts/` and exports index data; permanently deleting a task/paper and an account cleans index rows by workspace. See [kernel](../backend/app/kernel/README.md) for details.
- `taskRecovery.ts` restores state from active tasks and unfinished folders; generating tasks continue polling.
- The lifecycle of deleting a task folder is coordinated with generation saves; the backend owns file ownership, cancellation and settling of late writes.

API and failure boundaries are in [document_parsing](../backend/app/document_parsing/README.md), [note_generation](../backend/app/note_generation/README.md) and [HtmlNotes](../frontend/pages/HtmlNotes/README.md).

## Note reading, writing and search

`notes/routes.py` aggregates the note list, `folder_routes.py` maintains folders and ordering; `crud_routes.py` reads and saves the body and uses `version` for concurrent edits (a mismatch returns 409). `share_routes.py` handles sharing and media reconnection, and `export_routes.py` handles files and export. A course (`course_routes.py`) is the top-level container: `courses` belongs to the user, `task_jobs.course_id` and `note_folders.course_id` reference it (NULL means uncategorized), prerequisite relationships live in `course_prerequisites` and are separate from the display order `sort_order`; `course_store.get_course_store()` returns the SQLAlchemy or Data API implementation according to `PERSISTENCE_BACKEND`, and routes face only that interface. Prerequisite edge writes lock the user's courses in the same transaction and validate with DFS in `shared/prerequisite_graph.py` (knowledge point prerequisite edges share the same code). See [notes](../backend/app/notes/README.md) for module details.

Markdown enters `TiptapEditor` after conversion in `NoteContentPanel`; autosave, content switching and flush on unmount are managed by editor hooks. Citations, MinerU blocks, formulas, tables and image paths stay consistent through editor extensions and the Markdown converter. PDF and citation events connect the reader and the note body.

Unified search is invoked by `components/GlobalSearch` through `/api/search`. On the server, `unified_search_routes.py` dispatches by user and filter conditions to `search_sources.py`, and each group keeps its own cursor, state and retry entry. The note group and `/api/html_notes/search` share `search_backfill.py`, `search_index.py` and the persistent user index. The conversation group resolves targets by document ownership, and the paper group reuses the reader's visible list. See [search API](../backend/app/notes/README.md#search). Existing material is backfilled in batches; writes, generation, imports, renames and deletions update the index synchronously. SQLAlchemy/Alembic and Data API SQL use their own migration entries, with applied versions recorded in the `alembic_version` and `schema_migrations` tables respectively.

## Knowledge points and mastery

Terms in a note become the user's knowledge points (`backend/app/learning/`). When the body loads, the frontend sends the visible text to `/api/knowledge/match`, and the backend uses the same text locator (`source_match.py`) to do whole-word matching in the user's knowledge points at zero model cost; the returned offsets are mapped back to DOM Ranges by the frontend, and the CSS Custom Highlight API draws only terms with mastery below 100, so fully mastered terms stay unhighlighted even on review day. Creating a knowledge point keeps the original point holding the same term, editing carries the content version that was read, and CSV import keeps existing content by default; users resolve conflicts in a dialog. Answers come from chapter quizzes, Vibe Study retellings and the `knowledge.record_answer` operation: the server owns the questions, answers and verdicts for the first two (choice and numeric questions are scored deterministically; open questions and retellings are judged by the model and the server verifies the citation before deciding correct or incorrect); for the last, the caller supplies the question and answer key, the server scores choice and numeric questions, and open questions use the caller's verdict. `KnowledgeService` computes mastery and the next review with server time and writes them in one transaction with the answer evidence; the `KnowledgeStore` protocol has SQLAlchemy and Data API implementations, selected by `PERSISTENCE_BACKEND`. See [learning](../backend/app/learning/README.md) for the module contract.

## Streaming Q&A

`ChatInterface` submits the question, model and scope to `POST /api/conversations/{id}/turns` through `chatHistoryService.startSessionTurn`. The server writes the question and turn to the database together and creates the conversation on the first turn. `ChatTurnKind` reads history along the message parent chain and combines instructions, selections and attachments. When multiple notes or courses are selected, the server prefetches relevant excerpts. When the current document is used, the server binds the reading position and workspace, and Node calls the [document tools](../backend/app/chat/README.md#document-reading) through MCP. Notes and papers share the body, page text and page images; notes can also query video frames and transcripts.

[Server turns](../backend/app/agent_sessions/README.md) run `pi` in `agents/runtime/node/sessionCli.ts`, calling the model at most 8 times per turn. The [gateway](../backend/app/gateway/README.md) authorizes and meters calls inside the execution process over loopback HTTP, and endpoint credentials stay on the server. Events are persisted by sequence number; `useChatTurn` subscribes to SSE through `agentTurns.ts` and resumes with `after` after a disconnect. A turn continues after switching pages, and reopening fetches `active_turn` from the conversation details. On completion, failure or stop, the assistant message and turn result are committed together, and branches are saved by `parent_id`.

[Shared layer](../agents/README.md) `agents/core` provides agent construction, step mapping, model call limits and context budgets. Backend workers run `agents/runtime/node/cli.ts` as a subprocess through `app.shared.agents_bridge.run_agent_stream`; pi-ai requests only reach the in-process gateway loopback address, using a random gateway token, while upstream endpoint protocols and credentials stay in the backend gateway. The backend image includes Node and `/app/agents`. Note rendering checks and targeted repairs (`note_generation/chaptered/render_check.py`) call `renderCheckCli.ts` in the same directory through `run_render_check` to run KaTeX and Markdown checks, then hand failed blocks to a Node agent with `render_check`/`edit_block` tools, which also calls models through the gateway loopback environment.

Conversation APIs and persistence are in [Chat](../backend/app/chat/README.md).

## Paper Reader

Paper Reader creates a `paper_parse` task after a PDF upload and dispatches it through the execution facade to the worker of the matching runtime. The worker calls the MinerU cloud API through the gateway, parses, and saves the same structured document as a manual upload; when a PDF and MinerU JSON are uploaded together, it validates and saves them directly. `PaperReader` combines the PDF/body, the selection toolbar, Lens and chat; Lens workspaces are stored on the server per user and paper with versioned optimistic concurrency; the translation API stores and reuses translations per user/task, and translation prefers the manually chosen model and endpoint, falling back to the default the server resolves for `translation`. Result export reuses the task files and the translation service. Notes and papers are two independent subsystems: `shared/document_ownership.py` identifies uploaded papers by `paper_reader_metadata.json`, and notes include only Markdown/HTML files at the root of the task folder; the paper library list, file routes and Lens handle only uploaded papers, while the note list, note search, note lists in courses, progress and the knowledge map handle only notes.

Parse artifacts and access boundaries are in [paper_reader](../backend/app/paper_reader/README.md); UI contracts are in [pages](../frontend/pages/README.md).

## Usage and configuration

The gateway writes a `usage_events` row for every call. On a local instance, usage is recorded with an amount of 0. See [billing](../backend/app/billing/README.md).

`EndpointConfigContext` calls the endpoint configuration API. The backend stores endpoint connections, keys and model lists per user, and list responses return redacted information. `ProfilesContext` reads the agent provider catalog and profiles: an agent provider is `pi` or an external harness reported by the host daemon, and a profile is a named provider, endpoint (`pi` only), model, mode, thinking level and system prompt. Purpose defaults store a profile reference and report the reason when it is invalid. All model, STT and MinerU calls that use an endpoint go through the [gateway](../backend/app/gateway/README.md): `get_endpoint_config` authorizes it; the `driver` of a model endpoint selects the `openai_chat` or `openai_responses` protocol; STT uses the `openai_audio` or `mistral_audio` protocol; the MinerU batch endpoint for paper parsing uses the `mineru_batch` protocol; capability checks reject mismatched requests; and every call records a `call_id`. Compatible HTTP endpoints offer the OpenAI Chat Completions, Anthropic Messages and Responses protocols. See the [gateway](../backend/app/gateway/README.md) for request validation, usage recording and the total stream duration cap. See [llm](../backend/app/llm/README.md) for endpoint, agent provider and profile configuration.

## Extensions and verification

Each module directory's `README.md` covers responsibilities, key files, public seams, failure boundaries and test entry points. New operations plug in at the user, storage, task, agent provider, endpoint and usage-statistics boundaries. Tests are wired in through the stages of `scripts/ci.sh`; the [test map](testing.md) lists the commands and isolation boundaries.
