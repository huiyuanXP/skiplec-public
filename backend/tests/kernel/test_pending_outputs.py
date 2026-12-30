"""Durable handoff between paid outputs and the artifact index."""

import json
from dataclasses import asdict, replace
from datetime import UTC, datetime
from unittest.mock import patch

import pytest
from sqlalchemy.exc import TimeoutError as PoolTimeoutError

from app.kernel.artifacts import ArtifactStoreError, artifact_ref, get_artifact_store, workspace_for_task_folder
from app.kernel.pending_outputs import Output, discard_outputs, pending_outputs, register_outputs, settle_outputs
from app.persistence.data_api import DataApiUnavailableError
from app.persistence.outage import is_database_outage
from app.shared.path_helper import StorageReadError, StorageWriteError, UniversalFileHandler

SLIDES = Output(
    "slides.page_analysis", "all_pages", {"page_001": {"detailed_markdown": "NEW"}}, producer="recipe:slides"
)
INDEX = Output("note.source_index", "source_index", {"title": "NEW"}, producer="recipe:notegen", params_hash="digest")
OUTLINE = Output(
    "note.outline", "outline", {"title": "NEW"}, producer="recipe:notegen", inputs=((INDEX.kind, INDEX.key),)
)


def _head(folder, output):
    return get_artifact_store().head(workspace_for_task_folder(folder), output.kind, output.key)


def _leave_pending(folder, *outputs):
    with patch.object(get_artifact_store(), "put_json", side_effect=OSError("index unavailable")):
        assert register_outputs(folder, *outputs) == [None] * len(outputs)


def test_settlement_survives_repeated_failure_and_keeps_outage_cause(tmp_path):
    folder = str(tmp_path)
    _leave_pending(folder, SLIDES)
    failure = PoolTimeoutError("unavailable")
    with patch.object(get_artifact_store(), "put_json", side_effect=failure):
        with pytest.raises(StorageWriteError, match="Could not save the page results; try again later") as error:
            settle_outputs(folder)
    assert error.value.__cause__ is failure
    assert is_database_outage(error.value)
    assert pending_outputs(folder, SLIDES.kind) == {SLIDES.key: SLIDES}
    settle_outputs(folder, SLIDES.kind)
    head = _head(folder, SLIDES)
    assert get_artifact_store().read_json(head) == SLIDES.content
    assert head.schema_version == 1
    assert register_outputs(folder, SLIDES) == [head]
    assert not list(tmp_path.rglob("pending/*/*.json"))


def test_superseded_record_is_hidden_then_discarded(tmp_path):
    folder = str(tmp_path)
    _leave_pending(folder, SLIDES)
    store = get_artifact_store()
    newer = store.put_json(workspace_for_task_folder(folder), SLIDES.kind, SLIDES.key, {"page_001": "LATEST"})
    assert pending_outputs(folder, SLIDES.kind) == {}
    assert list(tmp_path.rglob("pending/*/*.json"))
    settle_outputs(folder)
    assert _head(folder, SLIDES) == newer
    assert not list(tmp_path.rglob("pending/*/*.json"))


@pytest.mark.parametrize("key", ["source_index", "*"])
def test_failed_input_delays_dependents_only_and_replays_in_order(tmp_path, key):
    folder = str(tmp_path)
    store = get_artifact_store()
    old = store.put_json(workspace_for_task_folder(folder), INDEX.kind, INDEX.key, {"title": "OLD"})
    outline = replace(OUTLINE, inputs=((INDEX.kind, key),))
    put = store.put_json

    def fail_index(workspace, kind, *args, **kwargs):
        if kind == INDEX.kind:
            assert len(list(tmp_path.rglob("pending/*/*.json"))) == 3
            raise OSError("index unavailable")
        return put(workspace, kind, *args, **kwargs)

    with patch.object(store, "put_json", side_effect=fail_index):
        index, plan, slides = register_outputs(folder, INDEX, outline, SLIDES)
    assert index is None and plan is None and slides is not None
    assert _head(folder, OUTLINE) is None
    assert pending_outputs(folder, OUTLINE.kind) == {outline.key: outline}
    settle_outputs(folder, INDEX.kind, OUTLINE.kind)
    saved = _head(folder, INDEX)
    assert saved.version == old.version + 1
    assert saved.params_hash == INDEX.params_hash
    assert _head(folder, OUTLINE).input_lineage == {"inputs": [artifact_ref(saved)]}


def test_discard_is_scoped_and_reports_storage_failure(tmp_path):
    folder = str(tmp_path)
    _leave_pending(folder, INDEX, SLIDES)
    with patch.object(UniversalFileHandler, "remove", return_value=False), pytest.raises(StorageWriteError):
        discard_outputs(folder, INDEX.kind)
    discard_outputs(folder, INDEX.kind)
    assert not pending_outputs(folder, INDEX.kind)
    assert pending_outputs(folder, SLIDES.kind) == {SLIDES.key: SLIDES}
    assert not get_artifact_store().list_heads(workspace_for_task_folder(folder))


def _fail_pending_writes(match: str = "/.artifacts/pending/"):
    real_write = UniversalFileHandler.write_file

    def write_file(path, *args, **kwargs):
        if match in path.replace("\\", "/"):
            return False
        return real_write(path, *args, **kwargs)

    return patch.object(UniversalFileHandler, "write_file", side_effect=write_file)


def test_pending_write_failure_still_registers_and_completes(tmp_path):
    folder = str(tmp_path)
    with _fail_pending_writes():
        (saved,) = register_outputs(folder, INDEX)
    assert saved is not None and _head(folder, INDEX) == saved
    assert not list(tmp_path.rglob("pending/*/*.json"))


def test_pending_and_registration_failures_raise_after_processing_the_batch(tmp_path):
    folder = str(tmp_path)
    store = get_artifact_store()
    put_json = store.put_json
    failure = OSError("index unavailable")

    def fail_index(workspace, kind, *args, **kwargs):
        if kind == INDEX.kind:
            raise failure
        return put_json(workspace, kind, *args, **kwargs)

    with (
        _fail_pending_writes(),
        patch.object(store, "put_json", side_effect=fail_index),
        pytest.raises(StorageWriteError, match="Could not save the source index; try again later") as caught,
    ):
        register_outputs(folder, INDEX, OUTLINE, SLIDES)
    assert caught.value.__cause__ is failure
    assert _head(folder, INDEX) is None and _head(folder, OUTLINE) is None
    assert _head(folder, SLIDES) is not None


def test_dependent_without_a_record_raises_with_the_input_failure_as_cause(tmp_path):
    folder = str(tmp_path)
    store = get_artifact_store()
    put_json = store.put_json
    failure = OSError("index unavailable")

    def fail_index(workspace, kind, *args, **kwargs):
        if kind == INDEX.kind:
            raise failure
        return put_json(workspace, kind, *args, **kwargs)

    outline_pending = "/pending/note.outline/outline.json"
    with (
        _fail_pending_writes(outline_pending),
        patch.object(store, "put_json", side_effect=fail_index),
        pytest.raises(StorageWriteError, match="Could not save the outline; try again later") as caught,
    ):
        register_outputs(folder, INDEX, OUTLINE)
    assert caught.value.__cause__ is failure
    assert pending_outputs(folder, INDEX.kind) == {INDEX.key: INDEX}
    assert pending_outputs(folder, OUTLINE.kind) == {}


@pytest.mark.parametrize(
    ("output", "result"),
    [
        (SLIDES, "the page results"),
        (
            Output(
                "recording.page_analysis",
                "all_pages",
                {"frame_00_00": {"detailed_markdown": "NEW"}},
                producer="recipe:recording",
            ),
            "the page results",
        ),
        (
            Output(
                "recording.transcript",
                "transcript",
                {"format": "vtt", "content": "hello"},
                producer="recipe:transcription",
            ),
            "the transcript",
        ),
    ],
)
@pytest.mark.parametrize("outage", [False, True])
def test_settlement_keeps_source_names_and_database_outage_causes(tmp_path, output, result, outage):
    folder = tmp_path / "users" / "alice" / "tasks" / "task-1"
    folder.mkdir(parents=True)
    folder_str = str(folder)
    _leave_pending(folder_str, output)
    failure = ArtifactStoreError(f"Could not write artifacts for {workspace_for_task_folder(folder_str)}")

    def fail_write(*args, **kwargs):
        if outage:
            raise failure from DataApiUnavailableError("database unavailable")
        raise failure

    with (
        patch.object(get_artifact_store(), "put_json", side_effect=fail_write),
        pytest.raises(StorageWriteError) as caught,
    ):
        settle_outputs(folder_str, output.kind)

    assert str(caught.value) == f"Could not save {result}; try again later"
    assert "users/" not in str(caught.value)
    assert caught.value.__cause__ is failure
    assert is_database_outage(caught.value) is outage


def test_cleanup_failure_keeps_success_and_does_not_replay_it(tmp_path):
    folder = str(tmp_path)
    with patch.object(UniversalFileHandler, "remove", side_effect=OSError("busy")):
        (saved,) = register_outputs(folder, INDEX)
    assert saved is not None
    assert list(tmp_path.rglob("pending/*/*.json"))
    settle_outputs(folder)
    assert _head(folder, INDEX) == saved
    assert not list(tmp_path.rglob("pending/*/*.json"))


def test_remote_record_alone_restores_stepwise_version_and_group(data_tmp_path):
    path = data_tmp_path / "note"
    folder = str(path)
    (old,) = register_outputs(folder, SLIDES)
    ref = {"kind": "slides.pages", "key": "page_001", "sha256": "digest"}
    output = replace(SLIDES, stepwise_regeneration=True, group_id="job-1", extra_inputs=(ref,))
    _leave_pending(folder, output)
    local = path / ".artifacts" / "pending" / output.kind / "all_pages.json"
    local.unlink()
    assert pending_outputs(folder, output.kind) == {output.key: output}
    assert not local.exists()
    settle_outputs(folder)
    head = _head(folder, output)
    assert head.input_lineage == {"inputs": [ref], "stepwise_regeneration": True}
    assert head.version == old.version + 1
    assert head.producer == output.producer
    assert get_artifact_store().list_group_checkpoints(head.workspace, "job-1")[0].artifact_id == head.id
    assert UniversalFileHandler.read_stored(str(local)) is None


def test_recovers_text_after_interruption_before_registration(tmp_path):
    folder = str(tmp_path)
    output = Output(
        "note.repair",
        "final",
        "# Repaired",
        media_type="text/markdown",
        producer="recipe:notegen",
        validation_report={"ok": True},
        group_id="run-1",
    )
    path = tmp_path / ".artifacts" / "pending" / output.kind / "final.json"
    path.parent.mkdir(parents=True)
    path.write_text(json.dumps({**asdict(output), "written_at": datetime.now(UTC).isoformat()}))
    settle_outputs(folder)
    head = _head(folder, output)
    store = get_artifact_store()
    assert store.read_text(head) == output.content
    assert head.validation_report == output.validation_report
    assert store.list_group_checkpoints(head.workspace, "run-1")[0].artifact_id == head.id
    assert register_outputs(folder, output) == [head]
    assert not path.exists()


def test_damaged_record_blocks_reads_until_discarded(tmp_path):
    folder = str(tmp_path)
    _leave_pending(folder, SLIDES)
    path = next(tmp_path.rglob("pending/*/*.json"))
    path.write_text("{")
    with pytest.raises(StorageReadError):
        pending_outputs(folder, SLIDES.kind)
    with pytest.raises(StorageReadError):
        settle_outputs(folder)
    discard_outputs(folder, SLIDES.kind)
    assert not path.exists()


def test_single_kind_replays_pending_dependencies_and_leaves_unrelated_records(tmp_path):
    folder = str(tmp_path)
    (old,) = register_outputs(folder, replace(INDEX, content={"title": "OLD"}))
    _leave_pending(folder, INDEX, OUTLINE, SLIDES)
    settle_outputs(folder, OUTLINE.kind)
    saved = _head(folder, INDEX)
    assert saved.version == old.version + 1
    assert _head(folder, OUTLINE).input_lineage == {"inputs": [artifact_ref(saved)]}
    assert pending_outputs(folder, SLIDES.kind) == {SLIDES.key: SLIDES}
