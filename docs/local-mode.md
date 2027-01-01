# Local single-user mode

English · [简体中文](local-mode.zh-CN.md)

`APP_MODE=local` is the runtime mode of the self-hosted Docker edition: one fixed user identity, usage records only, and endpoint configuration supplied by the user. Uploads, parsing, notes, search, editing, Paper Reader and chat run through the normal application paths.

## Entry point

For the local stack's start command, ports, data volumes, upgrades and failure recovery, see [deploy](../deploy/README.md#start-local). The web entry point is `http://localhost:8088`. When the start command `docker compose -f deploy/docker-compose.local.yml up -d --build` returns, migrations are complete and the backend is healthy; the stack publishes only `127.0.0.1:${SKIPLEC_PORT:-8088}`. To change the port, set `SKIPLEC_PORT` in `deploy/.env` and run the start command again; `restart` does not reread `deploy/.env`.

## Accessing from other addresses

The single-user edition has no login: anyone who can open the app can read, write and delete all notes and files, and can use saved model keys to spend credit. **Set up authentication on your reverse proxy first, or expose the app only on a trusted network.**

Compose binds only `127.0.0.1` by default; your reverse proxy or tunnel forwards requests to the web port. `SKIPLEC_ALLOWED_ORIGINS` controls only the origin check; it is empty by default, which allows only local addresses. When you access the app through an SSH tunnel on the local machine via `localhost`, `127.0.0.1` or `[::1]` on any port, no configuration is needed.

To open `http://[::1]:8088` directly on the local machine, add [`docker-compose.local-ipv6.yml`](../deploy/docker-compose.local-ipv6.yml) to the start command; IPv6 must be enabled on the machine.

When you use a reverse proxy domain, tunnel domain or LAN domain, enter the full addresses the browser uses to reach the app (scheme, host and non-default port) in `deploy/.env`, separated by spaces. Save the file and run the [start command](../deploy/README.md#start-local) again.

```dotenv
SKIPLEC_ALLOWED_ORIGINS=https://notes.example.com http://nas.local:8088
```

The web Nginx ([configuration](../deploy/nginx.conf)) applies the request origin check to pages, `/api/` and `/my-app-storage/`. It forwards a request only when both conditions below hold; otherwise it returns 403 before forwarding.

- `Host` is a local address (`localhost`, `127.0.0.1`, `[::1]`, `host.docker.internal`, on any port) or a host in the allow list.
- The request has no `Origin`, or its `Origin` host and port match `Host`, or `Origin` is a full address in the list.

Requests from the CLI, MCP clients, the daemon and external agents inside the container have no `Origin`; an allowed `Host` is enough. The built-in `pi` connects to the backend directly inside the container.

## Identity and usage

In a `VITE_AUTH_MODE=local` build, `frontend/contexts/AuthContext.tsx` uses
`DeveloperAuthProvider` to establish the frontend identity `local_user` / Local User / admin; the frontend signs in automatically at startup, `useAuth().logout` is `null`, and the account menu has no sign-out entry.
`backend/app/auth/dependencies.py:get_current_user` checks `settings.is_local_mode` and
calls `backend/app/auth/local_mode.py:ensure_local_user`, returning `issuer="local"`.
The function looks up an account by `clerk_user_id` and then by username, and creates or refreshes the local SQLAlchemy account;
`backend/app/core/db_models.py:AuthUser` has `clerk_user_id` as its single primary key, and the related tables use the same field.

Defaults are defined in `backend/app/core/config.py`:

| Variable | Default |
| --- | --- |
| `LOCAL_USER_CLERK_ID` / `LOCAL_USER_USERNAME` | `local_user` |
| `LOCAL_USER_DISPLAY_NAME` | `Local User` |
| `LOCAL_USER_ROLE` | `admin` |
| `LOCAL_USER_TOKEN_BALANCE` | `1000000000.0` |

Skiplec charges nothing in local mode: the gateway writes a `usage_events` row with amount 0 for every model and compute call, and the balance check always passes;
`token_ledger` stays empty, and the balance endpoint returns the configured fixed balance. The UI shows only [usage](../backend/app/billing/README.md),
and neither requests nor displays a balance.

## Analytics and external requests

Builds and the dev server with `VITE_AUTH_MODE=local` disable third-party analytics, and pages send no analytics requests. The React app's `index.html` contains no Google Analytics script in local builds. The frontend statically imports PostHog and Sentry, but `initPostHog` and `initSentry` return early before initialization, even when a key or DSN is configured.
Fonts are bundled with the app, so they display the same offline.

## Storage and models

PDFs, images and notes are written to the object storage in Compose through `UniversalFileHandler`. The local and local-dev backends both issue same-origin paths `/my-app-storage/…` (`S3_PRESIGN_ENDPOINT_URL=/`). Files upload and download through whichever address the browser uses to open the app.
Tasks, identities, folders, the search index and other relational data go into the local PostgreSQL. In the base local stack, the backend and two workers run the repository code from the image; the dev overlay mounts the `backend/` source, runs the backend with `--reload`, and uses the checkout directory for `backend/data`.

The object storage bucket rejects anonymous reads, but the storage credentials are in the public Compose files. Preventing other websites' pages from reading object storage relies on the web [origin check](#accessing-from-other-addresses).

Manage endpoints in Settings → Models. A new account has only OpenRouter. Enter a key, select models and test the connection, or create an endpoint from a template or custom settings. A template only prefills the form. OpenRouter's name and protocol are fixed, and it is always kept. Each account's configuration is persisted separately; see the [deployment notes](../deploy/README.md#start-local) for the one-time import during upgrades.
When deleting or disabling the default endpoint, choose a replacement at the same time. Tasks already dispatched keep the original ID; a saved purpose default that points to an unavailable connection shows the reason, and the purpose works again after you restore or re-enable the endpoint. A delete can be undone immediately, or the endpoint can be restored from Trash within the retention period. Permanent deletion also clears the key. See [LLM](../backend/app/llm/README.md#integration).
`APP_MODE=local` allows loopback and private-network base URLs (such as Ollama's `http://host.docker.internal:11434/v1`). On Linux, Ollama listens only on `127.0.0.1` by default; set `OLLAMA_HOST=0.0.0.0`, restart Ollama, and use a firewall to restrict external access.
When your own inference gateway needs a lower thinking level for some models, set `LOW_EFFORT_HOSTS` in `deploy/.env`. Separate hostnames with commas; each entry matches that host and its subdomains. The list is empty by default; see the [gateway](../backend/app/gateway/README.md) for applicable models.
When a model source is disabled or no model is available, the note page empty state, model selector, knowledge point suggestion prompt and paper upload dialog state what is missing and show an "Open model settings" link.
The "Models" group on the Settings page also lists the built-in `pi` and the agent providers reported by the host daemon: external providers can be enabled or disabled, and models can be hidden or added manually. Models for `pi` come from enabled endpoints and are selected in endpoint settings or added manually. A profile combines a provider, `pi`'s endpoint, model, mode, thinking level and system prompt. Purpose default dropdowns list automatic selection and `pi` profiles, and keep saved external profiles. The self-hosted edition can submit an external profile's `profile_id` through `PUT /api/settings/model-defaults/{purpose}`; the server validates that the provider and model satisfy the purpose's requirements.
For host proxy and recording transcription configuration, see [deploy](../deploy/README.md#start-local). A saved key is bound to the base URL's scheme, host and port; changing any of them requires re-entering or clearing the key.

## Paper parsing (MinerU)

When you upload only a PDF in Paper Reader, the backend calls the MinerU cloud API to parse it automatically, and records each parsed page in `usage_events`.
Each user can save their own MinerU token in the "PDF parsing (MinerU)" section of the "Models" group on the Settings page. The "Get a token" link in that section opens <https://mineru.net/apiManage/token>, and the "Clear saved token" button removes the saved token;
the token is stored on the server through `UniversalFileHandler` (saving requires the storage sync to succeed), and the API returns only whether a token is configured, never the token itself.
When you have not saved a token, the backend falls back to the `MINERU_API_TOKEN` environment variable: set it in `deploy/.env` and run the start command again to apply it.
The backend and workers share this configuration. `MINERU_API_BASE_URL` can override the API root URL (default
`https://mineru.net/api/v4`). When no token is configured, upload returns 503 "MinerU is not configured"; the upload dialog shows an "Open model settings" link next to the error, and no external service is called.

## External agent providers (host daemon)

The self-hosted edition uses the built-in `pi` by default, and can also hand tasks to agent CLIs signed in on the host: Claude Code, Codex, Antigravity (`agy acp`), and custom ACP providers configured in `providers.json`. Run `npm run -s skiplec -- daemon start` on the host (see [agent-connector](../agent-connector/README.md) for the source, protocol and per-provider configuration); the backend in the container connects to it through `host.docker.internal:17890`.

- The host needs Node ≥ 22.18 and only Node and npm (no need to install dependencies in the repository root). Start, check and stop it:

```bash
npm run -s skiplec -- daemon start
npm run -s skiplec -- daemon status
npm run -s skiplec -- daemon stop
```

- The source string for an external agent is `agent:<provider_id>`, which selects a provider from the daemon catalog directly. External providers run text and structured tasks, and can view images when they declare the `images` capability. Chat and Vibe Study (explanations, branches, follow-ups and retelling) can select an external agent; chaptered note writing, block fixes and plugin sessions use the built-in `pi`. When Chat or Vibe Study uses an external agent, each turn receives the turn's tools through the daemon's controlled tool channel, and the tools run in the backend with a short-lived read-only token that stays in the backend; the daemon and the agent never receive it. A daemon that does not report the `sessions` capability is shown in the model picker with a prompt to update Skiplec and restart the daemon. See the [feature support table](../backend/app/llm/README.md#external-agent-sources). See [agent-connector](../agent-connector/README.md#provider-sandbox-boundary) for provider sign-in, allowed network hosts and sandbox boundaries (sign in to Antigravity on the host with `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1 agy` so the token is written to a file the sandbox can read).
- When an external provider fails, the task stops with a reason, keeping the provider and model the user chose. Usage is recorded in `usage_events` as a row with amount 0; figures the provider does not report stay empty, and the usage page shows "—". When the daemon is at concurrency capacity (429 `concurrency_limit`), the [gateway](../backend/app/gateway/README.md) waits and retries within the deadline. When you select an external provider while the daemon is not running, the task fails explicitly; the error message gives the connection address and tells you to run `npm run -s skiplec -- daemon start` on the host.
- The daemon creates a 0600 credential file at `~/.skiplec/credential/daemon-credential` (parent directory 0700). Compose mounts `${HOME}/.skiplec/credential` read-only into the backend and workers at `/run/skiplec-daemon`, and the backend reads `/run/skiplec-daemon/daemon-credential` (`SKIPLEC_DAEMON_CREDENTIAL_FILE`); the connection address comes from `SKIPLEC_DAEMON_URL`. The credential value stays only in the host file and request headers. Compose creates the credential directory for the local stack, and `migrate` hands it to the checkout directory owner through `claim_credential_dir.sh` with mode 0700. The base stack therefore starts normally when the daemon is not configured. When the credential file is missing, the backend explicitly reports that the daemon is not configured; `npm run -s skiplec -- daemon start` creates the file.
- On the first `npm run -s skiplec -- daemon start`, the daemon migrates the layout once according to marker files: it moves `~/.skiplec/daemon-credential` to `~/.skiplec/credential/daemon-credential` (keeping the original credential value, mode 0600), deletes `~/.skiplec/empty-cwd` and writes `~/.skiplec/layout-migration-v2.json`; it removes `~/.skiplec/claude-home` and `~/.skiplec/codex-home`, previously managed by the daemon, and writes `~/.skiplec/layout-migration-v3.json`. Later starts skip migrations whose marker already exists.
- The listen address includes `127.0.0.1` and the Docker bridge gateway by default, so Linux containers reach the host port through `host.docker.internal`; startup gives a clear warning when Docker is not running, and unauthenticated requests are rate-limited per address. See [agent-connector](../agent-connector/README.md#listen-addresses-and-container-connectivity) for the exact rules.
- Each external provider runs in a disposable sandbox the daemon creates, isolating it from the host filesystem and network:
  - **Filesystem**: Linux uses bubblewrap (`--unshare-all --unshare-net`, with a 64 MiB cap on the `/tmp` tmpfs), and macOS uses an allowlist sandbox-exec profile (system paths read-only, narrowed to what the runtime needs). The sandbox contains only the provider executable and runtime (read-only), host paths named in `runtimePaths` (read-only), this task's input files (read-only), a writable HOME (including 0600 copies of login files from `homeFiles`), a writable workspace, a temporary directory, the provider configuration directory, the proxy forwarder directory and, when the turn declares tools, the tool bridge. The host `$HOME`, `~/.ssh`, `~/.skiplec`, daemon credentials and logs, and project directories are outside the sandbox. Host environment variables are limited to `LANG`, `LC_ALL`, `LC_CTYPE` and `TZ`, and PATH uses a fixed value inside the sandbox. During a run, disk usage of HOME, the workspace and the temporary directory is measured asynchronously in disk blocks; the default cap is 64 MiB (configurable with `SKIPLEC_DAEMON_RUN_WRITE_LIMIT_BYTES`), and the provider configuration directory has a separate default cap of 256 MiB (configurable with `SKIPLEC_DAEMON_RUN_PROVIDER_WRITE_LIMIT_BYTES`). A single scan visits at most 100000 entries; exceeding any cap terminates the run and reports it.
  - **Network**: The sandbox has no host network and cannot connect to host loopback, private networks, link-local addresses or cloud metadata addresses; model API access goes only through a per-run host egress proxy. The proxy requires a random `Proxy-Authorization` token for that run, and allows only 443 CONNECT to domains the provider permits. It resolves DNS on the host and then rejects non-public addresses such as private, loopback, metadata and IPv6 addresses with embedded IPv4, tries each resolved public address in turn, requires the TLS ClientHello SNI to match the CONNECT host (rejecting ECH/ESNI, duplicate extension types and multiple host_name entries), and limits concurrent connections (64), header/connection/SNI timeouts and tunnel idle time (5 minutes). When a turn declares tools, a per-run bridge in the sandbox reaches only the daemon's tool server for that turn.
  - **Credential write-back**: Claude and Codex runs use 0600 copies of their credentials. After a run, the daemon accepts a copy only if it passes validation: no symlinks, a single-link regular file, a 1 MiB cap and the provider's credential JSON structure. It also verifies that account identifiers present at run start (Claude account/organization identifiers, Codex `auth_mode`/`account_id`) remain continuous (refreshes may add identifiers), and that existing key fields stay unchanged (new key fields are rejected). Inside a lock carrying a random token, it compares the host credential snapshot and writes back atomically; concurrent host modifications keep the host value. An expired lock is reclaimed by renaming it and rechecking the token, and recovery removes the reclaim file when it hits EEXIST. When write-back fails or the lock times out, the daemon saves a 0600 pending-recovery file, deletes the run directory and restores it before the next run; transient read errors keep the pending-recovery file. Claude and Codex refreshing tokens on the host themselves does not go through this lock, leaving a very narrow race window. On macOS, the host-side Claude login is read from Keychain on the host and written to the run copy; the sandbox does not access Keychain. Keychain writes complete asynchronously through `security -i` stdin and are read back for verification; on mismatch the daemon tries to restore the original value and reports the failure, and the write-back flow saves the pending-recovery file.
  - **Platforms and sandbox availability**: The sandbox supports Linux (requires `bubblewrap`) and macOS (bundled `sandbox-exec`). Native Windows has no sandbox support and rejects the provider with `provider_unavailable`; when the sandbox is unavailable, the provider is likewise rejected with `provider_unavailable`. See [agent-connector](../agent-connector/README.md#provider-sandbox-boundary) for the complete boundaries.
- A second layer of restriction inside the sandbox limits each provider to the Skiplec tools declared for the turn: the daemon exposes them as one MCP server named `skiplec`, allows only those tool names, and denies every other tool and approval request in one place. Claude uses `settingSources: []` and no built-in tools, Codex keeps its locked tool set and the `skiplec-outline` permission profile, and ACP answers only matching Skiplec tool permission requests; none of them load project or user instruction files or hooks. A turn that declares no tools can run no tools.
- In chaptered generation, when you select an external provider, it generates the outline according to the `OutlineDraft` schema. Courseware text is wrapped as JSON data and labeled as material. The request must also pass `chapter_model` and may pass `chapter_provider` (an endpoint ID); the built-in `pi` writes the chapters. When you submit for review, the saved chapter model and endpoint are used by default; if you choose different ones, submit `model` and `provider` as a pair, and the server validates them before dispatch. See the [llm README](../backend/app/llm/README.md) and [chaptered](../backend/app/note_generation/chaptered/README.md).
- [Enrichment](../backend/app/document_parsing/README.md#note-generation-api) with an external provider requires `provider` and a non-empty `model`. Transcription alignment, chapter enrichment and supplementary sections all run on that provider.

## Troubleshooting

- When a page returns 403, check the browser address, the `Host` forwarded by the proxy and the allowlist as described in [Accessing from other addresses](#accessing-from-other-addresses).
- If the sign-in screen appears: check the web build argument `VITE_AUTH_MODE=local` and rebuild web; check `APP_MODE=local` for backend and worker.
- If the start command reports that `migrate` did not succeed: the data stays intact, and on first start or upgrade the new services wait until migration succeeds before starting. Check the cause with `docker compose -f deploy/docker-compose.local.yml logs migrate`, fix it, then run the start command again. See [deploy](../deploy/README.md#migration-failure).
- If the start command reports that `restore-check` did not succeed: check the cause with `docker compose -f deploy/docker-compose.local.yml logs restore-check`. If it reports that a backup or restore is running, wait for it to finish and run the start command again. If it reports an interrupted restore, run the restore command again with the same archive. See [Backup and restore](../deploy/README.md#backup-and-restore).
- After you edit `deploy/.env`, run the start command again; `restart` does not reload `.env`.
- If Ollama is unreachable: access the host from inside a container through `http://host.docker.internal:11434/v1`. On Linux, make Ollama listen on `0.0.0.0` and restrict external access.
- If settings or a task says the container cannot resolve `host.docker.internal`, set `SKIPLEC_HOST_GATEWAY` in `deploy/.env` and run the start command again. On Linux the default bridge address is usually `172.17.0.1`; check it with `docker network inspect bridge`. When `docker exec skiplec-local-backend grep host.docker.internal /etc/hosts` prints `invalid IP`, Docker 29 lost the gateway address while reloading its configuration; restarting Docker with `sudo systemctl restart docker` and adding `--force-recreate` to the start command also restores it.
- If the page says a model is missing or unavailable: configure an endpoint and model in Settings → Models. The "Open model settings" link on the page goes straight there.
- For 502 errors, a missing schema, upload failures, stalled tasks and how to update after source changes, see [deploy](../deploy/README.md#verification).
- Query local service status with `docker compose -f deploy/docker-compose.local.yml ps`. For the isolated stack used by backend tests and the switch that restores the local stack, see [scripts](../scripts/README.md#backend-isolation-and-local-recovery).
