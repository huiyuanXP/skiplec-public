# Code tour

English · [简体中文](code-tour.zh-CN.md)

This tour shows where each part of Skiplec lives and how one request moves through the code. Every document has an English and a Chinese version; code, identifiers and comments are in English. To run the app, start with [CONTRIBUTING.md](../CONTRIBUTING.md).

## The pieces

The local stack in `deploy/docker-compose.local.yml` has these parts:

```text
Browser (React app built from frontend/)
   |
   v
Nginx (web)                     serves the built app, forwards /api and object requests
   |
   v
FastAPI backend (backend/)      HTTP API, SSE note streaming, model gateway
   |
   +--> Celery workers (worker-default, worker-video)   upload parsing and queued jobs
   +--> PostgreSQL (db)          application data and task records
   +--> Redis (redis)            Celery broker and task state
   +--> SeaweedFS (object-storage)   uploaded files, page images, notes
   |
   +--> model gateway (backend/app/gateway/) --> model APIs configured in Settings -> Models
            |
            +--> optional Skiplec daemon on the host (agent-connector/, port 17890) --> local agent CLIs
```

Both the API and the Celery workers send every model, speech and document-parse call through the gateway, which resolves the selected Endpoint or agent source. The daemon is optional; it lets the backend run local agents such as Claude Code and Codex.

## Where things live

| Directory | What is there | Module README |
| --- | --- | --- |
| `frontend/` | React app. `platform/` is the Cordis plugin host (routes, slots, catalogs, optional plugin loader); `pages/` has screens and routes; `components/` has shared UI; `services/` has the API client and cache. | [frontend](../frontend/README.md), [pages](../frontend/pages/README.md), [components](../frontend/components/README.md), [services](../frontend/services/README.md) |
| `backend/app/` | FastAPI application; each package below has its own README. | [backend](../backend/README.md) |
| `backend/app/document_parsing/` | Upload routes, task state, slide and recording parsing, SSE note streaming. | [document_parsing](../backend/app/document_parsing/README.md) |
| `backend/app/note_generation/` | Outline, chapter and single-writer note prompts and pipeline; `chaptered/` writes chaptered notes. | [note_generation](../backend/app/note_generation/README.md), [chaptered](../backend/app/note_generation/chaptered/README.md) |
| `backend/app/notes/` | Note storage, versions, checkpoints, search, shares and trash. | [notes](../backend/app/notes/README.md) |
| `backend/app/paper_reader/` | Paper upload, MinerU parsing, block translation and export. | [paper_reader](../backend/app/paper_reader/README.md) |
| `backend/app/chat/`, `backend/app/agent_sessions/` | Chat API and resources; agent turns, leases, stop and resume. | [chat](../backend/app/chat/README.md), [agent_sessions](../backend/app/agent_sessions/README.md) |
| `backend/app/gateway/` | The single outbound path for model, speech and document-parse calls: authorization, protocol adapters, usage records. | [gateway](../backend/app/gateway/README.md) |
| `backend/app/llm/` | Endpoint configuration, agent providers, profiles, model catalog and the service facade callers use. | [llm](../backend/app/llm/README.md) |
| `backend/app/kernel/` | Shared core: Operation registry, artifacts, checkpoints, validation and recipe runner. | [kernel](../backend/app/kernel/README.md) |
| `backend/app/persistence/` | Domain storage, SQL migrations and database transaction interfaces. | [persistence](../backend/app/persistence/README.md) |
| `backend/alembic/` | Database migrations. | [backend](../backend/README.md) |
| `agents/` | Shared `pi` agent runtime: core, Node session CLI, tools, and the Vibe Study prompts and parser. | [agents](../agents/README.md) |
| `agent-connector/` | Host daemon that runs local agent CLIs (Claude Code, Codex, ACP agents) for the backend. | [agent-connector](../agent-connector/README.md) |
| `plugins/` | Optional plugin packages: the frontend plugin host loads browser entries, and the backend plugin host loads server modules. | [plugins](../plugins/README.md) |
| `sdk/` | Generated TypeScript and Python Operation clients, and UI slot types. | [sdk](../sdk/README.md) |
| `e2e/` | Playwright browser smoke tests. | [e2e](../e2e/README.md) |
| `deploy/` | Dockerfiles, Compose files and the Nginx config. | [deploy](../deploy/README.md) |
| `scripts/` | CI stages, test runners, the CLI and helper scripts. | [scripts](../scripts/README.md) |

## From an uploaded slide deck to a note

1. **Upload.** `frontend/components/NewNoteDialog.tsx` collects the PDF; `frontend/pages/HtmlNotes/noteCreationFlows.ts` uploads it through `frontend/services/api/documentParsingApi.ts` to `POST /api/file_parser/slides` in `backend/app/document_parsing/upload_routes.py`.
2. **Queue parsing.** `upload_routes.py` creates a task, stores the file, and calls `dispatch_slides_task` in `backend/app/document_parsing/execution.py`, which sends the Celery job `process_slides` defined in `backend/app/document_parsing/celery_tasks.py`.
3. **Render pages and describe them.** `process_slides_task` in `backend/app/document_parsing/slides_processor.py` calls `run_slides` in `slides_recipe.py`. The kernel runner executes `slides.parse` in four steps. `render_slide_pages` creates `slides_img/page_NNN.png` files and `dedup_slides` selects distinct pages. In `image_descriptions.py`, `_describe` reuses matching checkpoints and schedules the remaining pages through the gateway. `_publish` writes `all_pages.json` and registers `slides.page_analysis`.
4. **Watch progress.** The browser polls task status in `frontend/pages/HtmlNotes/noteGenerationTaskPoller.ts`. When parsing completes, `noteCreationFlows.ts` starts the note stream through `frontend/pages/HtmlNotes/noteGenerationStreaming.ts`.
5. **Outline.** `POST /api/file_parser/generate-note-stream` in `backend/app/document_parsing/note_routes.py` streams events from `generate_chaptered_note_stream_sse` in `backend/app/document_parsing/streaming.py`, which runs the `note.generate` recipe in `backend/app/note_generation/chaptered/recipe.py`. The outline step uses `backend/app/note_generation/chaptered/outline.py` with `backend/app/note_generation/poml_prompts/outline.poml` (or `backend/app/note_generation/poml_prompts/outline_agent.poml` for an external agent source) through the gateway. With outline review on, the stream ends with `outline_review`; the user edits in `frontend/pages/HtmlNotes/OutlineEditor.tsx`, and `submit_outline_review` in `note_routes.py` saves the edited outline.
6. **Write chapters.** `generate_chaptered_note` in `backend/app/note_generation/chaptered/pipeline.py` runs parallel chapter writers from `backend/app/note_generation/chaptered/writer.py` with `backend/app/note_generation/poml_prompts/generate_chapter.poml`; each model call goes through the gateway.
7. **Merge, check and save.** `backend/app/note_generation/chaptered/merge.py` joins the chapters; `backend/app/note_generation/chaptered/render_check.py` checks KaTeX and Markdown through `agents/runtime/node/markdownRender.ts` and checks citations, asking the model to repair failing blocks. `pipeline.py` then saves `note.md` through `note_store.save_note_in_folder` in `backend/app/notes/note_store.py`, which writes a version and attaches the acceptance report from `backend/app/note_generation/note_validator.py` (`note.final`).
8. **Open the note.** `noteGenerationStreaming.ts` receives the SSE `done` event and opens the note through `openFinishedNote` in `frontend/pages/HtmlNotes/generationRegistry.ts`.

## Three common changes

### Change the interface

Start in `frontend/pages/` for a screen and `frontend/components/` for a shared component. Colors, spacing and radii come from `frontend/styles/tokens.css`; layout and interaction rules are in [Design.md](../Design.md). Interface text lives in `frontend/public/locales/en/translation.json` and `frontend/public/locales/zh/translation.json`, so change both. Also update the tests next to the component (`*.test.tsx`).

Run `./scripts/ci.sh frontend`; for a quick loop, `scripts/heavy.sh npx vitest run frontend/<path>.test.tsx`, and `pnpm run test:workbench-smoke` for browser flows. Pick the exact command from [testing.md](testing.md).

### Change how notes are written

Start in `backend/app/note_generation/poml_prompts/`: `outline.poml` holds the outline prompt for the built-in `pi` agent (`outline_agent.poml` for external agents), `generate_chapter.poml` writes one chapter in chaptered mode, and `generate_note.poml` writes the whole note in single-writer mode. `generate_html_note.poml` and `enrich_*.poml` cover HTML notes and post-lesson enrichment.

Also expect to touch `backend/app/note_generation/chaptered/` (`recipe.py` defines the `outline`, `chapters`, `merge` and `repair` steps; `pipeline.py` is the entry point; `writer.py`, `merge.py` and `outline.py` hold their logic), citation and render repair in `backend/app/note_generation/chaptered/render_check.py`, the final acceptance checks in `backend/app/note_generation/note_validator.py`, and the single-writer path in `backend/app/note_generation/poml_note_generator.py`. Try prompt changes with a cheap model and a small slide deck of your own.

Run the targeted tests under `backend/tests/note_generation/` with `scripts/backend-test.sh -q tests/note_generation/<file>.py`, then `./scripts/ci.sh backend`; [testing.md](testing.md) maps the full ladder.

### Add a model source

An OpenAI-compatible service works with configuration alone. In Settings → Models, create a new Endpoint, choose OpenAI-compatible or Responses API, enter its base URL and API key, and add the model IDs. The gateway then routes calls to it whenever you pick those models.

When one service needs extra request options, change `backend/app/gateway/vendors.py` (`vendor_features`). A new wire protocol starts in `backend/app/gateway/protocols.py` and the protocol branches in `backend/app/gateway/core.py`. To connect a new local command-line agent, start in `agent-connector/src/providers/` (`claude.ts`, `codex.ts`, `acp.ts` and the descriptor catalog).

Run `backend/tests/gateway/` with `scripts/backend-test.sh -q tests/gateway/<file>.py` and `./scripts/ci.sh backend`; for `agent-connector/`, run `npm --prefix agent-connector ci && npm --prefix agent-connector test` and `./scripts/ci.sh contracts`.

## Plugins today

`plugins/vibe-study/client.tsx` and `plugins/cheatsheet/client.tsx` are client entries loaded by the host in `frontend/platform/boot.tsx`. The Vibe Study feature code lives in `frontend/components/VibeStudy/`, the cheat-sheet UI in `frontend/pages/Courses/`, and their backends in `backend/app/vibe_study/` and `backend/app/cheatsheet/`. `plugins/example/` is a reference plugin with its own backend, off by default; `backend/app/plugin_host/` loads that backend, and the [plugin guide](../plugins/README.md) explains how to write one. The next step is to split cheat sheets and Vibe Study into standalone plugins and support third-party plugin installation; see [ROADMAP.md](../ROADMAP.md) for the direction.
