#!/usr/bin/env bash

set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
IMAGE_TAG="${1:?usage: scripts/smoke-frontend-image.sh IMAGE_TAG}"
SMOKE_DIR="$(mktemp -d "${TMPDIR:-/tmp}/skiplec-pdf-container-smoke.XXXXXX")"
CONTAINER_NAME="skiplec-pdf-smoke-$RANDOM-$$"
# Nginx listens on the published port itself, so one address works on this machine and inside the container's network.
PORT="$(python3 -c 'import socket; s = socket.socket(); s.bind(("127.0.0.1", 0)); print(s.getsockname()[1])')"
ORIGIN="http://127.0.0.1:$PORT"

cleanup() {
  docker rm -f "$CONTAINER_NAME" >/dev/null 2>&1 || true
  rm -rf "$SMOKE_DIR"
}
trap cleanup EXIT

PDF_SMOKE_OUT_DIR="$SMOKE_DIR" node "$ROOT_DIR/e2e/build-pdf-smoke.mjs"
chmod 755 "$SMOKE_DIR"

docker run -d --rm \
  --name "$CONTAINER_NAME" \
  --platform linux/amd64 \
  -e PORT="$PORT" \
  -e BACKEND_HOST=backend \
  -e DNS_RESOLVER=127.0.0.11 \
  -e ROOT_WEB_ROOT=/usr/share/nginx/html \
  -p "127.0.0.1:$PORT:$PORT" \
  -v "$SMOKE_DIR:/usr/share/nginx/html/__pdf-smoke__:ro" \
  "$IMAGE_TAG" >/dev/null

READY=false
for _ in $(seq 1 50); do
  if curl --fail --silent "$ORIGIN/__pdf-smoke__/e2e/pdf-viewer-smoke.html" 2>/dev/null \
    | grep --fixed-strings --quiet '<title>PDF viewer compatibility smoke</title>'; then
    READY=true
    break
  fi
  sleep 0.2
done

if [[ "$READY" != true ]]; then
  echo "frontend container did not become ready" >&2
  docker logs "$CONTAINER_NAME" >&2 || true
  exit 1
fi

for page in / /html-notes; do
  curl --fail --silent --output /dev/null --write-out '%header{cache-control}\n' "$ORIGIN$page" | grep --quiet '^no-cache$' \
    || { echo "$page must be revalidated so an upgrade shows at once" >&2; exit 1; }
done

SMOKE_NETWORK="container:$CONTAINER_NAME" \
PDF_SMOKE_BASE_URL="$ORIGIN" \
PDF_SMOKE_PAGE_PATH="/__pdf-smoke__/e2e/pdf-viewer-smoke.html" \
  npm --prefix "$ROOT_DIR" run test:pdf-smoke

echo "frontend image PDF smoke passed: image=$IMAGE_TAG origin=$ORIGIN"
