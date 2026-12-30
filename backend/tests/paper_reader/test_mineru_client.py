import io
import json
import re
import zipfile

import httpx
import pytest

from app.core.config import settings
from app.gateway.mineru_batch import (
    MinerUBatchClient as MinerUClient,
)
from app.gateway.mineru_batch import (
    MinerUNotConfiguredError,
    MinerUParseFailedError,
    MinerUPollTimeoutError,
    MinerURequestError,
    MinerUResultError,
)
from app.paper_reader.mineru_client import resolve_mineru_token


def _zip_bytes(files: dict[str, bytes]) -> bytes:
    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, "w", zipfile.ZIP_DEFLATED) as archive:
        for name, data in files.items():
            archive.writestr(name, data)
    return buffer.getvalue()


def _layout_json(pages: int = 1) -> bytes:
    return json.dumps(
        {
            "pdf_info": [
                {
                    "page_idx": index,
                    "page_size": [612, 792],
                    "para_blocks": [{"index": 1, "type": "text", "bbox": [1, 1, 10, 10], "content": "hello"}],
                }
                for index in range(pages)
            ]
        }
    ).encode()


def _client(handler, *, token: str = "secret-token", **kwargs) -> MinerUClient:
    http_client = httpx.Client(transport=httpx.MockTransport(handler))
    return MinerUClient(token, http_client=http_client, **kwargs)


def _batch_response(*, code: int = 0, msg: str = "ok") -> httpx.Response:
    return httpx.Response(
        200,
        json={
            "code": code,
            "msg": msg,
            "data": {"batch_id": "batch-1", "file_urls": ["https://upload.example/put"]},
        },
    )


def _poll_response(state: str, **extra) -> httpx.Response:
    result = {"file_name": "paper.pdf", "state": state, "data_id": "doc-1", **extra}
    return httpx.Response(200, json={"code": 0, "msg": "ok", "data": {"batch_id": "batch-1", "extract_result": [result]}})


def test_missing_token_raises_before_any_request(monkeypatch):
    monkeypatch.setattr(settings, "APP_MODE", "clerk")
    monkeypatch.setattr(settings, "MINERU_API_TOKEN", "")
    assert resolve_mineru_token("someone") == ""

    calls: list[httpx.Request] = []

    def handler(request: httpx.Request) -> httpx.Response:
        calls.append(request)
        return httpx.Response(500)

    with pytest.raises(MinerUNotConfiguredError) as exc_info:
        _client(handler, token="").parse_pdf(b"%PDF-1.4", "paper.pdf", data_id="doc-1")
    assert str(exc_info.value) == "MinerU 未配置"
    assert calls == []


def test_upload_link_failure_raises_request_error():
    def handler(request: httpx.Request) -> httpx.Response:
        if request.method == "POST":
            return _batch_response(code=-60001, msg="upload url failed")
        raise AssertionError("upload must not be attempted")

    with pytest.raises(MinerURequestError) as exc_info:
        _client(handler).parse_pdf(b"%PDF-1.4", "paper.pdf", data_id="doc-1")
    assert "upload link" in str(exc_info.value).lower()
    assert "upload url failed" in str(exc_info.value)


def test_upload_link_http_error_raises_request_error():
    def handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(502, json={"code": -1, "msg": "bad gateway"})

    with pytest.raises(MinerURequestError, match="bad gateway"):
        _client(handler).parse_pdf(b"%PDF-1.4", "paper.pdf", data_id="doc-1")


def test_put_failure_raises_request_error_and_skips_polling():
    calls: list[str] = []

    def handler(request: httpx.Request) -> httpx.Response:
        calls.append(request.method)
        if request.method == "POST":
            return _batch_response()
        if request.method == "PUT":
            assert request.content == b"%PDF-1.4"
            return httpx.Response(500, text="upload failed")
        raise AssertionError("poll must not run after a failed PUT")

    with pytest.raises(MinerURequestError, match="file upload failed"):
        _client(handler).parse_pdf(b"%PDF-1.4", "paper.pdf", data_id="doc-1")
    assert calls == ["POST", "PUT"]


def test_poll_timeout_uses_capped_backoff_and_stops_at_deadline():
    now = 0.0
    sleeps: list[float] = []

    def clock() -> float:
        return now

    def fake_sleep(delay: float) -> None:
        nonlocal now
        sleeps.append(delay)
        now += delay

    def handler(request: httpx.Request) -> httpx.Response:
        if request.method == "POST":
            return _batch_response()
        if request.method == "PUT":
            return httpx.Response(200)
        return _poll_response("running")

    client = _client(
        handler,
        poll_timeout=20.0,
        poll_initial_interval=1.0,
        poll_max_interval=8.0,
        sleep=fake_sleep,
        clock=clock,
    )
    with pytest.raises(MinerUPollTimeoutError, match="timed out"):
        client.parse_pdf(b"%PDF-1.4", "paper.pdf", data_id="doc-1")
    assert sleeps == [1.0, 2.0, 4.0, 8.0, 5.0]
    assert max(sleeps) <= 8.0
    assert sum(sleeps) == pytest.approx(20.0)


def test_poll_timeout_stops_after_repeated_503():
    now = 0.0
    sleeps: list[float] = []
    poll_calls = 0

    def clock() -> float:
        return now

    def fake_sleep(delay: float) -> None:
        nonlocal now
        sleeps.append(delay)
        now += delay

    def handler(request: httpx.Request) -> httpx.Response:
        nonlocal poll_calls
        if request.method == "POST":
            return _batch_response()
        if request.method == "PUT":
            return httpx.Response(200)
        poll_calls += 1
        return httpx.Response(503, text="service unavailable")

    client = _client(
        handler,
        poll_timeout=10.0,
        poll_initial_interval=1.0,
        poll_max_interval=4.0,
        sleep=fake_sleep,
        clock=clock,
    )
    with pytest.raises(MinerUPollTimeoutError, match="timed out"):
        client.parse_pdf(b"%PDF-1.4", "paper.pdf", data_id="doc-1")

    assert poll_calls >= 1
    assert max(sleeps) <= 4.0
    assert sum(sleeps) == pytest.approx(10.0)


def test_download_timeout_stops_after_repeated_503():
    now = 0.0
    sleeps: list[float] = []
    download_calls = 0

    def clock() -> float:
        return now

    def fake_sleep(delay: float) -> None:
        nonlocal now
        sleeps.append(delay)
        now += delay

    def handler(request: httpx.Request) -> httpx.Response:
        nonlocal download_calls
        if request.method == "POST":
            return _batch_response()
        if request.method == "PUT":
            return httpx.Response(200)
        if request.url.path.endswith("/extract-results/batch/batch-1"):
            return _poll_response("done", full_zip_url="https://download.example/result.zip")
        download_calls += 1
        return httpx.Response(503, text="service unavailable")

    client = _client(
        handler,
        poll_timeout=8.0,
        poll_initial_interval=1.0,
        poll_max_interval=4.0,
        sleep=fake_sleep,
        clock=clock,
    )
    with pytest.raises(MinerUResultError, match="timed out"):
        client.parse_pdf(b"%PDF-1.4", "paper.pdf", data_id="doc-1")

    assert download_calls >= 1
    assert max(sleeps) <= 4.0
    assert sum(sleeps) == pytest.approx(8.0)


def test_parse_flow_shares_one_deadline_across_upload_poll_and_download():
    now = 0.0
    sleeps: list[float] = []
    poll_calls = 0
    download_calls = 0

    def clock() -> float:
        return now

    def fake_sleep(delay: float) -> None:
        nonlocal now
        sleeps.append(delay)
        now += delay

    def handler(request: httpx.Request) -> httpx.Response:
        nonlocal now, poll_calls, download_calls
        if request.method == "POST":
            now = 4.0
            return _batch_response()
        if request.method == "PUT":
            return httpx.Response(200)
        if request.url.path.endswith("/extract-results/batch/batch-1"):
            poll_calls += 1
            if poll_calls == 1:
                now = 6.0
                return _poll_response("running")
            now = 9.0
            return _poll_response("done", full_zip_url="https://download.example/result.zip")
        download_calls += 1
        return httpx.Response(503, text="service unavailable")

    client = _client(
        handler,
        poll_timeout=20.0,
        poll_initial_interval=1.0,
        poll_max_interval=8.0,
        sleep=fake_sleep,
        clock=clock,
    )
    with pytest.raises(MinerUResultError, match="timed out"):
        client.parse_pdf(b"%PDF-1.4", "paper.pdf", data_id="doc-1")

    # Upload and polling consumed 9 of the 20 seconds; download gets the remaining 11.
    assert sleeps[0] == 1.0
    assert sum(sleeps[1:]) == pytest.approx(11.0)
    assert download_calls >= 1
    assert now == pytest.approx(20.0)


def test_request_timeout_uses_remaining_budget_and_stops_before_expired_request():
    now = 0.0
    request_timeouts: list[dict[str, float]] = []
    methods: list[str] = []

    def clock() -> float:
        return now

    def handler(request: httpx.Request) -> httpx.Response:
        nonlocal now
        methods.append(request.method)
        request_timeouts.append(request.extensions["timeout"])
        if request.method == "POST":
            now = 17.0
            return _batch_response()
        if request.method == "PUT":
            now = 20.0
            return httpx.Response(200)
        raise AssertionError("no request may be sent after the deadline")

    client = _client(handler, request_timeout=5.0, poll_timeout=20.0, poll_initial_interval=1.0, clock=clock)
    with pytest.raises(MinerUPollTimeoutError, match="timed out"):
        client.parse_pdf(b"%PDF-1.4", "paper.pdf", data_id="doc-1")

    assert methods == ["POST", "PUT"]
    assert request_timeouts == [
        {"connect": 5.0, "read": 5.0, "write": 5.0, "pool": 5.0},
        {"connect": 3.0, "read": 3.0, "write": 3.0, "pool": 3.0},
    ]


def test_poll_failed_state_raises_parse_failed_with_reason():
    def handler(request: httpx.Request) -> httpx.Response:
        if request.method == "POST":
            return _batch_response()
        if request.method == "PUT":
            return httpx.Response(200)
        return _poll_response("failed", err_msg="encrypted PDF")

    with pytest.raises(MinerUParseFailedError, match="encrypted PDF"):
        _client(handler).parse_pdf(b"%PDF-1.4", "paper.pdf", data_id="doc-1")


def test_done_result_without_layout_json_raises_result_error():
    archive = _zip_bytes({"full.md": b"# Paper\n"})

    def handler(request: httpx.Request) -> httpx.Response:
        if request.method == "POST":
            return _batch_response()
        if request.method == "PUT":
            return httpx.Response(200)
        if request.url.path.endswith("/extract-results/batch/batch-1"):
            return _poll_response("done", full_zip_url="https://download.example/result.zip")
        assert request.url == "https://download.example/result.zip"
        return httpx.Response(200, content=archive)

    with pytest.raises(MinerUResultError, match="missing layout JSON"):
        _client(handler).parse_pdf(b"%PDF-1.4", "paper.pdf", data_id="doc-1")


def test_archive_download_rejects_declared_size_without_reading_body(monkeypatch):
    from app.gateway import mineru_batch

    monkeypatch.setattr(mineru_batch, "MAX_DOWNLOAD_BYTES", 10)
    iterated: list[bool] = []

    class _HugeArchiveStream(httpx.SyncByteStream):
        def __iter__(self):
            iterated.append(True)
            yield b"x" * 6
            yield b"x" * 6

    def handler(request: httpx.Request) -> httpx.Response:
        if request.method == "POST":
            return _batch_response()
        if request.method == "PUT":
            return httpx.Response(200)
        if request.url.path.endswith("/extract-results/batch/batch-1"):
            return _poll_response("done", full_zip_url="https://download.example/result.zip")
        return httpx.Response(
            200,
            headers={"Content-Length": "999999"},
            stream=_HugeArchiveStream(),
        )

    with pytest.raises(MinerUResultError, match="too large"):
        _client(handler).parse_pdf(b"%PDF-1.4", "paper.pdf", data_id="doc-1")
    assert iterated == []


def test_archive_download_stops_streaming_after_crossing_size_limit(monkeypatch):
    from app.gateway import mineru_batch

    monkeypatch.setattr(mineru_batch, "MAX_DOWNLOAD_BYTES", 10)

    class _ChunkedArchiveStream(httpx.SyncByteStream):
        def __iter__(self):
            yield b"123456"
            yield b"78901"
            raise AssertionError("archive reader must stop once the limit is crossed")

    def handler(request: httpx.Request) -> httpx.Response:
        if request.method == "POST":
            return _batch_response()
        if request.method == "PUT":
            return httpx.Response(200)
        if request.url.path.endswith("/extract-results/batch/batch-1"):
            return _poll_response("done", full_zip_url="https://download.example/result.zip")
        return httpx.Response(200, stream=_ChunkedArchiveStream())

    with pytest.raises(MinerUResultError, match="too large"):
        _client(handler).parse_pdf(b"%PDF-1.4", "paper.pdf", data_id="doc-1")


def test_successful_batch_flow_returns_layout_and_markdown():
    layout = _layout_json(pages=3)
    archive = _zip_bytes({"layout.json": layout, "full.md": "# Paper\n\nBody"})
    seen: list[tuple[str, str, bytes | None]] = []

    def handler(request: httpx.Request) -> httpx.Response:
        seen.append((request.method, str(request.url), request.content))
        if request.method == "POST":
            assert request.headers["authorization"] == "Bearer secret-token"
            body = json.loads(request.content)
            assert body["files"] == [{"name": "paper.pdf", "data_id": "doc-1"}]
            return _batch_response()
        if request.method == "PUT":
            assert "content-type" not in request.headers
            return httpx.Response(200)
        if request.url.path.endswith("/extract-results/batch/batch-1"):
            assert request.headers["authorization"] == "Bearer secret-token"
            return _poll_response("done", full_zip_url="https://download.example/result.zip")
        assert request.url == "https://download.example/result.zip"
        return httpx.Response(200, content=archive)

    result = _client(handler).parse_pdf(b"%PDF-1.4", "paper.pdf", data_id="doc-1")
    assert result.layout_json == layout
    assert result.markdown == "# Paper\n\nBody"
    assert result.layout_file_name == "layout.json"
    assert result.pages == 3
    assert [item[0] for item in seen] == ["POST", "PUT", "GET", "GET"]


def test_invalid_archive_raises_result_error():
    def handler(request: httpx.Request) -> httpx.Response:
        if request.method == "POST":
            return _batch_response()
        if request.method == "PUT":
            return httpx.Response(200)
        if request.url.path.endswith("/extract-results/batch/batch-1"):
            return _poll_response("done", full_zip_url="https://download.example/result.zip")
        return httpx.Response(200, content=b"not a zip")

    with pytest.raises(MinerUResultError, match="invalid"):
        _client(handler).parse_pdf(b"%PDF-1.4", "paper.pdf", data_id="doc-1")


def test_non_ascii_data_id_is_normalized_to_mineru_safe_ascii():
    layout = _layout_json()
    archive = _zip_bytes({"layout.json": layout})
    sent_data_id = ""

    def handler(request: httpx.Request) -> httpx.Response:
        nonlocal sent_data_id
        if request.method == "POST":
            body = json.loads(request.content)
            sent_data_id = body["files"][0]["data_id"]
            return _batch_response()
        if request.method == "PUT":
            return httpx.Response(200)
        if request.url.path.endswith("/extract-results/batch/batch-1"):
            return httpx.Response(
                200,
                json={
                    "code": 0,
                    "msg": "ok",
                    "data": {
                        "batch_id": "batch-1",
                        "extract_result": [
                            {
                                "file_name": "注意力机制.pdf",
                                "state": "done",
                                "data_id": sent_data_id,
                                "full_zip_url": "https://download.example/result.zip",
                            }
                        ],
                    },
                },
            )
        return httpx.Response(200, content=archive)

    result = _client(handler).parse_pdf(
        b"%PDF-1.4", "注意力机制.pdf", data_id="注意力机制-document-id"
    )

    assert result.layout_json == layout
    assert re.fullmatch(r"[A-Za-z0-9_.-]{1,128}", sent_data_id)
    assert sent_data_id != "注意力机制-document-id"


def test_poll_retries_429_and_5xx_until_done():
    layout = _layout_json()
    archive = _zip_bytes({"layout.json": layout})
    poll_calls = 0

    def handler(request: httpx.Request) -> httpx.Response:
        nonlocal poll_calls
        if request.method == "POST":
            return _batch_response()
        if request.method == "PUT":
            return httpx.Response(200)
        if request.url.path.endswith("/extract-results/batch/batch-1"):
            poll_calls += 1
            if poll_calls == 1:
                return httpx.Response(429, json={"msg": "slow down"})
            if poll_calls == 2:
                return httpx.Response(503, text="unavailable")
            return _poll_response("done", full_zip_url="https://download.example/result.zip")
        return httpx.Response(200, content=archive)

    sleeps: list[float] = []
    result = _client(
        handler,
        poll_timeout=30.0,
        poll_initial_interval=1.0,
        sleep=sleeps.append,
        clock=lambda: 0.0,
    ).parse_pdf(b"%PDF-1.4", "paper.pdf", data_id="doc-1")

    assert result.layout_json == layout
    assert poll_calls == 3
    assert sleeps == [1.0, 2.0]


def test_poll_retries_transport_errors_until_done():
    archive = _zip_bytes({"layout.json": _layout_json()})
    poll_calls = 0

    def handler(request: httpx.Request) -> httpx.Response:
        nonlocal poll_calls
        if request.method == "POST":
            return _batch_response()
        if request.method == "PUT":
            return httpx.Response(200)
        if request.url.path.endswith("/extract-results/batch/batch-1"):
            poll_calls += 1
            if poll_calls == 1:
                raise httpx.ConnectError("connection reset", request=request)
            return _poll_response("done", full_zip_url="https://download.example/result.zip")
        return httpx.Response(200, content=archive)

    result = _client(
        handler,
        poll_timeout=30.0,
        poll_initial_interval=1.0,
        sleep=lambda _: None,
        clock=lambda: 0.0,
    ).parse_pdf(b"%PDF-1.4", "paper.pdf", data_id="doc-1")
    assert result.pages == 1
    assert poll_calls == 2


def test_poll_permanent_4xx_fails_without_retry():
    poll_calls = 0

    def handler(request: httpx.Request) -> httpx.Response:
        nonlocal poll_calls
        if request.method == "POST":
            return _batch_response()
        if request.method == "PUT":
            return httpx.Response(200)
        poll_calls += 1
        return httpx.Response(400, json={"msg": "bad request"})

    with pytest.raises(MinerURequestError, match="bad request"):
        _client(handler, sleep=lambda _: None, clock=lambda: 0.0).parse_pdf(
            b"%PDF-1.4", "paper.pdf", data_id="doc-1"
        )
    assert poll_calls == 1


def test_download_retries_503_and_transport_error_until_success():
    archive = _zip_bytes({"layout.json": _layout_json()})
    download_calls = 0

    def handler(request: httpx.Request) -> httpx.Response:
        nonlocal download_calls
        if request.method == "POST":
            return _batch_response()
        if request.method == "PUT":
            return httpx.Response(200)
        if request.url.path.endswith("/extract-results/batch/batch-1"):
            return _poll_response("done", full_zip_url="https://download.example/result.zip")
        download_calls += 1
        if download_calls == 1:
            return httpx.Response(503, text="retry")
        if download_calls == 2:
            raise httpx.ReadError("connection dropped", request=request)
        return httpx.Response(200, content=archive)

    sleeps: list[float] = []
    result = _client(
        handler,
        poll_timeout=30.0,
        poll_initial_interval=1.0,
        sleep=sleeps.append,
        clock=lambda: 0.0,
    ).parse_pdf(b"%PDF-1.4", "paper.pdf", data_id="doc-1")

    assert result.pages == 1
    assert download_calls == 3
    assert sleeps == [1.0, 2.0]


def test_download_permanent_4xx_fails_without_retry():
    download_calls = 0

    def handler(request: httpx.Request) -> httpx.Response:
        nonlocal download_calls
        if request.method == "POST":
            return _batch_response()
        if request.method == "PUT":
            return httpx.Response(200)
        if request.url.path.endswith("/extract-results/batch/batch-1"):
            return _poll_response("done", full_zip_url="https://download.example/result.zip")
        download_calls += 1
        return httpx.Response(404, json={"msg": "gone"})

    with pytest.raises(MinerUResultError, match="gone"):
        _client(handler, sleep=lambda _: None, clock=lambda: 0.0).parse_pdf(
            b"%PDF-1.4", "paper.pdf", data_id="doc-1"
        )
    assert download_calls == 1


def test_result_archive_url_must_use_https():
    download_calls = 0

    def handler(request: httpx.Request) -> httpx.Response:
        nonlocal download_calls
        if request.method == "POST":
            return _batch_response()
        if request.method == "PUT":
            return httpx.Response(200)
        if request.url.path.endswith("/extract-results/batch/batch-1"):
            return _poll_response("done", full_zip_url="http://download.example/result.zip")
        download_calls += 1
        return httpx.Response(200, content=b"")

    with pytest.raises(MinerUResultError, match="HTTPS"):
        _client(handler).parse_pdf(b"%PDF-1.4", "paper.pdf", data_id="doc-1")
    assert download_calls == 0


def test_oversized_markdown_entry_is_skipped_while_layout_is_kept(monkeypatch):
    from app.gateway import mineru_batch

    monkeypatch.setattr(mineru_batch, "MAX_ARCHIVE_ENTRY_BYTES", 10)
    archive = _zip_bytes({"layout.json": _layout_json(), "full.md": b"# a long markdown body"})

    def handler(request: httpx.Request) -> httpx.Response:
        if request.method == "POST":
            return _batch_response()
        if request.method == "PUT":
            return httpx.Response(200)
        if request.url.path.endswith("/extract-results/batch/batch-1"):
            return _poll_response("done", full_zip_url="https://download.example/result.zip")
        return httpx.Response(200, content=archive)

    result = _client(handler).parse_pdf(b"%PDF-1.4", "paper.pdf", data_id="doc-1")
    assert result.pages == 1
    assert result.markdown is None


def test_oversized_non_layout_json_is_not_read_as_layout(monkeypatch):
    from app.gateway import mineru_batch

    monkeypatch.setattr(mineru_batch, "MAX_ARCHIVE_ENTRY_BYTES", 10)
    archive = _zip_bytes({"content_list.json": _layout_json()})

    def handler(request: httpx.Request) -> httpx.Response:
        if request.method == "POST":
            return _batch_response()
        if request.method == "PUT":
            return httpx.Response(200)
        if request.url.path.endswith("/extract-results/batch/batch-1"):
            return _poll_response("done", full_zip_url="https://download.example/result.zip")
        return httpx.Response(200, content=archive)

    with pytest.raises(MinerUResultError, match="missing layout JSON"):
        _client(handler).parse_pdf(b"%PDF-1.4", "paper.pdf", data_id="doc-1")


def test_layout_named_middle_json_keeps_the_larger_layout_limit(monkeypatch):
    from app.gateway import mineru_batch

    monkeypatch.setattr(mineru_batch, "MAX_ARCHIVE_ENTRY_BYTES", 10)
    archive = _zip_bytes({"paper_middle.json": _layout_json()})

    def handler(request: httpx.Request) -> httpx.Response:
        if request.method == "POST":
            return _batch_response()
        if request.method == "PUT":
            return httpx.Response(200)
        if request.url.path.endswith("/extract-results/batch/batch-1"):
            return _poll_response("done", full_zip_url="https://download.example/result.zip")
        return httpx.Response(200, content=archive)

    result = _client(handler).parse_pdf(b"%PDF-1.4", "paper.pdf", data_id="doc-1")
    assert result.pages == 1
    assert result.layout_file_name == "paper_middle.json"


def test_uncompressed_archive_total_limit_rejects_zip_bomb(monkeypatch):
    from app.gateway import mineru_batch

    monkeypatch.setattr(mineru_batch, "MAX_ARCHIVE_UNCOMPRESSED_BYTES", 10)
    archive = _zip_bytes({"layout.json": _layout_json(), "full.md": b"12345678901"})

    def handler(request: httpx.Request) -> httpx.Response:
        if request.method == "POST":
            return _batch_response()
        if request.method == "PUT":
            return httpx.Response(200)
        if request.url.path.endswith("/extract-results/batch/batch-1"):
            return _poll_response("done", full_zip_url="https://download.example/result.zip")
        return httpx.Response(200, content=archive)

    with pytest.raises(MinerUResultError, match="too large"):
        _client(handler).parse_pdf(b"%PDF-1.4", "paper.pdf", data_id="doc-1")


def test_on_uploaded_callback_runs_after_put_and_before_polling():
    archive = _zip_bytes({"layout.json": _layout_json()})
    events: list[str] = []

    def handler(request: httpx.Request) -> httpx.Response:
        events.append(request.method)
        if request.method == "POST":
            return _batch_response()
        if request.method == "PUT":
            return httpx.Response(200)
        if request.url.path.endswith("/extract-results/batch/batch-1"):
            events.append("poll")
            return _poll_response("done", full_zip_url="https://download.example/result.zip")
        return httpx.Response(200, content=archive)

    _client(handler).parse_pdf(
        b"%PDF-1.4",
        "paper.pdf",
        data_id="doc-1",
        on_uploaded=lambda: events.append("uploaded"),
    )

    assert events[:3] == ["POST", "PUT", "uploaded"]
    assert events[3] == "GET"
