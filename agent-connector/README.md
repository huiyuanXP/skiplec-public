# agent-connector

English · [简体中文](README.zh-CN.md)

**Purpose**: the Skiplec daemon on the host machine that lets the containerized Skiplec backend call local agent CLI providers (`claude`, `codex`, `antigravity`, and custom ACP providers in `providers.json`). The built-in `pi` provider stays the default. When you choose an external provider, the daemon starts the matching agent in a one-off run sandbox and provides a unified denial policy, structured output, image and text streaming, cancellation and timeouts, and process-tree cleanup.

**Maintenance rules**: when you add or change protocol fields, endpoints, environment variables, provider isolation policy or sandbox boundaries, update this file and the module index in `docs/README.md` in the same change. When the protocol version changes, bump `PROTOCOL_VERSION` in `src/protocol.ts` and describe the differences in this file.

## Directories and files

| File | Responsibility |
| --- | --- |
| `src/cli.ts` | `npm run -s skiplec -- daemon <start\|stop\|status> [--port n]` entry point: starts and stops the supervisor, discovers the Docker bridge gateway, waits for the handshake and prints a summary; default port 17890 |
| `src/supervisor.ts` | Supervisor process: writes the pid file, restarts the worker with backoff after a crash, reaps the provider process groups recorded from the previous run, and stops gracefully on SIGTERM/SIGINT |
| `src/daemon.ts` | Daemon worker: loads configuration, creates or reads the credential, assembles the providers in catalog order (`claude`, `codex`, `antigravity`, custom ACP), the RunManager and the HTTP server, writes `daemon.state.json`, and shuts down gracefully while aborting ACP probes |
| `src/config.ts` | Environment variables and default paths (state dir, credential directory, provider config file, port, listen address, concurrency, timeout, binary paths, sandbox override, body limit, write limit) |
| `src/credentials.ts` | Creates or reads the 0600 credential file in its own parent directory (0700); a missing or short credential raises an explicit error, and the value never enters logs |
| `src/migration.ts` | One-time layout migration: moves the old `<stateDir>/daemon-credential` into the credential directory, removes the old `<stateDir>/empty-cwd`, and cleans up the harness home directories that earlier daemon versions managed; writes a migration marker for each step |
| `src/state.ts` | Atomic read and write of the pid, state and secret files with mode 0600 |
| `src/protocol.ts` | Protocol version 2 request and response types (`provider_catalog` with `status` and `capabilities`, `images`, `stream`, nullable usage fields), error-code to HTTP status mapping, handshake version checks, cancellation and timeout error mapping, and constant-time credential comparison |
| `src/server.ts` | HTTP server: Host allowlist, credential check, rate limiting for unauthenticated requests, routes `/v1/health`, `/v1/handshake`, `/v1/runs` (JSON or NDJSON stream) and `/v1/runs/:id`, body size limit and input validation (including at most 20 images) |
| `src/run-manager.ts` | Run management: concurrency limit, run state and recent history, timeouts, cancellation, cancellation on client disconnect, rejecting image requests based on provider capabilities, text delta callbacks, child process registration and cleanup, and error classification |
| `src/process-tree.ts` | Process group snapshots and termination (SIGTERM escalating to SIGKILL), persistent active child registry and cleanup after a crash; verifies the recorded process identity before sending a signal |
| `src/policy.ts` | Unified policy module: provider environment allowlist and in-sandbox PATH, tool and approval denial policy, sandbox availability probe, Linux bubblewrap and macOS sandbox-exec sandboxes, `/tmp` tmpfs of 64 MiB, asynchronous disk-block accounting against the write limits for HOME, workspace, temp directory and provider directory, scan entry limit, narrowed macOS runtime paths, one-off run directory, 0600 copies of read-only `homeFiles` sources, read-only `runtimePaths` mounts, Node runtime PATH, Claude/Codex credential copy mounts, pending credential write-back, and per-run outbound proxy integration |
| `src/network-proxy.ts` | Per-run outbound proxy: authenticated CONNECT, provider-allowlisted hostnames on port 443, DNS resolution on the host with each resolved public IP tried in turn, blocking embedded-IPv4 and other non-public IPv6 prefixes, TLS ClientHello SNI parsed and required to match the CONNECT host exactly (rejects ECH/ESNI, duplicate extension types and multiple host_name entries), and limits on concurrent sockets, header timeout, connection timeout, SNI timeout and tunnel idle time; logs allow and deny events |
| `src/sandbox-forwarder.ts` | Forwarder mounted into the Linux sandbox: connects to the daemon proxy socket once and starts the Harness only after that connection succeeds; listens on sandbox loopback and forwards proxy requests to the bind-mounted Unix socket, receives the per-run proxy token and provides it to the Harness in the proxy URL userinfo, and forwards signals |
| `src/credential-sync.ts` | Host login credential sources (file and macOS Keychain) and write-back of the run copy: reads with `O_NOFOLLOW`, a regular-file check, a single-link check and a 1 MiB limit, and validates the credential JSON structure; checks that account identifiers present at run start did not change or disappear and that secret fields stay continuous; compares against the host snapshot under a lock and writes atomically; on failure saves a 0600 pending file; lock files carry a random token, and reclaiming a stale lock renames the lock file first and rechecks the token (restore cleans up the reclaim file on EEXIST). Keychain reads and writes run asynchronously through `security -i` stdin, read back for verification and attempt to restore on mismatch |
| `src/log.ts` | JSON line logs and redaction of credentials and tokens |
| `src/control-client.ts` | HTTP control client from the CLI to the daemon, with handshake wrapper |
| `src/providers/types.ts` | Provider interface, run input and result (including images and text deltas), and token usage normalization (unreported numbers are `null`) |
| `src/providers/catalog.ts` | Provider catalog: built-in `claude`/`codex`/`antigravity` descriptors (models, Mode and Thinking options), status and capability types, plus parsing, validation and deduplication of custom ACP providers in the host `<providersFile>` (`allowedHosts`, `homeFiles`, `runtimePaths`); `command` and `env` stay on the host and never enter handshake responses or logs |
| `src/providers/errors.ts` | Provider failure classification: maps quota exhaustion, temporary rate limits, network, login and authentication, and other failures to daemon error codes and attaches a next step |
| `src/providers/claude.ts` | Claude Code provider: `@anthropic-ai/claude-agent-sdk`, the local `claude` executable, tool lock-down, isolated environment, sandbox wrapper, images, text streaming and structured output |
| `src/providers/codex.ts` | Codex provider: `codex app-server` JSON-RPC, locked permission and tool configuration, isolated `CODEX_HOME`, sandbox wrapper, approval denial, images, text streaming, outputSchema normalization and error classification |
| `src/providers/acp.ts` | ACP adapter: Antigravity (`agy acp`) and custom ACP providers; background probing and refresh, model-switch confirmation, permission denial, images and text streaming, prompted structured output, Antigravity login and environment injection, and classification of failure notices |
| `test/unit.test.ts` | Unit tests for credentials, layout migration (including harness home v3), protocol, config, state files, Host allowlist, environment cleanup and sandbox PATH, sandbox policy (tmpfs size, macOS runtime paths, disk-block write limit and entry limit, HOME/workspace/temp/provider directory accounting, asynchronous scans, cleanup when the lock is busy), `homeFiles`, schema normalization and log redaction |
| `test/network-proxy.test.ts` | Outbound proxy tests: requests of 150 KiB, 1 MiB and 5 MiB between the real forwarder and a local fake upstream, slow receives, and the Harness synchronously writing back large messages; authentication, hostname/port/method limits, private/loopback/link-local/metadata addresses after DNS resolution, rejection of embedded-IPv4 and other non-public IPv6 addresses, connecting to each resolved address, SNI matching, rejection of missing, invalid and high-bit SNI, ECH/ESNI, duplicate extensions and multiple host_name entries, concurrent connections and the various timeouts, Unix socket permissions and deny logs |
| `test/network-isolation.test.ts` | Real bubblewrap integration tests: the sandbox cannot connect to host loopback or metadata addresses, the proxy returns 407 without authentication and 403 for a hostname outside the allowlist after authentication, and the port the host listens on receives no connections |
| `test/credential-sync.test.ts` | Credential source and write-back unit tests: atomic file writes, no write when the copy is unchanged, concurrent host changes preserve the host value, rejection of symlinks/FIFOs/hard links/oversized files/invalid JSON with the host untouched, rejection when an existing account identifier changes or disappears or when a new secret is added, new account identifiers allowed, pending file and restore after a write-back failure, transient read errors keep the pending file, lock token and atomic stale reclaim with EEXIST cleanup, asynchronous macOS Keychain stdin reads and writes, read-back verification, and successful and failed restore |
| `test/mac-provider.test.ts` | macOS provider configuration tests: fake `sandbox-exec` and fake `security` verify host Keychain reads and stdin write-back, run copy mounts, `HTTPS_PROXY` with the proxy token, and the proxy port profile |
| `test/daemon-server.test.ts` | HTTP server and RunManager integration tests: authentication, rate limiting, protocol 2 handshake with catalog status and capabilities, request validation, images, NDJSON streaming, concurrency and duplicates, cancellation, timeouts, disconnects, shutdown and child process cleanup |
| `test/process-tree.test.ts` | Tests for process group termination, SIGKILL escalation, identity verification, and ChildRegistry persistence and cleanup |
| `test/codex-provider.test.ts` | A fake `codex` script drives the real provider: RPC flow, images, streaming text, approval denial, sandbox command and mounts, credential refresh write-back, structured output, 429/authentication/empty-response failure paths, and termination when workspace or provider directory writes exceed the limit |
| `test/claude-provider.test.ts` | A fake `claude` script drives the real provider: isolation flags and environment, images, streaming text, sandbox command and mounts, credential refresh write-back with concurrent changes and unchanged copies, structured output, 429/authentication/max turns, termination when workspace or provider directory writes exceed the limit, and cancellation with process cleanup |
| `test/acp-provider.test.ts` | ACP provider tests: a fake ACP agent drives Antigravity and custom ACP; probe status and refresh, model switching, images and prompted structured output, streaming text, permission denial, `providers.json` validation, `homeFiles`/`runtimePaths`/package directory mounts, Antigravity environment and failure notices |
| `test/fake-acp-agent.mjs` | Fake ACP agent: simulates `initialize`/`session/new`/`session/prompt`, config options, models, image capability, streaming messages, failure notices and probe scenarios |
| `test/fake-bwrap.ts` | Bubblewrap stand-in for tests: parses `--ro-bind` and `bind` mounts and runs the mapped sandbox command |
| `test/supervisor.test.ts` | CLI and supervisor integration: idempotent start, worker restart after a crash, status, and stop cleanup with port release |
| `THIRD_PARTY_NOTICES.md`, `LICENSE-PASEO` | Apache-2.0 license and source notice for the Paseo reference implementation |

## Protocol (version 2)

All endpoints require `Host` to be in the allowlist (`127.0.0.1`, `localhost`, `[::1]`, `host.docker.internal`) and require the daemon credential: `Authorization: Bearer <credential>` or `X-Skiplec-Daemon-Credential: <credential>`. The daemon creates the credential at `<stateDir>/credential/daemon-credential` (32 random bytes, file mode 0600, parent directory 0700), and Compose mounts the credential directory read-only. The value appears only in that file and in request headers; it is not written to logs, responses or source code.

Unauthenticated requests are rate-limited by remote address: after 10 failed authentications from the same address within 60 seconds, the daemon returns HTTP 429 `rate_limited` (with `Retry-After` and `retry_after_sec`). A successful authentication clears the failure record for that address. Requests must still pass the Host allowlist.

### Endpoints

- `GET /v1/health`: returns `ok`, `protocol_version`, `daemon` (name/title/version/pid/started_at), `provider_catalog`, `active_runs`, `max_concurrent_runs`, `listen_addresses` and `port`. health returns each provider's currently cached status and does not wait for the ACP probe to finish.
- `POST /v1/handshake`: the request is `{protocol_version, client?: {name, version, title?}}`; the response is `{protocol_version, daemon, provider_catalog, limits: {max_concurrent_runs, default_timeout_sec}}`. When `protocol_version` is not 2, the daemon returns HTTP 400 `protocol_version_mismatch` with `details` naming `daemon_protocol_version` and `client_protocol_version`. A missing or non-numeric value returns `invalid_request`. The `client` `name` and `version` are required and non-empty; `title` is optional.
- `provider_catalog`: each entry is `{id, label, extends, description?, models: [{id, label, thinking_options: [{id, label}]}], modes: [{id, label}], thinking_options: [{id, label}], status: {available, code, reason}, capabilities: {images, structured_output, streaming}}`. The array is always present and in a fixed order: the built-in `claude`, `codex` and `antigravity`, then custom providers sorted by id. The built-in descriptors are defined in `src/providers/catalog.ts`.
  - `status`: when the provider can run, `available=true`, `code=""` and `reason=""`. When it cannot run, `available=false` and `code` is `checking` (the first ACP probe has not finished), `not_installed` (the executable is missing), `not_signed_in` (a login file is missing or the probe sign-in failed), `sandbox_unavailable`, or `probe_failed`; `reason` is a user-facing next step. See [probing and refresh](#probing-and-refresh) for probe timing.
  - `capabilities`: `images` reports whether the provider accepts images. `structured_output` is `native` (the provider supports the schema natively) or `prompted` (the schema is appended to the prompt and the JSON is parsed from the reply). `streaming` reports whether text deltas are forwarded. Claude and Codex use `images=true`, `structured_output="native"` and `streaming=true`; ACP providers use `structured_output="prompted"` and `streaming=true`, while `images` depends on the ACP probe and the provider environment.
  - The `antigravity` model list is empty by default and is filled from probe results or added by the user on the settings page. The Mode and Thinking options for Claude, Codex and Antigravity are defined in `src/providers/catalog.ts`; options for custom ACP providers come from `providers.json` or probe results.
- Custom ACP provider configuration: `SKIPLEC_DAEMON_PROVIDERS_FILE` points to a JSON file (default `<stateDir>/providers.json`). A missing file means there are no custom providers; an invalid file makes the daemon fail to start. The structure is `{ "providers": { "<id>": { "extends": "acp", "label?": "...", "description?": "...", "command": "..." | ["...", "..."], "env?": {"KEY": "..."}, "allowedHosts?": ["..."], "homeFiles?": ["..."], "runtimePaths?": ["..."], "models?": [{"id": "...", "label?": "...", "thinkingOptions?": [{"id": "...", "label?": "..."}]}], "modes?": [{"id": "...", "label?": "..."}], "thinkingOptions?": [{"id": "...", "label?": "..."}] } } }`.
  - The provider id matches `^[a-z][a-z0-9-]*$` and must not duplicate a built-in id (`pi`, `claude`, `codex`, `antigravity`). `extends` accepts only `"acp"`. `label` defaults to the id. `description` is omitted when empty after trimming whitespace.
  - `command` is a non-empty string or an array of non-empty strings, normalized to an array internally; the first item is an absolute path or is resolved through the host `PATH`. `env` accepts only non-empty keys with string values and is merged into the sandbox environment. `command` and `env` stay on the host daemon only and are not written to handshake responses or logs.
  - `allowedHosts` is an array of hostnames (whitespace trimmed, lowercased, trailing dots removed; schemes, ports, wildcards and IP addresses are rejected; duplicates are merged). The per-run outbound proxy allows 443 CONNECT only to these hosts.
  - `homeFiles` is an array of paths relative to the host HOME (absolute paths, `..` escapes, NUL and backslashes are rejected). Files present when the run starts must be single-link regular files of at most 1 MiB; the daemon copies them to the same relative path in the sandbox HOME as 0600 files and skips missing files.
  - `runtimePaths` is an array of absolute paths that must not equal or contain the host HOME. Existing paths are mounted read-only at the same path inside the sandbox.
  - `models` entries have a non-empty, unique id, and `label` defaults to the id; `thinkingOptions` follows the rules below. `modes` and `thinkingOptions` entries `{id, label?}` are deduplicated by id and `label` defaults to the id. Empty `models`, `modes` or `thinkingOptions` lists are filled from probe results; non-empty ones override probe results.
  - For a complete example and what the sandbox can see, see [custom ACP](#custom-acp).
- `POST /v1/runs`: the request is `{protocol_version, provider, model, prompt, run_id?, system_prompt?, output_schema?, effort?, timeout_sec?, max_turns?, images?, stream?, client?}`.
  - `provider` is a provider id from the catalog and matches `^[a-z][a-z0-9-]*$`; an unknown provider returns `invalid_request` with the list of available providers attached. When `images` is present and the provider's `capabilities.images` is `false`, the daemon returns `capability_unsupported`.
  - `model` is a non-empty string; `prompt` is a string; `system_prompt` is a string; `output_schema` is a JSON object; `effort` is a non-empty string; `run_id` matches `[A-Za-z0-9_.:-]{1,128}`; `timeout_sec` ranges from 0.1 to 3600 (default 600, set by `SKIPLEC_DAEMON_TIMEOUT_SEC`); `max_turns` is an integer from 1 to 20 (default 1); `client` is as in the handshake.
  - `images` holds at most 20 entries, each `{media_type, data}`: `media_type` is `image/png`, `image/jpeg`, `image/webp` or `image/gif`, and `data` is non-empty base64. Images enter only the provider process memory inside the sandbox for this request and are not written to `/input`, the run directory or logs.
  - A successful request returns `{run_id, provider, model, text, structured_output?, usage, duration_ms, client_identity?, provider_meta?}`. With `stream=true`, the response is HTTP 200 `application/x-ndjson`; see [streaming responses](#streaming-responses-ndjson) for events. Validation failures and errors before the run starts still return a plain JSON error response.
- `GET /v1/runs/:id`: returns the status of a recent or active run (`running`, `completed`, `failed`, `cancelled`, `timed_out` and the error). Completed runs keep their results in memory for 1 hour, up to the 100 most recent runs; during that time the response includes `result` (the same as a successful `POST /v1/runs` response). An unknown run or one from before a daemon restart returns 404 `run_not_found`.
- `DELETE /v1/runs/:id`: cancels an active run and returns `{run_id, cancelled, status}`; the original `POST` request receives 499 `cancelled`. The daemon cancels the run when the client disconnects.

### Streaming responses (NDJSON)

With `stream=true`, once the run starts the response streams one JSON object per line, each terminated by a newline:

- `{ "type": "ping" }`: a heartbeat every 10 seconds;
- `{ "type": "text", "text": "<delta>" }`: provider text deltas, containing only the main answer text and excluding thinking and tool input;
- `{ "type": "result", ...RunResponse }`: the final result, with the same fields as a plain `POST /v1/runs` response;
- `{ "type": "error", "error": { "code": "...", "message": "...", "retryable": false } }`: a failure after the run started, after which the response ends.

### Usage

`usage` always contains the five fields `input_tokens`, `output_tokens`, `cache_read_tokens`, `cache_write_tokens` and `total_tokens`, each a number or `null`. `null` means the provider did not report the field; `0` means only that the provider reported 0. Non-negative numbers are truncated to integers. When the provider does not report `total_tokens` and reports the other four fields, the daemon fills `total_tokens` with their sum; when any field is unreported, `total_tokens` stays `null`.

### Error codes

Error responses always have the shape `{error: {code, message, retryable, details?}}`. When an HTTP 429 error carries `retry_after_sec`, the response also includes `Retry-After`.

| Error code | HTTP | Meaning |
| --- | --- | --- |
| `unauthorized` | 401 | Missing credential or credential mismatch |
| `forbidden_host` | 403 | `Host` is not in the allowlist |
| `protocol_version_mismatch` | 400 | The request `protocol_version` is not 2; `details` gives both versions |
| `invalid_request` | 400 | Invalid request body or field, unknown provider, unknown model and similar |
| `duplicate_run` | 409 | An active run already exists for `run_id` |
| `not_found` | 404 | No route matches |
| `run_not_found` | 404 | Unknown run id |
| `payload_too_large` | 413 | The request body exceeds `SKIPLEC_DAEMON_MAX_BODY_BYTES` |
| `concurrency_limit` | 429 (retryable) | The maximum number of concurrent runs is reached |
| `rate_limited` | 429 (retryable) | Unauthenticated requests from the address hit the rate limit |
| `cancelled` | 499 | The run was cancelled, the daemon shut down or the client disconnected |
| `timeout` | 504 | The run exceeded `timeout_sec` |
| `provider_rate_limited` | 429 (retryable) | The provider returned 429, rate limiting or overload |
| `provider_auth_error` | 502 | The provider rejected sign-in or authentication failed; the message asks the user to sign in again |
| `provider_quota_exhausted` | 429 | The provider quota or usage limit is exhausted; there is no automatic retry, so wait for a reset or switch models |
| `provider_permission_denied` | 502 | The provider denied a tool request; Antigravity treats any denied action as a failure |
| `provider_unavailable` | 503 | The provider executable is missing, the sandbox is unavailable or the platform is unsupported |
| `provider_error` | 502 | Other provider failures: empty reply, truncation, refusal, unknown model, write limit exceeded; network failures are marked retryable |
| `capability_unsupported` | 400 | The provider does not support the requested capability (for example images) |
| `internal` | 500 | Unexpected internal daemon error |

The order and rules for classifying provider failures live in `src/providers/errors.ts`: quota exhaustion is checked before temporary rate limiting, then network errors, then sign-in and authentication, and finally the generic `provider_error`.

## Listen addresses and container connectivity

The daemon listens on `127.0.0.1:17890` by default. When a Docker container reaches the host through `host.docker.internal`, the Linux Docker bridge `host-gateway` is the bridge gateway address (such as `172.17.0.1`), not the host loopback. `npm run -s skiplec -- daemon start` therefore does the following by default:

1. It reads `SKIPLEC_DAEMON_LISTEN` (comma-separated) as explicit listen addresses;
2. Otherwise it listens on `127.0.0.1` and, when Docker is available, probes the bridge gateway through `docker network inspect bridge` (or uses `SKIPLEC_DAEMON_DOCKER_GATEWAY` when specified) and adds that address;
3. With `SKIPLEC_DAEMON_NO_DOCKER=1` it listens only on `127.0.0.1` (used by host-side clients and tests).

When Docker is not running or the bridge gateway cannot be probed, startup prints a clear warning to stderr explaining that the daemon listens only on `127.0.0.1` and containers cannot access it, with the command to start Docker or set `SKIPLEC_DAEMON_DOCKER_GATEWAY` and restart. All listen addresses share the same Host allowlist, credential check and unauthenticated rate limit; `listen_hosts` and `listen_addresses` in `daemon.state.json` record the bound addresses. The default startup plan does not listen on `0.0.0.0`.

## Provider sandbox boundary

Each provider run starts in a per-run directory created by the daemon (`skiplec-run-*`, 0700, deleted when the run ends), and the sandbox isolates its host file system and network:

- **Linux**: uses bubblewrap (`bwrap --unshare-all --unshare-net --die-with-parent --new-session`). Only these paths are mounted in the sandbox:
  - System runtime libraries and dynamic loader configuration (read-only);
  - The provider executable and its runtime directory (read-only, mapped to the neutral path `/opt/skiplec-runtime`; when a custom ACP lives under `node_modules`, the whole package directory is mounted read-only, while other providers mount a single executable, named `harness` by default, `codex` for Codex and `agy` for Antigravity) and any host absolute paths present in `runtimePaths` (read-only, same path);
  - Task input files (read-only `/input`, holding `prompt.txt` and optional `system_prompt.txt`, file mode 0400);
  - A writable `HOME` (`/home/skiplec`) holding 0600 copies of login files that `homeFiles` copied from the host; a writable working directory (`/workspace`) and `/tmp` (tmpfs, `--size 67108864`, a 64 MiB cap);
  - The provider configuration directory (`/run/skiplec/<provider>`, holding a single 0600 login credential copy for Claude/Codex and allowed to grow with session logs), `/opt/skiplec-proxy` needed by the proxy forwarder (host Node and forwarder read-only) and the read-only loopback path `/run/skiplec/proxy`; `/proc` and `/dev` are mounted inside the sandbox, and the working directory is `/workspace`.
  - Host `$HOME`, `~/.ssh`, `~/.skiplec`, daemon credentials and logs, other user data and project directories stay outside the sandbox.
- **Write cap**: the next asynchronous scan starts 1 second after the previous scan ends. It measures usage of `HOME`, `/workspace` and the host temp directory by `st_blocks * 512`, with a default cap of 64 MiB (`SKIPLEC_DAEMON_RUN_WRITE_LIMIT_BYTES` configurable) and at most 100000 entries visited per scan. The provider configuration directory has its own cap, 256 MiB by default (`SKIPLEC_DAEMON_RUN_PROVIDER_WRITE_LIMIT_BYTES` configurable), measured by the same monitor. Exceeding either cap (including the entry limit) terminates the run and records `sandbox_write_limit_exceeded` and `provider_error`.
- **macOS**: uses `sandbox-exec` with an allow-list profile, and the per-run directory is resolved to its canonical real path (`realpath`). The profile denies by default and allows read-only access to the system paths the runtime needs (`/System/Library`, `/Library/Apple`, `/usr/bin`, `/usr/lib`, `/usr/sbin`, `/usr/share/zoneinfo`, `/bin`, `/sbin`, `/private/var/db/dyld`), the provider executable and runtime, `runtimePaths`, the task input directory and the per-run directory. Writable access is allowed to an empty `HOME` (with `homeFiles` copies), the working directory, the provider configuration directory and the temp directory (all counted by the periodic write cap). `(allow network-outbound)` allows only the loopback proxy port of this run, and `(allow mach-lookup)` lists only the Mach services the run needs (logging, preferences, TLS trustd and user directory lookup). Unit tests cover the macOS profile; verification on a real macOS machine is still pending and has to run on the user's Mac.
- **Platform support**: Linux and macOS support the provider sandbox; on other platforms, starting a run returns HTTP 503 `provider_unavailable`.
- **Network isolation and outbound proxy**: the sandbox runs in its own network namespace (Linux `--unshare-net`; the macOS profile allows only the proxy port), with no access to host loopback, private networks, link-local or cloud metadata addresses. All external access goes only through a host outbound proxy started for each run:
  - Each run generates a random `Proxy-Authorization` token and puts it in the userinfo of `HTTPS_PROXY`/`HTTP_PROXY`/`ALL_PROXY` (`http://skiplec:<token>@127.0.0.1:<port>`). The proxy requires `Proxy-Authorization: Basic` to match that token, returning 407 when it is missing or wrong, before checking the domain and port.
  - The proxy accepts only `CONNECT` (port 443) to hosts on the provider's allowed host list. `claude` allows `api.anthropic.com`, `claude.ai`, `console.anthropic.com`, `platform.claude.com`; `codex` allows `api.openai.com`, `auth.openai.com`, `chatgpt.com`; `antigravity` allows `cloudcode-pa.googleapis.com`, `daily-cloudcode-pa.googleapis.com`, `oauth2.googleapis.com`, `www.googleapis.com`, `generativelanguage.googleapis.com`, `aicode.googleapis.com`, `accounts.google.com`, plus the hostname of `AGY_LLM_GATEWAY_URL` from the host environment when it is set; a custom ACP uses `allowedHosts` from `providers.json`.
  - After resolving DNS on the host, the proxy rejects any non-public address, including loopback, private, link-local, metadata, reserved, IPv4-mapped and IPv4-embedded IPv6 prefixes (`::/96`, `::ffff:0:0/96`, `::ffff:0:0:0/96`, `64:ff9b::/96`, `64:ff9b:1::/48`, `2002::/16`, and `2001::/32`, `2001:10::/28`, `3fff::/20`, `5f00::/16`, `fec0::/10`). It tries connecting to the resolved IPs one by one in resolution order (not only the first address) to prevent DNS rebinding.
  - Once connected, the proxy buffers client data and parses the SNI in the TLS `ClientHello` byte by byte, requiring an exact match with the `CONNECT` host. A mismatched, missing, invalid or oversized SNI, or a timeout, closes the connection without forwarding any byte to the origin. A `ClientHello` carrying an `encrypted_client_hello` (`0xfe0d`) or ESNI (`0xffce`) extension, a duplicate extension type or more than one `host_name` entry is treated as invalid and closed.
  - The Linux forwarder relays bidirectionally between loopback TCP and a Unix socket. When the target write buffer is full it pauses reading from the source and resumes on `drain`. The harness's inherited stdout keeps its original blocking mode, so Codex can finish writing a JSON-RPC notification that contains an image synchronously.
  - The proxy caps concurrent sockets at 64 per run, with a 10-second request header read timeout (returns 408), a 10-second upstream connect timeout (returns 502 `upstream_timeout`), a 10-second SNI check timeout and a 5-minute tunnel idle timeout.
  - The Linux proxy listens on a 0600 Unix socket in the run directory, exposed to the in-sandbox forwarder by a read-only bind mount. The forwarder receives this run's proxy token through `--token`, listens on a dynamic loopback port inside the sandbox, and sets the proxy environment variables with userinfo plus `NODE_USE_ENV_PROXY=1` for the harness. The macOS proxy listens on a temporary host loopback port and passes the same proxy environment variables straight to the harness. ACP providers additionally set `NO_PROXY`/`no_proxy=127.0.0.1,localhost,::1`. The proxy records `network_proxy_allowed` and `network_proxy_denied` events and logs no credentials or tokens.
  - Remaining risks: the next write-cap scan starts 1 second after the previous one ends and measures disk blocks and entries, so files deleted after opening and files written and deleted between two scans are not counted; the detection window for write-then-delete is the 1-second scan interval plus one scan's duration. SNI checking blocks domain fronting that switches to another SNI after CONNECT. Continuity checking for credential writeback compares the account identifiers and secret fields present at run start; OAuth access/refresh tokens do not take part in the comparison. Claude's `.credentials.json` usually carries no account identifier, in which case continuity checking gives no protection, and JWT signatures are not verified. The proxy does not inspect TLS-encrypted payloads or the HTTP Host inside the tunnel. The harness can still send data to an allow-listed API with an API key that an attacker holds, or send its own content to that API.
- **Login credentials**: for each run, Claude and Codex copy the host login file into the run directory as a writable 0600 copy (for Claude, `~/.claude/.credentials.json`; when that file is absent on macOS, the daemon reads the Keychain item `Claude Code-credentials` on the host side with `security find-generic-password`; for Codex, `~/.codex/auth.json`). The sandbox sees only this copy and does not access the host login file, configuration directory or Keychain. Before writing back at the end of a run, the daemon opens the copy with `O_RDONLY|O_NOFOLLOW|O_NONBLOCK`, uses `fstat` to confirm a single-link regular file no larger than 1 MiB, and parses the JSON to validate the basic structure of that provider's credentials (Claude needs a non-empty `claudeAiOauth.accessToken`; Codex needs a non-empty `OPENAI_API_KEY` or a non-empty `access_token`/`refresh_token`/`id_token` in `tokens`). Symlinks, hard links, FIFOs, oversized files, non-JSON content or wrong structure record `credential_writeback_skipped`, and the daemon neither reads nor changes the host. After validation passes, the daemon compares the copy with the pre-run snapshot for account continuity: if a Claude account/organization identifier that existed at run start (`accountUuid`/`organizationUuid`, etc.) or the Codex `auth_mode`/`account_id` changed or disappeared, writeback is refused; account identifiers added by a refresh are allowed. OAuth `access_token`/`refresh_token`/`id_token` do not take part in continuity comparison (a refresh updates them); Claude's `.credentials.json` usually carries no account identifier, in which case continuity checking gives no protection; a non-empty secret field that was unset before (such as `OPENAI_API_KEY`) cannot be added, and an existing secret field cannot change. On mismatch the daemon records `credential_writeback_skipped` (`account_changed`/`new_secret_field`/`secret_changed`) and does not write to the host. The daemon then compares the host credential with the pre-run snapshot under a lock: when the copy is unchanged it writes nothing; when the host is unchanged it writes back atomically (file mode 0600 or a Keychain update); when the host was modified concurrently it keeps the host value and records `credential_writeback_skipped` (`host_changed`); a successful writeback records `credential_refreshed` (with source `file` or `keychain`). The lock file holds a random ownership token. Stale reclaim first renames the lock to a unique name, rechecks the token and mtime after the move, then deletes it; deletion on exit also happens only when the token still matches. If reclaim replaces a new lock that appeared just before the rename, it restores that lock to the lock path; when the restore hits EEXIST it deletes the reclaim file. When writeback fails or the lock times out, the refreshed copy is saved to `<stateDir>/<provider>-credential-pending.json` (0600, atomic write, logs record only the path); the run directory is still deleted and the original run result is kept, and cleanup errors are only logged without overwriting the result. Before the next run starts, the daemon first tries to recover the pending writeback: if the host still equals the original snapshot it writes back and deletes the pending file; if the host changed it keeps the host and deletes the pending file; if the host is missing it keeps the pending file. Transient read errors (such as `EMFILE`/`EIO`) keep the pending file and record `credential_pending_unreadable`; only symlinks, non-regular files, hard links, oversized files and invalid content are treated as invalid and deleted. When Claude or Codex on the host refreshes tokens on its own, it does not take this lock, so a narrow race window remains between the daemon's snapshot comparison and its writeback. Keychain writes pass the command to `security -i` on stdin so credentials never enter process command-line arguments; after writing, the daemon reads the value back and compares it with the compressed credential text, attempts to restore the original value on mismatch and reports failure, leaving the writeback flow to save a pending file. Keychain reads and writes are asynchronous child process calls that do not block the event loop.
- **ACP login files**: the host login files of Antigravity and custom ACP are copied into the sandbox HOME at run start through `homeFiles` (0600, regular single-link files no larger than 1 MiB; symlinks and hard links are rejected). When Antigravity's `.gemini/antigravity-cli/settings.json` is copied, only the `modelProvider` key is kept; `.gemini/antigravity-cli/antigravity-oauth-token` is copied verbatim. The copies are deleted with the per-run directory, and changes inside the sandbox are not written back to the host.
- **Environment variables**: only `LANG`, `LC_ALL`, `LC_CTYPE` and `TZ` are inherited. PATH uses fixed values inside the sandbox (on Linux `/usr/local/bin:/usr/bin:/bin`, plus the provider runtime directory at the front when Codex has one, and the node runtime directory at the end for an ACP runtime with a node shebang; on macOS `/usr/bin:/bin:/usr/sbin:/sbin`). The daemon then injects the sandbox `HOME`/`TMPDIR`/`TMP`/`TEMP`, the proxy environment variables and the provider's own environment (Claude: `CLAUDE_CONFIG_DIR`, `CLAUDE_AGENT_SDK_CLIENT_APP`; Codex: `CODEX_HOME`; Antigravity: `AGY_CLI_DISABLE_AUTO_UPDATE=1`, `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1`, `GODEBUG=tlsechgrease=0`, `AGY_CLI_MODEL_API_MAX_RETRIES=2` and the non-empty host `AGY_LLM_GATEWAY_*`; custom ACP: `env` key/value pairs). ACP providers also set `NO_PROXY`/`no_proxy=127.0.0.1,localhost,::1`. The host PATH and all other environment variables stay outside the sandbox.
- **Failure when unavailable**: before starting a run, the daemon resolves and probes the sandbox mechanism (`SKIPLEC_SANDBOX_BIN` takes priority; on Linux it searches `PATH`, common system paths and Codex's bundled `codex-resources/bwrap` in order; on macOS it looks for `sandbox-exec`). When the sandbox executable is missing, not executable or fails the capability probe, the run returns HTTP 503 `provider_unavailable`, with a message explaining why and noting that the daemon runs providers only inside the sandbox.

The sandbox is the first isolation layer for file system, processes and network. Tool locking and approval rejection are the second layer, and both pass through `src/policy.ts`.

## Provider behavior

### Configuration overview

| Provider | Executable | Login file | Allowed network hosts | Environment and arguments |
| --- | --- | --- | --- | --- |
| `claude` | `SKIPLEC_CLAUDE_BIN` (default `~/.local/bin/claude`) | `~/.claude/.credentials.json`; on macOS without that file, the host reads Keychain `Claude Code-credentials` | `api.anthropic.com`, `claude.ai`, `console.anthropic.com`, `platform.claude.com` | `CLAUDE_CONFIG_DIR` points to the sandbox provider configuration directory; `CLAUDE_AGENT_SDK_CLIENT_APP=skiplec-daemon/0.1.0` |
| `codex` | `SKIPLEC_CODEX_BIN` (default `~/.local/bin/codex`) | `~/.codex/auth.json` | `api.openai.com`, `auth.openai.com`, `chatgpt.com` | `CODEX_HOME` points to the sandbox provider configuration directory; starts `codex app-server` and appends `CODEX_LOCKED_ARGS` |
| `antigravity` | `SKIPLEC_AGY_BIN`, otherwise `agy` on the host `PATH`, otherwise `~/.local/bin/agy`; runs `agy acp` | `~/.gemini/antigravity-cli/antigravity-oauth-token` and `settings.json` (only `modelProvider` kept); login command `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1 agy` | `cloudcode-pa.googleapis.com`, `daily-cloudcode-pa.googleapis.com`, `oauth2.googleapis.com`, `www.googleapis.com`, `generativelanguage.googleapis.com`, `aicode.googleapis.com`, `accounts.google.com`; when `AGY_LLM_GATEWAY_URL` is set, the host of that URL is added | `AGY_CLI_DISABLE_AUTO_UPDATE=1`, `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1`, `GODEBUG=tlsechgrease=0`, `AGY_CLI_MODEL_API_MAX_RETRIES=2`; passes through non-empty host `AGY_LLM_GATEWAY_*`; `NO_PROXY` set to local loopback |
| Custom ACP | `command` in `providers.json` (absolute path or found on the host `PATH`) | Host HOME-relative paths listed in `homeFiles` (such as OpenCode's `.local/share/opencode/auth.json`) | `allowedHosts` in `providers.json` (such as `opencode.ai`, `models.opencode.ai`) | Key/value pairs in `env` of `providers.json`; `NO_PROXY` set to local loopback |

### Common policy

- Tool permissions and approval rejections are centralized in `refuseServerRequest` and `denyToolPermission` in `src/policy.ts`, and Claude and Codex only call them; ACP server requests are handled by `respondToServerRequest` in `src/providers/acp.ts`, where `session/request_permission` selects `reject_once`/`reject_always` (or replies `cancelled` when neither is present), and other server requests return the JSON-RPC error `-32601`. Logs record only events and truncated fields.
- When a tool request is denied: Antigravity declares failure-on-denial in `AcpProviderSpec.failOnDeniedActions`, so any recorded `denied_actions` fails the run with `provider_permission_denied` (even when text is also returned; the message lists the denied actions and suggests switching models or retrying); custom ACP fails with `provider_permission_denied` only when there is no answer, and with text it succeeds and records the actions in `provider_meta.denied_actions`. Empty replies, refusals (`stopReason=refusal`) and truncated output fail with `provider_error`.
- Provider run input is passed through read-only files in the sandbox (`prompt.txt` and optional `system_prompt.txt`), and the daemon passes no Skiplec credentials or user file paths; ACP providers also send the combined system prompt and prompt text through `session/prompt`. Images exist only in process memory for the run and never reach disk or logs.
- Text streaming forwards only main-answer deltas: Claude forwards text from `content_block_delta` in the main conversation, Codex forwards `item/agentMessage/delta`, and ACP forwards the text content of `agent_message_chunk`; thinking content, tool-call input and tool results are not forwarded. The daemon subscribes to and forwards deltas only when the request sets `stream=true`.

### Claude (`claude`)

Uses `@anthropic-ai/claude-agent-sdk`, with `pathToClaudeCodeExecutable` pointing to `SKIPLEC_CLAUDE_BIN` (default `~/.local/bin/claude`), and runs in the sandbox. Configuration:

- `settingSources: []`, `tools: []`, `allowedTools: []`, `disallowedTools: CLAUDE_DISALLOWED_TOOLS` (blocks shell, file read/write/search, Web, Agent/sub-agents, Skill, MCP resources and `mcp__*`, keeping only `StructuredOutput`);
- `canUseTool` always returns a denial through `denyToolPermission` and records `tool_permission_denied`;
- `permissionMode: 'default'`, `persistSession: false`, `strictMcpConfig: true`, `maxTurns` defaults to 1, `cwd` is the sandbox workspace, and `env` is the sandbox environment with `CLAUDE_CONFIG_DIR` and `CLAUDE_AGENT_SDK_CLIENT_APP=skiplec-daemon/0.1.0` injected;
- when images are present, `prompt` is built as a user message with base64 `image` content blocks and text; `system_prompt` is appended to the `claude_code` preset; `effort` is passed through as the SDK `effort`;
- the child process starts in its own process group (detached) and registers with ChildRegistry; cancellation, timeout or completion terminates the process tree;
- when `output_schema` is present, passes `outputFormat: {type: 'json_schema', schema}` with `maxTurns` of at least 5 (each StructuredOutput validation failure consumes a turn, so retries exhaust and report `error_max_structured_output_retries`), and returns `structured_output` from the result unchanged; result `is_error` or non-`success`, 429, 401 and 403 are explicitly classified into their error codes;
- when the request sets `stream=true`, enables `includePartialMessages` and forwards only `text_delta` whose `parent_tool_use_id` is empty; `provider_meta` records init information, `subtype`, `num_turns` and `protocol_version`.

### Codex (`codex`)

Starts `codex app-server` (JSON-RPC over stdio, newline-delimited), wrapped by the sandbox. Inside the sandbox `CODEX_HOME` points to the per-run writable configuration directory `/run/skiplec/codex` (holding a 0600 run copy of `~/.codex/auth.json`), separate from the sandbox workspace. Startup arguments `CODEX_LOCKED_ARGS` disable tools such as `shell_tool`, `unified_exec`, `view_image`, `browser_use`, `computer_use`, `apps`, `plugins`, `multi_agent`, `image_generation` and `skill_search`, and lock the permission configuration:

- `permissions.skiplec-outline.extends=":read-only"`, `permissions.skiplec-outline.filesystem={"/"="deny"}` and `default_permissions="skiplec-outline"`;
- `thread/start` uses `approvalPolicy: 'on-request'`, `approvalsReviewer: 'user'`, `permissions: 'skiplec-outline'`, `ephemeral: true`, `cwd: /workspace`, and `developerInstructions` from `system_prompt`;
- `turn/start` passes `input` (prompt text and `data:<media_type>;base64,...` images), `effort`, and the normalized `outputSchema`.

All server requests go through `refuseServerRequest`:

- `item/commandExecution/requestApproval` and `item/fileChange/requestApproval` → `{decision: 'decline'}` and record `tool_permission_denied`;
- legacy `execCommandApproval` and `applyPatchApproval` → `{decision: {denied: {rejection: ...}}}`;
- `mcpServer/elicitation/request` → `{action: 'decline', content: null}`;
- `item/tool/requestUserInput`, `tool/requestUserInput` and all other server requests → JSON-RPC error `-32001`.

`outputSchema` is recursively filled in with `additionalProperties: false` and `required` by `normalizeCodexOutputSchema` (ported from Paseo, see THIRD_PARTY_NOTICES); a non-object root or `additionalProperties: true` returns 400 `invalid_request`. When an `outputSchema` is present, the daemon tries JSON.parse on the final `agentMessage` and fills `structured_output`; when the text is not JSON, it keeps `text` and does not fabricate `structured_output`. Text deltas from `item/agentMessage/delta` are forwarded through `onText`. `failed` in `turn/completed` and `codexErrorInfo` in `error` notifications (including `rateLimitExceeded`, `httpStatusCode: 429` and `unauthorized`) are classified into the matching errors. Usage is read from `last` in `thread/tokenUsage/updated`, and `input_tokens` is `inputTokens` minus cache reads and writes; unreported fields are `null`. `provider_meta` records `approval_policy`, `approvals_reviewer`, `permissions`, `instruction_sources`, `thread_id`, `turn_id` and `model`.

### Antigravity (`antigravity`)

Antigravity starts `agy acp` through the ACP adapter (`SKIPLEC_AGY_BIN` takes priority, otherwise `agy` on the host `PATH`, otherwise `~/.local/bin/agy`), and runs in the sandbox. Login and environment:

- The sandbox cannot read the system keychain, so host login uses `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1 agy` to log in and write the token to a file; the daemon always sets `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1` in the sandbox, and copies `~/.gemini/antigravity-cli/antigravity-oauth-token` and a `settings.json` that keeps only the `modelProvider` key into the sandbox HOME. When not signed in, the status is `not_signed_in`, with a prompt to run the command above and retry.
- `AGY_CLI_DISABLE_AUTO_UPDATE=1` turns off auto-update inside the sandbox.
- `GODEBUG=tlsechgrease=0`: Go TLS GREASE adds a placeholder ECH extension, and the sandbox outbound proxy rejects ECH; setting this lets model requests connect.
- `AGY_CLI_MODEL_API_MAX_RETRIES=2`: caps the retry budget for failed model requests at about 13 seconds; the default retry budget exceeds 80 seconds.
- Non-empty host `AGY_LLM_GATEWAY_*` environment variables can be set to use your own model gateway; the host of `AGY_LLM_GATEWAY_URL` is added to the provider's outbound proxy allow list automatically. When `AGY_LLM_GATEWAY_URL` is configured, `agy` sends only a text placeholder for images to the model, so the provider declares `capabilities.images=false` and requests with images return `capability_unsupported` before the run; without a gateway, `images` takes the capability reported by the ACP `initialize`.
- Verified scope: tested through the SoC gateway; the Google account login path still needs verification on a real Google account.
- The model list and thinking options come from background ACP probing (`describe()` leaves the list empty so users can add models); modes are the built-in `default`, `plan`, `accept-edits` and `auto`.
- When a model request fails, `agy` may send `\n⚠ <message>\n` as an ordinary answer and finish normally. When the last paragraph is such a whole-block notification and the `session/prompt` result has no usage report, the daemon treats it as a failure: the notification is excluded from the streamed text and final answer, and the text is classified into quota exhausted, rate limiting, login, network and other errors; a login failure also marks the provider status `not_signed_in`.
- A denied permission request is treated as a failure: when `agy` denies any tool operation, the run fails with `provider_permission_denied` (even with a text answer), and the message lists the denied actions and suggests switching models or retrying; streaming requests end with an `error` event and produce no `result`.

### Custom ACP

Providers with `extends: "acp"` in `providers.json` share the ACP adapter in `src/providers/acp.ts` with Antigravity:

- Probing uses `initialize` and `session/new` inside the sandbox to learn availability, image capability, models, modes and thinking options; `model` switching runs through `session/set_config_option` (`category=model`) or `session/set_model` and checks the returned current model; a failed switch or a model outside the available list fails with `provider_error`.
- `effort` matches the id or label of a `thought_level` configuration option and is set through `session/set_config_option`; `provider_meta.effort_applied` records whether it took effect.
- The prompt combines an instruction that this session has no tools and should answer directly, `system_prompt`, `prompt` and (when `output_schema` is present) the JSON Schema output requirement; images are sent as ACP `image` blocks with `session/prompt`.
- `stopReason` must be `end_turn`; `refusal`, `max_tokens`, `max_turn_requests` or any other value fails with `provider_error`. When there is no text answer and a tool request was denied, it fails with `provider_permission_denied`.
- Structured output is prompted: the daemon parses JSON from the answer or a fenced JSON block and fills `structured_output` when parsing succeeds; otherwise it keeps `text` and does not fabricate `structured_output`. `provider_meta` records `effort_applied`, `session_id`, `model`, `stop_reason` and `denied_actions`.
- The ACP process receives `session/cancel` on cancellation, and the daemon also terminates the process tree; when the write cap monitor triggers, the run fails immediately and terminates the process.

A complete `providers.json` example using OpenCode:

```json
{
  "providers": {
    "opencode": {
      "extends": "acp",
      "label": "OpenCode",
      "description": "Host OpenCode agent over ACP",
      "command": ["opencode", "acp"],
      "env": {},
      "allowedHosts": ["opencode.ai", "models.opencode.ai"],
      "homeFiles": [".local/share/opencode/auth.json"],
      "runtimePaths": [],
      "models": [],
      "modes": [],
      "thinkingOptions": []
    }
  }
}
```

What the sandbox can see:

- Provider executable: when `command[0]` is an absolute path, that path is used; otherwise the executable is found on the host `PATH`. When the real path is under `node_modules`, the whole package directory is mounted read-only and the executable runs from its path inside it; otherwise only the executable itself is mounted read-only (Linux maps it to `/opt/skiplec-runtime/harness`). When a script's shebang uses node, the directory of the host Node runtime is added to the sandbox PATH.
- Host paths listed in `runtimePaths` (read-only, mounted at the same path) and copies of host HOME-relative paths listed in `homeFiles` (0600, written to the same relative path in the sandbox HOME).
- Read-only `/input` (`prompt.txt`, `system_prompt.txt`), an empty writable workspace `/workspace`, tmpfs `/tmp` (64 MiB), a writable provider configuration directory `/run/skiplec/<id>`, and the proxy forwarder directory.
- Other content of the host HOME, project directories, `~/.skiplec` and daemon credentials and logs stay outside the sandbox; login copies staged into the sandbox HOME are deleted with the run directory and are not written back to the host.
- Network access goes only through the outbound proxy to port 443 on hosts in `allowedHosts`; requests to unlisted hosts are rejected.

## Probing and refresh

- The status of Claude and Codex is computed synchronously on every handshake, health check and `describe()` before starting a run: it checks the executable, the login file (on macOS, Claude skips the file check because the host Keychain provides the credentials) and sandbox availability; sandbox capability probe results are cached in the process. They do not start a child process to probe.
- Antigravity and custom ACP use background probing: the daemon starts the first probe as soon as it creates the provider; each `describe()` (handshake, health, before starting a run) triggers a new probe when the status is still the initial `checking` or the cache is older than the refresh interval. Available status refreshes every 5 minutes, unavailable status retries every 15 seconds, and concurrent calls share one probe.
- `checking` is the default status of an ACP provider before its first probe ends: `available=false`, `code="checking"`, `reason` suggests retrying later, and the capabilities are `images=false`, `structured_output="prompted"`, `streaming=true`. Handshake and health return the current cached status immediately without waiting for the probe to finish.
- Probes run in a separate one-time sandbox with a 20-second timeout; on success the status becomes available with the probed models, modes, thinking options and image capability. A missing executable is `not_installed`, an unavailable sandbox is `sandbox_unavailable`, failed login authentication is `not_signed_in`, and other probe failures (including timeouts and process exits) are `probe_failed`. When the daemon shuts down, it aborts active probes and terminates probe processes.

## Lifecycle

- The supervisor writes `<stateDir>/daemon.pid`; the worker writes `supervisor_pid`/`worker_pid`, process identity fingerprints, the actual port and the listen address to `daemon.state.json` (0600).
- When the worker exits (crash or killed), the supervisor first calls `reapRecordedChildren` to clean up the previously recorded provider process groups, then restarts with exponential backoff starting at 300 ms and capped at 5 s.
- Before stopping the daemon and cleaning up recorded child processes, the CLI verifies the recorded process identity against the `/proc/<pid>/stat` start time and cmdline (falling back to `ps -p <pid> -o lstart=,command=` when `/proc` cannot be read) and sends a signal only when the identity matches; registry entries without an identity record skip signaling.
- `stop` ends the supervisor and worker: it first confirms the worker through `worker_pid` and its identity in `daemon.state.json`; when state is missing or stale, it handshakes on the port with local credentials, takes `daemon.pid` from the response and verifies through `readProcessIdentity` that it is the daemon worker script. It reports stopped only after confirming the process exited and this daemon no longer answers on the port; when that cannot be achieved, it prints the reason and exits non-zero. When an unrelated program holds the port, it says so plainly and sends it no signal.
- `start` likewise finds and stops an orphaned old worker before cleaning up the pid and state files, then starts; when an unrelated program holds the port, it prints a hint and exits non-zero. `status` reports accurately when only the worker remains and suggests running `stop`.
- On SIGTERM/SIGINT, the supervisor tells the worker to stop gracefully: the server stops accepting new connections, `RunManager.shutdown()` aborts all active runs and gives clients a 499 `cancelled` response, then the server closes remaining connections; the daemon terminates active ChildRegistry process groups and clears the registry, aborts ACP probes and cleans up probe processes, and the state and pid files are then removed.
- Cancellation of a single run (DELETE or client disconnect) and timeouts (timer abort) trigger the AbortController; the provider's finally block and RunManager cleanup both terminate the process group.

## Layout migration

On the first start, `npm run -s skiplec -- daemon start` (and starting the worker directly) runs two one-time layout migrations in order:

- The credential layout migration writes a 0600 marker `<stateDir>/layout-migration-v2.json`: it moves `<stateDir>/daemon-credential` to `<stateDir>/credential/daemon-credential` (or the path set by `SKIPLEC_DAEMON_CREDENTIAL_FILE`), keeps the original credential value, and sets the file to 0600 and the directory to 0700. When a valid new credential already exists, it keeps the new credential and deletes the old file. It also deletes `<stateDir>/empty-cwd`.
- The harness home migration writes a 0600 marker `<stateDir>/layout-migration-v3.json` (`version: 3`, `provider_credentials: per-run-copy`): it removes the daemon-managed `<stateDir>/claude-home` and `<stateDir>/codex-home` directories.
- Each migration is skipped when its marker exists. An interrupted migration has no marker, and the next start completes the remaining steps idempotently.

## CLI and configuration

The host needs Node ≥ 22.18 and only Node and npm (no dependency install at the repository root is needed):

```bash
npm run -s skiplec -- daemon start [--port 17890]
npm run -s skiplec -- daemon status
npm run -s skiplec -- daemon stop
```

`scripts/skiplec/daemon.ts` calls agent-connector/dist/cli.js: `start` first runs `npm --prefix agent-connector install` when `agent-connector/node_modules` is missing or `package-lock.json` is newer than `node_modules/.package-lock.json`, and then runs `npm --prefix agent-connector run build` on each start. `stop` and `status` use `dist/cli.js` directly when it exists and install and build it only when it is missing. When an older daemon version is still running after an upgrade, the new CLI's `start`/`status` reports from the handshake response that the running daemon is an older version (including its protocol version) and gives the steps to run `npm run -s skiplec -- daemon stop` and then `start`. The new `stop` stops an older daemon version.

| Environment variable | Default | Purpose |
| --- | --- | --- |
| `SKIPLEC_DAEMON_STATE_DIR` | `~/.skiplec` | Root directory for the pid, state and children files, logs, the credential directory and layout migration markers |
| `SKIPLEC_DAEMON_CREDENTIAL_FILE` | `<stateDir>/credential/daemon-credential` | Client credential file path (0600, parent directory 0700) |
| `SKIPLEC_DAEMON_PROVIDERS_FILE` | `<stateDir>/providers.json` | Custom ACP provider configuration file (may be absent; `command`/`env` stay on the host) |
| `SKIPLEC_DAEMON_PORT` | `17890` | Default port; the CLI `--port` overrides it |
| `SKIPLEC_DAEMON_LISTEN` | `127.0.0.1` (start adds the Docker bridge gateway automatically) | Comma-separated listen addresses |
| `SKIPLEC_DAEMON_NO_DOCKER` | Unset | When `1`, listen only on loopback |
| `SKIPLEC_DAEMON_DOCKER_GATEWAY` | Auto-detected | Specify the bridge gateway |
| `SKIPLEC_DAEMON_MAX_CONCURRENCY` | `2` | Maximum number of concurrent runs |
| `SKIPLEC_DAEMON_TIMEOUT_SEC` | `600` | Default run timeout |
| `SKIPLEC_DAEMON_MAX_BODY_BYTES` | `16777216` | HTTP body limit |
| `SKIPLEC_DAEMON_RUN_WRITE_LIMIT_BYTES` | `67108864` | Disk usage cap for writes to HOME, the workspace and the temp directory in each run (64 MiB) |
| `SKIPLEC_DAEMON_RUN_PROVIDER_WRITE_LIMIT_BYTES` | `268435456` | Disk usage cap for writes to the provider configuration directory in each run (256 MiB) |
| `SKIPLEC_CLAUDE_BIN` | `~/.local/bin/claude` | Claude Code executable |
| `SKIPLEC_CODEX_BIN` | `~/.local/bin/codex` | Codex executable |
| `SKIPLEC_AGY_BIN` | `agy` on the host `PATH`, otherwise `~/.local/bin/agy` | Antigravity executable |
| `SKIPLEC_SANDBOX_BIN` | Auto-detected | Specify the bubblewrap / sandbox-exec path |

## Backend integration

- The backend protocol client is `backend/app/llm/daemon_client.py`; external agent source parsing is in `backend/app/llm/model_source.py`, and the gateway protocol adapter is `backend/app/gateway/agent_provider.py`. For details see [llm README](../backend/app/llm/README.md); for feature scope and usage rules see [the external agent provider section of local-mode](../docs/local-mode.md).
- On the self-hosted edition, the external agent source string is `agent:<provider_id>`, which calls the daemon's `POST /v1/runs` through the gateway `agent_daemon` protocol adapter with no endpoint or profile. Capabilities decide which features can select an external provider: text requests (chaptered outline, single-note generation, enrichment and other `Capability.CHAT` requests) can all use an external provider; image features require the provider's `capabilities.images`; chaptered writing that needs a tool loop and Chat use the built-in `pi`. Dispatch and the gateway check capabilities and return an `AgentProviderError` with the reason.
- Errors and cancellations from an external provider are attributed as-is to the source the user selected: a request or retry never switches to another provider. When the daemon's concurrency limit is full (`concurrency_limit`), the gateway waits within the timeout and then retries. A call writes one `usage_events` row with amount 0 and no `token_transactions` row. Token counts the provider did not report are stored as NULL, and the page shows them as “—”.
- When chaptered generation uses an external provider to produce the `OutlineDraft` outline, the daemon receives `output_schema` (the `OutlineDraft` JSON Schema), `system_prompt` (including the data marking rules) and the slide text organized in a JSON data envelope. The request must also pass `chapter_model` (optionally `chapter_provider`), and the built-in `pi` writes the chapters from the outline. `/generate-note` and `single` mode also accept an external agent source and generate through the single-note path. [Enrichment](../backend/app/document_parsing/README.md#note-generation-api) passes `provider` and a non-empty `model`; transcript alignment, chapter enrichment and the extra section all run on that source.
- Backend connection environment variables: `SKIPLEC_DAEMON_URL` (default `http://host.docker.internal:17890`), `SKIPLEC_DAEMON_CREDENTIAL_FILE` (default `/run/skiplec-daemon/daemon-credential`) and `SKIPLEC_DAEMON_RUN_TIMEOUT_SEC` (default `600`). `docker-compose.local.yml` sets `extra_hosts: host.docker.internal:host-gateway` for the backend and worker and mounts `${HOME}/.skiplec/credential` read-only at `/run/skiplec-daemon`. Compose creates the credential directory for the local stack, and `migrate` hands it to the checkout directory owner through `claim_credential_dir.sh` and sets it to 0700, so the base stack starts even when the daemon is not configured. `npm run -s skiplec -- daemon start` creates the 0600 credential file in that directory; when the credential file is missing, the backend explicitly reports that the daemon is not configured.
- When the daemon is not running, the backend error message includes the connection address and the startup hint `npm run -s skiplec -- daemon start`. HTTP 429, handshake version mismatch, a missing or rejected credential, timeouts, cancellation, and provider quota and login errors all map to explicit errors. Cancellation travels through `DELETE /v1/runs/{run_id}`; on `run_not_found`, the backend retries until the cancellation is delivered or the request ends.

## Verification

```bash
cd agent-connector
npm test                 # tsc build + tsc test + node --test (including real bubblewrap network isolation tests)
npm run typecheck
cd ..
./node_modules/.bin/vitest run scripts/skiplec-cli.test.ts
./node_modules/.bin/tsc --noEmit -p tsconfig.ci.json
python3 scripts/check_docs.py
```

The unit and integration tests use fake `claude`/`codex`/ACP executables, fake bubblewrap/sandbox-exec and a fake `security`, and include one network isolation test case that uses real bubblewrap (host loopback and metadata addresses are unreachable, the proxy returns 407 without authentication, and a non-allowlisted hostname returns 403 after authentication), with no external network access. The tests also cover the protocol 2 handshake and catalog status/capabilities, images and NDJSON streaming, ACP probing and refresh, model switching, prompted structured output, the Antigravity environment and failure notices, `providers.json` validation, proxy authentication/SNI/resource limits, safe reading of credential copies, write-back continuity, pending write-back, Keychain read-back and restore, the write caps for the run and provider directories, the scan entry cap and asynchronous scans.
