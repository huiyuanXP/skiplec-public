"""The recording jobs and upload flow share paid checkpoints and registered outputs."""

import asyncio
import shutil
import subprocess
from collections import Counter
from pathlib import Path
from unittest.mock import Mock, patch
from uuid import uuid4

import pytest
from sqlmodel import Session, select

from app.auth.dependencies import CurrentUser
from app.core.config import settings
from app.core.db import engine
from app.core.db_models import LLMProviderConfig, NoteTrash, UsageEvent
from app.document_parsing import execution, recording_processor, source_facts, source_jobs, transcript_pipeline
from app.document_parsing.task_service import TaskStatus, TaskType, task_manager
from app.document_parsing.task_specs import RecordingSpec, ScreenshotSpec
from app.gateway import endpoints, protocols
from app.kernel.artifact_legacy import ensure_task_artifacts
from app.kernel.artifacts import (
    get_artifact_store,
    input_lineage_of,
    record_reference_artifact,
    stale_artifacts,
    workspace_for_task_folder,
)
from app.kernel.operations import OperationCaller, OperationError, execute_operation
from app.llm.endpoint_config_service import EndpointRuntimeConfig
from app.note_generation.chaptered.source_index import build_source_index
from app.note_generation.picture_agent import PictureProcessingAgent
from app.notes.trash_store import get_trash_store
from app.shared.path_helper import UniversalFileHandler
from app.shared.user_paths import resolve_user_task_folder
from app.transcription import endpoint_stt_service
from app.transcription.settings_service import TranscriptionSettings
from tests.conftest import UNIFIED_TEST_USER, UNIFIED_TEST_USER_CLERK_ID
from tests.document_parsing.test_image_metering import MODEL, Upstream, _clear_usage, _set_balance

OWNER = CurrentUser(username=UNIFIED_TEST_USER, clerk_user_id=UNIFIED_TEST_USER_CLERK_ID, role="user")
CALLER = OperationCaller(OWNER, frozenset({"*"}), writer_type="run", writer_id="agent", run_id="run-1")
EXTRACT = "recording.extract_frames"
DEDUP = "recording.dedup_frames"
DESCRIBE = "recording.describe_frames"
AUDIO = "recording.extract_audio"
TRANSCRIBE = "recording.transcribe"
SUBTITLES = "recording.import_subtitles"


STEPS = (EXTRACT, DEDUP, DESCRIBE, AUDIO, TRANSCRIBE, SUBTITLES)


@pytest.fixture
def dispatch(monkeypatch):
    launch = Mock(side_effect=lambda task_id: execution.start_run("lambda", task_id))
    monkeypatch.setattr(source_jobs, "dispatch_source_step", launch)
    return launch


@pytest.fixture
def folder(dispatch):
    path = Path(resolve_user_task_folder(OWNER.username, uuid4().hex))
    path.mkdir()
    UniversalFileHandler.write_checkpoint(str(path / "note.md"), "Lecture")
    yield path
    task_manager.delete_tasks_by_folder(path.name, OWNER.clerk_user_id)
    get_artifact_store().delete_workspaces([workspace_for_task_folder(str(path))])
    shutil.rmtree(path)


def _record(path, *, sound=True):
    command = ["ffmpeg", "-nostdin", "-v", "error", "-y"]
    if path.suffix == ".mp4":
        command.extend(["-f", "lavfi", "-i", "testsrc2=s=96x96:r=5:d=1.8"])
    if sound:
        command.extend(["-f", "lavfi", "-i", "sine=frequency=440:duration=1.8"])
    subprocess.run([*command, str(path)], check=True)
    assert UniversalFileHandler.upload_file(str(path))


@pytest.fixture
def video(folder):
    _record(folder / "lecture.mp4")
    return folder


def _audio_config(**overrides):
    values = {
        "endpoint_id": "audio",
        "display_name": "Audio Service",
        "driver": "openai_chat",
        "base_url": "https://audio.example/v1",
        "models_url": "",
        "api_key": "test",
        "default_model": "whisper-large-v3",
        "model_ids": [],
        "is_active": True,
    }
    values.update(overrides)
    return EndpointRuntimeConfig(**values)


@pytest.fixture
def paid(monkeypatch, configured_platform_provider):
    _clear_usage(OWNER.clerk_user_id)
    _set_balance(OWNER.clerk_user_id, 1000)
    monkeypatch.setattr(settings, "APP_MODE", "local")
    monkeypatch.setattr(settings, "PICTURE_AGENT_MAX_CONCURRENCY", 1)
    monkeypatch.setattr(settings, "PICTURE_AGENT_MAX_RETRIES", 0)
    transcription_settings = TranscriptionSettings(
        endpoint_id="audio", model="whisper-large-v3", chunk_seconds=1, parallel=1
    )
    monkeypatch.setattr(endpoint_stt_service, "read_settings", lambda _uid: transcription_settings)
    monkeypatch.setattr(endpoints, "read_settings", lambda _uid: transcription_settings)
    monkeypatch.setattr(endpoints, "get_endpoint_config", lambda *args: _audio_config())
    monkeypatch.setattr(endpoints, "validate_provider_base_url", lambda url, **kwargs: url)
    stub = Upstream()
    invoke = PictureProcessingAgent._invoke_with_retry

    def track(agent, messages, image_path):
        stub.current_image = Path(image_path).stem
        return invoke(agent, messages, image_path)

    def transcribe(endpoint, path, **kwargs):
        stub.sent.append(Path(path).stem)
        stub.on_send()
        return {"text": Path(path).stem, "duration": 1.0}

    monkeypatch.setattr(PictureProcessingAgent, "_invoke_with_retry", track)
    monkeypatch.setattr(protocols, "openai_chat_complete", stub.complete)
    monkeypatch.setattr(protocols, "audio_transcribe", transcribe)
    with Session(engine) as session:
        session.add(
            LLMProviderConfig(
                clerk_user_id=OWNER.clerk_user_id,
                provider_id="builtin",
                display_name="Builtin",
                driver="openai_chat",
                base_url="https://platform.example/v1",
                models_url="",
                api_key="hosted-test-key",
                default_model=MODEL,
                model_ids=[MODEL],
                is_active=False,
                enabled=True,
            )
        )
        session.commit()
    yield stub
    with Session(engine) as session:
        for row in session.query(LLMProviderConfig).filter(
            LLMProviderConfig.clerk_user_id == OWNER.clerk_user_id,
            LLMProviderConfig.provider_id == "builtin",
        ).all():
            session.delete(row)
        session.commit()
    _clear_usage(OWNER.clerk_user_id)
    _set_balance(OWNER.clerk_user_id, 1000)


def _start(folder, step, caller=CALLER, **params):
    payload = {"operation": step, "input": {"task_id": folder.name, **params}}
    return execute_operation("job.start", payload, caller).job_id


def _denied(folder, step, status=409, caller=CALLER, **params):
    with pytest.raises(OperationError) as error:
        _start(folder, step, caller, **params)
    assert error.value.status_code == status
    return error.value.detail


def _finish(job_id, expected=TaskStatus.COMPLETED):
    source_jobs.run_source_step(job_id)
    task = execute_operation("job.get", {"job_id": job_id}, CALLER)
    assert task.status == expected, task.error_message
    return task


def _run(folder, step, **params):
    return _finish(_start(folder, step, **params))


def _heads(folder):
    return {
        (head.kind, head.key): head
        for head in get_artifact_store().list_heads(workspace_for_task_folder(str(folder)))
        if head.kind.startswith("recording.")
    }


def _assert_writer(folder, task):
    store = get_artifact_store()
    workspace = workspace_for_task_folder(str(folder))
    records = store.list_group_checkpoints(workspace, task.result["operation"]["group_id"])
    assert {(row.writer_type, row.writer_id, row.run_id) for row in records} == {("run", "agent", "run-1")}
    for ref in task.result["step"]["artifacts"]:
        head = store.head(workspace, ref["kind"], ref["key"])
        assert head.version == ref["version"]
        assert head.id in {row.artifact_id for row in records}


@pytest.mark.parametrize("step", STEPS)
def test_scope_ownership_and_missing_sources(folder, dispatch, step):
    params = {"model": MODEL} if step == DESCRIBE else {}
    _denied(folder, step, 403, OperationCaller(OWNER, frozenset({"jobs:run", "sources:read"})), **params)
    other = CurrentUser(username="other", clerk_user_id="other", role="user")
    _denied(folder, step, 404, OperationCaller.session(other), **params)
    _denied(folder, step, 422, path="other.mp4", **params)
    assert "Upload" in _denied(folder, step, **params)
    dispatch.assert_not_called()


def test_parameters_and_required_predecessors(video, dispatch):
    _denied(video, EXTRACT, 422, interval_seconds=0)
    _denied(video, EXTRACT, 422, interval_seconds=True)
    _denied(video, DEDUP, 422, similarity_threshold=-1)
    _denied(video, DEDUP, 422, similarity_threshold=False)
    _denied(video, DESCRIBE, 422)
    _denied(video, DESCRIBE, 422, model=" ")
    assert EXTRACT in _denied(video, DEDUP)
    assert DEDUP in _denied(video, DESCRIBE, model=MODEL)
    assert AUDIO in _denied(video, TRANSCRIBE)
    dispatch.assert_not_called()
    _run(video, EXTRACT)
    assert DEDUP in _denied(video, DESCRIBE, model=MODEL)


def test_audio_recordings_go_straight_to_stt_after_endpoint_checks(folder, dispatch, paid, monkeypatch):
    _record(folder / "lecture.wav")
    assert "video" in _denied(folder, EXTRACT)
    with monkeypatch.context() as m:
        m.setattr(endpoints, "get_endpoint_config", lambda *args: _audio_config(api_key=""))
        _denied(folder, TRANSCRIBE, 503)
    dispatch.assert_not_called()
    _run(folder, TRANSCRIBE)
    assert paid.sent == ["chunk_00000", "chunk_00001"]
    assert ("recording.audio", "lecture.wav") not in _heads(folder)


def test_worker_cancels_pending_transcription_for_trashed_note(folder, paid):
    _record(folder / "lecture.wav")
    job = _start(folder, TRANSCRIBE)
    # Deletion can finish cancelling active jobs before this one is inserted.
    with Session(engine) as session:
        session.add(NoteTrash(clerk_user_id=OWNER.clerk_user_id, task_id=folder.name))
        session.commit()
    try:
        assert task_manager.get_task(job, strict=True).status == TaskStatus.PENDING
        source_jobs.run_source_step(job)
        assert task_manager.get_task(job, strict=True).status == TaskStatus.CANCELLED
        assert paid.sent == []
        assert _heads(folder) == {}
    finally:
        assert get_trash_store().restore(OWNER.clerk_user_id, "note", folder.name)


def test_worker_skips_deleted_transcription_job(folder, paid):
    _record(folder / "lecture.wav")
    job = _start(folder, TRANSCRIBE)
    assert task_manager.delete_tasks_by_folder(folder.name, OWNER.clerk_user_id) == 1
    source_jobs.run_source_step(job)
    assert task_manager.get_task(job, strict=True) is None
    assert paid.sent == []


def test_silent_video_reports_missing_track(folder):
    _record(folder / "silent.mp4", sound=False)
    task = _finish(_start(folder, AUDIO), TaskStatus.FAILED)
    assert task.error_message == "The video has no audio track, so there is nothing to transcribe"
    assert AUDIO in _denied(folder, TRANSCRIBE)


def test_subtitle_import_only_requires_subtitles_and_reuses_the_transcript(folder):
    text = "1\n00:00:00,000 --> 00:00:01,000\nHello\n"
    UniversalFileHandler.write_checkpoint(str(folder / "lecture.srt"), text)
    first = _run(folder, SUBTITLES)
    _assert_writer(folder, first)
    transcript = _heads(folder)["recording.transcript", "transcript"]
    assert get_artifact_store().read_json(transcript) == {"format": "txt", "content": text}
    assert [ref["kind"] for ref in transcript.input_lineage["inputs"]] == ["source.subtitle"]
    assert _run(folder, SUBTITLES).result["step"] == {**first.result["step"], "reused": True}


def _reject_submission(folder, kind, key, content, code):
    store = get_artifact_store()
    workspace = workspace_for_task_folder(str(folder))
    before = store.head(workspace, kind, key)
    request = {"workspace": workspace, "kind": kind, "key": key, "content": content}
    report = execute_operation("artifact.validate", request, CALLER).report
    assert code in {issue.code for issue in report.issues if issue.severity == "error"}
    base = {"base_version": 0}
    if before:
        base = {"base_version": before.version, "base_sha256": before.content_ref["sha256"]}
    with pytest.raises(OperationError) as error:
        execute_operation("artifact.submit", {**request, **base}, CALLER)
    assert error.value.code == "validation_failed"
    assert code in {issue["code"] for issue in error.value.details["report"]["issues"]}
    assert store.head(workspace, kind, key) == before


@pytest.mark.parametrize("stage", ["subtitles", "frames"])
def test_subtitled_recording_keeps_duration_after_local_cleanup(video, stage):
    media = video / "lecture.mp4"
    subtitle = video / "lecture.srt"
    UniversalFileHandler.write_checkpoint(str(subtitle), "1\n00:00:00,000 --> 00:00:01,000\nHello\n")
    ensure_task_artifacts(str(video))
    if stage == "subtitles":
        task = task_manager.create_task(TaskType.RECORDING, MODEL, media.name, OWNER.clerk_user_id, video.name)
        asyncio.run(
            transcript_pipeline.import_subtitles(task.id, str(media), str(subtitle), clerk_user_id=OWNER.clerk_user_id)
        )
    else:
        _run(video, EXTRACT)
    assert not any(kind == "recording.audio" for kind, _ in _heads(video))
    media.unlink()
    UniversalFileHandler.write_checkpoint(str(video / "frames/frame_59_01.jpg"), "frame")
    late = "WEBVTT\n\n00:59:01.000 --> 00:59:02.000\nLate"
    _reject_submission(video, "recording.transcript", "transcript", late, "timestamp_after_end")
    _reject_submission(video, "recording.page_analysis", "all_pages", {"frame_59_01": "Late"}, "frame_after_end")


@pytest.mark.parametrize("presigned", [False, True])
def test_duration_refresh_preserves_lineage_and_reuse(video, paid, presigned):
    store = get_artifact_store()
    workspace = workspace_for_task_folder(str(video))
    if presigned:
        record_reference_artifact(
            str(video), "source.recording", "lecture.mp4", "lecture.mp4",
            metadata={"filename": "lecture.mp4"}, producer="user",
        )
    with patch.object(source_facts, "probe_duration", return_value=None):
        _run(video, EXTRACT)
        _run(video, DEDUP)
        _run(video, AUDIO)
        _run(video, TRANSCRIBE)
    source = store.head(workspace, "source.recording", "lecture.mp4")
    before = _heads(video)
    store.put_text(workspace, "note.final", "note", "Lecture", input_lineage=input_lineage_of(source, *before.values()))
    paid.sent.clear()
    assert _run(video, EXTRACT).result["step"]["reused"]
    current = store.head(workspace, source.kind, source.key)
    assert current.version == source.version + 1
    assert current.content_ref == {
        **source.content_ref,
        "metadata": {**source.content_ref["metadata"], "duration_sec": pytest.approx(1.8, abs=0.1)},
    }
    assert current.producer == source.producer
    if presigned:
        assert current.input_lineage["inputs"] == input_lineage_of(source)["inputs"]
    else:
        assert current.input_lineage == source.input_lineage
    assert not stale_artifacts(str(video))
    with patch.object(source_facts, "probe_duration") as probe:
        assert _run(video, TRANSCRIBE).result["step"]["reused"]
        probe.assert_not_called()
    assert _heads(video) == before
    assert store.head(workspace, source.kind, source.key) == current
    assert paid.sent == []


def test_presigned_recording_keeps_prepared_audio_current(video, paid):
    source = record_reference_artifact(str(video), "source.recording", "lecture.mp4", "lecture.mp4")
    _run(video, AUDIO)
    current = get_artifact_store().head(source.workspace, source.kind, source.key)
    assert current.content_ref["metadata"]["duration_sec"] == pytest.approx(1.8, abs=0.1)
    assert current.input_lineage == source.input_lineage
    assert not _run(video, TRANSCRIBE).result["step"]["reused"]
    assert _run(video, TRANSCRIBE).result["step"]["reused"]


def test_submission_preserves_readable_materials_on_bad_fields(folder):
    workspace = workspace_for_task_folder(str(folder))
    UniversalFileHandler.write_checkpoint(str(folder / "frames/frame_00_01.jpg"), "frame")
    UniversalFileHandler.write_checkpoint(str(folder / "frames/frame_00_02.jpg"), "frame")
    for kind, key, good, bad, code in (
        ("slides.page_analysis", "all_pages", {"page_001": "Slide"},
         {"page_001": "Slide", "page_002": {"detailed_markdown": 42}}, "invalid_description"),
        ("recording.page_analysis", "all_pages", {"frame_00_01": "Frame"},
         {"frame_00_01": "Frame", "frame_00_02": {"detailed_markdown": 42}}, "invalid_description"),
        ("recording.transcript", "transcript", {"segments": [{"start": "1", "text": "Hi"}]},
         {"segments": [{"start": "wrong", "text": "Hi"}]}, "invalid_timestamp"),
    ):
        request = {"workspace": workspace, "kind": kind, "key": key, "content": good, "base_version": 0}
        assert execute_operation("artifact.submit", request, CALLER).report.passed
        _reject_submission(folder, kind, key, bad, code)
    index = build_source_index(str(folder))
    assert [item.title for item in index.items] == ["Slide", "Frame"]
    assert [(s.start, s.text) for s in index.transcript] == [(1, "Hi")]


def test_new_interval_requires_new_selection_even_when_frame_names_match(video):
    _run(video, EXTRACT)
    _run(video, DEDUP)
    _run(video, EXTRACT, interval_seconds=10)
    assert DEDUP in _denied(video, DESCRIBE, model=MODEL)


def test_selecting_fewer_frames_retires_heads_and_limits_paid_calls(video, paid):
    _run(video, EXTRACT, interval_seconds=1)
    first = _run(video, DEDUP, similarity_threshold=0)
    assert len(first.result["step"]["artifacts"]) == 3
    assert _run(video, DEDUP, similarity_threshold=0).result["step"]["reused"]
    second = _run(video, DEDUP, similarity_threshold=64)
    assert not second.result["step"]["reused"]
    assert ("recording.frame", "frame_00_01.jpg") not in _heads(video)
    with patch.object(source_jobs, "validate_user_model_access", wraps=source_jobs.validate_user_model_access) as access:
        _run(video, DESCRIBE, model=MODEL)
        access.assert_called_once_with(OWNER.effective_role, MODEL, "lecture_parsing", "openrouter")
    assert paid.sent == ["frame_00_00"]


def _assert_metered(expected):
    with Session(engine) as session:
        events = session.exec(
            select(UsageEvent).where(UsageEvent.clerk_user_id == OWNER.clerk_user_id, UsageEvent.status == "success")
        ).all()
    assert Counter(event.task_id for event in events) == expected
    assert {event.purpose for event in events} == {"recording_parse"}


@pytest.mark.parametrize(("step", "outcome"), [(DESCRIBE, "failure"), (TRANSCRIBE, "cancel")])
def test_retry_only_pays_for_unfinished_frames_or_chunks(video, paid, step, outcome):
    if step == DESCRIBE:
        _run(video, EXTRACT, interval_seconds=1)
        _run(video, DEDUP, similarity_threshold=0)
        params = {"model": MODEL}
        first, second = "frame_00_00", "frame_00_01"
    else:
        _run(video, AUDIO)
        params = {}
        first, second = "chunk_00000", "chunk_00001"

    job = _start(video, step, **params)

    def interrupt():
        if outcome == "cancel":
            execute_operation("job.cancel", {"job_id": job}, CALLER)
        elif paid.sent[-1] == second:
            raise RuntimeError("upstream failed")

    paid.on_send = interrupt
    if outcome == "cancel":
        _finish(job, TaskStatus.CANCELLED)
    else:
        partial = _finish(job).result["step"]
        assert [failure["page_key"] for failure in partial["failed_images"]] == [second]
        assert not partial["reused"]
    assert paid.sent == ([first] if outcome == "cancel" else [first, second])
    _assert_metered({job: 1})

    paid.on_send = lambda: None
    paid.sent.clear()
    retry = _run(video, step, **params)
    assert not retry.result["step"]["reused"]
    if step == DESCRIBE:
        assert retry.result["step"]["failed_images"] == []
        assert retry.result["step"]["warnings"] == []
    assert _run(video, step, **params).result["step"]["reused"]
    assert paid.sent == [second]
    _assert_metered({job: 1, retry.task_id: 1})


def test_recording_jobs_and_upload_pipeline_share_artifacts_and_charges(video, paid):
    extracted = _run(video, EXTRACT, interval_seconds=1)
    selected = _run(video, DEDUP, similarity_threshold=0)
    descriptions = _run(video, DESCRIBE, model=MODEL, provider="builtin")
    audio = _run(video, AUDIO)
    speech = _run(video, TRANSCRIBE)
    for task in (extracted, selected, descriptions, audio, speech):
        assert not task.result["step"]["reused"]
        _assert_writer(video, task)
    assert descriptions.result["step"]["usage"]["total_tokens"] > 0
    assert paid.sent == ["frame_00_00", "frame_00_01", "chunk_00000", "chunk_00001"]
    _assert_metered({descriptions.task_id: 2, speech.task_id: 2})
    before = _heads(video)
    assert set(before) == {
        ("recording.frames", "all"),
        ("recording.frames", "selected"),
        ("recording.frame", "frame_00_00.jpg"),
        ("recording.frame", "frame_00_01.jpg"),
        ("recording.page_analysis", "all_pages"),
        ("recording.audio", "lecture.mp3"),
        ("recording.transcript", "transcript"),
    }
    store = get_artifact_store()
    pages = store.read_json(before["recording.page_analysis", "all_pages"])
    assert set(pages) == {"frame_00_00", "frame_00_01"}
    transcript = store.read_json(before["recording.transcript", "transcript"])
    assert transcript["format"] == "vtt"
    assert "chunk_00000" in transcript["content"] and "chunk_00001" in transcript["content"]

    paid.sent.clear()
    upload = task_manager.create_task(TaskType.RECORDING, MODEL, "lecture.mp4", OWNER.clerk_user_id, video.name)
    asyncio.run(
        recording_processor.process_recording_task(
            upload.id,
            str(video / "lecture.mp4"),
            MODEL,
            "lecture.mp4",
            spec=RecordingSpec(screenshot=ScreenshotSpec(frame_interval_seconds=1, similarity_threshold=0)),
            username=OWNER.username,
            provider="builtin",
        )
    )
    result = task_manager.get_task(upload.id)
    assert result.status == TaskStatus.COMPLETED, result.error_message
    assert result.result["total_tokens"] == 0
    assert _heads(video) == before
    assert paid.sent == []
    _assert_metered({descriptions.task_id: 2, speech.task_id: 2})


def test_worker_and_dispatch_recheck_predecessors_when_video_changes(video, paid):
    _run(video, EXTRACT, interval_seconds=1)
    _run(video, DEDUP)
    _run(video, AUDIO)
    describe = _start(video, DESCRIBE, model=MODEL)
    transcribe = _start(video, TRANSCRIBE)
    _denied(video, DESCRIBE, model=MODEL)
    _denied(video, TRANSCRIBE)
    _record(video / "lecture.mp4", sound=False)
    record_reference_artifact(str(video), "source.recording", "lecture.mp4", "lecture.mp4")
    for job, step in [(describe, DEDUP), (transcribe, AUDIO)]:
        assert step in _finish(job, TaskStatus.FAILED).error_message
    assert EXTRACT in _denied(video, DEDUP)
    assert DEDUP in _denied(video, DESCRIBE, model=MODEL)
    assert AUDIO in _denied(video, TRANSCRIBE)
    assert paid.sent == []
