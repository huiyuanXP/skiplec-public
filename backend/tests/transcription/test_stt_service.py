"""Tests for STT (Speech-to-Text) routing and provider providers."""

import hashlib
import subprocess
from pathlib import Path
from unittest.mock import patch

import pytest

from app.core.config import settings
from app.gateway.billing import CallAttribution
from app.gateway.errors import InsufficientBalanceError, UpstreamError
from app.transcription import mistral_stt_service
from app.transcription.chunks import SavedChunks, Transcript
from app.transcription.stt_service import transcribe_audio

ATTRIBUTION = CallAttribution("transcription")


def _audio(tmp_path: Path) -> str:
    path = tmp_path / "a.mp3"
    path.write_bytes(b"fake audio data")
    return str(path)


def _tone(path: Path, seconds: float = 5.0) -> str:
    subprocess.run(
        ["ffmpeg", "-v", "error", "-f", "lavfi", "-i", f"sine=frequency=440:duration={seconds}", str(path)],
        check=True,
    )
    return str(path)


def _mistral_settings(monkeypatch, *, large: bool = False):
    monkeypatch.setattr(settings, "APP_MODE", "clerk")
    monkeypatch.setattr(settings, "MISTRAL_API_KEY", "test-key")
    monkeypatch.setattr(settings, "MISTRAL_STT_MODEL", "voxtral-mini")
    monkeypatch.setattr(settings, "MISTRAL_STT_FALLBACK_MODEL", "voxtral-small")
    monkeypatch.setattr(mistral_stt_service, "resolve_stt_endpoint", lambda *a, **k: None)
    monkeypatch.setattr(mistral_stt_service.time, "sleep", lambda _seconds: None)
    if large:
        monkeypatch.setattr(mistral_stt_service, "MAX_CHUNK_SIZE_BYTES", 1)
        monkeypatch.setattr(mistral_stt_service, "CHUNK_SECONDS", 2)


def test_transcribe_audio_routes_to_endpoint_when_self_hosted(monkeypatch, tmp_path):
    audio = _audio(tmp_path)
    monkeypatch.setattr(settings, "APP_MODE", "local")
    saved = SavedChunks(task_folder=str(tmp_path), audio_sha256="abc")
    stop = lambda: False  # noqa: E731
    result = Transcript("WEBVTT\n\n")
    with patch("app.transcription.stt_service.transcribe_with_endpoint", return_value=result) as endpoint:
        assert (
            transcribe_audio(
                audio, "clerk_test", attribution=ATTRIBUTION, saved=saved, should_stop=stop
            )
            == result
        )
    endpoint.assert_called_once_with(
        audio, "clerk_test", attribution=ATTRIBUTION, saved=saved, should_stop=stop, selection=None
    )


def test_transcribe_audio_routes_to_mistral_when_hosted(monkeypatch, tmp_path):
    audio = _audio(tmp_path)
    monkeypatch.setattr(settings, "APP_MODE", "clerk")
    saved = SavedChunks(task_folder=str(tmp_path), audio_sha256="abc")
    stop = lambda: False  # noqa: E731
    result = Transcript("WEBVTT\n\n")
    with patch("app.transcription.stt_service.transcribe_with_mistral", return_value=result) as mistral:
        assert (
            transcribe_audio(
                audio, "clerk_test", attribution=ATTRIBUTION, saved=saved, should_stop=stop
            )
            == result
        )
    mistral.assert_called_once_with(
        audio, "clerk_test", attribution=ATTRIBUTION, saved=saved, should_stop=stop
    )


def test_transcribe_audio_file_not_found():
    with pytest.raises(FileNotFoundError):
        transcribe_audio("/nonexistent/path/audio.mp3", "clerk_test", attribution=ATTRIBUTION)


def test_missing_mistral_api_key_raises_error(monkeypatch, tmp_path):
    audio = _audio(tmp_path)
    monkeypatch.setattr(settings, "APP_MODE", "clerk")
    monkeypatch.setattr(settings, "MISTRAL_API_KEY", "")
    with pytest.raises(ValueError, match="MISTRAL_API_KEY"):
        transcribe_audio(audio, "clerk_test", attribution=ATTRIBUTION)


def test_primary_model_failure_uses_fallback(monkeypatch, tmp_path):
    _mistral_settings(monkeypatch)
    audio = _audio(tmp_path)
    calls: list[str] = []

    def fake_gateway(clerk_user_id, audio_path, *, model, attribution):
        calls.append(model)
        if model == settings.MISTRAL_STT_MODEL:
            raise UpstreamError("boom", upstream_status=500)
        return {"text": "fallback text"}

    monkeypatch.setattr(mistral_stt_service, "gateway_transcribe_audio", fake_gateway)
    result = transcribe_audio(audio, "clerk_test", attribution=ATTRIBUTION)

    assert calls == ["voxtral-mini", "voxtral-small"]
    assert result.vtt.startswith("WEBVTT\n\n")
    assert "00:00:00.000 --> 23:59:59.999" in result.vtt
    assert "fallback text" in result.vtt


def test_missing_text_uses_fallback(monkeypatch, tmp_path):
    _mistral_settings(monkeypatch)
    with patch.object(mistral_stt_service, "gateway_transcribe_audio", side_effect=[{}, {"text": "ok"}]) as gateway:
        assert "ok" in transcribe_audio(_audio(tmp_path), "clerk_test", attribution=ATTRIBUTION).vtt
    assert [call.kwargs["model"] for call in gateway.call_args_list] == ["voxtral-mini", "voxtral-small"]


def test_missing_text_from_both_models_fails(monkeypatch, tmp_path):
    _mistral_settings(monkeypatch)
    with (
        patch.object(mistral_stt_service, "gateway_transcribe_audio", return_value={}) as gateway,
        pytest.raises(RuntimeError, match="both models.*no transcription text"),
    ):
        transcribe_audio(_audio(tmp_path), "clerk_test", attribution=ATTRIBUTION)
    assert gateway.call_count == 2


def test_refused_balance_skips_fallback(monkeypatch, tmp_path):
    _mistral_settings(monkeypatch)
    audio = _audio(tmp_path)
    calls: list[str] = []
    attributions: list[CallAttribution] = []

    def fake_gateway(clerk_user_id, audio_path, *, model, attribution):
        calls.append(model)
        attributions.append(attribution)
        raise InsufficientBalanceError("Insufficient token balance for this request")

    monkeypatch.setattr(mistral_stt_service, "gateway_transcribe_audio", fake_gateway)
    with pytest.raises(InsufficientBalanceError):
        transcribe_audio(audio, "clerk_test", attribution=ATTRIBUTION)

    assert calls == ["voxtral-mini"]
    assert attributions == [ATTRIBUTION]


def test_empty_transcription_returns_empty_vtt(monkeypatch, tmp_path):
    _mistral_settings(monkeypatch)
    audio = _audio(tmp_path)
    monkeypatch.setattr(
        mistral_stt_service, "gateway_transcribe_audio", lambda *a, **k: {"text": ""}
    )

    result = transcribe_audio(audio, "clerk_test", attribution=ATTRIBUTION)

    assert result.vtt == "WEBVTT\n\n"


def test_multiline_transcription_returns_single_cue_vtt(monkeypatch, tmp_path):
    _mistral_settings(monkeypatch)
    audio = _audio(tmp_path)
    monkeypatch.setattr(
        mistral_stt_service,
        "gateway_transcribe_audio",
        lambda *a, **k: {"text": "Line 1\nLine 2"},
    )

    result = transcribe_audio(audio, "clerk_test", attribution=ATTRIBUTION)

    assert result.vtt.startswith("WEBVTT")
    assert result.vtt.count(" --> ") == 1
    assert "Line 1\nLine 2" in result.vtt


def test_api_error_propagates_after_both_models_fail(monkeypatch, tmp_path):
    _mistral_settings(monkeypatch)
    audio = _audio(tmp_path)
    calls: list[str] = []

    def fake_gateway(clerk_user_id, audio_path, *, model, attribution):
        calls.append(model)
        raise UpstreamError("unauthorized", upstream_status=401)

    monkeypatch.setattr(mistral_stt_service, "gateway_transcribe_audio", fake_gateway)
    with pytest.raises(RuntimeError, match="both models: voxtral-mini, voxtral-small"):
        transcribe_audio(audio, "clerk_test", attribution=ATTRIBUTION)

    assert calls == ["voxtral-mini", "voxtral-small"]


@pytest.mark.parametrize(("status", "during_wait"), [(429, True), (429, False), (500, False)])
def test_stop_before_retry_or_fallback_reports_primary_error(monkeypatch, tmp_path, status, during_wait):
    _mistral_settings(monkeypatch)
    audio = _audio(tmp_path)
    calls: list[str] = []
    state = {"stop": False}

    def fake_gateway(clerk_user_id, audio_path, *, model, attribution):
        calls.append(model)
        state["stop"] = not during_wait
        raise UpstreamError("upstream refused", upstream_status=status)

    def fake_sleep(_seconds: float) -> None:
        assert during_wait
        state["stop"] = True

    monkeypatch.setattr(mistral_stt_service, "gateway_transcribe_audio", fake_gateway)
    monkeypatch.setattr(mistral_stt_service.time, "sleep", fake_sleep)
    with pytest.raises(RuntimeError, match=f"voxtral-mini.*HTTP {status}: upstream refused.*stopped") as caught:
        transcribe_audio(
            audio, "clerk_test", attribution=ATTRIBUTION, should_stop=lambda: state["stop"]
        )

    assert "both models" not in str(caught.value)
    assert calls == ["voxtral-mini"]


def test_large_file_is_split_and_chunks_are_combined_in_order(monkeypatch, tmp_path):
    _mistral_settings(monkeypatch, large=True)
    audio = _tone(tmp_path / "lecture.wav", seconds=4.3)
    calls: list[str] = []

    def fake_gateway(clerk_user_id, chunk_path, *, model, attribution):
        name = Path(chunk_path).name
        calls.append(name)
        return {"text": f"text {name}"}

    monkeypatch.setattr(mistral_stt_service, "gateway_transcribe_audio", fake_gateway)
    result = transcribe_audio(audio, "clerk_test", attribution=ATTRIBUTION)

    assert calls == ["chunk_00000.mp3", "chunk_00001.mp3", "chunk_00002.mp3"]
    assert result.vtt == (
        "WEBVTT\n\n1\n00:00:00.000 --> 23:59:59.999\n"
        "text chunk_00000.mp3\n\ntext chunk_00001.mp3\n\ntext chunk_00002.mp3\n"
    )


def test_changing_primary_model_recalls_every_chunk(monkeypatch, tmp_path):
    _mistral_settings(monkeypatch, large=True)
    audio = _tone(tmp_path / "lecture.wav")
    folder = tmp_path / "task"
    folder.mkdir()
    saved = SavedChunks(
        task_folder=str(folder), audio_sha256=hashlib.sha256(Path(audio).read_bytes()).hexdigest()
    )
    calls: list[str] = []

    def fake_gateway(clerk_user_id, chunk_path, *, model, attribution):
        calls.append(Path(chunk_path).name)
        return {"text": f"text {Path(chunk_path).name}"}

    monkeypatch.setattr(mistral_stt_service, "gateway_transcribe_audio", fake_gateway)
    mistral_stt_service.transcribe_with_mistral(audio, "clerk_test", attribution=ATTRIBUTION, saved=saved)
    assert calls == ["chunk_00000.mp3", "chunk_00001.mp3", "chunk_00002.mp3"]

    calls.clear()
    monkeypatch.setattr(settings, "MISTRAL_STT_MODEL", "voxtral-mini-new")
    mistral_stt_service.transcribe_with_mistral(audio, "clerk_test", attribution=ATTRIBUTION, saved=saved)
    assert calls == ["chunk_00000.mp3", "chunk_00001.mp3", "chunk_00002.mp3"]
