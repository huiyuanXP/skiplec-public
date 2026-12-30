#!/usr/bin/env bash
# Exercise the shipped proxy with isolated API and object storage listeners.
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
dockerfile="$ROOT_DIR/deploy/Dockerfile.frontend"
image="$(awk '/^FROM nginx:.*@sha256:/ {print $2}' "$dockerfile")"
variables="$(awk -F"'" '/^CMD .*envsubst / {print $2}' "$dockerfile")"
[[ -n "$image" && -n "$variables" ]]
container="page-origins-$$-$RANDOM"
trap 'docker rm -f "$container" >/dev/null 2>&1 || true' EXIT

run() {
  docker run --rm -i --name "$container" --memory 256m --network none \
    -v "$ROOT_DIR/deploy/nginx.conf:/etc/nginx/nginx.conf.template:ro" \
    -e PORT=80 -e BACKEND_HOST=127.0.0.1 -e DNS_RESOLVER=127.0.0.11 \
    -e ROOT_WEB_ROOT=/usr/share/nginx/html -e OBJECT_STORAGE_HOST=127.0.0.1:9000 \
    -e SKIPLEC_ALLOWED_ORIGINS="$1" --entrypoint sh "$image" -eu -s -- "$variables" <<'SH'
envsubst "$1" </etc/nginx/nginx.conf.template >/etc/nginx/conf.d/default.conf
cat >/etc/nginx/conf.d/stub.conf <<'NGINX'
server {
  listen 8000;
  listen 9000;
  access_log /tmp/stub.log;
  return 200 "$server_port $request_method $request_uri $http_host";
}
NGINX
ln -sf /dev/null /var/log/nginx/access.log
sed -i 's/worker_processes  *auto;/worker_processes 1;/' /etc/nginx/nginx.conf
nginx

# Expected status, method, path, Host, optional Origin, echo body and Authorization.
check() {
  local status
  status="$(curl -sS --max-time 5 -D /tmp/headers -o /tmp/body -w '%{http_code}' -X "$2" \
    -H "Host: $4" -H "Origin: ${5:-}" -H "Authorization: ${7:-}" "http://127.0.0.1$3")"
  if [ "$status" != "$1" ] ||
     { [ -n "${6:-}" ] && [ "$(cat /tmp/body)" != "$6" ]; }; then
    echo "$2 $3 Host=$4 Origin=${5:-} expected $1 ${6:-}, got $status" >&2
    cat /tmp/body >&2
    exit 1
  fi
}

blocked() {
  check 403 "$@"
  grep -qi '^Content-Type: text/plain' /tmp/headers && grep -q SKIPLEC_ALLOWED_ORIGINS /tmp/body || {
    echo "expected a plain-text explanation for $*" >&2
    cat /tmp/headers /tmp/body >&2
    exit 1
  }
  [ ! -s /tmp/stub.log ] || { cat /tmp/stub.log >&2; exit 1; }
}

case "$SKIPLEC_ALLOWED_ORIGINS" in
  '')
    for path in / /api/health /my-app-storage/x; do
      for method in GET POST PUT; do
        blocked "$method" "$path" evil.example
        blocked "$method" "$path" localhost.evil.example:8088
        for origin in https://evil.example null http://localhost:8089; do
          blocked "$method" "$path" localhost:8088 "$origin"
        done
      done
    done

    mkdir "$ROOT_WEB_ROOT/private"
    check 403 GET /private/ localhost
    grep -q '403 Forbidden' /tmp/body

    for host in localhost 127.0.0.1 '[::1]' host.docker.internal; do
      check 200 GET / "$host"
      check 200 GET / "$host:8098"
      check 200 GET /api/health "$host:8098" "http://$host:8098" "8000 GET /api/health $host"
    done
    check 200 GET '/my-app-storage/x.mjs?sig=a%2Fb' localhost:8088 '' \
      '9000 GET /my-app-storage/x.mjs?sig=a%2Fb 127.0.0.1:9000'
    check 200 PUT /my-app-storage/x localhost:8088 http://localhost:8088 \
      '9000 PUT /my-app-storage/x 127.0.0.1:9000' 'Basic dXNlcjpwYXNz'
    check 200 PUT /my-app-storage/x localhost:8088 http://localhost:8088 \
      '9000 PUT /my-app-storage/x localhost:8088' 'AWS4-HMAC-SHA256 test'
    check 200 GET '/my-app-storage?list-type=2' localhost:8088 '' \
      '9000 GET /my-app-storage?list-type=2 localhost:8088' 'AWS4-HMAC-SHA256 test'
    ;;
  '*')
    check 200 POST /api/health other.example https://any.example '8000 POST /api/health other.example'
    ;;
  *)
    for origin in https://notes.example.com http://nas.local:8443; do
      check 200 GET / "${origin#*://}" "$origin"
      check 200 GET / localhost:8088 "$origin"
    done
    blocked GET / notes.example.com.evil.example
    for origin in https://notes.example.com.evil.example https://evil.example http://nas.local:8444; do
      blocked GET / localhost:8088 "$origin"
    done
    ;;
esac
SH
}

run ''
run 'https://notes.example.com http://nas.local:8443/'
run 'https://notes.example.com,http://nas.local:8443/'
run '*'
echo "page origin tests passed"
