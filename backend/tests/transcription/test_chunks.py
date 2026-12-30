"""Chunk splitting, per-chunk result reuse, saving and cleanup."""

import asyncio
import json
import subprocess
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from dataclasses import replace
from pathlib import Path

import pytest

from app.shared.path_helper import StorageReadError, StorageWriteError, UniversalFileHandler
from app.shared.stage_inputs import input_sha256
from app.transcription import chunks as chunks_mod
from app.transcription.chunks import (
    AudioChunk,
    ChunkTooLargeError,
    ChunkTranscript,
    SavedChunks,
    SpeechSegment,
    clear_saved_chunks,
    split_audio,
    transcribe_chunks,
)

AUDIO_SHA = "a" * 64
BASE_INPUTS = {
    "provider": "whisper",
    "model": "whisper-large-v3",
    "language": "en",
    "chunk_seconds": 60,
}


class TranscriptionFailed(RuntimeError):
    pass


@pytest.fixture
def folder(data_tmp_path):
    data_tmp_path.mkdir(parents=True, exist_ok=True)
    return data_tmp_path


def _chunks(count=3, *, start=0.0, duration=10.0):
    return [
        AudioChunk(
            index=index,
            path=f"/tmp/chunk_{index:05d}.mp3",
            start=start + index * duration,
            end=start + (index + 1) * duration,
        )
        for index in range(count)
    ]


def _saved(folder, audio_sha=AUDIO_SHA):
    return SavedChunks(task_folder=str(folder), audio_sha256=audio_sha)


def _transcript(index):
    return ChunkTranscript(
        text=f"chunk {index} text",
        segments=(SpeechSegment(start=0.5, end=1.5, text=f"chunk {index}"),),
    )


def _chunk_relative(index):
    return f".artifacts/transcript_chunks/chunk_{index:05d}.json"


def _chunk_path(folder, index):
    return Path(folder) / _chunk_relative(index)


def _key(folder, relative):
    return f"{folder.parent.name}/{folder.name}/{relative}"


def _stored(path):
    return UniversalFileHandler.read_file(str(path), strict=True)


def _full_run(chunks, folder):
    return transcribe_chunks(
        chunks,
        lambda chunk, stopped: _transcript(chunk.index),
        inputs=BASE_INPUTS,
        saved=_saved(folder),
    )


def test_middle_chunk_failure_stops_later_chunks_and_rerun_completes(folder):
    audio_chunks = _chunks(3)
    saved = _saved(folder)
    error = TranscriptionFailed("upstream failed on chunk 1")
    calls = []
    stopped_args = []

    def failing_call(chunk, stopped):
        calls.append(chunk.index)
        stopped_args.append(stopped)
        assert stopped() is False
        if chunk.index == 1:
            raise error
        return _transcript(chunk.index)

    with pytest.raises(TranscriptionFailed) as caught:
        transcribe_chunks(audio_chunks, failing_call, inputs=BASE_INPUTS, saved=saved)

    assert caught.value is error
    assert calls == [0, 1]
    assert len({id(stopped) for stopped in stopped_args}) == 1
    assert _chunk_path(folder, 0).exists()
    assert not _chunk_path(folder, 1).exists()
    assert not _chunk_path(folder, 2).exists()

    retry_calls = []

    def retry_call(chunk, stopped):
        retry_calls.append(chunk.index)
        return _transcript(chunk.index)

    results = transcribe_chunks(audio_chunks, retry_call, inputs=BASE_INPUTS, saved=saved)

    assert retry_calls == [1, 2]
    assert results == _full_run(audio_chunks, folder / "baseline")


def test_in_flight_chunks_finish_and_save_after_another_fails(folder):
    audio_chunks = _chunks(3)
    saved = _saved(folder)
    error = TranscriptionFailed("boom")
    barrier = threading.Barrier(3)
    calls = []
    stopped_args = []

    def call(chunk, stopped):
        calls.append(chunk.index)
        stopped_args.append(stopped)
        barrier.wait(timeout=5)
        if chunk.index == 0:
            raise error
        deadline = time.monotonic() + 5
        while not stopped() and time.monotonic() < deadline:
            time.sleep(0.001)
        assert stopped()
        return _transcript(chunk.index)

    with pytest.raises(TranscriptionFailed) as caught:
        transcribe_chunks(audio_chunks, call, inputs=BASE_INPUTS, parallel=3, saved=saved)

    assert caught.value is error
    assert sorted(calls) == [0, 1, 2]
    assert len({id(stopped) for stopped in stopped_args}) == 1
    assert _chunk_path(folder, 1).exists()
    assert _chunk_path(folder, 2).exists()
    assert not _chunk_path(folder, 0).exists()

    retry_calls = []
    results = transcribe_chunks(
        audio_chunks,
        lambda chunk, stopped: (retry_calls.append(chunk.index) or _transcript(chunk.index)),
        inputs=BASE_INPUTS,
        saved=saved,
    )
    assert retry_calls == [0]
    assert results == [_transcript(0), _transcript(1), _transcript(2)]


def test_save_error_takes_priority_over_earlier_upstream_failure(folder, failing_storage, monkeypatch):
    entered = threading.Barrier(2)
    warnings = []
    monkeypatch.setattr(chunks_mod.logger, "warning", lambda message, *args: warnings.append(message % args))

    def call(chunk, stopped):
        entered.wait(timeout=5)
        if chunk.index == 0:
            raise TranscriptionFailed("upstream refused")
        deadline = time.monotonic() + 5
        while not stopped() and time.monotonic() < deadline:
            time.sleep(0.001)
        assert stopped()
        return _transcript(chunk.index)

    with (
        failing_storage("PutObject", _key(folder, _chunk_relative(1))),
        pytest.raises(StorageWriteError, match="chunk_00001.json"),
    ):
        transcribe_chunks(_chunks(2), call, inputs=BASE_INPUTS, parallel=2, saved=_saved(folder))

    assert len(warnings) == 1
    assert "chunk 0" in warnings[0] and "upstream refused" in warnings[0]


def test_should_stop_skips_unstarted_chunks_while_in_flight_ones_save(folder):
    audio_chunks = _chunks(5)
    saved = _saved(folder)
    stop = threading.Event()
    entered = threading.Barrier(3)
    released = threading.Barrier(3)
    calls = []

    def call(chunk, stopped):
        calls.append(chunk.index)
        if chunk.index >= 3:
            raise AssertionError("a chunk that should be skipped was called")
        entered.wait(timeout=5)
        if chunk.index == 0:
            stop.set()
        released.wait(timeout=5)
        return _transcript(chunk.index)

    with pytest.raises(asyncio.CancelledError):
        transcribe_chunks(
            audio_chunks,
            call,
            inputs=BASE_INPUTS,
            parallel=3,
            saved=saved,
            should_stop=stop.is_set,
        )

    assert sorted(calls) == [0, 1, 2]
    for index in (0, 1, 2):
        assert _chunk_path(folder, index).exists()
    assert not _chunk_path(folder, 3).exists()
    assert not _chunk_path(folder, 4).exists()

    retry_calls = []
    results = transcribe_chunks(
        audio_chunks,
        lambda chunk, stopped: (retry_calls.append(chunk.index) or _transcript(chunk.index)),
        inputs=BASE_INPUTS,
        saved=saved,
    )
    assert retry_calls == [3, 4]
    assert results == [_transcript(index) for index in range(5)]


@pytest.mark.parametrize(
    ("change", "expected_calls"),
    [
        ("audio", [0, 1]),
        ("replaces", [0, 1]),
        ("provider", [0, 1]),
        ("model", [0, 1]),
        ("language", [0, 1]),
        ("chunk_seconds", [0, 1]),
        ("index", [7]),
        ("start", [0]),
        ("end", [0]),
    ],
)
def test_changed_chunk_identity_reinvokes_and_unchanged_identity_reuses(folder, change, expected_calls):
    audio_chunks = _chunks(2)
    saved = _saved(folder)
    inputs = dict(BASE_INPUTS)
    calls = []

    def call(chunk, stopped):
        calls.append(chunk.index)
        return _transcript(chunk.index)

    first = transcribe_chunks(audio_chunks, call, inputs=inputs, saved=saved)
    assert calls == [0, 1]

    calls.clear()
    same = transcribe_chunks(audio_chunks, call, inputs=dict(inputs), saved=saved)
    assert calls == []
    assert same == first

    changed_saved = saved
    changed_inputs = dict(inputs)
    changed_chunks = list(audio_chunks)
    if change == "audio":
        changed_saved = SavedChunks(saved.task_folder, "b" * 64)
    elif change == "replaces":
        changed_saved = replace(saved, replaces="saved-transcript-1")
    elif change == "index":
        changed_chunks[0] = replace(audio_chunks[0], index=7)
    elif change == "start":
        changed_chunks[0] = replace(audio_chunks[0], start=audio_chunks[0].start + 0.1)
    elif change == "end":
        changed_chunks[0] = replace(audio_chunks[0], end=audio_chunks[0].end + 0.1)
    else:
        changed_inputs[change] = f"{BASE_INPUTS[change]}-changed" if change != "chunk_seconds" else 61

    transcribe_chunks(changed_chunks, call, inputs=changed_inputs, saved=changed_saved)
    assert calls == expected_calls


@pytest.mark.parametrize("corruption", ["truncated", "changed_text"])
def test_invalid_saved_chunk_is_recomputed(folder, corruption):
    audio_chunks = _chunks(2)
    saved = _saved(folder)
    baseline = _full_run(audio_chunks, folder)

    path = _chunk_path(folder, 1)
    raw = _stored(path)
    assert raw is not None
    if corruption == "truncated":
        corrupted = raw[: len(raw) // 3]
    else:
        payload = json.loads(raw)
        payload["result"]["text"] = "altered text"
        corrupted = json.dumps(payload)
    UniversalFileHandler.write_checkpoint(str(path), corrupted)

    calls = []

    def call(chunk, stopped):
        calls.append(chunk.index)
        return _transcript(chunk.index)

    results = transcribe_chunks(audio_chunks, call, inputs=BASE_INPUTS, saved=saved)

    assert calls == [1]
    assert results == baseline


@pytest.mark.parametrize(("start", "end"), [(-0.1, 1), (0, -0.1), (0, 360001), (1e306, 1), (0, float("nan"))])
def test_invalid_timestamps_are_rejected_before_saving(folder, start, end):
    result = ChunkTranscript(segments=(SpeechSegment(start, end, "hello"),))
    with pytest.raises(RuntimeError, match="Invalid timestamps for audio chunk 0"):
        transcribe_chunks(_chunks(1), lambda *_: result, inputs=BASE_INPUTS, saved=_saved(folder))
    assert _stored(_chunk_path(folder, 0)) is None


def test_empty_speech_and_text_only_chunks_save_and_reuse(folder):
    audio_chunks = _chunks(2)
    saved = _saved(folder)
    outputs = [ChunkTranscript(), ChunkTranscript(text="only words here")]
    calls = []

    def call(chunk, stopped):
        calls.append(chunk.index)
        return outputs[chunk.index]

    results = transcribe_chunks(audio_chunks, call, inputs=BASE_INPUTS, saved=saved)
    assert calls == [0, 1]
    assert results == outputs
    for index, expected in enumerate(outputs):
        stored = json.loads(_stored(_chunk_path(folder, index)))
        assert stored["result"] == {"text": expected.text, "segments": [], "coarse_seconds": 0.0}

    calls.clear()
    again = transcribe_chunks(audio_chunks, call, inputs=BASE_INPUTS, saved=saved)
    assert calls == []
    assert again == outputs


def test_failed_save_raises_and_previously_saved_chunks_reuse(folder, failing_storage):
    audio_chunks = _chunks(3)
    saved = _saved(folder)
    calls = []

    def call(chunk, stopped):
        calls.append(chunk.index)
        return _transcript(chunk.index)

    with (
        failing_storage("PutObject", _key(folder, _chunk_relative(1))),
        pytest.raises(StorageWriteError),
    ):
        transcribe_chunks(audio_chunks, call, inputs=BASE_INPUTS, saved=saved)

    assert calls == [0, 1]
    assert _stored(_chunk_path(folder, 0)) is not None
    assert not _chunk_path(folder, 2).exists()

    retry_calls = []
    results = transcribe_chunks(
        audio_chunks,
        lambda chunk, stopped: (retry_calls.append(chunk.index) or _transcript(chunk.index)),
        inputs=BASE_INPUTS,
        saved=saved,
    )

    assert 0 not in retry_calls
    assert results == [_transcript(index) for index in range(3)]
    for index in range(3):
        assert _stored(_chunk_path(folder, index)) is not None


def test_unreadable_saved_chunk_stops_before_any_call(folder, failing_storage):
    audio_chunks = _chunks(2)
    saved = _saved(folder)
    _full_run(audio_chunks, folder)
    calls = []

    def call(chunk, stopped):
        calls.append(chunk.index)
        raise AssertionError("paid call after a read failure")

    with (
        failing_storage("GetObject", _key(folder, _chunk_relative(1))),
        pytest.raises(StorageReadError),
    ):
        transcribe_chunks(audio_chunks, call, inputs=BASE_INPUTS, saved=saved)

    assert calls == []


def test_clear_saved_chunks_removes_files_and_directory(folder):
    audio_chunks = _chunks(2)
    _full_run(audio_chunks, folder)
    dir_path = folder / ".artifacts" / "transcript_chunks"
    assert dir_path.is_dir()

    clear_saved_chunks(str(folder))

    for index in range(2):
        assert not _chunk_path(folder, index).exists()
        assert _stored(_chunk_path(folder, index)) is None
    assert not dir_path.exists()
    assert UniversalFileHandler.list_files(str(dir_path), strict=True) == []


@pytest.mark.parametrize("failure", ["delete", "list"])
def test_clear_saved_chunks_storage_failure_only_warns(folder, failing_storage, monkeypatch, failure):
    audio_chunks = _chunks(2)
    _full_run(audio_chunks, folder)
    warnings = []
    monkeypatch.setattr(
        chunks_mod.logger, "warning", lambda message, *args, **kwargs: warnings.append(message % args)
    )
    context = (
        failing_storage("DeleteObject", _key(folder, _chunk_relative(0)))
        if failure == "delete"
        else failing_storage("ListObjectsV2", _key(folder, ".artifacts/transcript_chunks/"))
    )

    with context:
        clear_saved_chunks(str(folder))

    assert warnings


def _tone(tmp_path, seconds):
    audio = tmp_path / "tone.wav"
    subprocess.run(
        ["ffmpeg", "-v", "error", "-f", "lavfi", "-i", f"sine=frequency=440:duration={seconds}", str(audio)],
        check=True,
    )
    return str(audio)


@pytest.mark.parametrize(("bitrate", "minimum"), [("128k", 0.0), ("32k", 0.5)])
def test_short_tail_depends_on_provider_threshold(tmp_path, bitrate, minimum):
    chunks = split_audio(_tone(tmp_path, 4.3), str(tmp_path / "out"), 2, bitrate=bitrate, min_seconds=minimum)
    assert len(chunks) == (3 if minimum == 0 else 2)
    if minimum == 0:
        assert chunks[-1].end - chunks[-1].start == pytest.approx(0.360)


def test_unmeasurable_chunk_with_audio_raises(tmp_path, monkeypatch):
    duration = chunks_mod._duration
    name = "chunk_00001.mp3"
    monkeypatch.setattr(chunks_mod, "_duration", lambda path: None if path.endswith(name) else duration(path))
    with pytest.raises(RuntimeError, match=f"Could not measure audio chunk {name}"):
        split_audio(_tone(tmp_path, 5), str(tmp_path / "out"), 2, bitrate="32k")


def test_unmeasurable_tail_respects_provider_minimum(tmp_path, monkeypatch):
    duration = chunks_mod._duration
    monkeypatch.setattr(chunks_mod, "_duration", lambda path: None if path.endswith("00002.mp3") else duration(path))
    audio = _tone(tmp_path, 4.3)
    assert len(split_audio(audio, str(tmp_path / "whisper"), 2, bitrate="32k", min_seconds=0.5)) == 2
    with pytest.raises(RuntimeError, match="Could not measure audio chunk chunk_00002.mp3"):
        split_audio(audio, str(tmp_path / "mistral"), 2, bitrate="128k")


def test_split_near_multiple_of_chunk_duration(tmp_path):
    def check(centiseconds):
        seconds = centiseconds / 100
        folder = tmp_path / str(centiseconds)
        folder.mkdir()
        audio = _tone(folder, seconds)
        for bitrate, minimum, tolerance in [("32k", 0.5, 0.5), ("128k", 0.0, 0.15)]:
            chunks = split_audio(audio, str(folder / bitrate), 2, bitrate=bitrate, min_seconds=minimum)
            assert sum(c.end - c.start for c in chunks) == pytest.approx(seconds, abs=tolerance)

    with ThreadPoolExecutor(max_workers=4) as pool:
        list(pool.map(check, range(397, 402)))


def test_split_audio_reports_real_chunk_offsets(tmp_path):
    audio = _tone(tmp_path, 5)

    chunks = split_audio(audio, str(tmp_path / "out"), 2, bitrate="32k")

    assert [Path(chunk.path).name for chunk in chunks] == [
        "chunk_00000.mp3",
        "chunk_00001.mp3",
        "chunk_00002.mp3",
    ]
    assert [chunk.index for chunk in chunks] == [0, 1, 2]
    assert [round(chunk.start) for chunk in chunks] == [0, 2, 4]
    assert chunks[0].start == 0.0
    for previous, current in zip(chunks, chunks[1:], strict=False):
        assert current.start == pytest.approx(previous.end)
    for chunk in chunks:
        assert chunk.end - chunk.start >= 0.5
    assert chunks[-1].end == pytest.approx(5.0, abs=0.25)


def _keep_local_copy(folder, index):
    path = str(_chunk_path(folder, index))
    copy = UniversalFileHandler.read_local_copy(path)
    assert copy and UniversalFileHandler.remove(path, strict=True)
    UniversalFileHandler.write_local_copy(path, copy)


def test_each_local_chunk_is_restored(folder):
    chunks = _chunks(3)
    expected = _full_run(chunks, folder)
    _keep_local_copy(folder, 0)
    _keep_local_copy(folder, 2)

    results = transcribe_chunks(
        chunks,
        lambda *_: pytest.fail("Repeated paid call"),
        inputs=BASE_INPUTS,
        saved=_saved(folder),
    )
    assert results == expected
    for index in range(3):
        assert _stored(_chunk_path(folder, index))


@pytest.mark.parametrize(("count", "already_stopped"), [(3, True), (3, False), (1, False)])
def test_stop_during_lookup_skips_remaining_reads_and_paid_calls(folder, monkeypatch, count, already_stopped):
    chunks = _chunks(count)
    expected = _full_run(chunks, folder)
    reads = []
    read = UniversalFileHandler.read_stored

    def observe(path):
        reads.append(Path(path))
        return read(path)

    monkeypatch.setattr(UniversalFileHandler, "read_stored", observe)
    with pytest.raises(asyncio.CancelledError):
        transcribe_chunks(
            chunks,
            lambda *_: pytest.fail("Paid call after cancellation"),
            inputs=BASE_INPUTS,
            saved=_saved(folder),
            should_stop=lambda: already_stopped or bool(reads),
        )
    assert reads == ([] if already_stopped else [_chunk_path(folder, 0)])
    assert transcribe_chunks(
        chunks, lambda *_: pytest.fail("Repeated paid call"), inputs=BASE_INPUTS, saved=_saved(folder)
    ) == expected


def test_too_large_chunk_splits_and_saves_children(tmp_path):
    audio = _tone(tmp_path, 13)
    folder = tmp_path / "task"
    folder.mkdir()
    parent = AudioChunk(index=3, path=audio, start=0.0, end=13.0)
    calls: list[str] = []

    def call(chunk, stopped):
        calls.append(chunk.part)
        if not chunk.part:
            raise ChunkTooLargeError("too large")
        if chunk.part == "0":
            return ChunkTranscript(
                text="first",
                segments=(SpeechSegment(start=0.5, end=1.5, text="first"),),
            )
        return ChunkTranscript(text="second")

    saved = _saved(folder)
    results = transcribe_chunks([parent], call, inputs=BASE_INPUTS, saved=saved)

    assert calls == ["", "0", "1"]
    assert list(UniversalFileHandler.list_tree(str(folder / ".artifacts/transcript_chunks"))) == [
        "chunk_00003-0.json",
        "chunk_00003-1.json",
        "chunk_00003.json",
    ]
    (parent_result,) = results
    assert parent_result.text == "first second"
    assert parent_result.segments[0] == SpeechSegment(start=0.5, end=1.5, text="first")
    assert parent_result.segments[1].text == "second"
    assert parent_result.segments[1].start == pytest.approx(7.0, abs=0.3)
    assert parent_result.segments[1].end == pytest.approx(13.0, abs=0.3)

    calls.clear()
    again = transcribe_chunks([parent], call, inputs=BASE_INPUTS, saved=saved)
    assert calls == []
    assert again == results


def test_failed_second_half_reuses_first_half_on_rerun(tmp_path):
    audio = _tone(tmp_path, 13)
    folder = tmp_path / "task"
    folder.mkdir()
    parent = AudioChunk(index=4, path=audio, start=0.0, end=13.0)
    calls: list[str] = []
    state = {"fail": True}

    def call(chunk, stopped):
        calls.append(chunk.part)
        if not chunk.part:
            raise ChunkTooLargeError("too large")
        if chunk.part == "1" and state["fail"]:
            raise TranscriptionFailed("second half failed")
        return ChunkTranscript(
            text=chunk.part,
            segments=(SpeechSegment(start=0, end=1, text=chunk.part),),
        )

    saved = _saved(folder)
    with pytest.raises(TranscriptionFailed, match="second half failed"):
        transcribe_chunks([parent], call, inputs=BASE_INPUTS, saved=saved)
    assert calls == ["", "0", "1"]
    assert (folder / ".artifacts/transcript_chunks/chunk_00004-0.json").exists()
    assert not (folder / ".artifacts/transcript_chunks/chunk_00004-1.json").exists()
    assert not (folder / ".artifacts/transcript_chunks/chunk_00004.json").exists()

    calls.clear()
    state["fail"] = False
    results = transcribe_chunks([parent], call, inputs=BASE_INPUTS, saved=saved)
    assert calls == ["", "1"]
    assert [segment.text for segment in results[0].segments] == ["0", "1"]


def test_too_large_chunk_shorter_than_ten_seconds_raises_original_error(tmp_path):
    audio = _tone(tmp_path, 5)
    folder = tmp_path / "task"
    folder.mkdir()
    parent = AudioChunk(index=0, path=audio, start=0.0, end=5.0)

    def call(chunk, stopped):
        raise ChunkTooLargeError("still too big")

    with pytest.raises(ChunkTooLargeError, match="still too big"):
        transcribe_chunks([parent], call, inputs=BASE_INPUTS, saved=_saved(folder))
    assert not (folder / ".artifacts/transcript_chunks/chunk_00000.json").exists()


def test_merge_child_transcripts_keeps_the_longest_text_only_span():
    children = [
        (AudioChunk(0, "first.mp3", 0.0, 10.0), ChunkTranscript(text="short")),
        (AudioChunk(0, "second.mp3", 10.0, 30.0), ChunkTranscript(text="long")),
        (
            AudioChunk(0, "third.mp3", 30.0, 40.0),
            ChunkTranscript(text="timed", segments=(SpeechSegment(0.0, 2.0, "timed"),)),
        ),
    ]

    merged = chunks_mod._merge_child_transcripts(children)

    assert merged.coarse_seconds == 20.0
    assert [segment.text for segment in merged.segments] == ["short", "long", "timed"]


def test_saved_coarse_seconds_round_trip_and_legacy_archives_stay_readable(folder):
    audio_chunks = _chunks(1)
    saved = _saved(folder)
    outputs = [ChunkTranscript(text="only words", coarse_seconds=12.5)]
    results = transcribe_chunks(audio_chunks, lambda *_: outputs[0], inputs=BASE_INPUTS, saved=saved)
    path = _chunk_path(folder, 0)
    stored = json.loads(_stored(path))
    assert stored["result"]["coarse_seconds"] == 12.5

    call = lambda *_: pytest.fail("saved coarse transcript should be reused")  # noqa: E731
    assert transcribe_chunks(audio_chunks, call, inputs=BASE_INPUTS, saved=saved) == results

    legacy_result = {"text": stored["result"]["text"], "segments": stored["result"]["segments"]}
    legacy = {
        "input_sha256": stored["input_sha256"],
        "result": legacy_result,
        "result_sha256": input_sha256(result=legacy_result),
    }
    UniversalFileHandler.write_checkpoint(str(path), json.dumps(legacy))
    reused = transcribe_chunks(audio_chunks, call, inputs=BASE_INPUTS, saved=saved)
    assert reused == [ChunkTranscript(text="only words")]
