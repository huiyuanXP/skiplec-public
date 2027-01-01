"""Transcript pipeline: audio preparation, subtitle shortcut, and input-keyed reuse."""

import asyncio
import hashlib
import io
import json
import subprocess
from contextlib import contextmanager
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

import pytest

from app.document_parsing import transcript_pipeline
from app.document_parsing.helpers import needs_s3_download
from app.document_parsing.recording_recipes import RecordingInputs, run_transcript, transcript_options
from app.document_parsing.task_service import TaskStoreUnavailableError
from app.document_parsing.task_specs import TranscriptSpec
from app.document_parsing.transcript_pipeline import (
    TRANSCRIPTION_META,
    TRANSCRIPTION_TXT,
    TRANSCRIPTION_VTT,
)
from app.gateway.billing import CallAttribution
from app.kernel import recipe_runner
from app.kernel.artifacts import (
    ArtifactContentChanged,
    get_artifact_store,
    read_json_artifact,
    record_reference_artifact,
    workspace_for_task_folder,
)
from app.note_generation.chaptered.transcript import load_transcript_segments
from app.note_generation.generate_note import read_transcription_file
from app.note_generation.step_inputs import load_note_sources
from app.shared.logger import console_handler
from app.shared.path_helper import StorageReadError, StorageWriteError, UniversalFileHandler
from app.shared.stage_inputs import file_sha256
from app.transcription.chunks import SavedChunks, Transcript


@pytest.fixture
def boundaries(monkeypatch):
    class Seen:
        def __init__(self):
            self.conversions: list[str] = []
            self.stt_inputs: list[str] = []
            self.stt_users: list[str] = []
            self.stt_attributions: list[CallAttribution] = []
            self.stt_saved: list[SavedChunks | None] = []
            self.stt_should_stop: list[object] = []
            self.stt_error: Exception | None = None

    seen = Seen()

    def fake_convert(task_id, file_path):
        seen.conversions.append(file_path)
        mp3 = file_path.rsplit(".", 1)[0] + ".mp3"
        with open(mp3, "wb") as f:
            f.write(b"mp3")
        return mp3

    def fake_stt(audio_path, clerk_user_id, *, attribution, saved=None, should_stop=None, selection=None):
        seen.stt_attributions.append(attribution)
        seen.stt_saved.append(saved)
        seen.stt_should_stop.append(should_stop)
        if seen.stt_error:
            raise seen.stt_error
        seen.stt_inputs.append(audio_path)
        seen.stt_users.append(clerk_user_id)
        return Transcript("WEBVTT\n\n00:00.000 --> 00:02.000\nhello\n")

    monkeypatch.setattr(transcript_pipeline, "convert_to_mp3", fake_convert)
    monkeypatch.setattr(transcript_pipeline, "transcribe_audio", fake_stt)
    monkeypatch.setattr(
        transcript_pipeline,
        "task_manager",
        SimpleNamespace(
            get_task=lambda task_id, *, strict=False: SimpleNamespace(clerk_user_id="clerk_local"),
            should_stop=lambda _task_id: False,
        ),
    )
    return seen


def _write(path: Path, content: bytes | str) -> str:
    path.parent.mkdir(parents=True, exist_ok=True)
    if isinstance(content, str):
        path.write_text(content, encoding="utf-8")
    else:
        path.write_bytes(content)
    return str(path)


def _meta(folder: Path) -> dict:
    return json.loads((folder / TRANSCRIPTION_META).read_text(encoding="utf-8"))


def _run(
    media,
    *,
    task_id: str = "t1",
    subtitle_path=None,
    clerk_user_id: str = "clerk_local",
    strict: bool = False,
    until: str | None = None,
    given: dict | None = None,
):
    inputs = RecordingInputs(
        str(media),
        TranscriptSpec(),
        subtitle_path=None if subtitle_path is None else str(subtitle_path),
        strict=strict,
    )
    options = transcript_options(
        clerk_user_id=clerk_user_id, task_id=task_id, should_stop=lambda: False
    )
    return run_transcript(inputs, options, given=given, until=until)


def _extract(media, **kwargs):
    return _run(media, until="extract_audio", **kwargs)


def test_video_is_converted_once_then_transcribed_from_the_mp3(data_tmp_path, boundaries):
    video = _write(data_tmp_path / "lecture.mp4", b"video")

    result = _run(video)
    again = _run(video)

    assert boundaries.conversions == [video]
    assert boundaries.stt_inputs == [str(data_tmp_path / "lecture.mp3")]
    assert boundaries.stt_users == ["clerk_local"]
    assert boundaries.stt_attributions == [CallAttribution("recording_parse", task_id="t1")]
    assert result.transcription_path == str(data_tmp_path / TRANSCRIPTION_VTT)
    assert again.reused is True
    assert (data_tmp_path / TRANSCRIPTION_VTT).read_text().startswith("WEBVTT")
    assert _meta(data_tmp_path)["file"] == TRANSCRIPTION_VTT
    artifact, payload = read_json_artifact(str(data_tmp_path), "recording.transcript", "transcript")
    assert artifact.status == "accepted"
    assert payload["format"] == "vtt"
    assert "hello" in payload["content"]


def test_chunk_identity_tracks_the_mp3_sent_to_stt(data_tmp_path, boundaries):
    video = _write(data_tmp_path / "lecture.mp4", b"video")
    _extract(video)
    boundaries.stt_error = RuntimeError("interrupted")
    with pytest.raises(RuntimeError, match="interrupted"):
        _run(video)

    _write(data_tmp_path / "lecture.mp3", b"new")
    boundaries.stt_error = None
    _run(video)

    assert boundaries.stt_saved == [
        SavedChunks(str(data_tmp_path), hashlib.sha256(content).hexdigest()) for content in (b"mp3", b"new")
    ]


@pytest.mark.parametrize("error", [asyncio.CancelledError, TaskStoreUnavailableError])
def test_task_must_be_available_before_paying_for_speech(tmp_path, boundaries, monkeypatch, error):
    audio = _write(tmp_path / "lecture.wav", b"wav")

    def get_task(task_id, *, strict):
        assert strict
        if error is TaskStoreUnavailableError:
            raise TaskStoreUnavailableError("offline")
        return None

    monkeypatch.setattr(transcript_pipeline.task_manager, "get_task", get_task)
    with pytest.raises(error):
        _run(audio)

    assert boundaries.stt_inputs == []


def test_unavailable_task_store_during_the_call_keeps_the_paid_transcript(data_tmp_path, boundaries, monkeypatch):
    audio = _write(data_tmp_path / "lecture.wav", b"wav")
    tasks = transcript_pipeline.task_manager
    get_task = tasks.get_task

    def unavailable(task_id, *, strict=False):
        if strict and boundaries.stt_inputs:
            raise TaskStoreUnavailableError("offline")
        return get_task(task_id)

    monkeypatch.setattr(tasks, "get_task", unavailable)
    result = _run(audio)

    assert boundaries.stt_inputs == [audio]
    assert not boundaries.stt_should_stop[0]()
    assert UniversalFileHandler.read_stored(result.transcription_path)


def test_audio_input_needs_no_conversion(tmp_path, boundaries):
    audio = _write(tmp_path / "lecture.wav", b"wav")

    _run(audio)
    _run(audio)
    _run(audio)

    assert boundaries.conversions == []
    assert boundaries.stt_inputs == [audio]
    assert boundaries.stt_users == ["clerk_local"]


def test_a_subtitle_file_replaces_speech_to_text(data_tmp_path, boundaries):
    video = _write(data_tmp_path / "lecture.mp4", b"video")
    subtitle = _write(data_tmp_path / "lecture.srt", "1\n00:00:00,000 --> 00:00:02,000\nhello\n")

    result = _run(video, subtitle_path=subtitle)

    assert boundaries.conversions == [] and boundaries.stt_inputs == []
    assert result.transcription_path == str(data_tmp_path / TRANSCRIPTION_TXT)
    assert "hello" in (data_tmp_path / TRANSCRIPTION_TXT).read_text()
    assert _meta(data_tmp_path)["file"] == TRANSCRIPTION_TXT
    assert _meta(data_tmp_path)["task_id"] == "t1"
    _artifact, payload = read_json_artifact(str(data_tmp_path), "recording.transcript", "transcript")
    assert payload["format"] == "txt"
    assert "hello" in payload["content"]


def test_a_subtitle_transcription_is_read_by_note_loaders(data_tmp_path, boundaries):
    video = _write(data_tmp_path / "lecture.mp4", b"video")
    subtitle = _write(data_tmp_path / "lecture.srt", "1\n00:00:00,000 --> 00:00:02,000\nhello\n")

    _run(video, subtitle_path=subtitle)

    assert [segment.text for segment in load_transcript_segments(str(data_tmp_path))] == ["hello"]
    assert read_transcription_file(str(data_tmp_path)) == "00:00 - hello"


def test_speech_to_text_output_is_read_by_note_loaders(data_tmp_path, boundaries):
    audio = _write(data_tmp_path / "lecture.wav", b"wav")

    _run(audio)

    assert [segment.text for segment in load_transcript_segments(str(data_tmp_path))] == ["hello"]
    assert read_transcription_file(str(data_tmp_path)) == "00:00 - hello"


def test_a_folder_with_only_transcription_metadata_still_needs_a_download(data_tmp_path):
    _write(data_tmp_path / "slides_img" / "all_pages.json", "{}")
    _write(data_tmp_path / "frames" / "all_pages.json", "{}")
    _write(data_tmp_path / TRANSCRIPTION_META, json.dumps({"input_sha256": "x", "file": TRANSCRIPTION_TXT}))

    assert needs_s3_download(str(data_tmp_path)) is True


def test_a_subtitle_replaces_an_old_vtt_and_leaves_only_txt(data_tmp_path, boundaries):
    video = _write(data_tmp_path / "lecture.mp4", b"video")
    _run(video)
    assert (data_tmp_path / TRANSCRIPTION_VTT).exists()

    subtitle = _write(data_tmp_path / "lecture.srt", "1\n00:00:00,000 --> 00:00:02,000\nnew words\n")
    result = _run(video, subtitle_path=subtitle)

    assert boundaries.stt_inputs == [str(data_tmp_path / "lecture.mp3")]
    assert result.transcription_path == str(data_tmp_path / TRANSCRIPTION_TXT)
    assert "new words" in (data_tmp_path / TRANSCRIPTION_TXT).read_text()
    assert not (data_tmp_path / TRANSCRIPTION_VTT).exists()
    assert UniversalFileHandler.read_file(str(data_tmp_path / TRANSCRIPTION_VTT), strict=True) is None
    assert _meta(data_tmp_path)["file"] == TRANSCRIPTION_TXT


def test_failed_acceptance_retries_only_for_a_new_task(data_tmp_path, boundaries):
    audio = _write(data_tmp_path / "lecture.wav", b"wav")
    with patch.object(transcript_pipeline, "transcribe_audio", return_value=Transcript("   ")) as stt:
        first = _run(audio)
        assert first.artifact.validation_report["acceptance"]["passed"] is False
        assert _run(audio).reused
        stt.assert_called_once()

    retry = _run(audio, task_id="t2")
    assert not retry.reused and retry.artifact.validation_report["acceptance"]["passed"]
    assert _meta(data_tmp_path)["task_id"] == "t2"
    assert _run(audio, task_id="t3").reused
    assert boundaries.stt_inputs == [audio]


def test_new_task_prepares_missing_audio_after_failed_acceptance(data_tmp_path, boundaries):
    video = _write(data_tmp_path / "lecture.mp4", b"video")
    with patch.object(transcript_pipeline, "transcribe_audio", return_value=Transcript("   ")):
        _run(video)
    assert UniversalFileHandler.remove(str(data_tmp_path / "lecture.mp3"), strict=True)
    _run(video, task_id="t2")
    assert boundaries.conversions == [video, video]


def test_new_task_reuses_transcript_without_report(data_tmp_path, boundaries):
    audio = _write(data_tmp_path / "lecture.wav", b"wav")
    first = _run(audio)
    store = get_artifact_store()
    head = first.artifact
    legacy = store.put_json(head.workspace, head.kind, head.key, store.read_json(head), producer="legacy")
    assert legacy.validation_report is None
    assert _run(audio, task_id="t2").reused
    assert boundaries.stt_inputs == [audio]


def test_a_stored_transcription_without_metadata_is_transcribed_again(tmp_path, boundaries):
    audio = _write(tmp_path / "lecture.wav", b"wav")
    _write(tmp_path / TRANSCRIPTION_VTT, "WEBVTT\n\nstored")

    result = _run(audio)

    assert boundaries.stt_inputs == [audio]
    assert result.transcription_path == str(tmp_path / TRANSCRIPTION_VTT)
    assert "hello" in (tmp_path / TRANSCRIPTION_VTT).read_text()
    assert _meta(tmp_path)["file"] == TRANSCRIPTION_VTT

    _run(audio)
    assert boundaries.stt_inputs == [audio]


def test_changing_the_recording_transcribes_again(tmp_path, boundaries):
    audio_path = tmp_path / "lecture.wav"
    audio = _write(audio_path, b"wav")
    _run(audio)

    _write(audio_path, b"other wav")
    _run(audio)

    assert boundaries.stt_inputs == [audio, audio]


def test_changing_the_video_reconverts_and_transcribes_again(data_tmp_path, boundaries):
    video_path = data_tmp_path / "lecture.mp4"
    video = _write(video_path, b"video")
    _run(video)

    _write(video_path, b"other video")
    _run(video)

    assert boundaries.conversions == [video, video]
    assert boundaries.stt_inputs == [str(data_tmp_path / "lecture.mp3")] * 2


def test_a_failed_mp3_upload_fails_without_a_marker_and_retries_conversion(
    data_tmp_path, boundaries, failing_storage
):
    video = _write(data_tmp_path / "lecture.mp4", b"video")
    marker = data_tmp_path / "lecture.mp3.input.json"

    with failing_storage("PutObject", "lecture.mp3"), pytest.raises(StorageWriteError):
        _run(video)
    assert not marker.exists()

    _run(video)

    assert marker.exists()
    assert boundaries.conversions == [video, video]
    assert boundaries.stt_inputs == [str(data_tmp_path / "lecture.mp3")]


def test_a_failed_old_vtt_removal_fails_and_the_retry_keeps_only_txt(
    data_tmp_path, boundaries, failing_storage
):
    audio = _write(data_tmp_path / "lecture.wav", b"wav")
    _run(audio)
    assert (data_tmp_path / TRANSCRIPTION_VTT).exists()

    subtitle = _write(data_tmp_path / "lecture.srt", "1\n00:00:00,000 --> 00:00:02,000\nnew words\n")
    with failing_storage("DeleteObject", TRANSCRIPTION_VTT), pytest.raises(StorageWriteError):
        _run(audio, subtitle_path=subtitle)
    assert (data_tmp_path / TRANSCRIPTION_VTT).exists()
    assert not (data_tmp_path / TRANSCRIPTION_TXT).exists()

    result = _run(audio, subtitle_path=subtitle)

    assert result.transcription_path == str(data_tmp_path / TRANSCRIPTION_TXT)
    assert "new words" in (data_tmp_path / TRANSCRIPTION_TXT).read_text()
    assert not (data_tmp_path / TRANSCRIPTION_VTT).exists()
    assert UniversalFileHandler.read_file(str(data_tmp_path / TRANSCRIPTION_VTT), strict=True) is None
    assert _meta(data_tmp_path)["file"] == TRANSCRIPTION_TXT


def test_an_mp3_without_a_marker_is_converted_again(data_tmp_path, boundaries):
    video = _write(data_tmp_path / "lecture.mp4", b"video")
    _write(data_tmp_path / "lecture.mp3", b"old mp3")

    _extract(video)

    assert boundaries.conversions == [video]


def test_transcribing_a_video_whose_audio_was_never_prepared_fails_loudly(tmp_path, boundaries):
    video = _write(tmp_path / "lecture.mp4", b"video")

    with pytest.raises(RuntimeError, match="missing"):
        _run(video, given={"extract_audio": None})

    assert boundaries.stt_inputs == []


def test_an_stt_failure_is_raised_and_leaves_no_transcription(tmp_path, boundaries):
    audio = _write(tmp_path / "lecture.wav", b"wav")
    boundaries.stt_error = RuntimeError("stt unavailable")

    with pytest.raises(RuntimeError, match="stt unavailable"):
        _run(audio)

    assert not (tmp_path / TRANSCRIPTION_VTT).exists()
    assert not (tmp_path / TRANSCRIPTION_META).exists()


def test_video_without_audio_track_reports_the_real_cause():
    stderr = (
        "[out#0/mp3 @ 0x1] Output file does not contain any stream\n"
        "Error opening output file /tmp/x.mp3.\n"
        "Error opening output files: Invalid argument\n"
    )

    assert transcript_pipeline._extract_ffmpeg_error(stderr) == (
        "The video has no audio track, so there is nothing to transcribe"
    )


def test_other_conversion_failure_reports_a_readable_cause_and_next_step():
    stderr = "[mov,mp4 @ 0x1] moov atom not found\n/mnt/private/lecture.mp4: Invalid data found\n"

    message = transcript_pipeline._extract_ffmpeg_error(stderr)

    assert message == (
        "This recording's audio could not be converted. "
        "Choose a file that plays normally and upload it again."
    )
    assert "moov atom" not in message
    assert "/mnt/private" not in message


def test_a_failed_mp3_conversion_keeps_the_old_mp3_and_logs_raw_output(tmp_path, monkeypatch):
    video = _write(tmp_path / "lecture.mp4", b"video")
    old_mp3 = _write(tmp_path / "lecture.mp3", b"old mp3")
    output = io.StringIO()
    monkeypatch.setattr(console_handler, "stream", output)

    class FailingProcess:
        returncode = 1

        def poll(self):
            return 1

    def fake_popen(command, *args, **kwargs):
        log = kwargs["stderr"]
        log.write("[h264 @ 0x1] Invalid NAL unit size\n/mnt/private/lecture.mp4: broken\n")
        log.flush()
        Path(command[command.index("-y") + 1]).write_bytes(b"partial")
        return FailingProcess()

    monkeypatch.setattr(transcript_pipeline.subprocess, "Popen", fake_popen)

    with pytest.raises(RuntimeError, match="could not be converted") as raised:
        transcript_pipeline.convert_to_mp3("t1", video)

    message = str(raised.value)
    assert "Choose a file that plays normally and upload it again." in message
    assert "[h264" not in message
    assert "/mnt/private" not in message
    assert Path(old_mp3).read_bytes() == b"old mp3"
    assert sorted(path.name for path in tmp_path.iterdir()) == ["lecture.mp3", "lecture.mp4"]
    event = json.loads(output.getvalue())
    assert event["event.domain"] == "media_processing"
    assert "[h264" in event["stderr"]
    assert "/mnt/private" not in output.getvalue() and "lecture.mp4" not in output.getvalue()


@pytest.mark.parametrize("damaged", [True, False])
def test_real_ffmpeg_conversion_diagnostics(tmp_path, monkeypatch, damaged):
    video = tmp_path / "Private lecture.mp4"
    subprocess.run(
        [
            "ffmpeg", "-nostdin", "-v", "error", "-f", "lavfi", "-i", "color=s=32x32:r=1:d=1",
            "-metadata", "title=SensitiveTitle", video,
        ],
        check=True,
    )
    if damaged:
        video.write_bytes(video.read_bytes()[:64])
    output = io.StringIO()
    monkeypatch.setattr(console_handler, "stream", output)
    cause = "could not be converted" if damaged else "no audio track"
    with pytest.raises(RuntimeError, match=cause):
        transcript_pipeline.convert_to_mp3("t1", str(video))

    line = output.getvalue()
    event = json.loads(line)
    assert event["event.action"] == "convert_to_mp3"
    assert event["returncode"] != 0
    diagnostic = "moov atom not found" if damaged else "does not contain any stream"
    assert diagnostic in event["stderr"]
    for sensitive in (str(tmp_path), "Private", "lecture.mp4", ".skiplec-", "SensitiveTitle"):
        assert sensitive not in line


def test_a_successful_conversion_replaces_the_old_mp3_and_removes_temp_files(tmp_path, monkeypatch):
    video = _write(tmp_path / "lecture.mp4", b"video")
    old_mp3 = _write(tmp_path / "lecture.mp3", b"old mp3")

    class SuccessfulProcess:
        returncode = 0

        def poll(self):
            return 0

    def fake_popen(command, *args, **kwargs):
        Path(command[command.index("-y") + 1]).write_bytes(b"new mp3")
        return SuccessfulProcess()

    monkeypatch.setattr(transcript_pipeline.subprocess, "Popen", fake_popen)

    assert transcript_pipeline.convert_to_mp3("t1", video) == old_mp3
    assert Path(old_mp3).read_bytes() == b"new mp3"
    assert sorted(path.name for path in tmp_path.iterdir()) == ["lecture.mp3", "lecture.mp4"]


def test_a_cancelled_conversion_keeps_the_old_mp3_and_cleans_temp_files(tmp_path, monkeypatch):
    from app.document_parsing._task_state import running_subprocesses

    video = _write(tmp_path / "lecture.mp4", b"video")
    old_mp3 = _write(tmp_path / "lecture.mp3", b"old mp3")
    terminated = []

    class SlowProcess:
        returncode = None

        def poll(self):
            return None

        def wait(self, timeout=None):
            raise subprocess.TimeoutExpired("ffmpeg", timeout)

        def terminate(self):
            terminated.append(True)

    process = SlowProcess()

    def fake_popen(command, *args, **kwargs):
        kwargs["stderr"].write("still running\n")
        kwargs["stderr"].flush()
        Path(command[command.index("-y") + 1]).write_bytes(b"partial")
        return process

    monkeypatch.setattr(transcript_pipeline.subprocess, "Popen", fake_popen)
    monkeypatch.setattr(
        transcript_pipeline,
        "task_manager",
        SimpleNamespace(should_stop=lambda task_id: running_subprocesses.get(task_id) is process),
    )

    with pytest.raises(asyncio.CancelledError):
        transcript_pipeline.convert_to_mp3("t1", video)

    assert terminated == [True]
    assert "t1" not in running_subprocesses
    assert Path(old_mp3).read_bytes() == b"old mp3"
    assert sorted(path.name for path in tmp_path.iterdir()) == ["lecture.mp3", "lecture.mp4"]


def test_transcript_registration_failure_completes_and_reader_recovers(data_tmp_path, boundaries):
    audio = _write(data_tmp_path / "lecture.wav", b"wav")
    chunk = _chunk_file(data_tmp_path)
    UniversalFileHandler.write_checkpoint(str(chunk), "{}")
    with patch.object(get_artifact_store(), "put_json", side_effect=OSError("store down")) as register:
        result = _run(audio, given={"extract_audio": None})
    register.assert_called_once()
    assert not chunk.exists()
    saved = Path(result.transcription_path).read_text()
    assert "hello" in saved
    assert load_note_sources(str(data_tmp_path)).transcript_content == saved
    assert boundaries.stt_inputs == [audio]


def test_transcript_read_failure_retry_reuses_saved_transcript(data_tmp_path, boundaries):
    audio = _write(data_tmp_path / "lecture.wav", b"wav")
    chunk = _chunk_file(data_tmp_path)
    UniversalFileHandler.write_checkpoint(str(chunk), "{}")

    with patch.object(UniversalFileHandler, "read_stored", return_value=None), pytest.raises(StorageReadError):
        _run(audio)

    assert chunk.exists()
    assert boundaries.stt_inputs == [audio]
    saved = (data_tmp_path / TRANSCRIPTION_VTT).read_text(encoding="utf-8")
    assert "hello" in saved

    _run(audio)

    assert boundaries.stt_inputs == [audio]
    assert not chunk.exists()
    head, payload = read_json_artifact(str(data_tmp_path), "recording.transcript", "transcript")
    assert head.status == "accepted"
    assert payload["content"] == saved


def test_a_transcript_upload_failure_is_raised_and_the_local_copy_is_reused(
    data_tmp_path, boundaries, failing_storage
):
    """STT is recorded at price 0; the same machine still reuses the transcript it already has."""
    audio = _write(data_tmp_path / "lecture.wav", b"wav")

    with failing_storage("PutObject", TRANSCRIPTION_VTT), pytest.raises(StorageWriteError):
        _run(audio)
    _run(audio)

    assert boundaries.stt_inputs == [audio]


def test_an_unreadable_stored_transcript_stops_before_speech_to_text(data_tmp_path, boundaries, failing_storage):
    audio = _write(data_tmp_path / "lecture.wav", b"wav")
    stored = data_tmp_path / TRANSCRIPTION_VTT
    assert UniversalFileHandler.write_file(str(stored), "WEBVTT\n", require_s3_sync=True)
    stored.unlink()

    with failing_storage("GetObject", TRANSCRIPTION_VTT), pytest.raises(StorageReadError):
        _run(audio)

    assert boundaries.stt_inputs == []


def _chunk_file(folder: Path) -> Path:
    return folder / ".artifacts" / "transcript_chunks" / "chunk_00000.json"


def test_stt_saves_chunk_results_in_the_note_folder_under_the_recording_hash(data_tmp_path, boundaries):
    audio = _write(data_tmp_path / "lecture.wav", b"wav")
    UniversalFileHandler.write_checkpoint(str(data_tmp_path / TRANSCRIPTION_META), "{}")

    _run(audio)

    assert boundaries.stt_saved == [SavedChunks(str(data_tmp_path), file_sha256(audio), replaces="")]
    assert len(boundaries.stt_should_stop) == 1 and callable(boundaries.stt_should_stop[0])


def test_a_stored_transcript_clears_saved_chunk_results(data_tmp_path, boundaries):
    audio = _write(data_tmp_path / "lecture.wav", b"wav")
    chunk_file = _chunk_file(data_tmp_path)
    UniversalFileHandler.write_checkpoint(str(chunk_file), "{}")

    _run(audio)

    assert not chunk_file.exists()
    assert not chunk_file.parent.exists()


def test_a_transcript_write_failure_keeps_saved_chunk_results(
    data_tmp_path, boundaries, failing_storage
):
    audio = _write(data_tmp_path / "lecture.wav", b"wav")
    chunk_file = _chunk_file(data_tmp_path)
    UniversalFileHandler.write_checkpoint(str(chunk_file), "{}")

    with failing_storage("PutObject", TRANSCRIPTION_VTT), pytest.raises(StorageWriteError):
        _run(audio)

    assert chunk_file.exists()


def test_a_stepwise_staging_folder_keeps_chunk_results_in_the_note_folder(
    data_tmp_path, boundaries, monkeypatch
):
    note = data_tmp_path
    meta = str(note / TRANSCRIPTION_META)
    UniversalFileHandler.write_checkpoint(meta, '{"run":"committed"}')
    UniversalFileHandler.write_local_copy(meta, '{"run":"stale"}')
    staging = note / ".stepwise" / "source-task"
    audio = _write(staging / "lecture.wav", b"wav")
    chunk_file = _chunk_file(note)
    UniversalFileHandler.write_checkpoint(str(chunk_file), "{}")
    paid_lock_folders: list[str] = []
    real_paid_lock = recipe_runner.paid_stage_lock

    @contextmanager
    def observing_paid_lock(kind, task_folder, *, should_stop=None, wait=True):
        paid_lock_folders.append(task_folder)
        with real_paid_lock(kind, task_folder, should_stop=should_stop, wait=wait):
            yield

    monkeypatch.setattr(recipe_runner, "paid_stage_lock", observing_paid_lock)

    result = _run(audio)

    assert paid_lock_folders == [str(note)]
    replaces = hashlib.sha256(b'{"run":"committed"}').hexdigest()
    assert boundaries.stt_saved == [SavedChunks(str(note), file_sha256(audio), replaces=replaces)]
    assert result.transcription_path == str(staging / TRANSCRIPTION_VTT)
    assert chunk_file.exists()


def test_a_subtitle_is_kept_for_replay_when_the_index_is_down(data_tmp_path, boundaries):
    video = _write(data_tmp_path / "lecture.mp4", b"video")
    subtitle = _write(data_tmp_path / "lecture.srt", "1\n00:00:00,000 --> 00:00:02,000\nhello\n")
    with (
        patch.object(transcript_pipeline, "head_inputs", side_effect=OSError("index down")),
        patch.object(type(get_artifact_store()), "put_json", side_effect=OSError("index down")),
    ):
        _run(video, subtitle_path=subtitle)

    assert "hello" in load_note_sources(str(data_tmp_path)).transcript_content


def test_extract_audio_pins_an_uploaded_mp3_with_the_same_stem(data_tmp_path, boundaries):
    video = _write(data_tmp_path / "lecture.mp4", b"video")
    _write(data_tmp_path / "lecture.mp3", b"old")
    source = record_reference_artifact(str(data_tmp_path), "source.recording", "lecture.mp3", "lecture.mp3", size=3)
    _extract(video)
    with pytest.raises(ArtifactContentChanged):
        get_artifact_store().read_bytes(source)


def test_extract_audio_registers_a_reference_once_and_tracks_video_changes(data_tmp_path, boundaries):
    video_path = data_tmp_path / "lecture.mp4"
    video = _write(video_path, b"video")
    source = record_reference_artifact(
        str(data_tmp_path),
        "source.recording",
        "lecture.mp4",
        "lecture.mp4",
        size=len(b"video"),
        sha256=file_sha256(video),
    )
    workspace = workspace_for_task_folder(str(data_tmp_path))
    store = get_artifact_store()

    audio_path, reused = _extract(video)

    assert audio_path == str(data_tmp_path / "lecture.mp3")
    assert reused is False
    head = store.head(workspace, "recording.audio", "lecture.mp3")
    assert head is not None
    assert head.version == 1
    assert head.content_ref["type"] == "reference"
    assert head.content_ref["path"] == "lecture.mp3"
    assert head.content_ref["sha256"] == hashlib.sha256(b"mp3").hexdigest()
    assert head.content_ref["size"] == 3
    assert head.input_lineage["inputs"][0]["artifact_id"] == source.id

    audio_path, reused = _extract(video)

    assert audio_path == str(data_tmp_path / "lecture.mp3")
    assert reused is True
    assert boundaries.conversions == [video]
    assert store.head(workspace, "recording.audio", "lecture.mp3").version == 1

    new_video = b"second video"
    _write(video_path, new_video)
    new_source = record_reference_artifact(
        str(data_tmp_path),
        "source.recording",
        "lecture.mp4",
        "lecture.mp4",
        size=len(new_video),
        sha256=file_sha256(video),
    )

    audio_path, reused = _extract(video)

    assert audio_path == str(data_tmp_path / "lecture.mp3")
    assert reused is False
    assert boundaries.conversions == [video, video]
    new_head = store.head(workspace, "recording.audio", "lecture.mp3")
    assert new_head.version == 2
    assert new_head.input_lineage["inputs"][0]["artifact_id"] == new_source.id


def test_extract_audio_returns_an_audio_source_and_registers_it(data_tmp_path, boundaries):
    audio = _write(data_tmp_path / "lecture.wav", b"wav")
    record_reference_artifact(
        str(data_tmp_path),
        "source.recording",
        "lecture.wav",
        "lecture.wav",
        size=3,
        sha256=file_sha256(audio),
    )

    audio_path, reused = _extract(audio)

    assert audio_path == audio
    assert reused is True
    assert boundaries.conversions == []
    head = get_artifact_store().head(
        workspace_for_task_folder(str(data_tmp_path)), "recording.audio", "lecture.wav"
    )
    assert head is not None
    assert head.content_ref["type"] == "reference"
    assert head.content_ref["path"] == "lecture.wav"
    assert head.content_ref["sha256"] == file_sha256(audio)


def test_extract_audio_registers_audio_once_and_reuses_the_conversion(data_tmp_path, boundaries):
    video = _write(data_tmp_path / "lecture.mp4", b"video")
    record_reference_artifact(
        str(data_tmp_path),
        "source.recording",
        "lecture.mp4",
        "lecture.mp4",
        size=5,
        sha256=file_sha256(video),
    )

    _extract(video)
    _extract(video)

    assert boundaries.conversions == [video]
    head = get_artifact_store().head(
        workspace_for_task_folder(str(data_tmp_path)), "recording.audio", "lecture.mp3"
    )
    assert head is not None and head.version == 1


def test_strict_extract_audio_prepares_audio_even_with_a_reusable_transcript(data_tmp_path, boundaries):
    video = _write(data_tmp_path / "lecture.mp4", b"video")
    _run(video)
    mp3 = data_tmp_path / "lecture.mp3"
    marker = data_tmp_path / "lecture.mp3.input.json"

    assert _extract(video) is None
    assert boundaries.conversions == [video]

    assert UniversalFileHandler.remove(str(mp3), strict=True)
    assert UniversalFileHandler.remove(str(marker), strict=True)
    audio_path, reused = _extract(video, strict=True)

    assert audio_path == str(mp3)
    assert reused is False
    assert boundaries.conversions == [video, video]


def test_transcribe_uses_the_explicit_clerk_user_id(tmp_path, boundaries, monkeypatch):
    audio = _write(tmp_path / "lecture.wav", b"wav")
    tasks = transcript_pipeline.task_manager
    monkeypatch.setattr(
        tasks,
        "get_task",
        lambda task_id, *, strict=False: SimpleNamespace(status="processing"),
    )

    result = _run(audio, clerk_user_id="explicit-user")

    assert boundaries.stt_users == ["explicit-user"]
    assert result.reused is False
    assert result.artifact is not None and result.artifact.kind == "recording.transcript"

    again = _run(audio, clerk_user_id="explicit-user")
    assert again.reused is True
    assert again.artifact is not None


def test_speech_and_subtitle_branches_are_callable_separately(data_tmp_path, boundaries):
    audio = _write(data_tmp_path / "lecture.wav", b"wav")

    speech = _run(audio)
    assert speech.transcription_path == str(data_tmp_path / TRANSCRIPTION_VTT)
    assert speech.reused is False
    assert speech.artifact is not None
    assert _run(audio).reused is True

    subtitle = _write(data_tmp_path / "lecture.srt", "1\n00:00:00,000 --> 00:00:02,000\nhello\n")
    imported = _run(audio, subtitle_path=subtitle)
    assert imported.transcription_path == str(data_tmp_path / TRANSCRIPTION_TXT)
    assert imported.reused is False
    assert imported.artifact is not None
    assert _run(audio, subtitle_path=subtitle).reused is True
    assert boundaries.conversions == []
