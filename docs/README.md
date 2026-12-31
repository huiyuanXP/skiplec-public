# Skiplec documentation map

English · [简体中文](README.zh-CN.md)

Each fact has one authoritative home. Pick an entry point by task; module details live in each directory's `README.md`.

## System knowledge

| What you want to do | Entry point |
| --- | --- |
| Learn about the product and start the local app | [README](../README.md) |
| Read the code for the first time and find where to change it | [Code tour](code-tour.md) |
| See what comes next and where help is welcome | [Roadmap](../ROADMAP.md) |
| Check third-party licenses and image and test material sources before release | [License checklist](license-checklist.md) |
| Understand boundaries, data flow and runtime components | [System architecture](project-understanding.md) |
| Configure local identity, models and storage | [Local mode](local-mode.md) |
| Understand business terminology | [Domain vocabulary](../CONTEXT.md) |
| Change UI visuals and layout | [Design conventions](../Design.md) |

## Modules

Each `README.md` covers file responsibilities, public seams, failure boundaries and verification commands.

| Area | Module |
| --- | --- |
| Backend entry (app assembly, Alembic, scripts, tests) | [backend](../backend/README.md) |
| Platform kernel (operation registry, write proposals, ArtifactStore artifact index, [validation and submit](../backend/app/kernel/README.md#validation-and-submission), OpRecord checkpoints and restore, uniform retention policy and quotas, Trash kind registry) | [kernel](../backend/app/kernel/README.md) |
| Skiplec MCP server (Claude Code and Codex integration, tools, artifact resources and retry deduplication) | [mcp_server](../backend/app/mcp_server/README.md) |
| Accounts/identity and MCP access tokens | [auth](../backend/app/auth/README.md) |
| Usage accounting | [billing](../backend/app/billing/README.md) |
| Agent turn execution, leases, stop and SSE resume | [agent_sessions](../backend/app/agent_sessions/README.md) |
| Chat/conversation/Pi agent | [chat](../backend/app/chat/README.md) |
| Config/database/Celery | [core](../backend/app/core/README.md) |
| Upload/parsing/tasks | [document_parsing](../backend/app/document_parsing/README.md) |
| Model gateway (authorization, protocols, call_id, compatible endpoints) | [gateway](../backend/app/gateway/README.md) |
| Knowledge points/mastery | [learning](../backend/app/learning/README.md) |
| Personalized cheat sheets | [cheatsheet](../backend/app/cheatsheet/README.md) |
| Knowledge map | [knowledge_map](../backend/app/knowledge_map/README.md) |
| Vibe Study explanations and study tree storage | [vibe_study](../backend/app/vibe_study/README.md) |
| Endpoints, agent providers and profiles | [llm](../backend/app/llm/README.md) |
| Media processing | [media_processing](../backend/app/media_processing/README.md) |
| Note generation | [note_generation](../backend/app/note_generation/README.md) |
| Note citation acceptance fixtures (courseware and Chinese/English notes) | [fixtures/acceptance](../backend/tests/note_generation/fixtures/acceptance/README.md) |
| Chaptered note generation | [note_generation/chaptered](../backend/app/note_generation/chaptered/README.md) |
| Stepwise regeneration | [note_generation/stepwise](../backend/app/note_generation/stepwise/README.md) |
| Enrichment | [note_generation/enrichment](../backend/app/note_generation/enrichment/README.md) |
| Note storage/sharing/search | [notes](../backend/app/notes/README.md) |
| Paper reading backend | [paper_reader](../backend/app/paper_reader/README.md) |
| Data API persistence | [persistence](../backend/app/persistence/README.md) |
| Paths/files/logging | [shared](../backend/app/shared/README.md) |
| Transcription | [transcription](../backend/app/transcription/README.md) |
| Frontend entry (routing, providers, hooks, lib, contexts, offline) | [frontend](../frontend/README.md) |
| Pages/routes (Login, PaperReader, etc.) | [pages](../frontend/pages/README.md) |
| Notes workbench | [HtmlNotes](../frontend/pages/HtmlNotes/README.md) |
| Components (Chat UI, Tiptap editor) | [components](../frontend/components/README.md) |
| Frontend API/client/cache | [services](../frontend/services/README.md) |
| pi agent shared layer (core, browser and Node runtimes, tool registry) | [agents](../agents/README.md) |
| Vibe Study's browser pi runtime and document tools | [agents/chat](../frontend/agents/chat/README.md) |
| Vibe Study's browser-side model execution | [agents/vibeStudy](../frontend/agents/vibeStudy/README.md) |
| Host agent daemon and external agent provider connectors | [agent-connector](../agent-connector/README.md) |
| Plugins (npm packages with a `skiplec` field, frontend Cordis plugins, server-side MCP servers; Vibe Study and the cheat sheet already have frontend entries) | [plugins](../plugins/README.md) |
| Plugin SDK (operation contract, generation and invocation of the TypeScript and Python clients, slot types and React rendering) | [sdk](../sdk/README.md) |
| Docker/Compose/Nginx | [deploy](../deploy/README.md) |
| CI, tests and command-line tools | [scripts](../scripts/README.md) |
| Browser e2e | [e2e](../e2e/README.md) |

See the [test map](testing.md) for test selection and isolation boundaries. `python3 scripts/check_docs.py` checks every relative link and heading anchor, the module index on this page, the source file names in module READMEs, that the English and Chinese versions match, and that each line of `docs/features.md` is at most 200 characters. It runs in `scripts/ci.sh contracts`.

## Document ownership

Every public document has two versions: `X.md` is English and `X.zh-CN.md` is Chinese. They change together, and the [glossary](../CONTEXT.md) sets the terms. The root README covers getting started, CONTEXT explains business vocabulary, code-tour shows where things live, what one generation passes through and where to start a change, project-understanding explains how the system works, module `README.md` files describe file responsibilities and integration, and ROADMAP lists the public direction. Each fact is maintained in one place: when both documents need it, code-tour writes one sentence and links to the document that owns the detail. Commit messages record how things changed, and filed issues are in GitHub Issues.
