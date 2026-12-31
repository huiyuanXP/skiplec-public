#!/usr/bin/env bash

set -euo pipefail

# The cases below assert ci.sh's default restore behaviour with a mocked docker,
# so a caller's opt-out must stay out of them.
unset SKIPLEC_RESTORE_LOCAL_AFTER_TESTS
# The backend cases take a test slot; keep them away from the machine's real ones.
SKIPLEC_SLOT_DIR="$(mktemp -d)"
export SKIPLEC_SLOT_DIR

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
BACKEND_DOCKERFILE="$ROOT_DIR/deploy/Dockerfile.backend"
ROOT_DOCKERIGNORE="$ROOT_DIR/.dockerignore"
FRONTEND_DOCKERIGNORE="$ROOT_DIR/deploy/Dockerfile.frontend.dockerignore"
FRONTEND_SMOKE="$ROOT_DIR/scripts/smoke-frontend-image.sh"
TMP_DIR="$(mktemp -d)"
trap 'rm -rf "$TMP_DIR" "$SKIPLEC_SLOT_DIR"' EXIT

# Load the public entrypoint alone even in a maintainer checkout.
mkdir -p "$TMP_DIR/public/scripts"
cp "$ROOT_DIR/scripts/"{ci,backend-test,heavy}.sh "$TMP_DIR/public/scripts/"
# shellcheck source=../ci.sh
source "$TMP_DIR/public/scripts/ci.sh"
ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
CALLS_FILE="$TMP_DIR/calls"

record_stage() {
  printf '%s\n' "$1" >>"$CALLS_FILE"
}

hosted_backend_calls="$({
  docker_build() { printf 'buildx:%s\n' "$*"; }
  run_parallel_jobs() { printf 'jobs:%s\n' "$*"; }
  test_compose() { printf 'compose:%s\n' "$*"; }
  GITHUB_ACTIONS=true stage_backend
})"
if ! grep -Fq -- 'buildx:skiplec-ci:backend-test --target test' <<<"$hosted_backend_calls" \
  || ! grep -Fq -- 'compose:up -d redis-test' <<<"$hosted_backend_calls" \
  || ! grep -Fq -- 'jobs:backend backend_pytest backend_ruff backend_mypy backend_boundaries backend_pip_check backend_worker_smoke' <<<"$hosted_backend_calls"; then
  echo "expected hosted backend stage to build the cached test target and start redis before checks" >&2
  exit 1
fi
backend_boundaries_source="$(declare -f backend_boundaries)"
if ! grep -Fq -- 'lint-imports --no-cache' <<<"$backend_boundaries_source"; then
  echo "expected backend CI to check the import boundaries without writing a cache" >&2
  exit 1
fi
backend_pip_check_source="$(declare -f backend_pip_check)"
if ! grep -Fq -- 'python -m pip check' <<<"$backend_pip_check_source"; then
  echo "expected backend CI to check installed dependency metadata" >&2
  exit 1
fi
backend_worker_smoke_source="$(declare -f backend_worker_smoke)"
if ! grep -Fq -- 'from app.core.celery_app import celery_app' <<<"$backend_worker_smoke_source" \
  || ! grep -Fq -- 'connection_for_read' <<<"$backend_worker_smoke_source" \
  || ! grep -Fq -- 'ensure_connection' <<<"$backend_worker_smoke_source"; then
  echo "expected backend CI to connect the Celery app over the Redis transport" >&2
  exit 1
fi
if [[ "$(grep -c '^buildx:' <<<"$hosted_backend_calls")" -ne 1 ]]; then
  echo "expected hosted backend stage to build only the backend test image; object storage is pulled" >&2
  exit 1
fi

cache_scopes="$({
  docker_buildx_with_retry() { printf 'buildx:%s\n' "$*"; }
  docker() { printf 'inspect:%s\n' "$*"; }
  GITHUB_ACTIONS=true docker_build "$CI_IMAGES:backend" --target production .
  GITHUB_ACTIONS=true docker_build "skiplec-ci:backend-test" --target test .
})"
if ! grep -Fq -- '--cache-from type=gha,scope=skiplec-ci-backend --cache-to type=gha,mode=max,scope=skiplec-ci-backend' <<<"$cache_scopes" \
  || ! grep -Fq -- '--cache-from type=gha,scope=skiplec-ci-backend-test --cache-to type=gha,mode=max,scope=skiplec-ci-backend-test' <<<"$cache_scopes"; then
  echo "expected hosted container builds to keep stable GitHub Actions cache scopes with per-run image tags" >&2
  exit 1
fi

if ! grep -Fq -- 'BACKEND_PARALLEL_ARGS' <<<"$(declare -f backend_pytest)" || [[ "${BACKEND_PARALLEL_ARGS[0]}" != -n ]]; then
  echo "expected backend CI to run pytest in parallel workers" >&2
  exit 1
fi

local_backend_calls="$({
  docker() {
    if [[ "$1" == "inspect" ]]; then
      printf 'deploy'
      return
    fi
    printf 'docker:%s\n' "$*"
  }
  run_parallel_jobs() { printf 'jobs:%s\n' "$*"; }
  GITHUB_ACTIONS= stage_backend
})"
if ! grep -Fq -- 'docker:compose' <<<"$local_backend_calls" \
  || ! grep -Fq -- '--project-name skiplec-test' <<<"$local_backend_calls" \
  || ! grep -Fq -- 'build backend-test' <<<"$local_backend_calls" \
  || ! grep -Fq -- 'up -d db-test object-storage-test redis-test createbuckets-test' <<<"$local_backend_calls" \
  || ! grep -Fq -- 'down --remove-orphans' <<<"$local_backend_calls" \
  || ! grep -Fq -- '--project-name deploy' <<<"$local_backend_calls" \
  || ! grep -Fq -- 'docker-compose.local-dev.yml up -d' <<<"$local_backend_calls"; then
  echo "expected local backend tests to migrate the legacy local app before restoring it" >&2
  exit 1
fi
local_restore_call="$(grep -F -- 'docker-compose.local-dev.yml up -d' <<<"$local_backend_calls" || true)"
if [[ "$local_restore_call" != *"docker-compose.local.yml -f"* \
  || "$local_restore_call" != *"docker-compose.local-dev.yml up -d"* ]]; then
  echo "expected local restore to use docker-compose.local.yml and docker-compose.local-dev.yml, got: $local_restore_call" >&2
  exit 1
fi

first_test_down_line="$(grep -Fn -- 'down --remove-orphans' <<<"$local_backend_calls" | head -1 | cut -d: -f1)"
test_build_line="$(grep -Fn -- 'build backend-test' <<<"$local_backend_calls" | head -1 | cut -d: -f1)"
test_down_count="$(grep -Fc -- 'down --remove-orphans' <<<"$local_backend_calls")"
if [[ -z "$first_test_down_line" || -z "$test_build_line" \
  || "$first_test_down_line" -ge "$test_build_line" \
  || "$test_down_count" -lt 2 ]]; then
  echo "expected local backend tests to remove stale test state before building and after checks" >&2
  exit 1
fi

SIGNAL_CLEANUP_FILE="$TMP_DIR/signal-cleanup"
if (
  backend_test_stack_exists() { return 1; }
  cleanup_backend_test_stack() { printf 'cleaned\n' >"$SIGNAL_CLEANUP_FILE"; }
  BACKEND_TEST_LIFECYCLE_REQUESTED=true
  terminate_children 143
); then
  echo "expected signal cleanup to retain the requested failure status" >&2
  exit 1
else
  signal_status="$?"
fi
if [[ "$signal_status" -ne 143 || "$(cat "$SIGNAL_CLEANUP_FILE" 2>/dev/null)" != "cleaned" ]]; then
  echo "expected an interrupted test stack to be removed before exit" >&2
  exit 1
fi

scenario_calls="$({
  acquire_slot() { printf 'slot:%s\n' "$*"; }
  node() { printf '%s:node %s\n' "$PWD" "$*"; return 2; }
  cd "$TMP_DIR"
  run_requested_stage scenarios || printf 'exit:%s\n' "$?"
})"
expected_scenario_calls="$(printf '%s\n' "slot:FRONTEND $WORKBENCH_GROUP_PEAK_MB" \
  "$ROOT_DIR:node e2e/workbench-repeat.mjs" 'exit:2')"
if [[ "$scenario_calls" != "$expected_scenario_calls" ]]; then
  echo "expected scenarios to reserve one group, run from the root and preserve the exit code" >&2
  printf '%s\n' "$scenario_calls" >&2
  exit 1
fi

frontend_calls="$({
  acquire_slot() { printf 'slot:%s\n' "$*"; }
  run_parallel_jobs() { printf 'jobs:%s\n' "$*"; }
  frontend_chat_model_smoke() { printf 'chat-model-smoke\n'; }
  frontend_pdf_smoke() { printf 'pdf-smoke\n'; }
  frontend_offline_note_smoke() { printf 'offline-note-smoke\n'; }
  getconf() { printf '24\n'; }
  slot_parts() { [[ "$*" == "3 $WORKBENCH_GROUP_PEAK_MB" ]] && printf '3\n'; }
  npm() {
    printf '%s\n' "$*" >>"$TMP_DIR/workbench-calls"
    if [[ "$5" == 2/3 ]]; then
      printf 'Workbench smoke failed: chat\n' >&2
      return 1
    fi
  }
  frontend_toolbar_account_smoke() { printf 'toolbar-account-smoke\n'; }
  stage_frontend 2>"$TMP_DIR/frontend-errors" && printf 'unexpected success\n' || printf 'failed\n'
})"
expected_frontend_calls="$(printf '%s\n' \
  "slot:FRONTEND $FRONTEND_PEAK_MB" \
  'jobs:frontend frontend_eslint frontend_types frontend_tests' \
  chat-model-smoke pdf-smoke offline-note-smoke \
  '[workbench 1/3] PASS' '[workbench 3/3] PASS' toolbar-account-smoke failed)"
if [[ "$frontend_calls" != "$expected_frontend_calls" ]]; then
  echo "expected the stage to finish all groups and toolbar-account before reporting failure" >&2
  printf '%s\n' "$frontend_calls" >&2
  cat "$TMP_DIR/frontend-errors" >&2
  exit 1
fi
if [[ "$(sort "$TMP_DIR/workbench-calls")" != "$(printf 'run test:workbench-smoke -- --group %s/3\n' 1 2 3)" ]]; then
  echo "expected one workbench command per group" >&2
  cat "$TMP_DIR/workbench-calls" >&2
  exit 1
fi
if ! grep -Fxq 'Workbench smoke failed: chat' "$TMP_DIR/frontend-errors" \
  || ! grep -Fxq '[workbench 2/3] FAIL' "$TMP_DIR/frontend-errors"; then
  echo "expected both the original failure line and the failed group on stderr" >&2
  cat "$TMP_DIR/frontend-errors" >&2
  exit 1
fi
if grep -Fq -- '--built' "$TMP_DIR/workbench-calls"; then
  echo "expected the local frontend stage to run workbench smoke without --built" >&2
  exit 1
fi

browser_calls="$({
  acquire_slot() { printf 'slot:%s\n' "$*"; }
  frontend_chat_model_smoke() { printf 'chat-model-smoke\n'; }
  frontend_pdf_smoke() { printf 'pdf-smoke\n'; }
  frontend_offline_note_smoke() { printf 'offline-note-smoke\n'; }
  getconf() { printf '24\n'; }
  slot_parts() { [[ "$*" == "3 $WORKBENCH_GROUP_PEAK_MB" ]] && printf '3\n'; }
  npm() { printf '%s\n' "$*" >>"$TMP_DIR/browser-workbench-calls"; }
  frontend_toolbar_account_smoke() { printf 'toolbar-account-smoke\n'; }
  stage_frontend_browser
})"
expected_browser_calls="$(printf '%s\n' \
  "slot:FRONTEND $FRONTEND_PEAK_MB" \
  chat-model-smoke pdf-smoke offline-note-smoke \
  '[workbench 1/3] PASS' '[workbench 2/3] PASS' '[workbench 3/3] PASS' toolbar-account-smoke)"
if [[ "$browser_calls" != "$expected_browser_calls" ]]; then
  echo "expected the browser stage to run the browser smokes in the shared order" >&2
  printf '%s\n' "$browser_calls" >&2
  exit 1
fi
if [[ "$(sort "$TMP_DIR/browser-workbench-calls")" != "$(printf 'run test:workbench-smoke -- --group %s/3 --built\n' 1 2 3)" ]]; then
  echo "expected the browser stage to run workbench smoke against the production build" >&2
  cat "$TMP_DIR/browser-workbench-calls" >&2
  exit 1
fi

unit_out="$TMP_DIR/unit-out"
unit_errors="$TMP_DIR/unit-errors"
unit_status="$TMP_DIR/unit-status"
unit_release="$TMP_DIR/unit-release"
rm -f "$unit_out" "$unit_errors" "$unit_status" "$unit_release"
(
  unset VITEST_MAX_THREADS VITEST_MIN_THREADS
  acquire_slot() { printf 'slot:%s\n' "$*"; }
  run_parallel_jobs() { printf 'jobs:%s\n' "$*"; return 1; }
  getconf() { printf '2\n'; }
  npm() {
    printf 'vitest max=%s min=%s args=%s\n' "$VITEST_MAX_THREADS" "$VITEST_MIN_THREADS" "$*"
    while [[ ! -e "$unit_release" ]]; do sleep 0.05; done
    printf 'vitest failure line\n' >&2
    return 3
  }
  stage_frontend_unit || printf 'failed:%s\n' "$?" >"$unit_status"
) >"$unit_out" 2>"$unit_errors" &
unit_pid=$!
unit_live=false
for _ in $(seq 1 100); do
  if grep -Fq 'vitest max=' "$unit_out" 2>/dev/null; then
    unit_live=true
    break
  fi
  sleep 0.05
done
if [[ "$unit_live" != true || -e "$unit_status" ]]; then
  echo "expected the unit stage to stream Vitest output while it runs" >&2
  kill "$unit_pid" 2>/dev/null || true
  wait "$unit_pid" 2>/dev/null || true
  exit 1
fi
touch "$unit_release"
wait "$unit_pid" || true
if [[ "$(cat "$unit_status" 2>/dev/null)" != 'failed:3' ]]; then
  echo "expected the unit stage to fail after lint failed and Vitest still ran" >&2
  cat "$unit_status" 2>/dev/null >&2
  exit 1
fi
expected_unit_out="$(printf '%s\n' \
  "slot:FRONTEND $FRONTEND_PEAK_MB" \
  'jobs:frontend-unit frontend_eslint frontend_types' \
  'vitest max=2 min=1 args=test -- --coverage --reporter=default --reporter=./scripts/vitestProgress.ts')"
if [[ "$(cat "$unit_out")" != "$expected_unit_out" ]]; then
  echo "expected the unit stage to run Vitest with coverage, progress and one worker per core" >&2
  cat "$unit_out" >&2
  exit 1
fi
if ! grep -Fxq 'vitest failure line' "$unit_errors"; then
  echo "expected Vitest failures to reach stderr" >&2
  cat "$unit_errors" >&2
  exit 1
fi
unit_env="$({
  unset VITEST_MAX_THREADS VITEST_MIN_THREADS
  getconf() { printf '2\n'; }
  npm() { printf 'max=%s min=%s\n' "$VITEST_MAX_THREADS" "$VITEST_MIN_THREADS"; }
  VITEST_MAX_THREADS=5 VITEST_MIN_THREADS=3 frontend_unit_tests
})"
if [[ "$unit_env" != 'max=5 min=3' ]]; then
  echo "expected existing Vitest thread settings to win over the runner defaults" >&2
  printf '%s\n' "$unit_env" >&2
  exit 1
fi

for cpu_limit in 2:1 11:2; do
  single_group="$({
    getconf() { printf '%s\n' "${cpu_limit%:*}"; }
    slot_parts() { [[ "$*" == "${cpu_limit#*:} $WORKBENCH_GROUP_PEAK_MB" ]] && printf '1\n'; }
    npm() { printf '%s\nWorkbench smoke passed: chat\n' "$*"; }
    frontend_workbench_smoke
  })"
  if [[ "$single_group" != $'run test:workbench-smoke -- --group 1/1\nWorkbench smoke passed: chat\n[workbench 1/1] PASS' ]]; then
    echo "expected one group when only one fits (cores:limit $cpu_limit)" >&2
    printf '%s\n' "$single_group" >&2
    exit 1
  fi
done

# Started directly, the stage waits while both frontend slots are taken, then registers its groups in its own slot.
direct_dir="$(mktemp -d "$TMP_DIR/slots.XXXXXX")"
(
  SLOT_DIR="$direct_dir"
  unset SLOT_HELD_FRONTEND SLOT_FILE_FRONTEND
  available_mb() { echo 64000; }
  getconf() { echo 24; }
  run_parallel_jobs() { echo started >"$direct_dir/started"; }
  npm() { :; }
  exec 3>>"$direct_dir/skiplec-heavy.lock" 4>>"$direct_dir/skiplec-heavy-2.lock"
  lock_fd 3 && lock_fd 4
  stage_frontend 3>&- 4>&- >/dev/null &
  sleep 3
  [[ ! -e "$direct_dir/started" ]] || { echo "expected a direct frontend stage to wait for a slot" >&2; exit 1; }
  exec 3>&-
  wait "$!"
  read -r _ peak <"$direct_dir/skiplec-heavy.lock"
  [[ -e "$direct_dir/started" && "$peak" == "$((3 * WORKBENCH_GROUP_PEAK_MB))" ]] || {
    echo "expected the stage to register three groups in its slot, got '$peak' MB" >&2
    exit 1
  }
)

container_stage_calls="$({
  acquire_slot() { printf 'slot:%s\n' "$*"; }
  run_parallel_jobs() { printf 'jobs:%s\n' "$*"; }
  stage_containers
})"
if [[ "$(head -1 <<<"$container_stage_calls")" != "slot:FRONTEND $CONTAINERS_PEAK_MB" ]]; then
  echo "expected the containers stage to take a memory slot before it builds" >&2
  exit 1
fi

frontend_build="$({
  docker_build() { echo "$*"; }
  smoke_frontend_image() { :; }
  run_requested_stage container-frontend
})"
[[ "$frontend_build" == "$CI_IMAGES:frontend --target app -f $ROOT_DIR/deploy/Dockerfile.frontend $ROOT_DIR" ]]

compose_configs="$(
  docker() { echo "$*"; }
  container_compose_config
)"
[[ "$compose_configs" == "compose -f $COMPOSE_FILE config --quiet
compose -f $LOCAL_COMPOSE_FILE config --quiet" ]]
[[ "$COMPOSE_FILE" == */deploy/docker-compose.test.yml ]]
[[ "$LOCAL_COMPOSE_FILE" == */deploy/docker-compose.local.yml ]]

stage_contracts() { record_stage contracts; }
stage_frontend() { record_stage frontend; }
stage_frontend_unit() { record_stage frontend-unit; }
stage_frontend_browser() { record_stage frontend-browser; }
stage_scenarios() { record_stage scenarios; }
stage_backend() { record_stage backend; return 7; }
stage_build() { record_stage build; }
stage_containers() { record_stage containers; }
stage_container_support() { record_stage container-support; }
container_backend() { record_stage container-backend; }
container_frontend() { record_stage container-frontend; }

if run_all_stages >/dev/null 2>&1; then
  echo "expected aggregate run to fail when one stage fails" >&2
  exit 1
fi

EXPECTED_STAGES=$'backend\nbuild\ncontainers\ncontracts\nfrontend'
ACTUAL_STAGES="$(sort "$CALLS_FILE")"
if [[ "$ACTUAL_STAGES" != "$EXPECTED_STAGES" ]]; then
  echo "expected every stage to run exactly once" >&2
  diff -u <(printf '%s\n' "$EXPECTED_STAGES") <(printf '%s\n' "$ACTUAL_STAGES") || true
  exit 1
fi

: >"$CALLS_FILE"
run_requested_stage frontend >/dev/null
if [[ "$(cat "$CALLS_FILE")" != "frontend" ]]; then
  echo "expected a named stage to run by itself" >&2
  exit 1
fi

unknown_status=0
run_requested_stage unknown >/dev/null 2>&1 || unknown_status=$?
[[ "$unknown_status" == 2 ]]
[[ "$(usage)" == *'container-support|container-backend|container-frontend|all]'* ]]
[[ "${BUILD_JOBS[*]}" == build_app ]]
[[ "${CONTAINER_SUPPORT_JOBS[*]}" == "container_compose_config container_secret_scan" ]]
[[ "${CONTAINER_JOBS[*]}" == "stage_container_support container_backend container_frontend" ]]

for job in contract_docs contract_migrations contract_compose_data_isolation contract_page_origins contract_backup \
  contract_import_checkout_data contract_upgrade_commands contract_frontend_docker_context contract_agent_connector; do
  if [[ " ${CONTRACT_JOBS[*]} " != *" $job "* ]]; then
    echo "expected contracts to run $job" >&2
    exit 1
  fi
done

connector_root="$TMP_DIR/connector-checkout"
mkdir -p "$connector_root/agent-connector/node_modules"
: >"$connector_root/agent-connector/package-lock.json"
: >"$connector_root/agent-connector/node_modules/.package-lock.json"
touch -t 202401020000 \
  "$connector_root/agent-connector/package-lock.json" \
  "$connector_root/agent-connector/node_modules/.package-lock.json"
connector_calls="$(ROOT_DIR="$connector_root"; npm() { printf 'npm:%s\n' "$*"; }; contract_agent_connector)"
if [[ "$(wc -l <<<"$connector_calls")" -ne 1 ]] || ! grep -Fq -- "npm:--prefix $connector_root/agent-connector test" <<<"$connector_calls"; then
  echo "expected agent-connector tests to reuse installed node_modules when the lockfile matches" >&2
  exit 1
fi

touch -t 202401030000 "$connector_root/agent-connector/package-lock.json"
connector_calls="$(ROOT_DIR="$connector_root"; npm() { printf 'npm:%s\n' "$*"; }; contract_agent_connector)"
if [[ "$(sed -n '1p' <<<"$connector_calls")" != 'npm:ci --no-audit --no-fund' ]] \
  || ! grep -Fq -- "npm:--prefix $connector_root/agent-connector test" <<<"$connector_calls"; then
  echo "expected agent-connector tests to run npm ci when package-lock.json is newer" >&2
  exit 1
fi

rm -rf "$connector_root/agent-connector/node_modules"
connector_calls="$(ROOT_DIR="$connector_root"; npm() { printf 'npm:%s\n' "$*"; }; contract_agent_connector)"
if [[ "$(sed -n '1p' <<<"$connector_calls")" != 'npm:ci --no-audit --no-fund' ]] \
  || ! grep -Fq -- "npm:--prefix $connector_root/agent-connector test" <<<"$connector_calls"; then
  echo "expected agent-connector tests to run npm ci when node_modules is missing" >&2
  exit 1
fi

if ! grep -Fq -- 'docker_build "skiplec-ci:backend-test"' "$ROOT_DIR/scripts/ci.sh"; then
  echo "expected hosted backend tests to use the cached Buildx helper" >&2
  exit 1
fi

if ! grep -Fq -- 'image: skiplec-ci:backend-test' "$ROOT_DIR/deploy/docker-compose.test.yml"; then
  echo "expected Compose backend tests to consume the cached image tag" >&2
  exit 1
fi

if ! grep -Fq -- 'smoke_frontend_image "$CI_IMAGES:frontend"' "$ROOT_DIR/scripts/ci.sh"; then
  echo "expected the frontend container check to run the production PDF browser smoke" >&2
  exit 1
fi

if ! grep -Fq -- 'chmod 755 "$SMOKE_DIR"' "$FRONTEND_SMOKE" \
  || ! grep -Fq -- '<title>PDF viewer compatibility smoke</title>' "$FRONTEND_SMOKE"; then
  echo "expected the frontend smoke mount to be traversable and reject the SPA fallback" >&2
  exit 1
fi

if ! grep -Fq -- 'application/javascript mjs;' "$ROOT_DIR/deploy/nginx.conf"; then
  echo "expected production Nginx to serve module workers with a JavaScript MIME type" >&2
  exit 1
fi

test_stage="$(sed -n '/ AS test$/,/^FROM /p' "$BACKEND_DOCKERFILE")"
dev_requirements_line="$(grep -nF 'COPY backend/requirements-dev.txt' <<<"$test_stage" | cut -d: -f1)"
source_line="$(grep -nF 'COPY backend /app/backend' <<<"$test_stage" | cut -d: -f1)"
if [[ -z "$dev_requirements_line" || -z "$source_line" \
  || "$dev_requirements_line" -ge "$source_line" ]]; then
  echo "expected backend test dependencies to cache before source files" >&2
  exit 1
fi

if grep -Fq -- '--mount=type=cache' "$BACKEND_DOCKERFILE"; then
  echo "shared backend Dockerfile must not use service-scoped Railway cache mounts" >&2
  exit 1
fi

backend_pip_installs="$(grep -E '^[[:space:]]*RUN pip install ' "$BACKEND_DOCKERFILE")"
if [[ -z "$backend_pip_installs" ]] \
  || grep -Fv -- '--no-cache-dir' <<<"$backend_pip_installs" >/dev/null; then
  echo "backend image pip installs must use --no-cache-dir" >&2
  exit 1
fi

for denied_dotenv in '.env' '**/.env' '**/.env.*'; do
  if ! grep -Fxq -- "$denied_dotenv" "$ROOT_DOCKERIGNORE"; then
    echo "backend Docker context must exclude dotenv files: $denied_dotenv" >&2
    exit 1
  fi
done

# The preset and the migration fixture exercise the official URL. Runtime defaults stay account-specific.
if git -C "$ROOT_DIR" grep -IlFi -e 'dmxapi.'"cn" -- . \
  ':(exclude)frontend/pages/Settings/endpointForm.ts' \
  ':(exclude)frontend/pages/Settings/endpointForm.test.ts' \
  ':(glob,exclude)**/tests/persistence/test_public_endpoint_migration.py'; then
  echo "Unexpected DMXAPI default outside the Settings preset and its tests" >&2
  exit 1
fi

if [[ "$(sed -n '1p' "$FRONTEND_DOCKERIGNORE")" != '**' ]]; then
  echo "expected frontend Docker context to default-deny files" >&2
  exit 1
fi
for required_input in \
  '!package-lock.json' \
  '!vite.offline.ts' \
  '!frontend/**' \
  'deploy/*' \
  '!deploy/nginx.conf'; do
  if ! grep -Fxq -- "$required_input" "$FRONTEND_DOCKERIGNORE"; then
    echo "missing frontend Docker input: $required_input" >&2
    exit 1
  fi
done
if [[ "$(grep -E '^[[:space:]]*![[:space:]]*/?backend' "$FRONTEND_DOCKERIGNORE")" != '!backend/app/billing/token_packages.json' ]]; then
  echo "frontend Docker context must include exactly !backend/app/billing/token_packages.json from backend" >&2
  exit 1
fi
if grep -Eq '^!(infra|scripts|\.github|\.agents)(/|$)' "$FRONTEND_DOCKERIGNORE"; then
  echo "frontend Docker context must exclude unrelated maintenance trees" >&2
  exit 1
fi
last_include_line="$(grep -n '^!' "$FRONTEND_DOCKERIGNORE" | tail -1 | cut -d: -f1)"
for denied_secret in '**/.env' '**/.env.*' '**/.npmrc' '**/*.key' '**/*.pem'; do
  denied_line="$(grep -nFx -- "$denied_secret" "$FRONTEND_DOCKERIGNORE" | cut -d: -f1)"
  if [[ -z "$denied_line" || "$denied_line" -le "$last_include_line" ]]; then
    echo "frontend Docker secret denial must follow all includes: $denied_secret" >&2
    exit 1
  fi
done

for compose_file in \
  "$ROOT_DIR/deploy/docker-compose.test.yml" \
  "$ROOT_DIR/deploy/docker-compose.local.yml"; do
  support_images="$(grep -E '^[[:space:]]+image: (postgres|redis|chrislusf/seaweedfs)' "$compose_file")"
  if [[ -z "$support_images" ]] \
    || grep -Ev '@sha256:[0-9a-f]{64}$' <<<"$support_images" >/dev/null; then
    echo "expected digest-pinned support images in $compose_file" >&2
    exit 1
  fi
done

for workflow_glob in '*.yml' '*.yaml'; do
  if ! grep -Fq -- "$workflow_glob" "$ROOT_DIR/scripts/actionlint.sh"; then
    echo "expected actionlint default coverage for $workflow_glob workflows" >&2
    exit 1
  fi
done
if ! grep -Fq -- 'koalaman/shellcheck/releases/download' "$ROOT_DIR/scripts/actionlint.sh"; then
  echo "expected local actionlint to provision checksum-pinned official ShellCheck" >&2
  exit 1
fi

if bash -o pipefail -c 'bash -c "exit 7" 2>&1 | tee /dev/null'; then
  echo "expected a logged workflow command to preserve the failing exit code" >&2
  exit 1
fi

: >"$CALLS_FILE"
for target in support backend frontend; do
  run_requested_stage "container-$target" >/dev/null
done
EXPECTED_TARGETS=$'container-backend\ncontainer-frontend\ncontainer-support'
ACTUAL_TARGETS="$(sort "$CALLS_FILE")"
if [[ "$ACTUAL_TARGETS" != "$EXPECTED_TARGETS" ]]; then
  echo "expected every split container target to map to one local entrypoint" >&2
  diff -u <(printf '%s\n' "$EXPECTED_TARGETS") <(printf '%s\n' "$ACTUAL_TARGETS") || true
  exit 1
fi

bash -c 'sleep 30 & wait' &
parent_pid="$!"
sleep 0.1
child_pid="$(pgrep -P "$parent_pid")"
terminate_tree "$parent_pid"
wait "$parent_pid" 2>/dev/null || true
sleep 0.1
if kill -0 "$parent_pid" 2>/dev/null || kill -0 "$child_pid" 2>/dev/null; then
  echo "expected process-tree cleanup to terminate descendants" >&2
  exit 1
fi

bash -c 'sleep 30; : >"$1"' _ "$TMP_DIR/next-command" &
parent_pid="$!"
until pgrep -P "$parent_pid" >/dev/null; do sleep 0.01; done
(
  kill() { builtin kill "$@"; sleep 0.2; }  # time for a shell that lost its child to go on
  terminate_tree "$parent_pid"
)
wait "$parent_pid" 2>/dev/null || true
if [[ -e "$TMP_DIR/next-command" ]]; then
  echo "expected a terminated shell to stop before its next command" >&2
  exit 1
fi

CI_LOCAL_ROOT="$TMP_DIR/ci-local-root"
mkdir -p "$CI_LOCAL_ROOT/scripts"
cp "$ROOT_DIR/scripts/ci-local.sh" "$CI_LOCAL_ROOT/scripts/ci-local.sh"
cat >"$CI_LOCAL_ROOT/scripts/ci.sh" <<'STUB'
#!/usr/bin/env bash
printf '%s=%s\n' "$1" "${SKIPLEC_RESTORE_LOCAL_AFTER_TESTS:-unset}" >>"$CALLS_FILE"
STUB
chmod +x "$CI_LOCAL_ROOT/scripts/ci.sh"
# The shared local stack stays untouched unless the caller asks for a restore.
for requested in '' true; do
  : >"$CALLS_FILE"
  CALLS_FILE="$CALLS_FILE" CI_LOCAL_LOG_DIR="$(mktemp -d "$TMP_DIR/ci-local-log.XXXXXX")" \
    SKIPLEC_RESTORE_LOCAL_AFTER_TESTS="$requested" \
    bash "$CI_LOCAL_ROOT/scripts/ci-local.sh" backend >/dev/null
  if [[ "$(cat "$CALLS_FILE")" != "backend=${requested:-false}" ]]; then
    echo "expected ci-local backend to restore the local stack only on request, got $(cat "$CALLS_FILE")" >&2
    exit 1
  fi
done

echo "ci script tests passed"
