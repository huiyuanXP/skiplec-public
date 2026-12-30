#!/usr/bin/env bash

set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
TEST_COMPOSE="$ROOT_DIR/deploy/docker-compose.test.yml"
LOCAL_COMPOSE="$ROOT_DIR/deploy/docker-compose.local.yml"
LOCAL_DEV_COMPOSE="$ROOT_DIR/deploy/docker-compose.local-dev.yml"

umask 077
TMP_DIR="$(mktemp -d)"
trap 'rm -rf "$TMP_DIR"' EXIT

docker compose -f "$TEST_COMPOSE" config --no-interpolate --format json >"$TMP_DIR/test.json"
docker compose -f "$LOCAL_COMPOSE" config --no-interpolate --format json >"$TMP_DIR/local.json"
env SKIPLEC_PORT=9090 SKIPLEC_ALLOWED_ORIGINS="https://notes.example.com http://nas.local:8088" \
  docker compose --env-file "$ROOT_DIR/deploy/.env.example" -f "$LOCAL_COMPOSE" config --format json >"$TMP_DIR/local-port.json"
env -u SKIPLEC_PORT docker compose --env-file "$ROOT_DIR/deploy/.env.example" -f "$LOCAL_COMPOSE" -f "$LOCAL_DEV_COMPOSE" config --format json >"$TMP_DIR/local-dev.json"
cat >"$TMP_DIR/moved-port.yml" <<'YAML'
services:
  web:
    ports: !override
      - "127.0.0.1:8098:80"
YAML
docker compose --env-file "$ROOT_DIR/deploy/.env.example" -f "$LOCAL_COMPOSE" -f "$TMP_DIR/moved-port.yml" \
  -f "$LOCAL_DEV_COMPOSE" config --format json >"$TMP_DIR/moved-dev.json"
env SKIPLEC_PORT=9090 docker compose --env-file "$ROOT_DIR/deploy/.env.example" -f "$LOCAL_COMPOSE" \
  -f "$ROOT_DIR/deploy/docker-compose.local-ipv6.yml" config --format json >"$TMP_DIR/ipv6.json"
LOCAL_ENV_DIR="$TMP_DIR/local-with-env"
mkdir -p "$LOCAL_ENV_DIR"
cp "$LOCAL_COMPOSE" "$LOCAL_ENV_DIR/docker-compose.local.yml"
cat >"$LOCAL_ENV_DIR/.env" <<'ENV'
STT_PROVIDER=mistral
MISTRAL_BASE_URL=https://old.example/v1
MISTRAL_API_KEY=fake-old-key
MISTRAL_STT_MODEL=fixture-model
APP_MODE=clerk
LOW_EFFORT_HOSTS=one.example.test,two.example.test
ENV
env -u LOW_EFFORT_HOSTS docker compose -f "$LOCAL_ENV_DIR/docker-compose.local.yml" config --format json >"$TMP_DIR/local-env.json"
LOCAL_NO_ENV_DIR="$TMP_DIR/local-no-env"
mkdir -p "$LOCAL_NO_ENV_DIR"
cp "$LOCAL_COMPOSE" "$LOCAL_NO_ENV_DIR/docker-compose.local.yml"
env -u LOW_EFFORT_HOSTS -u SKIPLEC_ALLOWED_ORIGINS docker compose -f "$LOCAL_NO_ENV_DIR/docker-compose.local.yml" config --format json >"$TMP_DIR/local-no-env.json"
docker compose --env-file "$ROOT_DIR/deploy/.env.example" -f "$LOCAL_COMPOSE" config --format json >"$TMP_DIR/local-envfile.json"

python3 - "$TMP_DIR" "$ROOT_DIR/deploy/nginx.conf" <<'PY'
import json
import sys
from pathlib import Path

tmp = Path(sys.argv[1])
test = json.loads((tmp / "test.json").read_text())
local = json.loads((tmp / "local.json").read_text())
local_envfile = json.loads((tmp / "local-envfile.json").read_text())
local_port = json.loads((tmp / "local-port.json").read_text())
local_dev = json.loads((tmp / "local-dev.json").read_text())
local_env = json.loads((tmp / "local-env.json").read_text())
local_no_env = json.loads((tmp / "local-no-env.json").read_text())
moved_dev = json.loads((tmp / "moved-dev.json").read_text())
ipv6 = json.loads((tmp / "ipv6.json").read_text())
nginx_conf = Path(sys.argv[2]).read_text()

assert test["name"] == "skiplec-test", test["name"]
assert set(test["services"]) == {"backend-test", "db-test", "object-storage-test", "createbuckets-test", "redis-test"}
assert all(not service.get("profiles") for service in test["services"].values())
assert local["name"] == "skiplec-local", local["name"]

assert local["volumes"]["local_postgres_data"]["name"] == "skiplec_local_postgres_data"
assert local["volumes"]["local_object_data"]["name"] == "skiplec_local_object_data"
assert local["volumes"]["local_app_data"]["name"] == "skiplec_local_app_data"

def published_ports(stack):
    for name, service in stack["services"].items():
        for port in service.get("ports", []):
            assert port.get("host_ip") == "127.0.0.1", f"{name} publishes {port} beyond loopback"
            yield int(port["published"])

def environment(service):
    value = service.get("environment", {})
    if isinstance(value, dict):
        return value
    return dict(item.split("=", 1) for item in value if "=" in item)

# The single-user stack publishes only Nginx on the loopback interface; browsers reach
# the API and objects through it. SKIPLEC_PORT moves that one published port.
assert {
    name: service["ports"] for name, service in local["services"].items() if service.get("ports")
} == {"web": ["127.0.0.1:${SKIPLEC_PORT:-8088}:80"]}
assert set(published_ports(local_port)) == {9090}
assert environment(local["services"]["web"])["SKIPLEC_ALLOWED_ORIGINS"] == "${SKIPLEC_ALLOWED_ORIGINS:-}"
assert environment(local_no_env["services"]["web"])["SKIPLEC_ALLOWED_ORIGINS"] == ""
assert environment(local_port["services"]["web"])["SKIPLEC_ALLOWED_ORIGINS"] == "https://notes.example.com http://nas.local:8088"
# The overlay routes all browser traffic through the same Nginx origin checks.
assert set(published_ports(local_dev)) == {8088, 8010, 5432, 9000, 6379}
assert {
    name: {(int(port["published"]), port["target"]) for port in service["ports"]}
    for name, service in local_dev["services"].items() if service.get("ports")
} == {
    "web": {(8088, 80), (8010, 80), (9000, 80)},
    "db": {(5432, 5432)},
    "redis": {(6379, 6379)},
}
# The development overlay keeps its ports when applied after a Web port override.
assert {(port["published"], port["target"]) for port in moved_dev["services"]["web"]["ports"]} == {
    ("8098", 80), ("8010", 80), ("9000", 80),
}
assert {(port["host_ip"], port["published"], port["target"]) for port in ipv6["services"]["web"]["ports"]} == {
    ("127.0.0.1", "9090", 80), ("::1", "9090", 80),
}

def assert_no_transcription_env(stack, label, *, include_migrate=False):
    for name, service in stack["services"].items():
        if name == "migrate" and not include_migrate:
            continue
        offending = sorted(
            key
            for key in environment(service)
            if key == "STT_PROVIDER" or key.startswith("MISTRAL_")
        )
        assert not offending, f"{label} {name} still passes {offending}"

assert_no_transcription_env(local, "local")
assert_no_transcription_env(local_envfile, "local with deploy/.env.example")
assert_no_transcription_env(local_no_env, "local without deploy/.env", include_migrate=True)
assert local_no_env["name"] == "skiplec-local"
assert environment(local_no_env["services"]["migrate"])["APP_MODE"] == "local"
old_transcription_env = {
    "STT_PROVIDER": "mistral",
    "MISTRAL_BASE_URL": "https://old.example/v1",
    "MISTRAL_API_KEY": "fake-old-key",
    "MISTRAL_STT_MODEL": "fixture-model",
}
migrate_env = environment(local_env["services"]["migrate"])
for key, value in old_transcription_env.items():
    assert migrate_env.get(key) == value, f"local migrate does not read {key} from .env"
assert migrate_env["APP_MODE"] == "local", migrate_env.get("APP_MODE")
for name, service in local_env["services"].items():
    service_env = environment(service)
    if "APP_MODE" in service_env:
        assert service_env["APP_MODE"] == "local", f"local {name} APP_MODE is {service_env['APP_MODE']}"
    if name == "migrate":
        continue
    for key in old_transcription_env:
        assert key not in service_env, f"local {name} receives {key} from the checkout .env"

# Object storage: one pinned image, credentials always set and shared with every client,
# no auto-created buckets, and the admin UI, WebDAV and telemetry switched off.
STORAGE_STACKS = (
    (local, "object-storage", "createbuckets", ("backend", "worker-default", "worker-video")),
    (test, "object-storage-test", "createbuckets-test", ("backend-test",)),
)
CREDENTIALS = ("AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY")
images = set()
for stack, storage_name, bucket_name, clients in STORAGE_STACKS:
    storage = stack["services"][storage_name]
    bucket = stack["services"][bucket_name]
    images |= {storage["image"], bucket["image"]}
    credentials = [environment(storage).get(key) for key in CREDENTIALS]
    assert all(credentials), f"{storage_name} would serve anonymous requests"
    for name in (bucket_name, *clients):
        service = stack["services"][name]
        assert [environment(service).get(key) for key in CREDENTIALS] == credentials, name
        assert environment(service)["S3_ENDPOINT_URL"] == f"http://{storage_name}:9000", name
    command = storage["command"]
    for flag in ("-s3.port=9000", "-s3.autoCreateBucket=false", "-admin.ui=false",
                 "-webdav=false", "-master.telemetry=false"):
        assert flag in command, f"{storage_name} misses {flag}"
    assert storage["healthcheck"]["test"][-1] == "http://127.0.0.1:9000/healthz"
    assert bucket["depends_on"][storage_name]["condition"] == "service_healthy"
    assert bucket["entrypoint"] == ["/bin/sh", "/create-bucket.sh"]
    assert any(
        volume["target"] == "/create-bucket.sh" and volume["source"].endswith("create-bucket.sh")
        and volume["read_only"] for volume in bucket["volumes"]
    ), f"{bucket_name} misses the bucket script"
    for name in clients:
        depends_on = stack["services"][name]["depends_on"]
        assert depends_on[bucket_name]["condition"] == "service_completed_successfully", name
assert len(images) == 1, images
assert images.pop().startswith("chrislusf/seaweedfs:4.57@sha256:")
assert environment(local["services"]["createbuckets"])["S3_BUCKET_NAME"] == local["services"]["backend"]["environment"]["S3_BUCKET_NAME"]
assert environment(test["services"]["createbuckets-test"])["S3_BUCKET_NAME"] == environment(test["services"]["backend-test"])["S3_BUCKET_NAME"]

services = test["services"]

LOCAL_BACKEND_SERVICES = ("backend", "worker-default", "worker-video")
BACKEND_IMAGE_SERVICES = ("migrate", *LOCAL_BACKEND_SERVICES)

for name in BACKEND_IMAGE_SERVICES:
    assert environment(local_no_env["services"][name])["LOW_EFFORT_HOSTS"] == "", name
    assert environment(local_env["services"][name])["LOW_EFFORT_HOSTS"] == "one.example.test,two.example.test", name
    service = local["services"][name]
    mounts = [volume for volume in service.get("volumes", []) if volume.get("target") == "/run/skiplec-daemon"]
    assert len(mounts) == 1, service.get("volumes")
    mount = mounts[0]
    assert mount["type"] == "bind"
    assert mount["source"].endswith("/.skiplec/credential"), mount["source"]
    assert mount["read_only"] is True
    # ~ expands to the host home on every platform, including Windows.
    assert "${" not in mount["source"], mount["source"]
    # The migrate service repairs the directory ownership before the host writes it.
    assert mount.get("bind") == {"create_host_path": True}, mount.get("bind")
    assert environment(service)["SKIPLEC_DAEMON_CREDENTIAL_FILE"] == "/run/skiplec-daemon/daemon-credential"

# The image entrypoint decides whether to run migrations from the program the command starts.
for name, program in (("backend", "uvicorn"), ("worker-default", "celery"), ("worker-video", "celery")):
    command = local["services"][name]["command"]
    # Compose versions print the command as a string or as a list.
    words = command.split() if isinstance(command, str) else command
    assert words[0] == program, f"local {name} starts with {command!r}"

# The local image entrypoint runs migrations once in the migrate service; backend and
# workers skip it, and the image itself keeps it for migrate.
for name in LOCAL_BACKEND_SERVICES:
    assert "entrypoint" in local["services"][name] and not local["services"][name]["entrypoint"], name
    assert "--reload" not in local["services"][name]["command"], name
assert "entrypoint" not in local["services"]["migrate"]
assert local["services"]["migrate"]["command"] == [
    "bash",
    "-c",
    "bash /app/backend/scripts/import_checkout_data.sh && bash /app/backend/scripts/claim_credential_dir.sh",
]
assert local["services"]["migrate"]["restart"] == "no"
assert local["services"]["migrate"]["depends_on"]["db"]["condition"] == "service_healthy"
assert set(local["services"]["migrate"]["depends_on"]) == {"db"}

migrate_mounts = {volume["target"]: volume for volume in local["services"]["migrate"].get("volumes", [])}
assert migrate_mounts["/host/skiplec"]["type"] == "bind"
assert migrate_mounts["/host/skiplec"].get("bind") == {"create_host_path": True}
assert migrate_mounts["/host/skiplec"].get("read_only") is not True
assert migrate_mounts["/app/backend/data"]["type"] == "volume"
assert migrate_mounts["/app/backend/data"]["source"] == "local_app_data"
assert migrate_mounts["/host/checkout-data"]["type"] == "bind"
assert migrate_mounts["/host/checkout-data"]["read_only"] is True
assert migrate_mounts["/host/checkout-data"]["source"].endswith("/backend/data")
assert migrate_mounts["/host/checkout-file"]["type"] == "bind"
assert migrate_mounts["/host/checkout-file"]["read_only"] is True
assert migrate_mounts["/host/checkout-file"]["source"].endswith("/deploy/docker-compose.local.yml")
backup_mounts = {volume["target"]: volume for volume in local["services"]["backup"].get("volumes", [])}
assert backup_mounts["/data/checkout"]["type"] == "bind"
assert backup_mounts["/data/checkout"]["read_only"] is True
assert backup_mounts["/data/checkout"]["source"].endswith("/backend/data")

# One restore writes all three data volumes; the check service proves they come from
# the same restore before either storage service opens them.
DATA_VOLUME_TARGETS = {
    "local_postgres_data": "/data/postgres",
    "local_object_data": "/data/objects",
    "local_app_data": "/data/app",
}
restore_check = local["services"]["restore-check"]
assert restore_check["container_name"] == "skiplec-local-restore-check"
assert not restore_check.get("profiles")
assert restore_check["restart"] == "no"
assert restore_check["entrypoint"] == ["/bin/sh", "/backup.sh", "check"]
assert restore_check["image"] == local["services"]["backup"]["image"]
assert restore_check["image"] == local["services"]["db"]["image"]
restore_check_mounts = {volume["target"]: volume for volume in restore_check.get("volumes", [])}
assert set(restore_check_mounts) == {*DATA_VOLUME_TARGETS.values(), "/backup.sh"}, restore_check_mounts
for source, target in DATA_VOLUME_TARGETS.items():
    mount = restore_check_mounts[target]
    assert mount["type"] == "volume" and mount["source"] == source, mount
    assert mount.get("read_only") is True, mount
assert restore_check_mounts["/backup.sh"]["type"] == "bind"
assert restore_check_mounts["/backup.sh"]["source"].endswith("/deploy/backup.sh")
assert restore_check_mounts["/backup.sh"].get("read_only") is True

for name in ("db", "object-storage"):
    assert local["services"][name]["depends_on"]["restore-check"]["condition"] == "service_completed_successfully", name
assert local_dev["services"]["db"]["depends_on"]["restore-check"]["condition"] == "service_completed_successfully"

stack_data_volumes = {
    volume["source"]
    for name in ("db", "object-storage", "backend")
    for volume in local["services"][name].get("volumes", [])
    if volume.get("type") == "volume"
}
assert stack_data_volumes == set(DATA_VOLUME_TARGETS), stack_data_volumes
for name in ("backup", "restore", "restore-check"):
    data_mounts = {
        volume["source"]: volume
        for volume in local["services"][name].get("volumes", [])
        if volume.get("type") == "volume"
    }
    assert set(data_mounts) == stack_data_volumes, (name, data_mounts)
    assert {
        source: mount["target"] for source, mount in data_mounts.items()
    } == {source: target for source, target in DATA_VOLUME_TARGETS.items()}, name

restore_mounts = {volume["target"]: volume for volume in local["services"]["restore"].get("volumes", [])}
assert restore_mounts["/data/checkout"]["type"] == "bind"
assert restore_mounts["/data/checkout"]["source"].endswith("/backend/data")
assert restore_mounts["/data/checkout"].get("read_only") is not True

# Only migrate builds the backend image; every backend process runs the same image.
backend_builds = {name for name in BACKEND_IMAGE_SERVICES if local["services"][name].get("build")}
assert backend_builds == {"migrate"}, backend_builds
for name in BACKEND_IMAGE_SERVICES:
    assert local["services"][name].get("pull_policy") == "never", name
assert local["services"]["migrate"]["build"]["dockerfile"] == "deploy/Dockerfile.backend"
assert local["services"]["web"]["build"]["target"] == "app"
assert environment(local["services"]["web"])["ROOT_WEB_ROOT"] == "/usr/share/nginx/html"
backend_images = {local["services"][name].get("image") for name in BACKEND_IMAGE_SERVICES}
assert backend_images == {"${COMPOSE_PROJECT_NAME}-backend"}, backend_images

# backend and workers wait for migrations and the bucket before taking tasks.
for name in LOCAL_BACKEND_SERVICES:
    depends_on = local["services"][name]["depends_on"]
    assert depends_on["migrate"]["condition"] == "service_completed_successfully", name
    assert depends_on["createbuckets"]["condition"] == "service_completed_successfully", name
    assert depends_on["redis"]["condition"] == "service_started", name

backend_health = local["services"]["backend"]["healthcheck"]
assert backend_health["interval"] == "5s" and backend_health["timeout"] == "5s"
assert backend_health["retries"] == 12 and backend_health["start_period"] == "60s"
health_command = " ".join(backend_health["test"])
assert "/dev/tcp/127.0.0.1/8000" in health_command and "/api/health" in health_command and "200" in health_command
assert local["services"]["web"]["depends_on"]["backend"]["condition"] == "service_healthy"

# The local stack runs the image source; only the development overlay mounts the checkout.
for name in BACKEND_IMAGE_SERVICES:
    volumes = local["services"][name].get("volumes", [])
    assert all(volume.get("target") != "/app/backend" for volume in volumes), name
    assert all(not (volume.get("type") == "bind" and volume["source"].endswith("/backend")) for volume in volumes), name
for name in LOCAL_BACKEND_SERVICES:
    data_mounts = [volume for volume in local["services"][name].get("volumes", []) if volume.get("target") == "/app/backend/data"]
    assert len(data_mounts) == 1 and data_mounts[0]["type"] == "volume" and data_mounts[0]["source"] == "local_app_data", name
assert environment(local["services"]["web"])["OBJECT_STORAGE_HOST"] == "object-storage:9000"
bucket_name = environment(local["services"]["backend"])["S3_BUCKET_NAME"]
assert f"location ~ ^/{bucket_name}(?:/|$)" in nginx_conf, bucket_name
assert environment(local["services"]["createbuckets"])["S3_BUCKET_NAME"] == bucket_name

# The development overlay mounts source and backend data and enables reload.
for name in BACKEND_IMAGE_SERVICES:
    volumes = local_dev["services"][name].get("volumes", [])
    source_mounts = [volume for volume in volumes if volume.get("type") == "bind" and volume.get("target") == "/app/backend"]
    assert len(source_mounts) == 1 and source_mounts[0]["source"].endswith("/backend"), name
    data_mounts = [volume for volume in volumes if volume.get("target") == "/app/backend/data"]
    assert len(data_mounts) == 1 and data_mounts[0]["type"] == "bind" and data_mounts[0]["source"].endswith("/backend/data"), name
assert "--reload" in local_dev["services"]["backend"]["command"]
for stack in (local, local_port, local_dev):
    for name in BACKEND_IMAGE_SERVICES:
        assert environment(stack["services"][name])["S3_PRESIGN_ENDPOINT_URL"] == "/", name

assert not any(
    volume.get("target") == "/run/skiplec-daemon"
    for volume in services["backend-test"].get("volumes", [])
)
local_migrate_env = environment(local["services"]["migrate"])
for key, value in (
    ("DMXAPI_API_KEY", "${DMXAPI_API_KEY:-}"),
    ("DMXAPI_BASE_URL", "${DMXAPI_BASE_URL:-}"),
    ("OPENROUTER_API_KEY", "${OPENROUTER_API_KEY:-}"),
    ("OPENROUTER_BASE_URL", "${OPENROUTER_BASE_URL:-https://openrouter.ai/api/v1}"),
):
    assert local_migrate_env[key] == value, key
migration_only = {
    "DMXAPI_API_KEY", "DMXAPI_BASE_URL",
    "OPENROUTER_API_KEY", "OPENROUTER_BASE_URL",
    "NEWAPI_API_KEY", "NEWAPI_BASE_URL", "MODEL_PROVIDER_MAP",
    "CODEX2API_TOKEN", "CODEX_PROXY_BASE_URL", "CODEX_PROXY_DEFAULT_MODEL",
}
assert migration_only <= local_migrate_env.keys()
for name, service in local["services"].items():
    if name != "migrate":
        assert migration_only.isdisjoint(environment(service)), name
assert migration_only.isdisjoint(environment(services["backend-test"]))
assert environment(services["backend-test"])["REDIS_URL"] == "redis://redis-test:6379/0"
assert "redis-test" in services["backend-test"]["depends_on"]
backend_test_source = next(
    (
        volume
        for volume in services["backend-test"].get("volumes", [])
        if volume.get("target") == "/app/backend"
    ),
    None,
)
assert backend_test_source is not None
assert backend_test_source["type"] == "bind"
assert backend_test_source["read_only"] is True
backend_test_tmpfs = set(services["backend-test"].get("tmpfs", []))
assert {
    "/app/backend/data",
    "/app/backend/logs",
    "/app/backend/.mypy_cache",
    "/app/backend/.pytest_cache",
    "/app/backend/.ruff_cache",
    "/app/backend/htmlcov",
} <= backend_test_tmpfs
assert environment(services["backend-test"])["COVERAGE_FILE"] == "/tmp/.coverage"
assert environment(services["backend-test"])["PYTHONDONTWRITEBYTECODE"] == "1"
assert not services["backend-test"].get("env_file")
assert services["object-storage-test"]["tmpfs"] == ["/data"]
assert not services["object-storage-test"].get("ports")
assert services["redis-test"]["tmpfs"] == ["/data"]
assert not services["db-test"].get("container_name")
PY

for mountpoint in data logs .mypy_cache .pytest_cache .ruff_cache htmlcov; do
  git -C "$ROOT_DIR" ls-files --error-unmatch "backend/$mountpoint/.gitkeep" >/dev/null
done

grep -Fxq -- '    --cov-report=html:/tmp/htmlcov' "$ROOT_DIR/backend/pytest.ini"
grep -Fxq -- '    --cov-report=xml:/tmp/coverage.xml' "$ROOT_DIR/backend/pytest.ini"

echo "compose data isolation tests passed"
