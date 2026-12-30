"""Page reads against a real HTTP endpoint with controlled storage stalls."""

import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from threading import Thread
from types import SimpleNamespace

import pytest
from botocore.exceptions import ClientError, EndpointConnectionError, ReadTimeoutError
from fastapi import FastAPI, HTTPException
from fastapi.responses import StreamingResponse
from fastapi.testclient import TestClient

from app.core.config import settings
from app.notes.export_routes import get_pdf_manifest, get_static_file
from app.notes.note_helpers import _get_note_version
from app.shared.s3_service import S3Service, client
from app.shared.s3_service.page_reads import PageReadMiddleware, active_page_read

PAYLOAD = bytes(range(256)) * 8192
SOCKET_SECONDS = 0.25
CALL_SECONDS = 0.45
DETAIL = "Document storage is temporarily unavailable"


def wait_for_gets(storage, count, timeout=5.0):
    # A client timeout can end before the server thread records the request it timed out on.
    deadline = time.monotonic() + timeout
    while len(storage.gets) < count and time.monotonic() < deadline:
        time.sleep(0.01)


class _SocketTimeoutClock:
    """Advance one socket timeout per read so retry budgets do not depend on machine speed."""

    def __init__(self):
        self._now = 0.0

    def monotonic(self):
        value = self._now
        self._now += SOCKET_SECONDS
        return value


@pytest.fixture(autouse=True)
def storage_credentials(monkeypatch):
    monkeypatch.delenv("AWS_SESSION_TOKEN", raising=False)
    monkeypatch.setattr(settings, "AWS_ACCESS_KEY_ID", "test-key")
    monkeypatch.setattr(settings, "AWS_SECRET_ACCESS_KEY", "test-secret")


def test_default_client_pins_timeouts_and_retries(monkeypatch):
    monkeypatch.setenv("AWS_RETRY_MODE", "standard")
    monkeypatch.setenv("AWS_MAX_ATTEMPTS", "1")
    config = S3Service().s3_client.meta.config
    assert (config.connect_timeout, config.read_timeout) == (60, 60)
    assert config.retries == {"mode": "legacy", "total_max_attempts": 5}


class StorageHandler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def headers_for(self, status, length):
        self.send_response(status)
        self.send_header("Content-Length", str(length))
        self.send_header("Connection", "close")
        self.end_headers()

    def do_HEAD(self):
        if self.path.endswith("/silent"):
            self.do_GET()
            return
        self.headers_for(200, len(PAYLOAD))

    def do_GET(self):
        key = self.path.rsplit("/", 1)[-1]
        self.server.gets.append(key)
        if key == "silent" or (key == "recover" and len(self.server.gets) == 1):
            # Wait for the client to time out and close the connection.
            self.connection.settimeout(20)
            self.connection.recv(1)
            return
        mode = self.server.mode
        if mode == "stall-error" or (mode in ("recover-error", "disconnect-error") and len(self.server.gets) == 1):
            self.headers_for(503, 100)
            if mode != "disconnect-error":
                self.connection.settimeout(20)
                self.connection.recv(1)
            return
        if mode == "recover-503" and len(self.server.gets) == 1:
            mode = (503, "SlowDown")
        if isinstance(mode, tuple):
            status, code = mode
            body = f"<Error><Code>{code}</Code></Error>".encode()
            self.headers_for(status, len(body))
            self.wfile.write(body)
            return
        if key == ".note_version":
            self.headers_for(200, 1)
            self.wfile.write(b"3")
            return

        self.headers_for(200, len(PAYLOAD))
        if key == "slow":
            for offset in range(0, len(PAYLOAD), 256 * 1024):
                time.sleep(0.08)
                self.wfile.write(PAYLOAD[offset : offset + 256 * 1024])
        elif key == "stall":
            self.connection.settimeout(5)
            self.connection.recv(1)
        else:
            if key == "stream":
                time.sleep(2 * SOCKET_SECONDS)
            self.wfile.write(PAYLOAD)

    def do_PUT(self):
        self.server.puts += 1
        self.server.objects[self.path] = self.rfile.read(int(self.headers["Content-Length"]))
        if self.path.endswith("/lost") and self.server.puts == 1:
            self.close_connection = True
            return
        time.sleep(2 * SOCKET_SECONDS)
        self.headers_for(200, 0)


@pytest.fixture
def storage(monkeypatch, request):
    monkeypatch.setattr(client, "PAGE_READ_SOCKET_SECONDS", SOCKET_SECONDS)
    monkeypatch.setattr(client, "PAGE_READ_CALL_SECONDS", CALL_SECONDS)
    clock = _SocketTimeoutClock()
    monkeypatch.setattr(client, "time", SimpleNamespace(monotonic=clock.monotonic))
    with ThreadingHTTPServer(("127.0.0.1", 0), StorageHandler, bind_and_activate=False) as server:
        server.server_bind()
        server.mode = getattr(request, "param", None)
        server.gets = []
        server.puts = 0
        server.objects = {}
        monkeypatch.setattr(settings, "S3_ENDPOINT_URL", f"http://127.0.0.1:{server.server_port}")
        if server.mode != "refused":
            server.server_activate()
        thread = Thread(target=server.serve_forever, args=(0.02,))
        thread.start()
        try:
            yield server
        finally:
            server.shutdown()
            thread.join()


@pytest.fixture
def app():
    app = FastAPI()
    app.add_middleware(PageReadMiddleware)
    return app


def test_silent_storage_stops_retries_and_short_circuits_next_call(app, storage):
    failures = []

    @app.get("/")
    def page():
        service = S3Service()
        config = service.s3_client.meta.config
        assert (config.connect_timeout, config.read_timeout) == (SOCKET_SECONDS, SOCKET_SECONDS)
        assert config.retries == {"mode": "legacy", "total_max_attempts": 5}
        for target, key in [(service, "silent"), (S3Service(), "next")]:
            try:
                target.get_object_bytes(key)
            except ReadTimeoutError as exc:
                failures.append(exc)
        return []

    response = TestClient(app).get("/")
    assert response.status_code == 503
    assert response.json() == {"detail": DETAIL}
    # Check outside the handler because middleware also converts uncaught errors to 503.
    first, second = failures
    assert second is first
    wait_for_gets(storage, 2)
    assert storage.gets == ["silent", "silent"]


@pytest.mark.parametrize("storage", ["recover", "refused"], indirect=True)
def test_short_outage_recovers(app, storage):
    key = storage.mode

    @app.get("/")
    def page():
        service = S3Service()
        if key == "refused":
            # Start listening only after a real connection refusal.
            def start_listener(caught_exception, **kwargs):
                if isinstance(caught_exception, EndpointConnectionError):
                    storage.server_activate()

            service.s3_client.meta.events.register("needs-retry.s3", start_listener)
        assert service.get_object_bytes(key) == PAYLOAD
        return "ok"

    assert TestClient(app).get("/").status_code == 200
    expected = [key] if key == "refused" else [key, key]
    wait_for_gets(storage, len(expected))
    assert storage.gets == expected


def test_transfer_worker_records_a_header_timeout(app, storage, tmp_path):
    @app.get("/")
    def page():
        try:
            S3Service().download_file("silent", str(tmp_path / "download"))
        except ReadTimeoutError:
            return []

    response = TestClient(app).get("/")
    assert response.status_code == 503
    assert response.json() == {"detail": DETAIL}
    wait_for_gets(storage, 2)
    assert storage.gets == ["silent", "silent"]


def test_continuous_download_outlives_socket_timeout(app, storage, tmp_path):
    @app.get("/")
    def page():
        service = S3Service()
        assert service.get_object_bytes("slow") == PAYLOAD
        path = tmp_path / "download"
        assert service.download_file("slow", str(path))
        assert path.read_bytes() == PAYLOAD
        return "ok"

    assert TestClient(app).get("/").status_code == 200


@pytest.mark.parametrize("status", [200, 404, 503, None])
def test_stalled_body_overrides_page_response(app, storage, status):
    @app.api_route("/", methods=["GET", "HEAD"])
    def page():
        try:
            S3Service().get_object_bytes("stall")
        except ReadTimeoutError:
            if status is None:
                raise
            if status != 200:
                raise HTTPException(status_code=status, detail="custom") from None
        return []

    http = TestClient(app)
    response = http.get("/")
    assert response.status_code == 503
    assert response.json() == {"detail": "custom" if status == 503 else DETAIL}
    if status == 200:
        assert http.head("/").status_code == 503


@pytest.mark.parametrize("storage", ["recover-error", "disconnect-error", "recover-503"], indirect=True)
def test_note_version_recovers_after_interrupted_error_body(app, storage):
    @app.get("/")
    def page():
        return _get_note_version("reader", "task")

    response = TestClient(app).get("/")
    assert response.status_code == 200
    assert response.json() == 3
    wait_for_gets(storage, 2)
    assert storage.gets == [".note_version"] * 2


@pytest.fixture
def immediate_backoff(monkeypatch):
    # Exercise all SDK attempts without random delays between them.
    monkeypatch.setattr("botocore.retryhandler.delay_exponential", lambda **kwargs: 0)


@pytest.mark.parametrize("storage", ["stall-error", pytest.param((503, "SlowDown"), id="503")], indirect=True)
@pytest.mark.parametrize("key", [".note_version", "all_pages.json", "pdf_manifest.json"])
def test_storage_error_overrides_note_fallback(app, storage, key, immediate_backoff):
    @app.get("/")
    def page():
        if key == ".note_version":
            return _get_note_version("reader", "task")
        if key == "all_pages.json":
            return get_static_file("task", "slides_img/all_pages.json", "reader")
        return get_pdf_manifest("task", "reader")

    response = TestClient(app).get("/")
    assert response.status_code == 503
    assert response.json() == {"detail": DETAIL}
    expected = 2 if storage.mode == "stall-error" else 5
    wait_for_gets(storage, expected)
    assert storage.gets == [key] * expected


@pytest.mark.parametrize("storage", ["stall-error"], indirect=True)
def test_call_time_budget_allows_three_timed_out_attempts(app, storage, immediate_backoff, monkeypatch):
    # Each timed-out attempt costs SOCKET_SECONDS, so a three-timeout budget stops after the third attempt.
    monkeypatch.setattr(client, "PAGE_READ_CALL_SECONDS", 3 * SOCKET_SECONDS)

    @app.get("/")
    def page():
        return _get_note_version("reader", "task")

    response = TestClient(app).get("/")
    assert response.status_code == 503
    assert response.json() == {"detail": DETAIL}
    wait_for_gets(storage, 3)
    assert storage.gets == [".note_version"] * 3


@pytest.mark.parametrize(
    "storage", [(500, "InternalError"), (429, "TooManyRequests"), (400, "Throttling")], indirect=True, ids=str
)
def test_final_service_failure_is_retryable(app, storage, immediate_backoff):
    @app.get("/")
    def page():
        return S3Service().get_object_bytes("document")

    response = TestClient(app).get("/")
    assert response.status_code == 503
    assert response.json() == {"detail": DETAIL}


@pytest.mark.parametrize("storage", [(404, "NoSuchKey")], indirect=True)
def test_missing_key_is_normal(app, storage):
    @app.get("/")
    def page():
        return S3Service().get_object_bytes("missing", strict=True)

    response = TestClient(app).get("/")
    assert response.status_code == 200
    assert response.json() is None


@pytest.mark.parametrize("storage", [(403, "AccessDenied")], indirect=True)
def test_permission_error_preserves_service_code(app, storage):
    @app.get("/")
    def page():
        with pytest.raises(ClientError) as caught:
            S3Service().get_object_bytes("private", strict=True)
        return caught.value.response["Error"]["Code"]

    response = TestClient(app).get("/")
    assert response.status_code == 200
    assert response.json() == "AccessDenied"


def test_stream_restores_default_timeout_after_response_starts(app, storage):
    @app.get("/")
    def page():
        service = S3Service()
        body = service.s3_client.get_object(Bucket=service.bucket_name, Key="stream")["Body"]

        def chunks():
            assert active_page_read() is None
            yield from body.iter_chunks(65536)

        return StreamingResponse(chunks())

    response = TestClient(app).get("/")
    assert response.status_code == 200
    assert response.content == PAYLOAD


@pytest.mark.parametrize("key", ["put", "upload", "lost"])
def test_writes_tolerate_slow_or_lost_acknowledgement(app, storage, tmp_path, key):
    @app.post("/")
    def write():
        assert active_page_read() is None
        service = S3Service(bucket_name="test-bucket")
        config = service.s3_client.meta.config
        assert (config.connect_timeout, config.read_timeout) == (60, 60)
        if key == "upload":
            path = tmp_path / "upload"
            path.write_bytes(PAYLOAD)
            return service.upload_file(str(path), key)
        return service.put_object_bytes(key, PAYLOAD)

    response = TestClient(app).post("/")
    assert response.status_code == 200
    assert response.json() is True
    assert storage.puts == (2 if key == "lost" else 1)
    assert storage.objects == {f"/test-bucket/{key}": PAYLOAD}
