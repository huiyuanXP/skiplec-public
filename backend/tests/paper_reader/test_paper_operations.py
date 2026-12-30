"""Paper Operations share upload ownership, job dispatch and translation checkpoints."""

from __future__ import annotations

import json
from io import BytesIO
from unittest.mock import patch

import pytest

from app.document_parsing import execution
from app.document_parsing.task_service import TaskStatus, TaskType, task_manager
from app.kernel.artifacts import current_write_context, get_artifact_store, workspace_for_task_folder
from app.kernel.operations import OperationCaller, OperationError, execute_operation
from app.paper_reader import parse_job, parse_tasks, translation_service
from app.paper_reader.mineru_client import MinerUParseResult
from app.paper_reader.storage_service import get_document_metadata, resolve_document_dir
from app.paper_reader.translation_service import read_translation_store
from app.shared.user_paths import resolve_user_task_folder
from tests.paper_reader.conftest import translation_payload, upload_paper

GENERATE = "app.llm.gpt_handler.gpt_handler.generate_response"
PARSE_LAYOUT = "paper.parse_layout"
TRANSLATE = "paper.translate_blocks"


def _reply(text: str) -> dict:
    return {"choices": [{"message": {"content": text}}]}


@pytest.fixture
def parse_dispatch(monkeypatch):
    calls: list[str] = []

    def launch(*, task_id: str) -> None:
        calls.append(task_id)
        execution.start_run("lambda", task_id)

    monkeypatch.setattr(parse_tasks, "dispatch_paper_parse_task", launch)
    return calls


@pytest.fixture
def parse_paper(learner, parse_dispatch):
    response = learner.client().post(
        "/api/paper_reader/upload",
        data={"display_name": "Operation Parse Paper"},
        files={
            "pdf_file": ("operation-parse-paper.pdf", BytesIO(b"%PDF-1.4 fake"), "application/pdf"),
        },
    )
    assert response.status_code == 200, response.text
    upload = response.json()
    assert task_manager.update_task_status(
        upload["task_id"], TaskStatus.FAILED, error_message="initial parse failed"
    )
    return upload


@pytest.fixture
def translation_paper(learner):
    return upload_paper(learner.client(), "Operation Translation Paper", payload=translation_payload())


def _start_parse(caller: OperationCaller, task_id: str):
    return execute_operation(
        "job.start",
        {"operation": PARSE_LAYOUT, "input": {"task_id": task_id}},
        caller,
    )


def _translate(learner, task_id: str, *, caller: OperationCaller | None = None, **overrides):
    payload = {
        "task_id": task_id,
        "file_name": "paper.md",
        "model": "gpt-4o-mini",
        "provider": "",
        "target_language": "zh-CN",
        "block_ids": ["p0-b1"],
        "retranslate": False,
        **overrides,
    }
    return execute_operation(TRANSLATE, payload, caller or OperationCaller.session(learner.current_user))


class _FakeMinerU:
    def __init__(self, clerk_user_id: str, *, username: str | None = None) -> None:
        self.clerk_user_id = clerk_user_id
        self.username = username

    def parse_pdf(self, pdf_data: bytes, pdf_file_name: str, *, on_uploaded=None, **kwargs):
        if on_uploaded is not None:
            on_uploaded()
        layout = {
            "pdf_info": [
                {
                    "page_idx": 0,
                    "page_size": [612, 792],
                    "para_blocks": [
                        {
                            "index": 1,
                            "type": "text",
                            "bbox": [72, 96, 320, 128],
                            "content": "Worker payload.",
                        }
                    ],
                }
            ]
        }
        return MinerUParseResult(
            layout_json=json.dumps(layout).encode("utf-8"),
            markdown="# Parsed\n\nBody",
            layout_file_name="layout.json",
            markdown_file_name="full.md",
            pages=1,
        )


def test_parse_layout_hides_foreign_papers_notes_and_bad_ids(learner, other_learner, parse_paper):
    document_id = parse_paper["document_id"]

    with pytest.raises(OperationError) as foreign:
        _start_parse(OperationCaller.session(other_learner.current_user), document_id)
    assert foreign.value.status_code == 404

    learner.put_note("operation-note", "# Note\n\nBody.")
    with pytest.raises(OperationError) as note:
        _start_parse(OperationCaller.session(learner.current_user), "operation-note")
    assert note.value.status_code == 404

    with pytest.raises(OperationError) as invalid:
        _start_parse(OperationCaller.session(learner.current_user), ".")
    assert invalid.value.status_code == 400

    with pytest.raises(OperationError) as forbidden:
        _start_parse(
            OperationCaller(learner.current_user, frozenset({"jobs:run"})),
            document_id,
        )
    assert forbidden.value.status_code == 403

    with pytest.raises(OperationError) as invalid_input:
        execute_operation(
            "job.start",
            {"operation": PARSE_LAYOUT, "input": {}},
            OperationCaller.session(learner.current_user),
        )
    assert invalid_input.value.status_code == 422


def test_parse_layout_starts_once_and_worker_writes_carry_the_caller(learner, parse_paper, monkeypatch):
    document_id = parse_paper["document_id"]
    caller = OperationCaller(
        learner.current_user,
        frozenset({"jobs:run", "papers:write"}),
        writer_type="run",
        writer_id="agent",
        run_id="run-1",
    )

    handle = _start_parse(caller, document_id)
    assert handle.status == "pending"
    task = task_manager.get_task(handle.job_id)
    operation = task.result["operation"]
    assert operation["writer_type"] == "run"
    assert operation["writer_id"] == "agent"
    assert operation["run_id"] == "run-1"
    assert operation["group_id"]

    with pytest.raises(OperationError) as duplicate:
        _start_parse(caller, document_id)
    assert duplicate.value.status_code == 409
    active = task_manager.get_incomplete_tasks_by_folder(
        document_id, learner.clerk_user_id, task_types=[TaskType.PAPER_PARSE]
    )
    assert [item.id for item in active if (item.result or {}).get("workflow", {}).get("document_id") == document_id] == [
        handle.job_id
    ]

    monkeypatch.setattr(parse_job, "MinerUClient", _FakeMinerU)
    parse_job.run_paper_parse(handle.job_id)
    completed = task_manager.get_task(handle.job_id)
    assert completed.status is TaskStatus.COMPLETED
    assert completed.result["workflow"]["document_id"] == document_id
    assert completed.result["operation"] == operation
    assert get_document_metadata(learner.username, document_id)["parse_status"] == "completed"

    workspace = workspace_for_task_folder(str(resolve_document_dir(learner.username, document_id)))
    records = get_artifact_store().list_workspace_checkpoints(workspace)
    layout_records = [record for record in records if record.artifact_kind == "paper.layout"]
    assert layout_records
    assert {record.artifact_kind for record in records} >= {
        "source.paper",
        "source.paper_json",
        "paper.layout",
    }
    for record in records:
        assert record.group_id == operation["group_id"]
        assert (record.writer_type, record.writer_id, record.run_id) == ("run", "agent", "run-1")


def test_translate_blocks_hides_foreign_papers_notes_and_bad_input(learner, other_learner, translation_paper):
    paper_id = translation_paper
    with patch(GENERATE, side_effect=AssertionError("the model must not be called")):
        with pytest.raises(OperationError) as foreign:
            _translate(other_learner, paper_id)
        assert foreign.value.status_code == 404

        learner.put_note("translation-operation-note", "# Note\n\nBody.")
        with pytest.raises(OperationError) as note:
            _translate(learner, "translation-operation-note")
        assert note.value.status_code == 404

        with pytest.raises(OperationError) as invalid:
            _translate(learner, ".")
        assert invalid.value.status_code == 400

        with pytest.raises(OperationError) as forbidden:
            _translate(
                learner,
                paper_id,
                caller=OperationCaller(learner.current_user, frozenset({"notes:read"})),
            )
        assert forbidden.value.status_code == 403

        with pytest.raises(OperationError) as invalid_file_name:
            _translate(learner, paper_id, file_name="../escape.md")
        assert invalid_file_name.value.status_code == 400

        with pytest.raises(OperationError) as no_model:
            _translate(learner, paper_id, model="")
        assert no_model.value.status_code == 422

        with pytest.raises(OperationError) as two_blocks_retranslate:
            _translate(
                learner,
                paper_id,
                retranslate=True,
                block_ids=["p0-b1", "p0-b2"],
            )
        assert two_blocks_retranslate.value.code == "invalid_input"
        assert two_blocks_retranslate.value.status_code == 422


def test_translate_blocks_records_the_caller_and_rewinds_through_checkpoints(learner, translation_paper):
    paper_id = translation_paper
    caller = OperationCaller(
        learner.current_user,
        frozenset({"papers:write", "checkpoints:write"}),
        writer_type="run",
        writer_id="agent",
        run_id="run-1",
    )
    contexts = []
    original_record = translation_service.record_paper_translation

    def record(*args, **kwargs):
        contexts.append(current_write_context())
        return original_record(*args, **kwargs)

    with (
        patch.object(translation_service, "record_paper_translation", record),
        patch(GENERATE, return_value=_reply("第一段译文")),
    ):
        first = _translate(learner, paper_id, caller=caller)
    assert first.translations == {"p0-b1": "第一段译文"}

    workspace = workspace_for_task_folder(resolve_user_task_folder(learner.username, paper_id))
    store = get_artifact_store()
    records = [
        record for record in store.list_workspace_checkpoints(workspace) if record.artifact_kind == "paper.translation"
    ]
    assert len(records) == 1
    first_record = records[0]
    assert contexts[-1] is not None
    assert first_record.group_id == contexts[-1].group_id
    assert (first_record.writer_type, first_record.writer_id, first_record.run_id) == ("run", "agent", "run-1")

    with patch(GENERATE, return_value=_reply("第一段新译文")):
        second = _translate(learner, paper_id, caller=caller, retranslate=True)
    assert second.translations == {"p0-b1": "第一段新译文"}
    records = [
        record for record in store.list_workspace_checkpoints(workspace) if record.artifact_kind == "paper.translation"
    ]
    assert len(records) == 2
    assert records[1].group_id != first_record.group_id
    assert (records[1].writer_type, records[1].writer_id, records[1].run_id) == ("run", "agent", "run-1")

    execute_operation("checkpoint.rewind", {"checkpoint_id": first_record.id}, caller)
    assert read_translation_store(learner.username, paper_id, "paper.md")["blocks"]["p0-b1"][
        "translated_text"
    ] == "第一段译文"
    head = store.head(workspace, "paper.translation", "translations")
    assert store.read_json(head)["blocks"]["p0-b1"]["translated_text"] == "第一段译文"


def test_failed_batch_retry_pays_a_successful_block_once(learner, translation_paper):
    paper_id = translation_paper
    block_ids = ["p0-b1", "p0-b2"]
    with patch(
        GENERATE,
        side_effect=[_reply("第一段译文"), RuntimeError("provider down"), _reply("第二段译文")],
    ) as generate:
        with pytest.raises(OperationError) as failed:
            _translate(learner, paper_id, block_ids=block_ids)
        assert failed.value.status_code == 502
        assert generate.call_count == 2
        stored = read_translation_store(learner.username, paper_id, "paper.md")
        assert stored["blocks"]["p0-b1"]["translated_text"] == "第一段译文"

        retried = _translate(learner, paper_id, block_ids=block_ids)

    assert generate.call_count == 3
    assert retried.translations == {"p0-b1": "第一段译文", "p0-b2": "第二段译文"}
    assert retried.failures == {}


def test_translation_sources_agree_with_paper_reader():
    from pathlib import Path

    from app.paper_reader.translation_inputs import translation_sources

    fixture = json.loads((Path(__file__).parent / "fixtures/translation_source_text.json").read_text())
    layout = {"pages": [{"blocks": fixture["blocks"]}]}
    ids = [*fixture["expected"], "p0-b3", "p0-b3:cell:1:0", "p0-b3:cell:0:2"]
    assert translation_sources(layout, ids) == fixture["expected"]


def test_translate_blocks_validates_ids(learner, translation_paper):
    with pytest.raises(OperationError) as exc:
        _translate(learner, translation_paper, block_ids=[])
    assert exc.value.status_code == 422


def _generate(client, paper_id, *ids):
    return client.post(
        f"/api/paper_reader/task/{paper_id}/translations/generate",
        json={
            "file_name": "paper.md", "model": "gpt-4o-mini",
            "blocks": [{"id": key, "text": "Untrusted text."} for key in ids],
        },
    )


def _retranslate(client, paper_id, block_id):
    return client.post(
        f"/api/paper_reader/task/{paper_id}/translations/retranslate",
        json={
            "file_name": "paper.md", "model": "gpt-4o-mini",
            "block": {"id": block_id, "text": "Untrusted text."},
        },
    )


def test_translate_from_pinned_layout_with_cross_workspace_lineage(learner, translation_paper):
    from app.kernel.artifact_legacy import record_paper_layout
    from app.kernel.artifacts import artifact_ref, stale_artifacts

    paper_id = translation_paper
    folder = str(resolve_document_dir(learner.username, paper_id))
    paper_workspace = workspace_for_task_folder(folder)
    task_folder = resolve_user_task_folder(learner.username, paper_id)
    store = get_artifact_store()
    name = "operation-translation-paper.json"
    with patch(GENERATE, return_value=_reply("第一段")) as generate:
        response = _generate(learner.client(), paper_id, "p0-b1")
    assert response.status_code == 200, response.text
    content = generate.call_args.kwargs["messages"][1]["content"]
    assert "First paragraph." in content and "Untrusted text." not in content
    layout = store.head(paper_workspace, "paper.layout", name)
    pdf = store.head(paper_workspace, "source.paper", "operation-translation-paper.pdf")
    translation = store.head(workspace_for_task_folder(task_folder), "paper.translation", "translations")
    assert translation.input_lineage["inputs"] == [
        {**artifact_ref(head), "workspace": paper_workspace} for head in (layout, pdf)
    ]
    assert not stale_artifacts(task_folder, "paper.translation")

    def replace_layout(**kwargs):
        record_paper_layout(folder, name, translation_payload("Different paragraph."))
        return _reply("第一段重译")

    with patch(GENERATE, side_effect=replace_layout):
        response = _retranslate(learner.client(), paper_id, "p0-b1")
    assert response.status_code == 200, response.text
    updated = store.head(workspace_for_task_folder(task_folder), "paper.translation", "translations")
    assert updated.input_lineage == translation.input_lineage
    assert stale_artifacts(task_folder, "paper.translation") == {("paper.translation", "translations")}


def test_translation_write_and_version_validation_share_library_layout(learner, translation_paper):
    task = resolve_user_task_folder(learner.username, translation_paper)
    target = {"workspace": workspace_for_task_folder(task), "kind": "paper.translation", "key": "translations"}
    caller = OperationCaller.session(learner.current_user)

    def check_report(expected):
        head = get_artifact_store().head(**target)
        result = execute_operation("artifact.validate", {**target, "version": head.version}, caller)
        assert head.validation_report["acceptance"] == result.report.model_dump(mode="json")
        assert [(issue.code, issue.severity, issue.location) for issue in result.report.issues] == expected

    with patch(GENERATE, return_value=_reply("第一段")):
        _translate(learner, translation_paper)
    check_report([])
    store = read_translation_store(learner.username, translation_paper, "paper.md")
    store["blocks"]["p0-b999"] = {"translated_text": "保留的旧段落"}
    translation_service.write_translation_store(learner.username, translation_paper, store)
    check_report([("unknown_block", "warning", "blocks/p0-b999")])


@pytest.mark.parametrize("legacy", [False, True])
@pytest.mark.parametrize("change_layout", [False, True])
def test_restored_translation_lineage_tracks_both_layouts(learner, translation_paper, legacy, change_layout):
    from app.kernel.artifact_legacy import record_paper_layout
    from app.kernel.artifacts import artifact_ref, stale_artifacts
    from app.notes.note_rewind import apply_paper_layout_rewind
    from app.shared.path_helper import UniversalFileHandler

    client = learner.client()
    paper_id = translation_paper
    folder = str(resolve_document_dir(learner.username, paper_id))
    paper_workspace = workspace_for_task_folder(folder)
    task_folder = resolve_user_task_folder(learner.username, paper_id)
    workspace = workspace_for_task_folder(task_folder)
    store = get_artifact_store()
    name = "operation-translation-paper.json"
    layout = store.head(paper_workspace, "paper.layout", name)
    pdf = store.head(paper_workspace, "source.paper", "operation-translation-paper.pdf")
    path = translation_service.get_translation_store_path(learner.username, paper_id)
    with patch(GENERATE, side_effect=[_reply(text) for text in ("第一段", "第二段", "第三段", "新译文")]):
        initial = _generate(client, paper_id, "p0-b1", "p0-b2", "p0-b3")
        assert initial.status_code == 200, initial.text
        if legacy:
            document = read_translation_store(learner.username, paper_id, "paper.md")
            document.pop("input_lineage", None)
            UniversalFileHandler.write_checkpoint(path, json.dumps(document))
        deleted = client.delete(f"/api/paper_reader/task/{paper_id}/translations", params={"file_name": "paper.md"})
        assert deleted.status_code == 200, deleted.text
        if change_layout:
            changed = record_paper_layout(folder, name, translation_payload("New paragraph."))
            apply_paper_layout_rewind(paper_workspace, changed)
        current = _generate(client, paper_id, "p0-b1")
        assert current.status_code == 200, current.text
        assert "input_lineage" not in current.json()
    newer = store.head(workspace, "paper.translation", "translations")
    assert not stale_artifacts(task_folder, "paper.translation")
    restored = client.post(f"/api/html_notes/trash/translation/{deleted.json()['trash_id']}/restore")
    assert restored.status_code == 200, restored.text
    head = store.head(workspace, "paper.translation", "translations")
    assert head.version > newer.version
    expected = [layout, pdf]
    if change_layout:
        expected.append(store.head(paper_workspace, "paper.layout", name))
    refs = [{**artifact_ref(item), "workspace": paper_workspace} for item in expected]
    assert len(head.input_lineage["inputs"]) == len(refs)
    assert all(ref in head.input_lineage["inputs"] for ref in refs)
    assert "input_lineage" not in json.loads(store.read_text(head))
    saved = read_translation_store(learner.username, paper_id, "paper.md")
    assert saved["input_lineage"] == head.input_lineage
    assert saved["trashed_layers"]["1"]["input_lineage"] == newer.input_lineage
    if not change_layout:
        assert not stale_artifacts(task_folder, "paper.translation")
        record_paper_layout(folder, name, translation_payload("Different paragraph."))
    assert stale_artifacts(task_folder, "paper.translation") == {("paper.translation", "translations")}


def test_missing_layout_block_rejects_whole_batch_and_preserves_retranslation_404(learner, translation_paper):
    client = learner.client()
    with patch(GENERATE) as generate:
        response = _generate(client, translation_paper, "p0-b1", "p0-b999")
        assert response.status_code == 409
        assert "Refresh" in response.json()["detail"]
        assert _retranslate(client, translation_paper, "p0-b999").status_code == 404
    generate.assert_not_called()


def test_retranslation_of_stored_block_missing_from_current_layout_returns_conflict(learner, translation_paper):
    from app.kernel.artifact_legacy import record_paper_layout
    from app.notes.note_rewind import apply_paper_layout_rewind

    client = learner.client()
    with patch(GENERATE, return_value=_reply("第二段")) as generate:
        assert _generate(client, translation_paper, "p0-b2").status_code == 200
        folder = str(resolve_document_dir(learner.username, translation_paper))
        layout = record_paper_layout(folder, "operation-translation-paper.json", translation_payload("Only paragraph."))
        apply_paper_layout_rewind(workspace_for_task_folder(folder), layout)
        assert _retranslate(client, translation_paper, "p0-b2").status_code == 409
    assert generate.call_count == 1


def test_unavailable_layout_never_reaches_model(learner, translation_paper):
    store = get_artifact_store()
    unavailable = patch.object(type(store), "read_text", return_value=None)
    with unavailable, patch(GENERATE) as generate:
        response = _generate(learner.client(), translation_paper, "p0-b1")
        assert response.status_code == 503, response.text
        assert _retranslate(learner.client(), translation_paper, "p0-b1").status_code == 404
    generate.assert_not_called()


def test_translation_refreshes_layout_missing_formula_markdown(learner):
    from app.kernel.artifact_legacy import record_paper_layout
    from app.kernel.artifacts import artifact_ref

    client = learner.client()
    source = "Compute $x+y$ now."
    paper_id = upload_paper(client, payload=translation_payload(source))
    folder = str(resolve_document_dir(learner.username, paper_id))
    workspace = workspace_for_task_folder(folder)
    store = get_artifact_store()
    key = "p0-b1"
    current = store.head(workspace, "paper.layout", "library-paper.json")
    payload = json.loads(store.read_text(current, strict=True))
    assert payload["pages"][0]["blocks"][0].pop("markdown") == source
    legacy = record_paper_layout(folder, current.key, payload)
    with patch(GENERATE, return_value=_reply("现在计算 ⟦F1⟧")) as generate:
        response = _generate(client, paper_id, key)
    assert response.status_code == 200, response.text
    generate.assert_called_once()
    assert "Compute ⟦F1⟧ now." in generate.call_args.kwargs["messages"][1]["content"]
    assert response.json()["translations"] == {key: "现在计算 $x+y$"}
    refreshed = store.head(workspace, legacy.kind, legacy.key)
    assert refreshed.version > legacy.version
    assert json.loads(store.read_text(refreshed, strict=True)) == json.loads(store.read_text(current, strict=True))
    task_folder = resolve_user_task_folder(learner.username, paper_id)
    translation = store.head(workspace_for_task_folder(task_folder), "paper.translation", "translations")
    assert {**artifact_ref(refreshed), "workspace": workspace} in translation.input_lineage["inputs"]


def test_table_translation_and_retranslation_reuse_browser_source_hash(learner):
    client = learner.client()
    payload = translation_payload("Caption")
    payload["pdf_info"][0]["para_blocks"][0].update(
        type="table", html="<table><tr><td>Cost &amp; loss 2<eq>x</eq>3</td></tr></table>"
    )
    paper_id = upload_paper(client, payload=payload)
    key = "p0-b1:cell:0:0"
    source = "Cost & loss 2 $x$ 3"
    with patch(GENERATE, return_value=_reply("代价与损失 2 ⟦F1⟧ 3")) as generate:
        cached = _generate(client, paper_id, key)
        assert cached.status_code == 200, cached.text
        assert cached.json()["translations"] == {key: "代价与损失 2 $x$ 3"}
        assert "Cost & loss 2 ⟦F1⟧ 3" in generate.call_args.kwargs["messages"][1]["content"]
        replaced = _retranslate(client, paper_id, key)
        assert replaced.status_code == 200, replaced.text
        assert replaced.json()["translations"] == {key: "代价与损失 2 $x$ 3"}
        assert "Cost & loss 2 ⟦F1⟧ 3" in generate.call_args.kwargs["messages"][1]["content"]
        assert _generate(client, paper_id, key).json()["translations"] == replaced.json()["translations"]
    assert generate.call_count == 2
    assert read_translation_store(learner.username, paper_id, "paper.md")["blocks"][key]["source_text"] == source
