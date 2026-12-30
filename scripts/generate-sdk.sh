#!/usr/bin/env bash
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$root"
source "$root/scripts/backend-test.sh"

project="$(backend_test_project "$root")"
image="$(backend_test_image "$root")"
trap 'remove_backend_test_stack "$project"' EXIT

docker image inspect "$image" >/dev/null 2>&1 ||
  backend_test_compose "$root" "$project" "$image" build backend-test

backend_test_compose "$root" "$project" "$image" run --rm -T --no-deps \
  --entrypoint "" -w /tmp -e HOME=/tmp --user "$(id -u):$(id -g)" -v "$root/sdk:/out:rw" \
  backend-test python /app/backend/scripts/export_sdk.py /out

npx vite-node scripts/sdk/generate-ts.ts
