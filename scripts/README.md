# CI and development scripts

English · [简体中文](README.zh-CN.md)

Run every command from the repository root. For the Docker app stack see [deploy](../deploy/README.md), and for browser smoke tests see [e2e](../e2e/README.md).


## Files

### CI and local images

| File | Responsibility |
| --- | --- |
| `ci.sh` | Registers stages as parallel tasks; `--help` lists the stages and image targets supported by the current checkout. When an image build fails, it makes up to 4 attempts in total, waiting 90s longer after each failure (`DOCKER_BUILD_RETRY_DELAY` sets the base interval) |
| `backend-test.sh` | Runs backend pytest in the checkout's own test stack: multiple processes for the full suite or a directory, a single process for one test file; picks the image by dependency file hash, queues by memory, and deletes its own containers, network and volumes when it finishes or is interrupted. `--types` runs the backend type check in the same image without starting the database. `ci.sh` reuses its image, project name and cleanup functions |
| `heavy.sh` | Machine-wide test slots: heavy frontend commands run directly through it, and `vitest run` on 1–3 test files starts immediately; `backend-test.sh` and the backend stages of `ci.sh` take a backend slot, and the `frontend`, `frontend-unit`, `frontend-browser`, `scenarios` and `containers` stages of `ci.sh` each take one frontend slot |
| `install-node-deps.sh` | Installs root project dependencies from the lockfile |
| `actionlint.sh` | Downloads a pinned release, verifies its SHA256 and runs workflow lint |
| `check_docs.py` | Validates Markdown relative links and `#` heading anchors, that `docs/README.md` indexes each module README, that backtick file names in READMEs exist, that every line of `docs/features.md` is at most 200 characters, and that each public document exists as `X.md` and `X.zh-CN.md` with matching headings, code blocks, tables, lists, inline code and links; with `DOCS_LANGUAGE_MISMATCH=warn`, mismatches between the versions are only warnings; runs in the contracts stage |
| `check_migrations.py` | Validates the merged Alembic migrations and numbered SQL files. It uses `MIGRATION_BASE` when set, otherwise the merge base of local `dev` and HEAD. Without `dev` (the public edition) it uses local `main`. It exits with code 2 when it finds no base |
| `check_frontend_docker_context.py` | Parses the Vite config, tsconfig paths/include, `import.meta.glob` and package workspaces, then checks that `deploy/Dockerfile.frontend.dockerignore` allows every frontend build source root and excludes node_modules/coverage; runs in the contracts stage |
| `check-tracked-secrets.sh` | Checks tracked environment files, PEM files, private keys and common credential patterns |
| `smoke-frontend-image.sh` | Checks the static serving contract in the final Nginx image: pages, PDF worker/MIME and so on |

### Operation client generation

| File | Responsibility |
| --- | --- |
| `generate-sdk.sh` | Entry point for `pnpm sdk:generate`. Runs [export_sdk.py](../backend/scripts/export_sdk.py) in the `backend-test` container to export the contract and Python code, then generates TypeScript code with vite-node |
| `sdk/generate-ts.ts`, `sdk/generateTs.ts` | The first reads `sdk/operations.json` and writes [SDK](../sdk/README.md); the second generates TypeScript input/output types, the background task set and tool definitions |
| `sdk/generateTs.test.ts`, `sdk/client.test.ts` | Check generated-artifact drift, reproducibility of generation, type inference, task startup, error mapping and cancellation signals |

### Model data

| File | Responsibility |
| --- | --- |
| `update_model_efforts.py` | `uv run --with 'httpx[http2]' python scripts/update_model_efforts.py` generates `backend/app/llm/model_efforts.json` from the OpenRouter model list (`https://openrouter.ai/api/v1/models`; `--source` can read a local JSON file): each model records the thinking efforts it supports; it skips variants (ids with `:`) and `~` aliases, also registers the undated base name of dated models, and takes the newest `created` when names collide |

### Frontend controls and error display

| File | Responsibility |
| --- | --- |
| `iconButtonAudit.ts` | Parser layer: scans non-test `.tsx` files with a TypeScript AST and checks these rules: clickable controls (`button`, `a`, `Link`/`NavLink` with `to`/`href`, `div`/`span` spreading dnd-kit `attributes`, `role="button"`/`role="separator"` (a separator needs interaction attributes)); icon-only controls must have an accessible name (`aria-label`, `aria-labelledby`, visible text or `title`) and sit directly inside `<Tooltip>` (indirect wrapping is also reported); pointer proxy buttons with `aria-hidden="true"` are outside the accessibility tree and do not count as controls; icon controls carry no native `title`; `aria-label` is never a literal in a file that translates its text; the key of `t('…')` in `aria-label` exists in both the English and Chinese locales; a clickable control's native `title` equals its visible text expression or is wrapped in the truncation function; a `div`/`span` with `onClick` has a role; a `div`/`span` with `onClick` and `role="presentation"` has no direct text children and no `cursor-pointer` |
| `iconButtonAudit.test.ts` | Guard: any gap fails `npm test` and prints the file, line and fix; each rule has its own fixture; it also requires scanning more than 100 files and more than 100 controls, and fails when the scanner stops working |
| `audit-icon-buttons.ts` | CLI: `corepack pnpm exec vite-node scripts/audit-icon-buttons.ts [--json]` prints the number of scanned files, total controls and each gap |
| `dialogTextAudit.ts`, `dialogTextAudit.test.ts` | Scans non-test TSX under `frontend/` and `plugins/` with a TypeScript AST. Vitest checks the body and text attributes of `<dialog>`, elements with the `dialog` or `alertdialog` role, `ModalFrame`, `MapDialog` and `DeleteConfirmDialog`, plus English constants in the first argument of browser `prompt`, `confirm` and `alert`. Direct calls and `window.`/`globalThis.` calls are supported, and local bindings of the same name are skipped. It also checks the literal `t()` keys in the file and the translated props of the receiving components for missing entries in the Chinese dictionary. |
| `generate_language_forms.py` | Runs `python3 scripts/generate_language_forms.py /path/to/Unihan.zip` to generate the traditional-only and simplified-only character lists in `frontend/lib/contentLanguageForms.ts` from Unicode 15.1. |
| `errorDisplayAudit.ts` | Scans `.ts` and `.tsx` files under `frontend/` and `plugins/` with a TypeScript AST, skipping tests, build output and `frontend/offline/`. Within each file it follows exceptions, error fields (including `error_message`, `*_error` and `unavailable_reason`), the `detail` and `error` of `json()` and `JSON.parse()` results, and index expressions on `errors`, `failures` or collections ending in `Errors`/`Failures` (fixed message tables are allowed), tracking them by name and assignment. It checks JSX body text, `title`, `placeholder`, `alt`, the text attributes `aria-label`, `aria-description`, `aria-valuetext`, `aria-roledescription`, `aria-placeholder`, `aria-braillelabel` and `aria-brailleroledescription`, `notify`, `notifyError`, `alert` and `t()`. False positives are added to `EXCEPTIONS` one entry per occurrence, with the repository-relative path `file`, the exact output snippet `snippet` and the reason `reason` |
| `errorDisplayAudit.test.ts` | Vitest requires scanning more than 100 files. Displaying raw error text directly, passing it to `t()`, or keeping a stale exception makes the test fail. Cases cover aliases, local functions, state updates and exception matching |


### Course batch processing

| File | Responsibility |
| --- | --- |
| `lecture_batch.py` | Standard-library CLI (`uv run scripts/lecture_batch.py MANIFEST`): runs each lecture in the manifest against a running local stack (`--api` takes the argument, then the `SKIPLEC_API` environment variable, then defaults to `http://localhost:8088`; with or without a trailing `/api`; optional `--token`) to enrich existing notes or generate new notes. `provider` defaults to empty, which uses the server's default endpoint at dispatch time |

Manifest fields: `output_dir` (supports `~`), and for each entry in `lectures[]`: `id`, `title`, `action` (`enrich`/`generate`/`skip`), `skiplec_task` and `slides_pdf`. Audio is the single `.m4a/.mp3/.wav/.mp4` file under `<output_dir>/<id>/`; lectures with no audio, several audio files, an unknown action, action `skip`, `generate` without a PDF, or `enrich` without `skiplec_task` are reported and skipped.

- `enrich`: `POST /file_parser/recording` (`task_folder=skiplec_task`, `selected_sources=transcript`) → poll → `POST /file_parser/notes/{task_folder}/enrich` (optional `--force`, `--language`) → poll, printing `backup_path` and each chapter's status; a 409 "already enriched" is recorded as skipped.
- `generate`: creates a new `YY-MM-DD-HH-MM-xxxxxx` task folder → `POST /file_parser/slides` and `POST /file_parser/recording` share that folder → poll both tasks → `POST /file_parser/generate-note` (`mode=chaptered`, no outline review, straight to full generation) → poll.
- Options: `--only ID...`, `--dry-run` (prints the plan, sends no requests), `--model` (note generation and enrichment), `--parse-model` (parse model for `/file_parser/slides` and `/file_parser/recording`, defaults to `--model`), `--poll-interval`, `--timeout-min`. The exit code is non-zero when any lecture fails.
- Results are written to `<manifest stem>.results.json` (`id → {action, status: done|skipped|failed, task_folder, task_ids, backup_path?, message}`), merged with an existing file; an entry already `done` is not overwritten by `skipped`; the manifest itself is read-only.
- Tests: `python3 scripts/tests/test_lecture_batch.py` (fake opener, no network).

### Skiplec CLI

`pnpm skiplec <note|paper> ...` or `npm run -s skiplec -- daemon <start|stop|status>` (`node scripts/skiplec.mjs`) lets an agent run the full ParseNote / PaperReader flow against a running local stack (local mode, no login) and write the results to disk, or control the Skiplec daemon on the host machine. `daemon` depends only on Node ≥ 22.18 and npm: the entry point uses Node's built-in type stripping to load `scripts/skiplec/args.ts` and `scripts/skiplec/daemon.ts` directly; `note` and `paper` run through `vite-node scripts/skiplec-cli.ts`, and when `node_modules` is missing it tells you to run `npm ci` at the repository root first. Run it as `pnpm -s skiplec ...`: `-s` turns off pnpm's command echo. Prefer the `SKIPLEC_API_KEY` environment variable (or the variable named by `--api-key-env NAME`) so the key stays out of argv and shell history; the CLI replaces known keys with `***` in all output.

| File | Responsibility |
| --- | --- |
| `skiplec.mjs` | Node entry: `daemon` dynamically loads the daemon module after the version check; the other subcommands run `skiplec-cli.ts` through vite-node in the same process |
| `skiplec-cli.ts` | vite-node entry: handles SIGINT/SIGTERM (the first signal aborts the request and waits for cleanup to finish; the second exits immediately), calls `main`, writes the stdout summary and exits with the exit code |
| `skiplec/args.ts` | argument parsing, defaults, `--help` text |
| `skiplec/client.ts` | provides fetch, cancellation and retries for `@skiplec/client` and the dedicated REST routes; handles multipart upload, task polling, admin checks, and creating and cleaning up the temporary endpoint |
| `skiplec/daemon.ts` | controls the host daemon with `node agent-connector/dist/cli.js <action>`; `start` installs first when `node_modules` is missing or `package-lock.json` is newer, and builds on every run; `stop`/`status` use existing build output directly; forwards signals and returns the child's exit code |
| `skiplec/main.ts` | dispatches `note`/`paper`, sets up key redaction before parsing, admin check, endpoint lifecycle, exit code mapping |
| `skiplec/note.ts` | ParseNote flow and `pdf`/`html`/`md`/`pages` artifacts |
| `skiplec/paper.ts` | PaperReader flow: upload, filtering translation block IDs, per-block requests and export |
| `skiplec/chrome.ts` | renders offline note HTML to PDF with Playwright's Chrome |
| `skiplec/output.ts` | jsdom globals, output directory allocation (adds `-2`, `-3` suffixes when the directory is non-empty) and safe file names |
| `skiplec-cli.test.ts`, `skiplec/client.test.ts` | Vitest (fake fetch, fake spawn, no network), runs with `pnpm test` |

```bash
export SKIPLEC_API_KEY="$MODEL_API_KEY"
pnpm -s skiplec note --audio lec.m4a --subtitle lec.vtt --slides lec.pdf \
  --base-url https://llm.example/v1 --model claude-sonnet-5-5
pnpm -s skiplec paper --pdf paper.pdf --mineru-json paper.json \
  --base-url https://llm.example/v1 --model claude-sonnet-5-5 --format md,pdf
npm run -s skiplec -- daemon status
```

`note` and `paper` call the registered operations through the [TypeScript client](../sdk/README.md). The REST paths in the table below are relative to `/api`.

| Command | Step | Call |
| --- | --- | --- |
| both | verify administrator identity, create and delete this run's endpoint | REST `/auth/me`, `/config/endpoints`, `/config/endpoints/{id}`, `/html_notes/trash/endpoint/{id}` |
| `note` | upload slides, recording and optional subtitle | REST `/file_parser/slides`, `/file_parser/recording` |
| `note` | start whole-note generation | REST `/file_parser/generate-note` |
| `note` | poll the parse and generation tasks | Operation `job.get`, passing each task's `job_id` |
| `note` | read the note body | `GET /html_notes/task/{id}/content`, taking the response's `content` field |
| `note` | read page analysis | `GET /html_notes/task/{id}/file/{dir}/all_pages.json`, where `dir` is `slides_img` or `frames` |
| `note` | read the PDF manifest, download the PDF and local images | REST `/html_notes/task/{id}/pdf-manifest`, `/html_notes/task/{id}/file/{path}` |
| `paper` | upload the PDF and MinerU JSON | REST `/paper_reader/upload` |
| `paper` | read the layout, translation settings and existing translations | REST `/paper_reader/task/{id}/mineru-layout`, `/paper_reader/settings/translation-options`, `/paper_reader/task/{id}/translations` |
| `paper` | translate blocks missing a translation | Operation `paper.translate_blocks`, one block ID per call |
| `paper` | export HTML with embedded images or render PDF | REST `/paper_reader/export/html`, `/paper_reader/export/pdf` |

Common arguments (both subcommands):

| Argument | Description |
| --- | --- |
| `--base-url`, `--model` | required: an OpenAI-compatible endpoint and the model used for the whole flow |
| `SKIPLEC_API_KEY`, `--api-key-env NAME`, `--api-key` | key source: `--api-key` or `--api-key-env` (pick one; giving both is a usage error), otherwise reads `SKIPLEC_API_KEY`; the environment variable is recommended |
| `--output <dir>` | default `~/Downloads`; results go to `<dir>/<safe title>/` (a suffixed directory when it already has files) |
| `--format a,b` | comma-separated list; defaults to all formats of that subcommand |
| `--title` | defaults to the input file name (audio for note, PDF for paper) |
| `--api <url>` | API of the local-mode stack, resolved in order from `--api`, the `SKIPLEC_API` environment variable and the default `http://localhost:8088/api`; `/api` is appended automatically when missing. The CLI targets the local-mode stack and sends no auth header; it prints a warning when the target host is not localhost |
| `--timeout-min`, `--poll-interval` | per backend task time limit (default 120 minutes, minimum 0.01) and polling interval (default 10 seconds, minimum 1 second) |

`note` and `paper` target the administrator account of the local stack. The CLI first reads `GET /api/auth/me` to verify the role, then creates a temporary endpoint `cli-<8 random hex chars>` for this run with `POST /api/config/endpoints` (`driver=openai_chat`, `is_active=false`). Every model call passes that ID and the model. When the run finishes, fails or receives the first SIGINT/SIGTERM, the CLI removes the temporary endpoint; on interruption, `note` first calls `POST /api/file_parser/task/{id}/cancel` for its known note tasks (the backend ignores finished tasks), then the CLI calls `DELETE /api/config/endpoints/{id}` and `DELETE /api/html_notes/trash/endpoint/{id}` in order, removing the endpoint and its key completely. A 404 during cleanup counts as already cleared; other failures print the remaining operations to stderr. If the ID collides with a Trash entry at creation, the original entry is kept.

`daemon`: `npm run -s skiplec -- daemon <start|stop|status> [--port <n>]` controls the Skiplec daemon on the host machine (implementation and behavior in `agent-connector/README.md`). `--port` is an integer from 1 to 65535; when omitted, the daemon's default port is used. The CLI starts a child process with `node agent-connector/dist/cli.js <action> [--port <n>]`, inherits stdio and the full environment, waits for it to exit and returns the child's exit code as the CLI exit code (`status` exits with code 1 when the daemon is not running); SIGINT/SIGTERM received is forwarded to the child. `start` first runs `npm --prefix agent-connector install --no-audit --no-fund` when `node_modules` is missing or `package-lock.json` is newer than the `.package-lock.json` written at install time, then runs `npm --prefix agent-connector run build` every time; `stop` and `status` use existing build output directly and install and build only when it is missing. Build output goes to stderr; an install or build failure exits with code 1 and an error message without starting the daemon. When an older daemon is still running after an upgrade, `start`/`status` read the handshake response, report that the running daemon is an old version, and give the commands to run `npm run -s skiplec -- daemon stop` and then `start`; the new `stop` can stop older daemons. `daemon` needs no `--base-url`, `--model` or API key, does not contact the Skiplec API and does no admin check.

`note`: `--audio` is required; `--subtitle` (`.vtt`/`.srt`; skips speech transcription when given), `--slides` (PDF) and `--parse-model` (model for `/file_parser/slides` and `/file_parser/recording`, defaults to `--model`) are optional. Flow: create a new `YY-MM-DD-HH-MM-xxxxxx` task folder → `POST /file_parser/slides` (when slides are given) and `POST /file_parser/recording` (`selected_sources=transcript`, with `subtitle_file` when a subtitle is given, otherwise the backend uses the transcription service selected in settings) share that folder → poll → `POST /file_parser/generate-note` (`mode=chaptered`, no outline review, generating the whole note directly) → poll.

| `--format` | Artifact and source |
| --- | --- |
| `pdf` | `note.pdf`: the note body rendered with the offline reader template and printed through Playwright's Chrome (headless; falls back to Playwright's browser when Chrome is missing), keeping only the note column |
| `html` | `note.html`: the same single-file offline reader used for UI downloads (`buildOfflineNoteTemplate` in `vite.offline.ts`), embedding the note Markdown, all images and the PDFs in `pdf-manifest` |
| `md` | writes the `content` from the note body endpoint to `note.md` and saves local images referenced by the note at relative paths |
| `pages` | writes `all_pages.json` under `slides_img` and `frames` to `pages/slides_img_all_pages.json` and `pages/frames_all_pages.json` respectively. When the file route returns `{}`, logs `no <dir>/all_pages.json produced` and skips that file |

Export needs the complete files. The CLI reads them through the note body and file routes, so it can also export written files while an artifact awaits registration. `artifact.get` is for inline viewing of registered artifacts and includes content only when the size is known and at most 5 MiB.

External Markdown images in the note (`http(s)`, 15-second timeout, 20 MB per image, no credentials or Referer) are embedded into `html`/`pdf`; images with an unsupported protocol, a timeout, an oversized file or a failed request keep their original link and print a warning to stderr.

`paper`: `--pdf` and `--mineru-json` are required. The caller supplies the MinerU parse JSON, as with web upload (PDF and JSON are paired and uploaded under the PDF's base name). `--target-language` defaults to `zh-CN`; `--language-mode` takes `translation` (default), `both` or `source` (`source` makes no translation calls). Flow: `POST /paper_reader/upload` → `GET /paper_reader/task/{id}/mineru-layout` → skip non-translatable blocks according to the backend's `isTranslatableText` and `translationSkipKind` flags (hard skips are always skipped; soft skips are bypassed only when `translate_mineru_non_translatable_text` is on), and extract translation units from tables by cell and the configured thresholds. After deduplicating block IDs it skips blocks that already have translations, then calls `paper.translate_blocks` sequentially per block (`block_ids: [id]`, up to 4 attempts per block). On an `OperationError` with `details.paid === true`, it stops the run immediately and explains that this model call may have been billed and was therefore not retried automatically; rerunning the same command resumes with the missing blocks. Other failures still retry automatically. For blocks listed in the response's `failures`, the CLI logs `block <id> was not translated: <reason>` and continues with the next block. At the end it reports the number of failed blocks, generates Markdown/HTML with `frontend/lib/paperReaderExport.ts`, and keeps the original text for failed blocks.

| `--format` | Artifact and source |
| --- | --- |
| `md` | `paper.md`: `buildPaperReaderExportMarkdown` |
| `html` | `paper.html`: the `buildPaperReaderExportHtml` result with embedded images via `POST /paper_reader/export/html` |
| `pdf` | `paper.pdf`: the same HTML rendered server-side via `POST /paper_reader/export/pdf` |

Output: results go to `<output>/<safe title>/`; when that directory already has files, they go to `<safe title>-2`, `-3`, and so on; stderr holds progress lines, stdout holds a JSON summary `{command, task_id, output_dir, files}`, and `output_dir` is the final directory. Usage errors exit with code 2; backend or flow failures exit with code 1 and print the backend error to stderr; SIGINT/SIGTERM exits with code 130. Errors during argument parsing echo only the flag name; known keys of 6 or more characters are replaced with `***` in all output; image URLs in logs keep only the origin and path.

Tests: `pnpm exec vitest run scripts/skiplec-cli.test.ts scripts/skiplec/client.test.ts`.

`viteProxy.test.ts` in `frontend-unit` verifies with Vite and a local HTTP server that `/api` and `/my-app-storage` requests keep the browser's `Host`, `Origin`, path and query parameters.

### tests/


The contracts stage runs these tests in parallel:

- `test_ci.sh` checks public stage dispatch, failure aggregation, frontend unit tests and browser smoke, backend images and test stack, support image digests and agent-connector dependency installation.
- `test_ci_images.sh`: several checkouts build, smoke-test and clean up their own images in parallel. On failure, on INT or TERM, or when cleanup itself receives a signal, it leaves no containers or images from this run behind; interrupting `ci-local.sh` also waits for child processes to clean up.
- `test_check_migrations.py`: fails when a merged Alembic migration or numbered SQL file is modified or deleted.
- `test_secret_scan.sh`: detects credentials in tracked files.
- `test_page_origins.sh` checks `Host` and `Origin` for pages, the API and object storage, plus the 403 message, the allowlist and signed request forwarding in an isolated Nginx container.
- `test_compose_data_isolation.sh`: project and volume isolation between local and the test stack, read-only test source and temporary storage, and the object storage image, credentials, ports and security settings. local and local-dev bind to `127.0.0.1` by default, and the IPv6 overlay also binds `[::1]`. It checks the default and propagation of `SKIPLEC_ALLOWED_ORIGINS`, same-origin presigned paths, and that web still proxies development ports 8010 and 9000 after a port change. The `command` of the local backend and worker starts with `uvicorn` / `celery` respectively. Upgrade endpoint variables and legacy transcription variables go only to the one-off `migrate`. `migrate` reads the Compose directory's `.env` through the optional `env_file`; when a temporary copy carries the legacy transcription variables and a non-local `APP_MODE`, `APP_MODE` stays `local`, and without `.env` the configuration remains valid. In the local stack, `migrate` serves `/app/backend/data` from a data volume and mounts the checkout's `backend/data` read-only as `/host/checkout-data`; `migrate`, backend and worker use `pull_policy: never` and share the locally built image; `backup` mounts the checkout's `backend/data` read-only as `/data/checkout`, and `restore` mounts it writable. `restore-check` mounts the three data volumes read-only, and the database and object storage start after it passes.
- `test_backup.sh`: the `deploy/backup.sh` data volume backup and restore round trip, archive permissions and exclusion of `.restore`. Before the first upgrade, with no import marker and with a checkout directory present, the archive contains `checkout` (excluding `checkout/.gitkeep`) and leaves the data volumes unchanged; restore merges it into `app`, keeps content and permissions and writes the import marker; later starts do not add files outside the archive. With a marker, or without a checkout directory, the archive has no `checkout`. After SIGTERM or SIGKILL during restore, both backup and the startup check refuse, and a retry with the original archive succeeds; when the retry fails again before replacing, the volume stays marked incomplete; when extraction fails, the data stays as it was; backup and restore are mutually exclusive. `--with-checkout` restores the checkout directory and saves the current content; after an older version rewrites it, the next upgrade gets the latest files. It refuses operations and leaves data untouched while the database is running and when an archive is corrupt or missing.
- `test_import_checkout_data.sh`: `backend/scripts/import_checkout_data.sh` imports the checkout directory's files on the first run, keeping permissions and timestamps and skipping `.gitkeep`. Files with the same name use the checkout directory's version, files unique to the volume stay, a 250-byte filename can be imported, and after the marker nothing more is imported. When the target is not writable or a source file is unreadable, it writes no marker and a retry succeeds after the fix; partial files are cleaned up on the next run; when source and target are the same directory, it exits immediately without writing a marker.
- `test_heavy.sh`: memory admission for test slots, the two frontend slots and the 6 GB floor, coexistence with commands that call `flock` directly, concurrent starts, detection and exit codes for small vitest runs, priority for the longest-waiting command, and splitting one command into parts according to free memory.
- `test_backend_test.sh`: when backend tests are interrupted, it stops the Docker client and deletes only its own test stack and test stacks whose owner has exited; other Compose projects, including those with `-pid` names, stay unchanged.
- `test_create_bucket.sh`: the bucket creation script exits non-zero when bucket creation fails, credentials are missing or the bucket is anonymously readable.
- `test_local_start_entrypoints.sh`: checks the local startup examples in the docs with isolated git and Docker commands.
- `test_upgrade_commands.sh`: runs the upgrade and restore commands from both root READMEs and `deploy/README.md` with isolated git and Docker commands; when backup or restore fails, the command stops and the app stays stopped.
- `contract_agent_connector`: when `agent-connector/node_modules` is missing, `.package-lock.json` is missing or `package-lock.json` has updates, it runs `npm ci`, then runs `npm --prefix agent-connector test` (protocol, provider adapter, daemon and sandbox tests).

Product tests live in `frontend/`, `backend/tests/` and `e2e/`.

## Integration

### Choosing CI for your change

```bash
./scripts/ci.sh contracts
./scripts/ci.sh frontend
./scripts/ci.sh frontend-unit
./scripts/ci.sh frontend-browser
./scripts/ci.sh backend
./scripts/ci.sh build
./scripts/ci.sh containers
./scripts/ci.sh all
WORKBENCH_SCENARIOS="layout paper-layout" WORKBENCH_REPEAT=2 ./scripts/ci.sh scenarios
```

To rerun `frontend-unit` and `frontend-browser` separately on your machine, use `./scripts/ci-local.sh frontend-unit` and `./scripts/ci-local.sh frontend-browser`.

| Stage | Coverage |
| --- | --- |
| contracts | Shell/Python orchestration, page origin checks, data isolation and backup, workflow lint, docs, migration history, frontend build context, agent-connector daemon tests |
| frontend | ESLint (loads the `plugin-boundary` rule from `scripts/eslint-rules` to check frontend plugin boundaries; current exceptions are in `scripts/eslint-rules/plugin-boundary.json`), TypeScript and Vitest coverage run in parallel. Then it runs, in order, the chat model, PDF, offline export, [workbench](../e2e/README.md#workbench-smoke-tests) (split into 1–3 parallel groups by free memory, without `--built`) and toolbar account isolation browser tests |
| frontend-unit | Acquires a frontend slot, runs ESLint and TypeScript in parallel, then runs Vitest directly with coverage and two reporters (`default` and `scripts/vitestProgress.ts`), writing output to a log in real time. When lint or typecheck fails, it still runs Vitest and aggregates failures. `VITEST_MAX_THREADS` defaults to the core count and `VITEST_MIN_THREADS` to 1; environment variables that are already set take precedence |
| frontend-browser | Acquires a frontend slot and runs the 5 browser smokes in the order shared with `frontend`; the workbench smoke passes `--built` to use the Vite build output. Failed scenarios run once more to record a trace and video |
| backend | Isolated Compose pytest, Ruff, mypy baseline, `lint-imports` (checks plugin boundaries against `backend/.importlinter`; the remaining reverse dependencies are listed one by one in the manifest), `pip check`, Celery Redis transport smoke |
| build | `npm run build` builds the Vite React app; see `package.json` for the Node heap limit |
| containers | Checks support (Compose configuration and credential scan), backend and frontend in parallel. The frontend check covers Nginx and PDF.js; see [container image isolation](#container-image-isolation) |
| all | Runs contracts, frontend, backend, build, containers and registered extension stages in parallel, waits for all to finish and aggregates failures |
| scenarios | Runs the repeated workbench scenario test alone, requesting a frontend slot for the memory usage of one workbench group |

`Ctrl+C` cleans up child processes.


### Container image isolation

`ci.sh` builds images under its own repository name `skiplec-ci-run-<pid>-<random>` on each run, and smokes use only those images. Running `ci.sh` directly and `ci-local.sh` both go through this path, so multiple checkouts can be checked at the same time. After success, failure or receipt of INT, TERM or HUP, the script deletes this run's containers and image tags and keeps the build cache. When the process is killed with SIGKILL, the images remain; list them with `docker image ls 'skiplec-ci-run-*'`.

The `frontend`, `frontend-unit`, `frontend-browser` and `containers` stages each first acquire one frontend slot through `acquire_slot` in `heavy.sh` to limit how many run at once. The first three stages request `FRONTEND_PEAK_MB` from `heavy.sh` (the workbench groups register their merged peak there through `slot_parts`), and the `containers` stage requests `CONTAINERS_PEAK_MB` from `ci.sh`. A single `container-*` target runs directly.

### Backend isolation and local recovery

The local backend uses the [standalone test stack](../deploy/docker-compose.test.yml), with project name `skiplec-test-<checkout>-pid<pid>`, so several checkouts can run at the same time. The test stack network carries the `skiplec.backend-test` label. When the backend-test image is missing, the run builds it first, then takes a backend slot, cleans up old projects with that label whose process has exited, and starts the test dependencies (the object storage is a SeaweedFS image pinned by digest, and `createbuckets-test` creates a private bucket through `deploy/create-bucket.sh`). Multiprocess pytest, Ruff, mypy, the `lint-imports` boundary check, `pip check` and the worker Redis transport smoke run in parallel. `lint-imports` uses `backend/.importlinter`: `app.kernel` does not directly import `app.vibe_study` or `app.cheatsheet`, `app` does not import the `plugins` package, and the two first-party plugin packages are imported only by themselves; the remaining reverse dependencies are listed one by one in `ignored_imports`, and an exception in the list that no longer matches fails the check. Source is read-only; database, object storage, Redis, app, log and tool cache are temporary; coverage is saved in the test container at `/tmp/htmlcov` and `/tmp/coverage.xml`.

After exit, failure or interruption, the test project is cleaned up. On your machine, `ci.sh` restores `skiplec-local` with `docker-compose.local.yml` and `docker-compose.local-dev.yml` by default; the entry point `scripts/ci-local.sh` used by any worktree leaves that stack unchanged, and set `SKIPLEC_RESTORE_LOCAL_AFTER_TESTS=true` when you need it restored. To run only isolated tests with `ci.sh`:

```bash
SKIPLEC_RESTORE_LOCAL_AFTER_TESTS=false ./scripts/ci.sh backend
```


Your machine and the public GitHub workflow use Compose build, tagged `skiplec-ci:backend-test-<dependency hash>`. For everyday pytest-only runs, use `scripts/backend-test.sh`; see the [testing map](../docs/testing.md#running-tests-beside-other-work). `backend/tests/shared/test_s3_local_integration.py` verifies the object storage contract against the test bucket: anonymous and wrong-key rejection, overwrite writes, range reads, pagination, batch delete, copy, and presigned upload and download.

### Image and browser evidence

```bash
./scripts/ci.sh container-support
./scripts/ci.sh container-backend
./scripts/ci.sh container-frontend
```

For browser smoke commands and arguments, see [e2e](../e2e/README.md).


## Verification

```bash
./scripts/ci.sh contracts
```
