#!/bin/sh
# Create the application bucket through the S3 API and prove it is private.
# Runs once per stack start; a repeated run finds the bucket and succeeds.
set -eu

: "${S3_ENDPOINT_URL:?}" "${AWS_ACCESS_KEY_ID:?}" "${AWS_SECRET_ACCESS_KEY:?}"
bucket="${S3_BUCKET_NAME:-my-app-storage}"
url="$S3_ENDPOINT_URL/$bucket"

# Prints the HTTP status; a connection failure makes curl, and so this script, fail.
status() {
  curl --silent --show-error --max-time 30 --output /dev/null --write-out '%{http_code}' "$@"
}

signed() {
  status --aws-sigv4 "aws:amz:${AWS_REGION:-us-east-1}:s3" \
    --user "$AWS_ACCESS_KEY_ID:$AWS_SECRET_ACCESS_KEY" "$@"
}

expect() {
  step="$1" actual="$2"
  shift 2
  for expected in "$@"; do
    [ "$actual" = "$expected" ] && return 0
  done
  echo "bucket $bucket: $step returned HTTP $actual, expected $*" >&2
  exit 1
}

# 409: the bucket already exists.
created="$(signed --request PUT "$url")"
expect create "$created" 200 409
found="$(signed --head "$url")"
expect head "$found" 200
anonymous="$(status "$url")"
expect "anonymous read" "$anonymous" 403
echo "bucket $bucket is ready and private"
