# Docker images and Compose

English · [简体中文](README.zh-CN.md)

This directory holds the Docker images, Compose files and Nginx configuration for the application stack. Run all commands from the repository root. See [local mode](../docs/local-mode.md) for the single-user setup.

## Files

| File | Responsibility |
| --- | --- |
| `docker-compose.local.yml` | Project `skiplec-local`: web, API, two Celery workers, PostgreSQL, object storage (SeaweedFS), Redis, plus the one-shot `migrate` and `createbuckets`; entry point `http://localhost:<SKIPLEC_PORT, default 8088>` |
| `docker-compose.local-dev.yml` | Development overlay for local: mounts the backend, plugin and Python SDK sources, runs the backend with `--reload`, uses the checkout directory for `backend/data`, and publishes the API and object storage ports through web; see [port table](#choose-a-compose-stack) |
| `docker-compose.local-ipv6.yml` | Optional overlay for local: also binds the web port to `[::1]`; requires IPv6 on the host |
| `docker-compose.test.yml` | Isolated test stack used by `scripts/backend-test.sh`, with `backend-test`, `db-test`, `object-storage-test`, `createbuckets-test` and `redis-test` |
| `backup.sh` | Entry point for the `backup`, `restore` and `restore-check` services of the local stack: backs up or restores the three data volumes while the stack is stopped; the backup before the first upgrade also includes the checkout's `backend/data`; archives go to `backups/` in the repository root; confirms before startup that the last restore has finished |
| `.env.example` | Optional sample for the single-user edition: copy it to `deploy/.env` and uncomment the entries you need. Connections, models and transcription are managed in Settings → Models |
| `Dockerfile.backend` | Python 3.12 + FFmpeg + Node (the `agents` stage installs the Node runtime dependencies from `agents/package-lock.json`; `dependencies` copies `node` and `/app/agents` and sets `AGENTS_CLI_PATH`), `dependencies` → `runtime` → `production`; `test` derives from `dependencies` and adds development tools. Both images include `/app/plugins` and `/app/sdk/python` and set `PYTHONPATH=/app/backend:/app/sdk/python` |
| `Dockerfile.frontend` | `build-app` builds the Vite app; the default target `app` serves the app's static files with Nginx |
| `Dockerfile.frontend.dockerignore` | Allowlist for the frontend build context: admits the frontend, agents, sdk, plugins and offline reader build files, excludes node_modules/coverage, and filters credential and environment files |
| `nginx.conf` | The [origin check](../docs/local-mode.md#accessing-from-other-addresses) for the single-user edition and the `/api/` proxy; forwards `/my-app-storage/` to object storage (browsers read and write objects through the web port); SPA fallback; PDF.js `.mjs` MIME; 2 GiB upload limit; the access log uses the `share_safe` format to replace share tokens in the request path, the `token` / `share_id` query parameters and the Referer with `[token]`, while keeping the regular access log fields |
| `create-bucket.sh` | Entry point for the `createbuckets*` service of each stack: creates the bucket through a signed S3 request and confirms anonymous reads return 403; exits non-zero if either step does not match |


Pin image bases and Compose dependencies to digests. When you update a dependency, update the matching Dockerfile, Compose file and build contract in the same change.

## Integration

### Choose a Compose stack

| Configuration | Purpose | Host entry point / port |
| --- | --- | --- |
| `docker-compose.local.yml` | Single user, `APP_MODE=local`, React home page (no login) | Binds only `127.0.0.1:${SKIPLEC_PORT:-8088}` (web, including the `/api/` and `/my-app-storage/` proxies); API, DB, object storage and Redis exist only on the Compose network |
| local + `docker-compose.local-dev.yml` | Local development overlay | web also publishes API 8010 and S3 9000, both sharing the origin check with the web port. It also publishes DB 5432 and Redis 6379. All ports bind to `127.0.0.1` |

local and local-dev skip login, and web enforces the [origin check](../docs/local-mode.md#accessing-from-other-addresses) uniformly. Browsers read and write objects in the private bucket through the [same-origin path](../docs/local-mode.md#storage-and-models) issued by the backend.

The isolated test stack defaults to project name `skiplec-test`, uses internal network ports only, gives PostgreSQL, object storage and Redis temporary storage, and mounts `backend/`, `plugins/` and `sdk/` read-only.


### Object storage

local, local-dev and the test stack use a pinned version of `chrislusf/seaweedfs` with a digest, run as the single `weed mini` process:

- Credentials are written at the top of each Compose file, shared by storage, bucket creation, backend and worker, and override the variables of the same name in `.env`. Without credentials SeaweedFS accepts anonymous requests, and `scripts/tests/test_compose_data_isolation.sh` covers this.
- The filer, master and volume ports stay on the Compose network. Admin UI, WebDAV, telemetry and automatic bucket creation on write are disabled.
- The health check is `http://127.0.0.1:9000/healthz`; `createbuckets*` runs `create-bucket.sh` after the health check passes, and backend and worker start once it succeeds.
- S3 clients in local and local-dev go through the web port, using path-style addressing, bucket `my-app-storage`, region `us-east-1`. local-dev can also reach it through the `http://localhost:9000` published by web.

### Start local

Install Git and Docker with Compose v2.24 or later. Start the app from the repository root, then check the default port with the three commands below.

```bash
docker compose -f deploy/docker-compose.local.yml up -d --build
curl --fail http://localhost:8088/api/health
curl --fail http://localhost:8088/api/auth/me
curl --fail http://localhost:8088/api/tokens/balance
```

The one-shot `restore-check` service first confirms the last restore has finished, then the database and object storage start. `migrate` runs the database migrations, and backend and worker start after `migrate` and `createbuckets` succeed; web starts after backend is healthy, the command returns once web starts, and the app opens a second or two after that. `deploy/.env` is optional; Compose reads it automatically from next to the Compose file, so local commands can omit `--env-file`. Compose creates the host directory `~/.skiplec/credential`, and `migrate` hands the directory back to the owner of the checkout directory and sets mode 0700.

By default only `127.0.0.1:${SKIPLEC_PORT:-8088}` is published. To change the port, write `SKIPLEC_PORT=18088` in `deploy/.env` and run the start command again; `restart` does not reread `deploy/.env`. For a reverse proxy, tunnel or LAN domain, see [access from other addresses](../docs/local-mode.md#accessing-from-other-addresses).

The `skiplec_local_postgres_data` volume holds the database (including keys saved on the settings page), `skiplec_local_object_data` holds uploaded files and note bodies, and `skiplec_local_app_data` holds local copies when object storage cannot be written to temporarily. `down` keeps all three volumes; `down -v` deletes all data.

The `web` build arguments are `VITE_AUTH_MODE=local`, `VITE_API_BASE_URL=/api` and `VITE_ENABLE_STRIPE=false`; `ROOT_WEB_ROOT=/usr/share/nginx/html` makes `/` serve the React app. Pages built for `local` load no third-party analytics (see [local mode](../docs/local-mode.md#analytics-and-external-requests)). backend and the two workers use `APP_MODE=local` and run the repository code from the image; `createbuckets` is one-shot bucket initialization that exits after it succeeds.

The local stack gives backend and workers a connection to the host daemon: `extra_hosts` resolves `host.docker.internal` to `host-gateway`, or to `SKIPLEC_HOST_GATEWAY` when set in `deploy/.env`; `~/.skiplec/credential` is mounted read-only at `/run/skiplec-daemon`, and the environment sets `SKIPLEC_DAEMON_URL=http://host.docker.internal:17890` and `SKIPLEC_DAEMON_CREDENTIAL_FILE=/run/skiplec-daemon/daemon-credential`. On local startup, Compose and `migrate` prepare the credential directory with mode 0700. The base stack starts even when the daemon is not configured; when the credential file is missing, the backend explicitly reports that the daemon is not configured. Run `npm run -s skiplec -- daemon start` on the host to start the daemon. No dependency install in the repository root is needed; the command creates a 0600 credential file and also listens on the bridge gateway when Docker is available. Outline tasks that the self-hosted edition sends to an external agent provider (`provider=codex` or `provider=claude`) can then reach it. The host needs Node ≥ 22.18; Linux needs `bubblewrap`, macOS uses the system `sandbox-exec`, and Windows has no native sandbox support, so starting an external provider returns `provider_unavailable`. External providers run in the daemon sandbox; when the daemon is not running or the sandbox is unavailable, the task fails explicitly. See [local-mode](../docs/local-mode.md) and [agent-connector](../agent-connector/README.md) for usage.

Chat turns are dispatched by the backend's long-running API process. You can set `AGENT_TURN_BACKEND`, `AGENT_MAX_PROCESSES`, `AGENT_RUNNER_NAME` and `AGENT_MCP_URL` in `deploy/.env`; see [turn settings](../backend/app/agent_sessions/README.md#settings-and-deployment) for defaults and instance naming. The MCP address is reached from the Node process inside the container.

Changes to `deploy/.env` take effect when you run the start command again. When upgrading from an older version, keep your existing `deploy/.env`. Migration `d6a4f8b2c7e1` reads the existing connection parameters and model routing once from the `migrate` container environment and writes the configuration used by existing accounts into the database. After upgrading, check the default connections, models and per-purpose defaults in Settings → Models. From then on, the account list comes from the database when you rebuild containers or change environment variables.

New accounts have only OpenRouter. In Settings → Models, enter the key, choose a model and test the connection; you can also create an endpoint from a template or a custom one. When reaching a proxy on the host, use an address the container can reach, such as `http://host.docker.internal:8080/v1`. For Ollama, set the Base URL to `http://host.docker.internal:11434/v1`; on Linux Ollama listens on `127.0.0.1` by default, so set `OLLAMA_HOST=0.0.0.0`, restart Ollama and restrict external access with a firewall. See [LLM](../backend/app/llm/README.md#integration) for defaults and dispatch rules.

In local, note generation defaults to chaptered generation (`NOTE_GENERATION_MODE=chaptered`); set it to `single` for a single writer, and the request parameter `mode` takes precedence. `CLAUDE_REASONING_EFFORT` defaults to `medium`; see [note_generation](../backend/app/note_generation/README.md#integration). When the default thinking budget of a self-hosted inference gateway crowds out the answer, put host names in `LOW_EFFORT_HOSTS` in `deploy/.env`, separating multiple host names with commas. A host name also matches its subdomains; the default is empty.

Save the MinerU token for paper parsing in Settings → Models → PDF parsing (MinerU); get the token from the “Get a token” link in that section or from <https://mineru.net/apiManage/token>. If it is not saved, the value falls back to `MINERU_API_TOKEN` in `deploy/.env`. When MinerU is not configured, upload returns 503 “MinerU is not configured”, and the upload dialog shows an “Open model settings” link next to the error.

In the self-hosted edition, transcription is managed in settings: choose a connection and model in Settings → Models → Transcription and they are saved in the database. New accounts have only OpenRouter: fill in the key and choose `openai/whisper-large-v3-turbo` and you can transcribe. You can also use OpenAI, Groq, Mistral, or any local Whisper service that provides `/v1/audio/transcriptions` (for example Speaches, LocalAI), with the address `http://host.docker.internal:<port>/v1`; local services can leave the key empty. Recordings with their own subtitles need no transcription service. On upgrade, `migrate` imports the existing transcription configuration through migration `b4d8f2a6c1e3`; after checking the settings, you can remove the old transcription variables.


### Upgrade

The commands below use Bash and stop at the first failing step. Before stopping the stack, wait for queued and running tasks to finish. The Redis queue is removed with the container, so a backup contains only persistent data. Keep your existing `deploy/.env` and upgrade on a branch that tracks upstream.

```bash
docker compose -f deploy/docker-compose.local.yml down &&
docker compose -f deploy/docker-compose.local.yml run --rm backup &&
git pull --ff-only &&
docker compose -f deploy/docker-compose.local.yml up -d --build
```

**If your older version has no `backup` service, use the commands below instead.** Stop the stack and update the code first, then back up the old data with the new tool. The first startup runs after the backup succeeds.

```bash
docker compose -f deploy/docker-compose.local.yml down &&
git pull --ff-only &&
docker compose -f deploy/docker-compose.local.yml run --rm backup &&
docker compose -f deploy/docker-compose.local.yml up -d --build
```

`migrate` upgrades the database automatically and, on the first upgrade, imports the files in the checkout's `backend/data` into `skiplec_local_app_data`, then writes the marker `.checkout-data-imported`. If the import is interrupted, run the start command again; for files with the same name, the checkout copy wins. The original directory stays; move it away yourself after checking.

**Rolling back to an older version replaces the current data in all three volumes.** Use the backup that matches the target version: complete the restore on the current version first, then switch the code. Enter the archive filename and the older version's branch name, tag or commit when prompted. The archive from before the first upgrade contains `checkout/`; `--with-checkout` restores it to the `backend/data` that the older version reads and writes directly, and saves the current contents of that directory as `backups/checkout-<time>.tar.gz` (nothing is saved when the directory is empty). On the next upgrade, `migrate` imports the files written by the older version again.

```bash
(
  read -r -p 'Backup filename: ' archive &&
  read -r -p 'Revision: ' revision &&
  test -n "$archive" && test -n "$revision" &&
  docker compose -f deploy/docker-compose.local.yml down &&
  docker compose -f deploy/docker-compose.local.yml run --rm restore --with-checkout "$archive" &&
  git checkout "$revision" -- &&
  docker compose -f deploy/docker-compose.local.yml up -d --build
)
```

After you check out a tag or commit, HEAD is detached. To upgrade again, stop the stack and use `git checkout` to switch back to the branch that tracks upstream, then run the commands above for an older version without the `backup` service. They back up with the new tool first, then start.

### Backup and restore

The commands below use Bash. Wait for tasks to finish, then stop the application stack so PostgreSQL shuts down cleanly. The command below restarts the app after the backup succeeds.

```bash
docker compose -f deploy/docker-compose.local.yml down &&
docker compose -f deploy/docker-compose.local.yml run --rm backup &&
docker compose -f deploy/docker-compose.local.yml up -d
```

Once you see `backup created`, the archive is at `backups/skiplec-<time>.tar.gz` in the repository root, with mode 0600. **The archive contains the API keys saved in the database**, so keep a copy somewhere private outside the repository. Keep `deploy/.env` separately.

If the stack is stopped but you still get a message that `postmaster.pid` exists, start only the database, stop it normally once it is healthy, then retry the original backup or restore. When upgrading, start the app only after the backup succeeds.

```bash
docker compose -f deploy/docker-compose.local.yml up -d --wait db && \
  docker compose -f deploy/docker-compose.local.yml down
```

**Restoring replaces all data in the current three volumes.** Back up the current data first, and put the target archive in `backups/`. Enter the filename when prompted, without the directory. After restoring an older backup, `migrate` upgrades the database when the app starts.

After a restore, only the data in the archive is used. Archives from before the first upgrade contain `checkout/`; its files are merged into the app volume, and the current checkout's `backend/data` stays as it is.

```bash
(
  read -r -p 'Backup filename: ' archive &&
  test -n "$archive" &&
  docker compose -f deploy/docker-compose.local.yml down &&
  docker compose -f deploy/docker-compose.local.yml run --rm restore "$archive" &&
  docker compose -f deploy/docker-compose.local.yml up -d --build
)
```

After an interrupted restore, the three volumes may be at different points in time. `restore-check` then refuses to start, and backup also refuses to run and prints the reason and a retry command. Run the restore command again with the same archive; once you see `restore complete`, you can start. While a backup or restore is still running, `restore-check` also refuses to start; wait for it to finish and run the start command again. After a rejected start, use the command below to see the reason.

```bash
docker compose -f deploy/docker-compose.local.yml logs restore-check
```

#### Switch between the default startup and the development overlay

The default startup stores files in the app volume, and with `docker-compose.local-dev.yml` overlaid they live in the checkout directory `backend/data`; the database and object storage are shared by both. On the first default startup, `migrate` imports `backend/data` into the app volume and writes the marker `.checkout-data-imported`. While the marker exists, every startup keeps using the files in the app volume, and archives contain only the three volumes. So when you run the default startup first and later switch to the development overlay, use the table below:

| Goal | Action |
| --- | --- |
| See the files from the default startup after switching to the development overlay | Stop the stack, then run “app volume → `backend/data`” |
| Back up the files written during the development overlay | Stop the stack, run `backup`, then run “back up `backend/data` separately” |
| See the files written during the development overlay after switching back to the default startup | Stop the stack, run “re-import `backend/data`”, then start with the default startup; for files with the same name, `backend/data` wins |

```bash
# app volume → backend/data; the app volume wins for files with the same name
docker compose -f deploy/docker-compose.local.yml run --rm --entrypoint sh restore -c \
  'cp -a /data/app/. /data/checkout/ && rm -f /data/checkout/.checkout-data-imported'

# back up backend/data separately; the archive goes to backups/checkout-<time>.tar.gz
docker compose -f deploy/docker-compose.local.yml run --rm --entrypoint sh backup -c \
  'umask 077 && tar -czf "/backups/checkout-$(date +%Y%m%d-%H%M%S).tar.gz" -C /data checkout'

# re-import backend/data; runs on the next default startup
docker compose -f deploy/docker-compose.local.yml run --rm --entrypoint rm restore -f \
  /data/app/.checkout-data-imported
```

To get back a separately backed up `backend/data`, stop the stack and enter the filename when prompted; the files in the archive overwrite files with the same name:

```bash
(
  read -r -p 'Checkout backup filename: ' archive &&
  test -n "$archive" &&
  docker compose -f deploy/docker-compose.local.yml down &&
  docker compose -f deploy/docker-compose.local.yml run --rm --entrypoint tar restore -xzf "/backups/$archive" -C /data
)
```

Archives made before the first default startup contain `checkout/`. The command below restores the three volumes and restores `checkout/` to `backend/data`, saving the existing contents first to `backups/checkout-<time>.tar.gz` (nothing is saved when empty), then starts the development stack. When the archive contains only the three volumes, `backend/data` stays as it is.

```bash
(
  read -r -p 'Backup filename: ' archive &&
  test -n "$archive" &&
  docker compose -f deploy/docker-compose.local.yml down &&
  docker compose -f deploy/docker-compose.local.yml run --rm restore --with-checkout "$archive"
)
```

### Migration failure

When `migrate` fails, the start command exits non-zero and reports that `migrate` did not succeed. On the first startup or when an image has changed, the new backend, worker and web do not start; when the images are unchanged, the existing containers keep running. `migrate` runs the Alembic migrations, then the old checkout file import, then credential directory handling; if Alembic fails, the database stays on the previous version, and if either of the last two steps fails, the database may already be upgraded while the data stays intact. To see the reason:

```bash
docker compose -f deploy/docker-compose.local.yml logs migrate
```

After fixing the cause, run the start command again. When two terminals start at the same time, Alembic queues on a PostgreSQL advisory lock, so the migration runs only once.


### Ship application changes

Update the current application stack according to the impact, keeping the data volumes. The local stack runs application code from an image. For frontend changes, rebuild the web image and recreate web:

```bash
docker compose -f deploy/docker-compose.local.yml build web &&
docker compose -f deploy/docker-compose.local.yml up -d --no-deps web
```

For backend changes, run the start command to rebuild the image and the affected containers (backend, migrate and the two workers share the image, which `migrate` builds); migrations run automatically:

```bash
docker compose -f deploy/docker-compose.local.yml up -d --build
```

local development overlay:

```bash
docker compose -f deploy/docker-compose.local.yml -f deploy/docker-compose.local-dev.yml up -d --build
```

It mounts the `backend/` source, runs backend with `--reload`, and uses the checkout directory for `backend/data`; see [port table](#choose-a-compose-stack) for the development ports. The [Vite dev server](../CONTRIBUTING.md#run-locally) proxies `/api` and `/my-app-storage` to web, preserving the `Host` sent by the browser, so the local Vite address needs no entry in the allowlist.

The development overlay also mounts `plugins/` and `sdk/python/` read-only for the backend and both workers. After editing a plugin or the Python SDK, reload all three processes with the following command.

```bash
docker compose -f deploy/docker-compose.local.yml -f deploy/docker-compose.local-dev.yml restart backend worker-default worker-video
```

If only worker code changed, restart both workers.

```bash
docker compose -f deploy/docker-compose.local.yml -f deploy/docker-compose.local-dev.yml restart worker-default worker-video
```

Then check `ps`, `/api/health` (`{"status":"healthy"}`), and the request and persistence paths of the actual features. Stop the app with `docker compose -f <current config> down` to keep the volumes; deleting data needs a separate confirmation.

## Verification

```bash
SKIPLEC_RESTORE_LOCAL_AFTER_TESTS=false ./scripts/ci.sh backend
./scripts/ci.sh containers
docker compose -f deploy/docker-compose.local.yml ps
docker compose -f deploy/docker-compose.local.yml logs --tail 80 backend worker-default worker-video
curl --fail http://localhost:8088/api/health
```

See [scripts](../scripts/README.md#backend-isolation-and-local-recovery) for the backend stage's isolated stack, the `skiplec-local` restore, and `SKIPLEC_RESTORE_LOCAL_AFTER_TESTS`.

| Symptom | Cause | Fix |
| --- | --- | --- |
| Single-user edition page returns 403 | web rejected the request's `Host` or `Origin` | Check the proxy and allowlist as described in [access from other addresses](../docs/local-mode.md#accessing-from-other-addresses), then run the start command again after editing |
| `/api/` returns 502 | backend or web not ready, DNS issue, or port 8000 problem | Check `ps backend web` and the backend/web logs |
| Missing table/column | Migration has not run to the current version | On the local stack, run the start command again so `migrate` runs migrations automatically, and check `logs migrate`; compare with `backend/alembic/versions/` |
| Upload fails | Object storage bucket, presigned URL or credential configuration mismatch | Check the browser request address (same-origin `/my-app-storage/` in local and local-dev), the bucket configuration, and the object-storage/createbuckets logs |
| Task stalls after upload | Worker not consuming, queue routing or Redis problem | Check both worker logs, `default_queue`/`video_queue`, Redis, and task_jobs status |
| PDF worker fails to load | Nginx `.mjs` MIME or build output mismatch | Compare the `.mjs` MIME and `scripts/smoke-frontend-image.sh` |
| worker restarts repeatedly and the logs show `kombu.exceptions.VersionMismatch` (redis-py version below what kombu requires) | An unpinned kombu upgraded to a version that requires redis-py 6.1+, while `backend/requirements.txt` pins `redis==5.0.1` | Keep `celery==5.3.6`, `kombu==5.3.6` and `redis==5.0.1` consistent; rebuild the backend and worker images; backend CI's `pip check` and `backend_worker_smoke` block incompatible combinations before merge |
