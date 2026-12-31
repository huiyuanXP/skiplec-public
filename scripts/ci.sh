#!/usr/bin/env bash

set -uo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
LOCAL_COMPOSE_FILE="$ROOT_DIR/deploy/docker-compose.local.yml"
LOCAL_DEV_COMPOSE_FILE="$ROOT_DIR/deploy/docker-compose.local-dev.yml"
# shellcheck source=backend-test.sh
source "$ROOT_DIR/scripts/backend-test.sh"
COMPOSE_FILE="$ROOT_DIR/$BACKEND_TEST_COMPOSE"
TEST_COMPOSE_PROJECT="$(backend_test_project "$ROOT_DIR")"
BACKEND_TEST_IMAGE="skiplec-ci:backend-test"
# Checkouts on one machine run side by side, so each run checks only images under its own name.
CI_IMAGES="skiplec-ci-run-$$-$RANDOM"
CONTAINERS_PEAK_MB=3500  # measured 3.3 GB when the sources of every image changed
STAGES=(stage_contracts stage_frontend stage_backend stage_build stage_containers)
CONTRACT_JOBS=(
  contract_ci_script
  contract_ci_images
  contract_secret_scan
  contract_compose_data_isolation
  contract_create_bucket
  contract_page_origins
  contract_heavy_slots
  contract_backend_test
  contract_backup
  contract_import_checkout_data
  contract_local_start_entrypoints
  contract_upgrade_commands
  contract_workflow
  contract_docs
  contract_migrations
  contract_agent_connector
  contract_frontend_docker_context
)
BUILD_JOBS=(build_app)
CONTAINER_JOBS=(stage_container_support container_backend container_frontend)
CONTAINER_SUPPORT_JOBS=(container_compose_config container_secret_scan)
BACKEND_JOBS=(backend_pytest backend_ruff backend_mypy backend_boundaries backend_pip_check backend_worker_smoke)
FRONTEND_TARGET=app
FRONTEND_DOCKERFILE=Dockerfile.frontend

if [[ -f "$ROOT_DIR/scripts/ci-internal.sh" ]]; then
  # shellcheck source=ci-internal.sh
  source "$ROOT_DIR/scripts/ci-internal.sh" || exit 1
fi

usage() {
  local IFS='|' targets stages
  stages=("${STAGES[@]#stage_}" frontend-unit frontend-browser scenarios)
  targets=("${CONTAINER_JOBS[@]#stage_}")
  cat <<EOF
Usage: scripts/ci.sh [${stages[*]}|${targets[*]//_/-}|all]

The default "all" runs the ${#STAGES[@]} main stages in parallel and reports all failures.
Run "scenarios" separately with WORKBENCH_SCENARIOS and WORKBENCH_REPEAT
to repeat workbench smokes.
EOF
}

terminate_tree() {
  local parent_pid="$1" child_pid
  # Stopped first, a shell cannot start its next command once the current one is killed.
  kill -STOP "$parent_pid" 2>/dev/null || true
  while IFS= read -r child_pid; do
    [[ -n "$child_pid" ]] && terminate_tree "$child_pid"
  done < <(pgrep -P "$parent_pid" 2>/dev/null || true)
  kill "$parent_pid" 2>/dev/null || true
  kill -CONT "$parent_pid" 2>/dev/null || true
}

terminate_children() {
  local exit_code="$1" child_pid running
  local cleanup_required="${BACKEND_TEST_LIFECYCLE_REQUESTED:-false}"
  trap '' INT TERM HUP
  if backend_test_stack_exists; then
    cleanup_required=true
  fi
  running="$(jobs -pr)"
  for child_pid in $running; do terminate_tree "$child_pid"; done
  # Wait by pid: a bare `wait` can spin forever in bash 5.3, see ci-local.sh.
  for child_pid in $running; do wait "$child_pid" 2>/dev/null || true; done
  if [[ "$cleanup_required" == "true" ]] || backend_test_stack_exists; then
    cleanup_backend_test_stack || true
  fi
  exit "$exit_code"
}

run_parallel_jobs() {
  local group="$1"
  shift

  local log_dir
  log_dir="$(mktemp -d "${TMPDIR:-/tmp}/skiplec-ci-${group}.XXXXXX")"
  local -a names=()
  local -a pids=()
  local job_name pid status=0 index

  for job_name in "$@"; do
    names+=("$job_name")
    ("$job_name") >"$log_dir/$job_name.log" 2>&1 &
    pids+=("$!")
  done

  for index in "${!pids[@]}"; do
    pid="${pids[$index]}"
    job_name="${names[$index]}"
    if wait "$pid"; then
      printf '[%s] PASS\n' "$job_name"
      tail -n 20 "$log_dir/$job_name.log" | sed "s/^/[$job_name] /"
    else
      printf '[%s] FAIL\n' "$job_name" >&2
      sed "s/^/[$job_name] /" "$log_dir/$job_name.log" >&2
      status=1
    fi
  done

  rm -rf "$log_dir"
  return "$status"
}

frontend_eslint() { (cd "$ROOT_DIR" && npm run lint); }
frontend_types() { (cd "$ROOT_DIR" && npm run typecheck); }
frontend_tests() { (cd "$ROOT_DIR" && npm test -- --coverage); }
frontend_unit_tests() {
  local cpu_count
  cpu_count="$(getconf _NPROCESSORS_ONLN)" || return 1
  # Vitest leaves one core free by default, which leaves only one worker on a 2-core runner.
  (cd "$ROOT_DIR" \
    && VITEST_MAX_THREADS="${VITEST_MAX_THREADS:-$cpu_count}" \
      VITEST_MIN_THREADS="${VITEST_MIN_THREADS:-1}" \
      npm test -- --coverage --reporter=default --reporter=./scripts/vitestProgress.ts)
}
frontend_chat_model_smoke() { (cd "$ROOT_DIR" && npm run test:chat-model-smoke); }
frontend_pdf_smoke() { (cd "$ROOT_DIR" && npm run test:pdf-smoke); }
frontend_offline_note_smoke() { (cd "$ROOT_DIR" && npm run test:offline-note-smoke); }

WORKBENCH_GROUP_PEAK_MB=2500
frontend_workbench_smoke() (
  local cpu_count limit count i status=0 built="${1:-}"
  local -a pids=()
  cd "$ROOT_DIR" || return 1
  cpu_count="$(getconf _NPROCESSORS_ONLN)" || return 1
  limit=$((cpu_count / 4))
  (( limit >= 1 )) || limit=1
  (( limit <= 3 )) || limit=3
  count="$(slot_parts "$limit" "$WORKBENCH_GROUP_PEAK_MB")" || return 1

  # Parallel Vite servers each need a free port. Stream scenario lines unchanged for the Mac client.
  if (( count > 1 )); then unset WORKBENCH_SMOKE_VITE_PORT; fi
  for ((i = 1; i <= count; i++)); do
    npm run test:workbench-smoke -- --group "$i/$count" ${built:+"$built"} &
    pids[i]=$!
  done
  for ((i = 1; i <= count; i++)); do
    if wait "${pids[i]}"; then
      printf '[workbench %s/%s] PASS\n' "$i" "$count"
    else
      printf '[workbench %s/%s] FAIL\n' "$i" "$count" >&2
      status=1
    fi
  done
  return "$status"
)

frontend_toolbar_account_smoke() { (cd "$ROOT_DIR" && npm run test:toolbar-account-smoke); }

run_frontend_smokes() {
  local status=0
  # Run the first smokes in sequence to populate the dependency cache the parallel workbench groups share.
  frontend_chat_model_smoke || status=$?
  frontend_pdf_smoke || status=$?
  frontend_offline_note_smoke || status=$?
  frontend_workbench_smoke "$@" || status=$?
  frontend_toolbar_account_smoke || status=$?
  return "$status"
}

contract_ci_script() { "$ROOT_DIR/scripts/tests/test_ci.sh"; }
contract_ci_images() { "$ROOT_DIR/scripts/tests/test_ci_images.sh"; }
contract_secret_scan() { "$ROOT_DIR/scripts/tests/test_secret_scan.sh"; }
contract_compose_data_isolation() { "$ROOT_DIR/scripts/tests/test_compose_data_isolation.sh"; }
contract_heavy_slots() { "$ROOT_DIR/scripts/tests/test_heavy.sh"; }
contract_backend_test() { "$ROOT_DIR/scripts/tests/test_backend_test.sh"; }
contract_backup() { "$ROOT_DIR/scripts/tests/test_backup.sh"; }
contract_import_checkout_data() { "$ROOT_DIR/scripts/tests/test_import_checkout_data.sh"; }
contract_create_bucket() { "$ROOT_DIR/scripts/tests/test_create_bucket.sh"; }
contract_page_origins() { "$ROOT_DIR/scripts/tests/test_page_origins.sh"; }
contract_local_start_entrypoints() { "$ROOT_DIR/scripts/tests/test_local_start_entrypoints.sh"; }
contract_upgrade_commands() { "$ROOT_DIR/scripts/tests/test_upgrade_commands.sh"; }
contract_workflow() { "$ROOT_DIR/scripts/actionlint.sh"; }
contract_docs() { python3 "$ROOT_DIR/scripts/tests/test_check_docs.py" && python3 "$ROOT_DIR/scripts/check_docs.py"; }
contract_migrations() { python3 -B "$ROOT_DIR/scripts/tests/test_check_migrations.py" && python3 "$ROOT_DIR/scripts/check_migrations.py"; }
contract_frontend_docker_context() {
  python3 "$ROOT_DIR/scripts/tests/test_check_frontend_docker_context.py" &&
    python3 "$ROOT_DIR/scripts/check_frontend_docker_context.py"
}
contract_agent_connector() {
  local dir="$ROOT_DIR/agent-connector"
  if [[ ! -d "$dir/node_modules" || ! -f "$dir/node_modules/.package-lock.json" \
    || "$dir/package-lock.json" -nt "$dir/node_modules/.package-lock.json" ]]; then
    (cd "$dir" && npm ci --no-audit --no-fund) || return
  fi
  npm --prefix "$dir" test
}

stage_contracts() {
  run_parallel_jobs contracts "${CONTRACT_JOBS[@]}"
}

stage_frontend() {
  local status=0
  # Reuses the slot of an outer heavy.sh; the workbench groups register their memory in it.
  acquire_slot FRONTEND "$FRONTEND_PEAK_MB"
  run_parallel_jobs frontend frontend_eslint frontend_types frontend_tests || status=$?
  run_frontend_smokes || status=$?
  return "$status"
}

stage_frontend_unit() {
  local status=0
  # Reuses the slot of an outer heavy.sh.
  acquire_slot FRONTEND "$FRONTEND_PEAK_MB"
  run_parallel_jobs frontend-unit frontend_eslint frontend_types || status=$?
  # Vitest writes straight to stdout so progress lines appear while it runs.
  frontend_unit_tests || status=$?
  return "$status"
}

stage_frontend_browser() {
  # Reuses the slot of an outer heavy.sh; the workbench groups register their memory in it.
  acquire_slot FRONTEND "$FRONTEND_PEAK_MB"
  run_frontend_smokes --built
}

stage_scenarios() {
  acquire_slot FRONTEND "$WORKBENCH_GROUP_PEAK_MB" || return
  (cd "$ROOT_DIR" && node e2e/workbench-repeat.mjs)
}

test_compose() {
  backend_test_compose "$ROOT_DIR" "$TEST_COMPOSE_PROJECT" "$BACKEND_TEST_IMAGE" "$@"
}

backend_test_stack_exists() {
  local container_ids
  container_ids="$(
    docker ps -aq \
      --filter "label=com.docker.compose.project=$TEST_COMPOSE_PROJECT" \
      2>/dev/null
  )" || return
  [[ -n "$container_ids" ]]
}

restore_local_app() {
  local legacy_project
  legacy_project="$(docker inspect -f '{{ index .Config.Labels "com.docker.compose.project" }}' skiplec-local-db 2>/dev/null || true)"

  # Local stacks created before docker-compose.local.yml declared its project name
  # use the legacy "deploy" label and retain fixed container names.
  if [[ "$legacy_project" == "deploy" ]]; then
    docker compose --project-name deploy -f "$LOCAL_COMPOSE_FILE" -f "$LOCAL_DEV_COMPOSE_FILE" down --remove-orphans || return
  fi

  # Compose creates the daemon credential directory through its bind mount.
  docker compose -f "$LOCAL_COMPOSE_FILE" -f "$LOCAL_DEV_COMPOSE_FILE" up -d
}

cleanup_backend_test_stack() {
  local status=0
  test_compose down --remove-orphans || status=$?
  if [[ "${GITHUB_ACTIONS:-}" != "true" \
    && "${SKIPLEC_RESTORE_LOCAL_AFTER_TESTS:-true}" == "true" ]]; then
    restore_local_app || status=$?
  fi
  return "$status"
}

backend_pytest() {
  test_compose run --rm backend-test pytest "${BACKEND_PARALLEL_ARGS[@]}"
}

backend_ruff() {
  test_compose run --rm --no-deps \
    --entrypoint "" backend-test ruff check .
}

backend_mypy() {
  test_compose run --rm --no-deps \
    --entrypoint "" backend-test python scripts/check_mypy_baseline.py
}

backend_boundaries() {
  test_compose run --rm --no-deps \
    --entrypoint "" backend-test lint-imports --no-cache
}

backend_pip_check() {
  test_compose run --rm --no-deps \
    --entrypoint "" backend-test python -m pip check
}

backend_worker_smoke() {
  test_compose run --rm --no-deps \
    --entrypoint "" backend-test python -c '
from app.core.celery_app import celery_app

with celery_app.connection_for_read() as connection:
    connection.ensure_connection(
        max_retries=2, interval_start=0.2, interval_step=0.2, timeout=2
    )
print("worker redis transport smoke passed")
'
}

stage_backend() {
  if [[ "${GITHUB_ACTIONS:-}" == "true" ]]; then
    docker_build "skiplec-ci:backend-test" \
      --target test \
      -f "$ROOT_DIR/deploy/Dockerfile.backend" \
      "$ROOT_DIR" || return
    test_compose up -d redis-test || return
    run_parallel_jobs backend "${BACKEND_JOBS[@]}"
    return
  fi

  local status=0
  BACKEND_TEST_IMAGE="$(backend_test_image "$ROOT_DIR")" || return
  # A prior interrupted run must never seed the next test run.
  test_compose down --remove-orphans || status=$?
  if [[ "$status" -eq 0 ]]; then
    test_compose build backend-test || status=$?
  fi
  # After the build: the slot reserves memory for the tests that start now.
  acquire_slot BACKEND "$BACKEND_STAGE_PEAK_MB"
  remove_abandoned_backend_test_stacks
  if [[ "$status" -eq 0 ]]; then
    test_compose up -d db-test object-storage-test redis-test createbuckets-test || status=$?
  fi
  if [[ "$status" -eq 0 ]]; then
    run_parallel_jobs backend "${BACKEND_JOBS[@]}" || status=$?
  fi

  # Test services use tmpfs; always remove them before restoring the local app.
  if ! cleanup_backend_test_stack; then
    [[ "$status" -ne 0 ]] || status=1
  fi
  return "$status"
}

build_app() { (cd "$ROOT_DIR" && npm run build); }

stage_build() {
  run_parallel_jobs build "${BUILD_JOBS[@]}"
}

container_compose_config() {
  docker compose -f "$COMPOSE_FILE" config --quiet &&
    docker compose -f "$LOCAL_COMPOSE_FILE" config --quiet
}

container_secret_scan() {
  "$ROOT_DIR/scripts/check-tracked-secrets.sh"
}

# Back off between attempts when registry pulls hit a rate limit.
docker_buildx_with_retry() {
  local attempt delay="${DOCKER_BUILD_RETRY_DELAY:-90}"
  for attempt in 1 2 3 4; do
    docker buildx build "$@" && return 0
    ((attempt < 4)) || return 1
    echo "docker build attempt $attempt failed; retrying in $((delay * attempt))s" >&2
    sleep "$((delay * attempt))"
  done
}

docker_build() {
  local tag="$1" started="$SECONDS"
  local cache_scope
  shift
  if [[ "${GITHUB_ACTIONS:-}" == "true" ]]; then
    cache_scope="skiplec-ci-${tag##*:}"
    docker_buildx_with_retry --load --platform linux/amd64 \
      --cache-from "type=gha,scope=$cache_scope" \
      --cache-to "type=gha,mode=max,scope=$cache_scope" \
      -t "$tag" "$@" || return
  else
    docker_buildx_with_retry --load --platform linux/amd64 \
      -t "$tag" "$@" || return
  fi
  docker image inspect --format \
    "image=$tag size_bytes={{.Size}} layers={{len .RootFS.Layers}}" \
    "$tag"
  printf 'image=%s duration_seconds=%s\n' "$tag" "$((SECONDS - started))"
}

# Removing by tag keeps the build cache, and an image another run also tagged. The daemon may still create a container
# whose client was just stopped, so this repeats until two looks in a row find nothing.
remove_run_images() {
  local attempt containers tags clean=false
  trap '' INT TERM HUP
  for attempt in 1 2 3 4 5; do
    # Listing can fail while another run deletes its images; only two successful empty lists in a row mean nothing is left.
    if containers="$(docker ps -a --format '{{.ID}} {{.Image}}' |
      awk -v images="$CI_IMAGES:" 'index($2, images) == 1 {print $1}')" &&
      tags="$(docker image ls --format '{{.Repository}}:{{.Tag}}' "$CI_IMAGES")"; then
      if [[ -z "$containers$tags" ]]; then
        [[ "$clean" != true ]] || return 0
        clean=true
      else
        clean=false
        [[ -z "$containers" ]] || docker rm -f $containers >/dev/null
        [[ -z "$tags" ]] || docker image rm $tags >/dev/null
      fi
    else
      clean=false
    fi
    sleep 1
  done
  echo "containers or images of $CI_IMAGES may be left; see docker image ls '$CI_IMAGES'" >&2
  return 1
}

container_backend() {
  docker_build "$CI_IMAGES:backend" \
    --target production -f "$ROOT_DIR/deploy/Dockerfile.backend" "$ROOT_DIR"
}

smoke_frontend_image() {
  "$ROOT_DIR/scripts/smoke-frontend-image.sh" "$1"
}

container_frontend() {
  docker_build "$CI_IMAGES:frontend" ${FRONTEND_TARGET:+--target "$FRONTEND_TARGET"} \
    -f "$ROOT_DIR/deploy/$FRONTEND_DOCKERFILE" "$ROOT_DIR" &&
    smoke_frontend_image "$CI_IMAGES:frontend"
}

stage_containers() {
  acquire_slot FRONTEND "$CONTAINERS_PEAK_MB"
  run_parallel_jobs containers "${CONTAINER_JOBS[@]}"
}

stage_container_support() {
  run_parallel_jobs container-support "${CONTAINER_SUPPORT_JOBS[@]}"
}

run_requested_stage() {
  case "${1:-all}" in
    contracts) stage_contracts ;;
    frontend) stage_frontend ;;
    frontend-unit) stage_frontend_unit ;;
    frontend-browser) stage_frontend_browser ;;
    scenarios) stage_scenarios ;;
    backend) stage_backend ;;
    build) stage_build ;;
    containers) stage_containers ;;
    container-support) stage_container_support ;;
    container-backend) container_backend ;;
    container-frontend) container_frontend ;;
    all) run_all_stages ;;
    -h|--help) usage ;;
    *)
      if declare -F run_internal_stage >/dev/null; then
        run_internal_stage "$1"
        return
      fi
      usage >&2
      return 2
      ;;
  esac
}

run_all_stages() {
  run_parallel_jobs all "${STAGES[@]}"
}

if [[ "${BASH_SOURCE[0]}" == "$0" ]]; then
  requested_stage="${1:-all}"
  case "$requested_stage" in
    backend|all) BACKEND_TEST_LIFECYCLE_REQUESTED=true ;;
  esac
  case "$requested_stage" in
    all|containers|container-*) trap remove_run_images EXIT ;;
  esac
  trap 'terminate_children 130' INT
  trap 'terminate_children 143' TERM
  trap 'terminate_children 129' HUP
  # In the background, so the traps above run while the stage is busy. It ignores INT, so on Ctrl+C it stays the root
  # through which terminate_children finds every job.
  (trap '' INT; run_requested_stage "$requested_stage") &
  wait "$!"
fi
