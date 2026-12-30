"""Transcription through the user's selected Endpoint, with chunk reuse and capability fallback."""

import json
import re
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

import httpx
import pytest

from app.core.config import settings
from app.gateway.billing import CallAttribution
from app.gateway.endpoints import STT_NOT_READY_MESSAGE
from app.gateway.errors import InsufficientBalanceError, SttNotReadyError, UpstreamError
from app.llm.endpoint_config_service import EndpointRuntimeConfig
from app.note_generation.chaptered.transcript import parse_transcript
from app.shared.path_helper import UniversalFileHandler
from app.shared.stage_inputs import input_sha256
from app.transcription import endpoint_stt_service
from app.transcription.chunks import (
    CHUNK_RESULTS_DIR,
    AudioChunk,
    ChunkTooLargeError,
    ChunkTranscript,
    SavedChunks,
)
from app.transcription.endpoint_stt_service import TranscriptionError, transcribe_with_endpoint
from app.transcription.settings_service import TranscriptionSelection, TranscriptionSettings

ATTRIBUTION = CallAttribution("transcription")


@pytest.fixture
def local_stt(monkeypatch):
    state = {
        "api_key": "test-key",
        "base_url": "https://audio.example.test/v1",
        "display_name": "My Whisper",
        "model": "whisper-large-v3",
        "settings": TranscriptionSettings(
            endpoint_id="whisper",
            model="whisper-large-v3",
            language="",
            chunk_seconds=5400,
            parallel=1,
        ),
        "requests": [],
        "sleeps": [],
    }
    monkeypatch.setattr(settings, "APP_MODE", "local")
    monkeypatch.setattr("app.gateway.endpoints.validate_provider_base_url", lambda *a, **k: None)
    monkeypatch.setattr(
        "app.gateway.endpoints.get_endpoint_config",
        lambda *a, **k: EndpointRuntimeConfig(
            endpoint_id="whisper",
            display_name=state["display_name"],
            driver="openai_chat",
            base_url=state["base_url"],
            models_url="",
            api_key=state["api_key"],
            default_model=state["model"],
            model_ids=[],
            is_active=True,
        ),
    )
    monkeypatch.setattr(endpoint_stt_service, "read_settings", lambda _uid: state["settings"])
    monkeypatch.setattr(endpoint_stt_service, "time", SimpleNamespace(sleep=state["sleeps"].append))
    monkeypatch.setattr(endpoint_stt_service.random, "uniform", lambda *_args: 0.0)
    return state


def _chunks(tmp_path, starts=(0.0, 60.0)):
    chunks = []
    for index, start in enumerate(starts):
        path = tmp_path / f"c{index}.mp3"
        path.write_bytes(b"chunk")
        chunks.append(AudioChunk(index=index, path=str(path), start=start, end=start + 60.0))
    return chunks


def _mock_client(requests: list[httpx.Request], handler=None):
    def default_handler(request: httpx.Request) -> httpx.Response:
        requests.append(request)
        chunk = re.search(rb'filename="c(\d)\.mp3"', request.content).group(1).decode()
        return httpx.Response(
            200,
            json={"text": "...", "segments": [{"start": 1.0, "end": 4.5, "text": f" chunk {chunk} says hi"}]},
        )

    transport = httpx.MockTransport(handler or default_handler)
    return lambda *a, **k: httpx.Client(transport=transport)


def _run_http(local_stt, tmp_path, handler=None, *, chunks=None, **kwargs):
    audio = tmp_path / "lecture.mp3"
    audio.write_bytes(b"audio")
    requests = local_stt["requests"]
    selected = chunks if chunks is not None else _chunks(tmp_path)
    for chunk in selected:
        if not Path(chunk.path).exists():
            Path(chunk.path).write_bytes(b"chunk")
    with (
        patch.object(endpoint_stt_service, "split_audio", return_value=selected),
        patch("app.gateway.protocols.new_client", _mock_client(requests, handler)),
    ):
        return transcribe_with_endpoint(str(audio), "clerk_test", attribution=ATTRIBUTION, **kwargs)


def test_three_chunks_are_offset_and_stitched_into_timed_cues(local_stt, tmp_path):
    chunks = []
    for index, offset in enumerate((0.0, 3600.0, 7200.0)):
        path = tmp_path / f"c{index}.mp3"
        path.write_bytes(b"chunk")
        chunks.append(AudioChunk(index=index, path=str(path), start=offset, end=offset + 3600.0))
    transcript = _run_http(local_stt, tmp_path, chunks=chunks)
    requests = local_stt["requests"]
    assert all(b"whisper-large-v3" in r.content and b"verbose_json" in r.content for r in requests)
    assert all(r.headers["authorization"] == "Bearer test-key" for r in requests)
    assert all(b"name=\"timestamp_granularities\"" not in r.content for r in requests)
    segments = parse_transcript(transcript.vtt)
    assert sorted((s.start, s.end, s.text) for s in segments) == [
        (1, 4.5, "chunk 0 says hi"),
        (3601, 3604.5, "chunk 1 says hi"),
        (7201, 7204.5, "chunk 2 says hi"),
    ]
    assert transcript.coarse_seconds is None


def test_default_chunk_seconds_and_parallel_follow_the_address(local_stt, tmp_path, monkeypatch):
    captured = {}

    def fake_chunks(chunks, call, *, inputs, parallel, saved=None, should_stop=None):
        captured["parallel"] = parallel
        captured["inputs"] = inputs
        return [ChunkTranscript() for _ in chunks]

    monkeypatch.setattr(endpoint_stt_service, "transcribe_chunks", fake_chunks)
    monkeypatch.setattr(
        endpoint_stt_service,
        "read_settings",
        lambda _uid: TranscriptionSettings(
            endpoint_id="whisper", model="whisper-large-v3", chunk_seconds=None, parallel=None
        ),
    )
    chunks = _chunks(tmp_path, starts=(0.0,))
    audio = tmp_path / "a.mp3"
    audio.write_bytes(b"audio")
    with patch.object(endpoint_stt_service, "split_audio", return_value=chunks) as split:
        transcribe_with_endpoint(str(audio), "clerk_test", attribution=ATTRIBUTION)
    assert split.call_args.args[2] == 60
    assert captured["parallel"] == 3
    local_stt["base_url"] = "http://127.0.0.1:8000/v1"
    with patch.object(endpoint_stt_service, "split_audio", return_value=chunks):
        transcribe_with_endpoint(str(audio), "clerk_test", attribution=ATTRIBUTION)
    assert captured["parallel"] == 1
    assert captured["inputs"] == {
        "provider": "whisper",
        "model": "whisper-large-v3",
        "language": None,
        "chunk_seconds": 60,
        "bitrate": "32k",
    }


@pytest.mark.parametrize("result", [{}, {"text": None, "segments": None}])
def test_missing_transcription_result_fails(local_stt, tmp_path, result):
    with (
        patch.object(endpoint_stt_service, "split_audio", return_value=[AudioChunk(0, "c0.mp3", 0, 10)]),
        patch.object(endpoint_stt_service, "gateway_transcribe_audio", return_value=result),
        pytest.raises(TranscriptionError, match="My Whisper returned an unusable transcript: no transcription result"),
    ):
        transcribe_with_endpoint("a.mp3", "clerk_test", attribution=ATTRIBUTION)


@pytest.mark.parametrize(
    "result",
    [{"text": ""}, {"segments": []}, {"text": "", "segments": [{"start": 0, "end": 1, "text": " "}]}],
)
def test_explicit_silence_returns_empty_vtt(local_stt, result):
    with (
        patch.object(endpoint_stt_service, "split_audio", return_value=[AudioChunk(0, "c0.mp3", 0, 10)]),
        patch.object(endpoint_stt_service, "gateway_transcribe_audio", return_value=result),
    ):
        transcript = transcribe_with_endpoint("a.mp3", "clerk_test", attribution=ATTRIBUTION)
    assert transcript.vtt == "WEBVTT\n\n"
    assert transcript.coarse_seconds is None


SEGMENT = {"start": 0, "end": 1, "text": "hello"}
INVALID_SEGMENTS = [
    [{**SEGMENT, "start": -0.1}],
    [{**SEGMENT, "end": -0.1}],
    [{**SEGMENT, "start": 1e306}],
    [{**SEGMENT, "start": "NaN"}],
    [{**SEGMENT, "end": "Infinity"}],
    [{**SEGMENT, "start": "-Infinity"}],
    [{**SEGMENT, "start": "invalid"}],
    [{**SEGMENT, "end": True}],
    [{**SEGMENT, "text": 1}],
    [{**SEGMENT, "text": "  "}],
    [{}],
    [SEGMENT, {"start": 0, "text": "missing end"}],
    [None],
]


@pytest.mark.parametrize("segments", INVALID_SEGMENTS)
def test_unusable_segments_are_retried_after_upstream_recovers(local_stt, data_tmp_path, segments):
    saved = SavedChunks(str(data_tmp_path), "audio")
    chunk = AudioChunk(1, "c1.mp3", 10, 20)
    responses = [{"segments": segments}, {"segments": [SEGMENT]}]
    with (
        patch.object(endpoint_stt_service, "split_audio", return_value=[chunk]),
        patch.object(endpoint_stt_service, "gateway_transcribe_audio", side_effect=responses) as gateway,
    ):
        with pytest.raises(TranscriptionError, match="My Whisper returned an unusable transcript: .*"):
            transcribe_with_endpoint("a.mp3", "clerk_test", attribution=ATTRIBUTION, saved=saved)
        assert gateway.call_count == 1
        assert not (data_tmp_path / CHUNK_RESULTS_DIR / "chunk_00001.json").exists()
        transcript = transcribe_with_endpoint("a.mp3", "clerk_test", attribution=ATTRIBUTION, saved=saved)
    assert gateway.call_count == 2
    assert "hello" in transcript.vtt


@pytest.mark.parametrize("segments", INVALID_SEGMENTS)
def test_unusable_segments_preserve_all_top_level_text(local_stt, segments):
    result = {"text": "hello and more", "segments": segments}
    with (
        patch.object(endpoint_stt_service, "split_audio", return_value=[AudioChunk(1, "c1.mp3", 10, 20)]),
        patch.object(endpoint_stt_service, "gateway_transcribe_audio", return_value=result),
        patch.object(endpoint_stt_service.logger, "warning") as warning,
    ):
        transcript = transcribe_with_endpoint("a.mp3", "clerk_test", attribution=ATTRIBUTION)
    assert [(s.start, s.end, s.text) for s in parse_transcript(transcript.vtt)] == [(10, 20, "hello and more")]
    assert transcript.coarse_seconds == 10
    warning.assert_called_once()


def test_numeric_strings_and_reversed_times_at_timestamp_limit(local_stt):
    result = {"segments": [{"start": "360000", "end": "1.5", "text": "hello"}]}
    with (
        patch.object(endpoint_stt_service, "split_audio", return_value=[AudioChunk(0, "c0.mp3", 0, 10)]),
        patch.object(endpoint_stt_service, "gateway_transcribe_audio", return_value=result),
    ):
        transcript = transcribe_with_endpoint("a.mp3", "clerk_test", attribution=ATTRIBUTION)
    assert "100:00:00.000 --> 100:00:00.000\nhello" in transcript.vtt


def test_saved_negative_start_with_valid_hashes_is_retranscribed(local_stt, data_tmp_path):
    saved = SavedChunks(str(data_tmp_path), "audio")
    path = str(data_tmp_path / CHUNK_RESULTS_DIR / "chunk_00000.json")
    with (
        patch.object(endpoint_stt_service, "split_audio", return_value=[AudioChunk(0, "c0.mp3", 0, 10)]),
        patch.object(endpoint_stt_service, "gateway_transcribe_audio", return_value={"segments": [SEGMENT]}) as gateway,
    ):
        expected = transcribe_with_endpoint("a.mp3", "clerk_test", attribution=ATTRIBUTION, saved=saved)
        payload = json.loads(UniversalFileHandler.read_file(path, strict=True))
        payload["result"]["segments"][0]["start"] = -0.1
        payload["result_sha256"] = input_sha256(result=payload["result"])
        UniversalFileHandler.write_checkpoint(path, json.dumps(payload))
        actual = transcribe_with_endpoint("a.mp3", "clerk_test", attribution=ATTRIBUTION, saved=saved)
    assert gateway.call_count == 2
    assert actual == expected
    assert "hello" in actual.vtt


def test_missing_settings_fail_with_not_ready(local_stt, monkeypatch):
    monkeypatch.setattr(endpoint_stt_service, "read_settings", lambda _uid: None)
    with pytest.raises(SttNotReadyError) as caught:
        transcribe_with_endpoint("a.mp3", "clerk_test", attribution=ATTRIBUTION)
    assert caught.value.reason == "not_configured"
    assert caught.value.message == STT_NOT_READY_MESSAGE


def test_public_missing_key_reports_key_missing(local_stt):
    local_stt["api_key"] = ""
    local_stt["base_url"] = "https://api.example.com/v1"
    with pytest.raises(SttNotReadyError) as caught:
        transcribe_with_endpoint("a.mp3", "clerk_test", attribution=ATTRIBUTION)
    assert caught.value.reason == "key_missing"
    assert caught.value.message == "My Whisper is not configured. Add its API key in Settings → Models."


def test_private_missing_key_sends_no_authorization(local_stt, tmp_path):
    local_stt["api_key"] = ""
    local_stt["base_url"] = "http://127.0.0.1:8000/v1"
    transcript = _run_http(
        local_stt,
        tmp_path,
        chunks=[AudioChunk(0, str(tmp_path / "c0.mp3"), 0, 10)],
    )
    assert "hello" not in transcript.vtt
    request = local_stt["requests"][0]
    assert "authorization" not in request.headers


def test_key_error_requests_only_once(local_stt, tmp_path):
    def handler(request: httpx.Request) -> httpx.Response:
        local_stt["requests"].append(request)
        return httpx.Response(401, json={"error": "bad key"})

    with pytest.raises(TranscriptionError, match="My Whisper rejected the API key \\(HTTP 401\\)") as caught:
        _run_http(local_stt, tmp_path, handler, chunks=[AudioChunk(0, str(tmp_path / "c0.mp3"), 0, 10)])
    assert len(local_stt["requests"]) == 1
    assert "Settings → Models" in str(caught.value)
    assert local_stt["sleeps"] == []


def test_429_waits_for_retry_after_then_succeeds(local_stt, tmp_path):
    calls = []

    def handler(request: httpx.Request) -> httpx.Response:
        calls.append(request)
        if len(calls) == 1:
            return httpx.Response(429, headers={"Retry-After": "7"}, json={"error": "rate limit"})
        return httpx.Response(200, json={"text": "hi", "segments": [{"start": 0, "end": 1, "text": "hi"}]})

    transcript = _run_http(local_stt, tmp_path, handler, chunks=[AudioChunk(0, str(tmp_path / "c0.mp3"), 0, 10)])
    assert "hi" in transcript.vtt
    assert len(calls) == 2
    assert local_stt["sleeps"] == [7.0]


def test_quota_429_fails_immediately(local_stt, tmp_path):
    def handler(request: httpx.Request) -> httpx.Response:
        local_stt["requests"].append(request)
        return httpx.Response(
            429, json={"error": {"message": "You exceeded your current quota, insufficient_quota"}}
        )

    with pytest.raises(TranscriptionError, match="My Whisper has no remaining credit") as caught:
        _run_http(local_stt, tmp_path, handler, chunks=[AudioChunk(0, str(tmp_path / "c0.mp3"), 0, 10)])
    assert "Top up there" in str(caught.value)
    assert len(local_stt["requests"]) == 1
    assert local_stt["sleeps"] == []


def test_connection_failure_stops_after_four_attempts(local_stt, tmp_path):
    def handler(request: httpx.Request) -> httpx.Response:
        local_stt["requests"].append(request)
        raise httpx.ConnectError("connection refused", request=request)

    with pytest.raises(TranscriptionError, match="Could not reach My Whisper") as caught:
        _run_http(local_stt, tmp_path, handler, chunks=[AudioChunk(0, str(tmp_path / "c0.mp3"), 0, 10)])
    assert len(local_stt["requests"]) == 4
    assert len(local_stt["sleeps"]) == 3
    assert "reachable from Skiplec" in str(caught.value)


def test_timeout_stops_after_three_attempts(local_stt, tmp_path):
    def handler(request: httpx.Request) -> httpx.Response:
        local_stt["requests"].append(request)
        raise httpx.ReadTimeout("slow", request=request)

    with pytest.raises(TranscriptionError, match="My Whisper took too long to answer") as caught:
        _run_http(local_stt, tmp_path, handler, chunks=[AudioChunk(0, str(tmp_path / "c0.mp3"), 0, 10)])
    assert len(local_stt["requests"]) == 3
    assert "shorter chunks" in str(caught.value)


def test_verbose_json_rejection_switches_to_json_for_later_chunks(local_stt, tmp_path):
    def handler(request: httpx.Request) -> httpx.Response:
        local_stt["requests"].append(request)
        if b"verbose_json" in request.content:
            return httpx.Response(400, json={"error": "verbose_json unsupported"})
        return httpx.Response(200, json={"text": "only text"})

    transcript = _run_http(local_stt, tmp_path, handler)
    requests = local_stt["requests"]
    assert len(requests) == 3
    assert b"verbose_json" in requests[0].content and b'"json"' not in requests[0].content
    assert b"response_format" in requests[1].content and b"verbose_json" not in requests[1].content
    assert b"response_format" in requests[2].content and b"verbose_json" not in requests[2].content
    assert "only text" in transcript.vtt
    assert transcript.coarse_seconds == 60


def test_mistral_language_plus_timestamps_rejected_drops_language(local_stt, tmp_path):
    local_stt["base_url"] = "https://api.mistral.ai/v1"
    local_stt["model"] = "voxtral-mini"
    local_stt["settings"] = TranscriptionSettings(
        endpoint_id="whisper", model="voxtral-mini", language="en", chunk_seconds=60, parallel=1
    )

    def handler(request: httpx.Request) -> httpx.Response:
        local_stt["requests"].append(request)
        if b'name="language"' in request.content and b"timestamp_granularities" in request.content:
            return httpx.Response(400, json={"error": "language and timestamp_granularities are exclusive"})
        return httpx.Response(200, json={"text": "hi", "segments": [{"start": 0, "end": 1, "text": "hi"}]})

    transcript = _run_http(local_stt, tmp_path, handler, chunks=[AudioChunk(0, str(tmp_path / "c0.mp3"), 0, 10)])
    requests = local_stt["requests"]
    assert len(requests) == 2
    assert b'name="language"' in requests[0].content and b"timestamp_granularities" in requests[0].content
    assert b'name="language"' not in requests[1].content and b"timestamp_granularities" in requests[1].content
    assert "hi" in transcript.vtt


def test_413_raises_chunk_too_large_before_falling_back(local_stt, tmp_path):
    def handler(request: httpx.Request) -> httpx.Response:
        local_stt["requests"].append(request)
        return httpx.Response(413, json={"error": "File too large"})

    with pytest.raises(ChunkTooLargeError):
        _run_http(local_stt, tmp_path, handler, chunks=[AudioChunk(0, str(tmp_path / "c0.mp3"), 0, 5)])
    assert len(local_stt["requests"]) == 1


def test_too_large_400_message_raises_chunk_too_large(local_stt, tmp_path):
    def handler(request: httpx.Request) -> httpx.Response:
        local_stt["requests"].append(request)
        return httpx.Response(400, json={"error": {"message": "Maximum content size exceeded"}})

    with pytest.raises(ChunkTooLargeError):
        _run_http(local_stt, tmp_path, handler, chunks=[AudioChunk(0, str(tmp_path / "c0.mp3"), 0, 5)])
    assert len(local_stt["requests"]) == 1


def test_coarse_seconds_uses_the_longest_text_only_chunk(local_stt, tmp_path):
    chunks = [
        AudioChunk(0, str(tmp_path / "c0.mp3"), 0, 30),
        AudioChunk(1, str(tmp_path / "c1.mp3"), 30, 90),
    ]
    for chunk in chunks:
        open(chunk.path, "wb").write(b"chunk")

    def handler(request: httpx.Request) -> httpx.Response:
        local_stt["requests"].append(request)
        if b'filename="c0.mp3"' in request.content:
            return httpx.Response(200, json={"segments": [{"start": 0, "end": 1, "text": "timed"}]})
        return httpx.Response(200, json={"text": "untimed words"})

    transcript = _run_http(local_stt, tmp_path, handler, chunks=chunks)
    assert transcript.coarse_seconds == 60
    assert [(s.start, s.end, s.text) for s in parse_transcript(transcript.vtt)] == [
        (0, 1, "timed"),
        (30, 90, "untimed words"),
    ]


def test_failure_rerun_only_requests_missing_chunk(local_stt, tmp_path, data_tmp_path):
    chunks = _chunks(tmp_path)
    saved = SavedChunks(str(data_tmp_path), "audio")
    state = {"fail": True}

    def handler(request: httpx.Request) -> httpx.Response:
        local_stt["requests"].append(request)
        if b'filename="c1.mp3"' in request.content and state["fail"]:
            return httpx.Response(401, json={"error": "bad key"})
        return httpx.Response(200, json={"text": "hi", "segments": [{"start": 0, "end": 1, "text": "hi"}]})

    with pytest.raises(TranscriptionError):
        _run_http(local_stt, tmp_path, handler, chunks=chunks, saved=saved)
    names = [re.search(rb'filename="([^"]+)"', r.content).group(1).decode() for r in local_stt["requests"]]
    assert names == ["c0.mp3", "c1.mp3"]
    state["fail"] = False
    local_stt["requests"].clear()
    transcript = _run_http(local_stt, tmp_path, handler, chunks=chunks, saved=saved)
    names = [re.search(rb'filename="([^"]+)"', r.content).group(1).decode() for r in local_stt["requests"]]
    assert names == ["c1.mp3"]
    assert transcript.vtt.count("hi") == 2


def test_stop_during_retry_wait_ends_retries(local_stt, tmp_path):
    state = {"stop": False}
    local_stt["sleeps"] = []

    def fake_sleep(seconds: float) -> None:
        local_stt["sleeps"].append(seconds)
        state["stop"] = True

    def handler(request: httpx.Request) -> httpx.Response:
        local_stt["requests"].append(request)
        return httpx.Response(429, headers={"Retry-After": "7"}, json={"error": "rate limit"})

    chunk = tmp_path / "c0.mp3"
    chunk.write_bytes(b"chunk")
    with (
        patch.object(endpoint_stt_service, "time", SimpleNamespace(sleep=fake_sleep)),
        patch.object(endpoint_stt_service, "split_audio", return_value=[AudioChunk(0, str(chunk), 0, 10)]),
        patch("app.gateway.protocols.new_client", _mock_client(local_stt["requests"], handler)),
        pytest.raises(TranscriptionError, match="429"),
    ):
        transcribe_with_endpoint(
            "a.mp3", "clerk_test", attribution=ATTRIBUTION, should_stop=lambda: state["stop"]
        )
    assert len(local_stt["requests"]) == 1
    assert len(local_stt["sleeps"]) == 1


def test_a_negative_balance_refuses_the_chunk_before_it_is_sent(local_stt, tmp_path, monkeypatch):
    monkeypatch.setattr("app.gateway.billing.negative_balance", lambda _clerk_user_id: -1.0)
    with (
        patch.object(endpoint_stt_service, "split_audio", return_value=[AudioChunk(0, "c0.mp3", 0, 10)]),
        patch("app.gateway.protocols.new_client", _mock_client(local_stt["requests"])),
        pytest.raises(InsufficientBalanceError),
    ):
        transcribe_with_endpoint("a.mp3", "clerk_test", attribution=ATTRIBUTION)
    assert local_stt["requests"] == []


def test_selection_uses_the_dispatch_snapshot_and_skips_current_settings(local_stt, tmp_path, monkeypatch):
    selection = TranscriptionSelection(
        endpoint_id="old", model="old-model", language="fr", chunk_seconds=30, parallel=1
    )
    monkeypatch.setattr(
        endpoint_stt_service,
        "read_settings",
        lambda _uid: pytest.fail("a dispatched selection must not read current settings"),
    )
    requested: list[str | None] = []

    def endpoint_config(_uid, endpoint_id=None, *_args, **_kwargs):
        requested.append(endpoint_id)
        return EndpointRuntimeConfig(
            endpoint_id=endpoint_id or "old",
            display_name="Old Service",
            driver="openai_chat",
            base_url="https://old.example/v1",
            models_url="",
            api_key="old-key",
            default_model="new-model",
            model_ids=[],
            is_active=True,
        )

    monkeypatch.setattr("app.gateway.endpoints.get_endpoint_config", endpoint_config)
    chunk = AudioChunk(0, str(tmp_path / "c0.mp3"), 0.0, 10.0)
    Path(chunk.path).write_bytes(b"chunk")
    transcript = _run_http(local_stt, tmp_path, chunks=[chunk], selection=selection)

    assert requested and set(requested) == {"old"}
    request = local_stt["requests"][0]
    assert b"old-model" in request.content and b"new-model" not in request.content
    assert b'name="language"' in request.content and b"fr" in request.content
    assert "hi" in transcript.vtt


def test_failure_message_hides_upstream_detail():
    marker = "upstream-secret-" + "x" * 400
    exc = UpstreamError("upstream failed", upstream_status=422, call_id="call-1", detail=marker)

    message = endpoint_stt_service.describe_failure(exc, "My Whisper")

    assert message == (
        "My Whisper could not transcribe the audio (HTTP 422). "
        "Check the connection and model in the transcription settings, then try again."
    )
    assert marker not in message
