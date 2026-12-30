#!/usr/bin/env bash
# deploy/create-bucket.sh succeeds only when the bucket exists and refuses anonymous reads.

set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
SCRIPT="$ROOT_DIR/deploy/create-bucket.sh"

TMP_DIR="$(mktemp -d)"
trap 'rm -rf "$TMP_DIR"' EXIT

cat >"$TMP_DIR/curl" <<'STUB'
#!/usr/bin/env bash
args="$*"
printf '%s\n' "$args" >>"$CURL_CALLS"
[[ -z "${CURL_EXIT:-}" ]] || exit "$CURL_EXIT"
case "$args" in
  *"--request PUT"*) printf '%s' "$PUT_STATUS" ;;
  *--head*) printf '%s' "$HEAD_STATUS" ;;
  *) printf '%s' "$ANONYMOUS_STATUS" ;;
esac
STUB
chmod +x "$TMP_DIR/curl"

run() {
  : >"$TMP_DIR/calls"
  env -i PATH="$TMP_DIR:/usr/bin:/bin" CURL_CALLS="$TMP_DIR/calls" \
    S3_ENDPOINT_URL=http://store:9000 AWS_ACCESS_KEY_ID=key AWS_SECRET_ACCESS_KEY=secret \
    S3_BUCKET_NAME=notes PUT_STATUS=200 HEAD_STATUS=200 ANONYMOUS_STATUS=403 "$@" \
    sh "$SCRIPT" >"$TMP_DIR/output" 2>&1
}

fail() {
  echo "$1" >&2
  cat "$TMP_DIR/output" >&2
  exit 1
}

run || fail "expected a new private bucket to pass"
[[ "$(grep -c -- '--aws-sigv4' "$TMP_DIR/calls")" == 2 ]] || fail "expected signed create and head requests"
if tail -n 1 "$TMP_DIR/calls" | grep -Eq -- '--aws-sigv4|--user'; then
  fail "expected the privacy probe to be anonymous"
fi

run PUT_STATUS=409 || fail "expected an existing bucket to pass"

for case in PUT_STATUS=403 PUT_STATUS=500 HEAD_STATUS=404 ANONYMOUS_STATUS=200 ANONYMOUS_STATUS=404 \
  CURL_EXIT=7 AWS_ACCESS_KEY_ID= AWS_SECRET_ACCESS_KEY= S3_ENDPOINT_URL=; do
  if run "$case"; then
    fail "expected bucket creation to fail for $case"
  fi
done

echo "create bucket tests passed"
