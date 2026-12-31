# Skiplec testing map

English · [简体中文](testing.zh-CN.md)

Run commands from the repository root in Bash. Install Python 3, Node.js 24, npm, pnpm and Docker with Compose and Buildx. For frontend checks, run `npm ci` followed by `npx playwright install --only-shell chromium`. On Linux the browser checks also need Chinese, Japanese and Korean system fonts, for example the `fonts-noto-cjk` and `fonts-dejavu-core` packages. Set `SKIPLEC_RESTORE_LOCAL_AFTER_TESTS=false` to leave the local app untouched after backend CI.

## CI ladder

| Change | Targeted test | Required local gate |
| --- | --- | --- |
| React page, component, hook, context, service | `scripts/heavy.sh npx vitest run frontend/contexts/AuthContext.local.test.tsx` | `./scripts/ci.sh frontend` |
| Browser contract (`e2e/`) | `pnpm run test:chat-model-smoke`, `pnpm run test:pdf-smoke`, `pnpm run test:offline-note-smoke`, [`pnpm run test:workbench-smoke`](../e2e/README.md#workbench-smoke-tests), `pnpm run test:toolbar-account-smoke` | `./scripts/ci.sh frontend` |
| FastAPI route, backend service, persistence rule | `scripts/backend-test.sh -q tests/test_runtime_config.py` | `./scripts/ci.sh backend` |
| Operation declarations, SDK generators or clients | `scripts/backend-test.sh -q tests/sdk` and `scripts/heavy.sh npx vitest run scripts/sdk` | `./scripts/ci.sh backend` and `./scripts/ci.sh frontend` |
| Backend or frontend image | `./scripts/ci.sh container-backend` or `./scripts/ci.sh container-frontend` | `./scripts/ci.sh containers` |
| Vite build configuration | `npm run build` | `./scripts/ci.sh build` |
| CI workflow, packaging, security contract | Run the exact file under `scripts/tests/` | `./scripts/ci.sh contracts` |
| Daemon (`agent-connector/` protocol, Providers, sandbox) | `npm --prefix agent-connector ci && npm --prefix agent-connector test` | `./scripts/ci.sh contracts` |
| Public documents in English and Chinese (`X.md`, `X.zh-CN.md`), module READMEs, `docs/` | `python3 scripts/check_docs.py` | `./scripts/ci.sh contracts` |
| Alembic revision or numbered SQL file | `python3 scripts/check_migrations.py` plus related migration tests | `./scripts/ci.sh contracts` and `./scripts/ci.sh backend` |
| Cross-boundary feature | Run every affected targeted test | Run affected stages; use `all` when risk spans the full pipeline |

The full local release gate (not required for every isolated edit) is:

```bash
./scripts/ci.sh all
```

`all` runs `contracts`, `frontend`, `backend`, `build` and `containers` in parallel. Use `./scripts/ci.sh --help` for the available stages. The self-hosted frontend image uses the `app` target.



To check for **SDK drift**, the `backend` stage runs [test_generated.py](../backend/tests/sdk/test_generated.py) to regenerate `sdk/operations.json` and `operations_gen.py` from the registry. The `frontend` stage runs [generateTs.test.ts](../scripts/sdk/generateTs.test.ts) to regenerate `operations.gen.ts` and `definitions.gen.ts` from the committed contract. Both compare the results byte for byte. If they differ, run `pnpm sdk:generate`, review the [generated files](../sdk/README.md#regeneration), rerun both SDK tests and commit the changes with the declarations.

The `backend` stage also runs `lint-imports` with [backend/.importlinter](../backend/.importlinter): `app.kernel` may not directly import `app.vibe_study` or `app.cheatsheet`, `app` may not import the `plugins` package, and both first-party plugin packages are protected, with the remaining reverse dependencies listed one by one and an exception that no longer matches any import failing the contract.

## Hosted frontend jobs

GitHub CI runs the frontend as two independent jobs, `frontend / unit` and `frontend / browser`, so each fits its time limit and can be rerun alone. Both use Node 24; only the browser job installs Playwright Chromium.

- `frontend-unit` (`./scripts/ci.sh frontend-unit`): takes a frontend slot, runs ESLint and TypeScript in parallel, then runs Vitest with coverage and two reporters: the default one and [vitestProgress.ts](../scripts/vitestProgress.ts). ESLint loads the `plugin-boundary` rule from `scripts/eslint-rules` and fails on cross-boundary plugin imports; the current exceptions are listed in `scripts/eslint-rules/plugin-boundary.json`. Vitest writes straight to the job log while it runs, and it still runs when lint or typecheck fails; the stage fails if any of the three fails.
- `frontend-browser` (`./scripts/ci.sh frontend-browser`): takes a frontend slot and runs the five browser smokes in order — chat model, PDF, offline note, workbench and toolbar account. Only the workbench smoke uses the production build (`pnpm run test:workbench-smoke --built`); the other four run against the Vite dev server. Workbench scenarios run in up to three parallel groups chosen by free memory. A failing workbench scenario reruns once with trace and video recording so the failure is captured in the diagnostics artifact.

On the 2-core hosted runner, the unit job gives Vitest two threads: `VITEST_MAX_THREADS` defaults to the core count from `getconf _NPROCESSORS_ONLN` and `VITEST_MIN_THREADS` defaults to 1, with values already set in the environment taking precedence. Vitest leaves one core free by default, which would leave a single worker on two cores.

While files are running, the progress reporter prints a line every 30 seconds:

```text
[vitest] 12:34:56 120/480 files done, 2 running: frontend/foo.test.tsx 31s, frontend/bar.test.ts 12s
```

A file is listed as running from the moment its module starts loading, so a file stuck in an import or in its first test still shows its name and elapsed time.

The run ends with `[vitest] slowest files:`, listing the ten slowest files with their duration and test count. Coverage is uploaded in the diagnostics artifact and has no configured threshold.

The unit job is expected to take 15–25 minutes of its 45-minute limit, and the browser job 35–50 minutes of its 75-minute limit. A workbench scenario that is still running after 15 minutes fails on its own, so the job log names it.

To rerun one job, use **Re-run jobs** on the GitHub run for that job. Locally run `./scripts/ci-local.sh frontend-unit` or `./scripts/ci-local.sh frontend-browser`; it adds the Web Storage option and thread limits newer Node needs. `./scripts/ci.sh` is the entry point hosted Node 24 uses. The local `frontend` stage runs lint, typecheck, Vitest and the browser smokes, using the Vite dev server for workbench.


## Running tests beside other work

Several checkouts test on one machine, so memory is shared out by two scripts. Backend stacks have three slots; frontend commands and the `frontend`, `scenarios` and `containers` stages of `ci.sh` share two, each opened only while free memory covers the command; the second frontend command also needs 6 GB free. The scripts wait when needed, keep memory free for a command that has waited two minutes, free the slot when the command ends, and count commands that still hold `/tmp/skiplec-test-stack.lock` or `/tmp/skiplec-heavy.lock` through plain `flock`.

- **Backend**: `scripts/backend-test.sh [pytest args]`. Without a path, or with a directory, pytest runs in parallel workers (`BACKEND_TEST_WORKERS`, default 6 or the core count if lower); test files alone run in one process. Each run has its own Compose project, so several run side by side, and its containers, network and volumes go away on exit or interruption. Checkouts with the same dependency hash share an image tag. The script builds the image whenever that tag is missing locally. `scripts/backend-test.sh --types` runs the backend type check in that image without the database and also takes a backend slot.
- **Frontend**: `scripts/heavy.sh <command>` for vitest, eslint, typecheck, build and browser smokes. `vitest run` with one to three existing test files starts at once, whatever memory is free; everything else takes one of the two slots, in order of arrival. `ci.sh frontend` runs the workbench smoke as up to three groups side by side: `slot_parts` in `heavy.sh` turns the free memory into the number of groups, down to one, and counts them as the slot's new peak.


With `pytest -n`, each worker gets its own copy of the migrated database, its own Redis database, bucket, data directory and temporary directory (`backend/tests/worker_isolation.py`). A test that creates a database with a fixed name passes the name through `worker_name()`. `--dist loadfile` keeps the tests of one file in one worker, in order. Files reach the workers in any order, so each file starts with an empty database, and a file that leaves a mock in an `app` module or in `settings` fails at its end (`app_left_unpatched` in `conftest.py`). When a fixture and its tests patch the same attribute, patch it through `monkeypatch` in both, so the original comes back last.

Browser smokes start with `import './isolated-network.mjs'`, which reruns them in a container with only a loopback interface; see [e2e](../e2e/README.md#network-isolation).

## Existing test locations

- Frontend: colocated `frontend/**/*.test.ts` and `frontend/**/*.test.tsx`, using Vitest and Testing Library conventions already present nearby.
- Backend: `backend/tests/`, organized by domain, using pytest fixtures from `backend/tests/conftest.py`.
- CI/CD contracts: `scripts/tests/`, using Bash or Python according to neighboring tests.
- Daemon: `agent-connector/test/*.test.ts`, using `node --test` through `npm --prefix agent-connector test`; the `contracts` stage runs it with `contract_agent_connector`, installing `agent-connector/node_modules` with `npm ci` only when the directory or its `.package-lock.json` is missing or older than `package-lock.json`.
- Repository-wide source checks: `scripts/**/*.test.ts`, using Vitest over the source tree in `npm test` (one full run; `npm run test:watch` keeps watching) and `scripts/ci.sh frontend`. For example, `scripts/iconButtonAudit.test.ts` checks controls in `.tsx` files and `scripts/errorDisplayAudit.test.ts` flags raw errors displayed directly or passed to `t()` in `frontend/` and `plugins/`.
- Browser smoke: `e2e/`. An e2e file is not automatically covered merely because it exists; confirm that a package script and `scripts/ci.sh` stage invoke it.

## Load-tolerant frontend tests

The full run shares the machine with coverage, lint, typecheck and other work, so a case must pass when it is several times slower than alone:

- `findBy*` and `waitFor` give up after 1 s. Await `settleLazyContent()` from `frontend/test/slotHarness.tsx` after an action that first mounts a lazy slot component, then assert. For other slow or debounced work, await or resolve the mock's own promise inside `act`.
- A `*ByRole` query with a name computes accessible names across the page and costs hundreds of ms on large ones. Query buttons with `frontend/test/buttonQueries.ts`, or use `*ByLabelText` / `*ByText`. Keep role queries where the role is the contract, such as dialogs, regions and alerts.
- Assert performance as work done (calls, comparisons, renders); wall-clock time measures the machine.

## Risk-based coverage

Select applicable risks below and reuse existing coverage; these are not new-test quotas.

### New React page

Pin the route or page entry, successful data state, primary user action, loading state, meaningful error state, and access control when applicable. Add a browser smoke only for a critical cross-page or browser-runtime contract.

### New API or service

Pin the success response, input validation, authentication, authorization or ownership, persistence side effects, and one realistic dependency failure. Test idempotency or retry behavior when the operation can be repeated.

### Upload, parsing or background work

Pin event or request validation, storage-key ownership and traversal safety, task-state transitions, deterministic failure, retry or idempotency behavior, and packaged-runtime imports when applicable.

### Auth, billing, secrets, or user data

Include negative tests for missing identity, wrong-user access, replay or duplicate events, unsafe paths or inputs, and accidental secret exposure. Prefer boundary tests over mocked internal calls.

### Cross-cutting review

For affected behavior, check tenant isolation, billing idempotency, path and upload safety, SQL and shell injection, HTML sanitization and secret handling; runtime dispatch, retry, timeout and partial failure; and in the frontend, stale async state, accessibility and destructive actions.


### Bug fix

Create the smallest regression test that fails on the old behavior and passes on the fix, in the nearest domain suite. Tests that guard a problem users can meet stay long term. Repeated cases, and cases that only pin an implementation detail, may be merged or deleted.

### Pure visual polish

Do not invent brittle unit tests for pixel values or component structure. Use existing type, lint, build, and focused browser or visual verification instead.

## CI integration rule

Before closing the feature, trace the new test to one of these functions in `scripts/ci.sh`:

- `stage_contracts`
- `stage_frontend`
- `stage_frontend_unit`
- `stage_frontend_browser`
- `stage_backend`
- `stage_build`
- `stage_containers`

If no path exists, add the smallest runner function to the appropriate stage and extend `scripts/tests/test_ci.sh` or the nearest workflow contract test so future edits cannot silently drop it.
