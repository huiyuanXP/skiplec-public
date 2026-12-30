"""Cancel then retry a PDF-only parse without paying for the same PDF twice."""

from __future__ import annotations

import json
import threading
import time
from io import BytesIO
from pathlib import Path

import pytest

from app.document_parsing.task_service import TaskStatus, task_manager
from app.paper_reader import parse_job, parse_tasks
from app.paper_reader.mineru_client import (
    MinerUParseResult,
    MinerURequestError,
)
from app.paper_reader.storage_service import (
    get_document_metadata,
    get_paper_reader_root_dir,
)

_RESULT_FILE = "paper_parse_result.json"
_META_FILE = "paper_parse_result.meta.json"


def _payload(pages: int = 3, text: str = "Parsed paragraph.") -> dict:
    return {
        "pdf_info": [
            {
                "page_idx": index,
                "page_size": [612, 792],
                "para_blocks": [
                    {
                        "index": 1,
                        "type": "text",
                        "bbox": [72, 96, 320, 128],
                        "content": f"{text} page {index + 1}",
                    }
                ],
            }
            for index in range(pages)
        ]
    }


def _result(text: str = "Parsed paragraph.", pages: int = 3) -> MinerUParseResult:
    layout = _payload(pages=pages, text=text)
    return MinerUParseResult(
        layout_json=json.dumps(layout).encode("utf-8"),
        markdown="# Parsed\n\nBody",
        layout_file_name="layout.json",
        markdown_file_name="full.md",
        pages=pages,
    )


def _upload_pdf(client, name: str, pdf_data: bytes = b"%PDF-1.4 fake"):
    response = client.post(
        "/api/paper_reader/upload",
        data={"display_name": name},
        files={
            "pdf_file": (
                f"{name.lower().replace(' ', '-')}.pdf",
                BytesIO(pdf_data),
                "application/pdf",
            )
        },
    )
    assert response.status_code == 200, response.text
    return response.json()


def _task(task_id: str):
    task = task_manager.get_task(task_id)
    assert task is not None
    return task


def _cancel(client, task_id: str) -> None:
    response = client.post(f"/api/file_parser/task/{task_id}/cancel")
    assert response.status_code == 200, response.text
    assert _task(task_id).status is TaskStatus.CANCELLED


def _retry(client, document_id: str) -> str:
    response = client.post(f"/api/paper_reader/task/{document_id}/parse/retry")
    assert response.status_code == 200, response.text
    new_task_id = response.json()["task_id"]
    assert new_task_id != ""
    return new_task_id


def _install_mineru(monkeypatch, behaviour):
    calls: list[dict] = []

    class Client:
        def __init__(self, clerk_user_id: str, *, username: str | None = None) -> None:
            self.clerk_user_id = clerk_user_id
            self.username = username

        def parse_pdf(
            self,
            pdf_data: bytes,
            pdf_file_name: str,
            *,
            attribution,
            data_id: str | None = None,
            on_uploaded=None,
        ):
            index = len(calls)
            call = {
                "clerk_user_id": self.clerk_user_id,
                "username": self.username,
                "pdf_data": pdf_data,
                "pdf_file_name": pdf_file_name,
                "attribution": attribution,
                "data_id": data_id,
            }
            calls.append(call)
            return behaviour(index, on_uploaded, call)

    monkeypatch.setattr(parse_job, "MinerUClient", Client)
    return calls


def _checkpoint_files_exist(root: Path) -> bool:
    return (root / _RESULT_FILE).exists() or (root / _META_FILE).exists()


@pytest.fixture(autouse=True)
def dispatched(monkeypatch) -> list[str]:
    sent: list[str] = []
    monkeypatch.setattr(parse_tasks, "dispatch_paper_parse_task", lambda *, task_id: sent.append(task_id))
    return sent


def test_cancelled_parse_retry_reuses_result_after_call(learner, dispatched, monkeypatch):
    client = learner.client()
    upload = _upload_pdf(client, "Cancel Retry Paper")
    document_id = upload["document_id"]
    old_task_id = upload["task_id"]
    started = threading.Event()
    release = threading.Event()
    completed_calls: list[int] = []

    def behaviour(index: int, on_uploaded, call):
        if on_uploaded is not None:
            on_uploaded()
        if index == 0:
            started.set()
            assert release.wait(timeout=10)
        completed_calls.append(index)
        return _result(text="Paid once")

    calls = _install_mineru(monkeypatch, behaviour)
    old_worker = threading.Thread(target=parse_job.run_paper_parse, args=(old_task_id,), daemon=True)
    old_worker.start()
    assert started.wait(timeout=10)
    assert len(calls) == 1

    _cancel(client, old_task_id)
    new_task_id = _retry(client, document_id)
    new_worker = threading.Thread(target=parse_job.run_paper_parse, args=(new_task_id,), daemon=True)
    new_worker.start()
    time.sleep(0.2)
    called_during_old_call = len(calls)
    release.set()
    old_worker.join(timeout=20)
    new_worker.join(timeout=20)
    assert not old_worker.is_alive()
    assert not new_worker.is_alive()

    assert called_during_old_call == 1
    assert len(calls) == 1, f"MinerU called {len(calls)} times (during old call: {called_during_old_call})"
    assert completed_calls == [0]
    assert _task(old_task_id).status is TaskStatus.CANCELLED
    assert _task(new_task_id).status is TaskStatus.COMPLETED
    metadata = get_document_metadata(learner.username, document_id)
    assert metadata["parse_status"] == "completed"
    assert metadata["parse_task_id"] == new_task_id
    root = Path(get_paper_reader_root_dir(learner.username), document_id)
    assert "Paid once page 1" in (root / "note.md").read_text(encoding="utf-8")
    assert "Paid once page 1" in json.loads(
        (root / "cancel-retry-paper.json").read_text(encoding="utf-8")
    )["pdf_info"][0]["para_blocks"][0]["content"]
    assert not _checkpoint_files_exist(root)


def test_cancelled_failed_call_lets_retry_call_again(learner, dispatched, monkeypatch):
    client = learner.client()
    upload = _upload_pdf(client, "Cancel Failed Paper")
    document_id = upload["document_id"]
    old_task_id = upload["task_id"]
    started = threading.Event()
    release = threading.Event()

    def behaviour(index: int, on_uploaded, call):
        if on_uploaded is not None:
            on_uploaded()
        if index == 0:
            started.set()
            assert release.wait(timeout=10)
            raise MinerURequestError("MinerU request failed")
        return _result(text="Retry after failure")

    calls = _install_mineru(monkeypatch, behaviour)
    old_worker = threading.Thread(target=parse_job.run_paper_parse, args=(old_task_id,), daemon=True)
    old_worker.start()
    assert started.wait(timeout=10)
    assert len(calls) == 1

    _cancel(client, old_task_id)
    new_task_id = _retry(client, document_id)
    new_worker = threading.Thread(target=parse_job.run_paper_parse, args=(new_task_id,), daemon=True)
    new_worker.start()
    release.set()
    old_worker.join(timeout=20)
    new_worker.join(timeout=20)
    assert not old_worker.is_alive()
    assert not new_worker.is_alive()

    assert len(calls) == 2
    assert _task(old_task_id).status is TaskStatus.CANCELLED
    assert _task(new_task_id).status is TaskStatus.COMPLETED
    metadata = get_document_metadata(learner.username, document_id)
    assert metadata["parse_status"] == "completed"
    assert metadata["parse_task_id"] == new_task_id
    root = Path(get_paper_reader_root_dir(learner.username), document_id)
    assert "Retry after failure page 1" in (root / "note.md").read_text(encoding="utf-8")
    assert not _checkpoint_files_exist(root)


def test_invalid_result_writes_no_checkpoint_and_retry_calls_again(learner, dispatched, monkeypatch):
    client = learner.client()
    upload = _upload_pdf(client, "Invalid Result Paper")
    document_id = upload["document_id"]
    old_task_id = upload["task_id"]
    invalid = MinerUParseResult(
        layout_json=json.dumps({"pdf_info": []}).encode("utf-8"),
        markdown="# Empty",
        layout_file_name="layout.json",
        markdown_file_name="full.md",
        pages=0,
    )

    def behaviour(index: int, on_uploaded, call):
        if on_uploaded is not None:
            on_uploaded()
        if index == 0:
            return invalid
        return _result(text="Valid after invalid")

    calls = _install_mineru(monkeypatch, behaviour)
    parse_job.run_paper_parse(old_task_id)

    root = Path(get_paper_reader_root_dir(learner.username), document_id)
    assert len(calls) == 1
    assert _task(old_task_id).status is TaskStatus.FAILED
    assert get_document_metadata(learner.username, document_id)["parse_status"] == "failed"
    assert not _checkpoint_files_exist(root)

    new_task_id = _retry(client, document_id)
    parse_job.run_paper_parse(new_task_id)

    assert len(calls) == 2
    assert _task(new_task_id).status is TaskStatus.COMPLETED
    metadata = get_document_metadata(learner.username, document_id)
    assert metadata["parse_status"] == "completed"
    assert metadata["parse_task_id"] == new_task_id
    assert "Valid after invalid page 1" in (root / "note.md").read_text(encoding="utf-8")
    assert not _checkpoint_files_exist(root)


@pytest.mark.parametrize("purged", [False, True])
def test_paper_trashed_during_the_paid_call(learner, dispatched, monkeypatch, purged):
    client = learner.client()
    upload = _upload_pdf(client, "Trashed While Parsing")
    document_id = upload["document_id"]
    root = Path(get_paper_reader_root_dir(learner.username), document_id)

    def behaviour(index: int, on_uploaded, call):
        assert client.delete(f"/api/paper_reader/task/{document_id}").status_code == 200
        if purged:
            assert client.delete(f"/api/html_notes/trash/paper/{document_id}").status_code == 200
        return _result(text="Paid once")

    calls = _install_mineru(monkeypatch, behaviour)
    parse_job.run_paper_parse(upload["task_id"])

    if purged:
        assert not root.exists()
        return
    assert client.post(f"/api/html_notes/trash/paper/{document_id}/restore").status_code == 200
    parse_job.run_paper_parse(_retry(client, document_id))
    assert len(calls) == 1
    assert get_document_metadata(learner.username, document_id)["parse_status"] == "completed"


def test_paper_trashed_during_the_paid_call_reuses_the_result_after_restore(learner, dispatched, monkeypatch):
    client = learner.client()
    upload = _upload_pdf(client, "Trashed While Parsing")
    document_id = upload["document_id"]

    def behaviour(index: int, on_uploaded, call):
        assert client.delete(f"/api/paper_reader/task/{document_id}").status_code == 200
        return _result(text="Paid once")

    calls = _install_mineru(monkeypatch, behaviour)
    parse_job.run_paper_parse(upload["task_id"])

    assert client.post(f"/api/html_notes/trash/paper/{document_id}/restore").status_code == 200
    parse_job.run_paper_parse(_retry(client, document_id))
    assert len(calls) == 1
    assert get_document_metadata(learner.username, document_id)["parse_status"] == "completed"


def test_cancelled_draft_registers_current_pdf_before_retry(learner, monkeypatch):
    import hashlib

    from app.kernel.artifacts import artifact_ref, get_artifact_store, workspace_for_task_folder

    client = learner.client()
    pdf = b"%PDF-1.4 fake"
    upload = _upload_pdf(client, "Retry Source", pdf)
    _cancel(client, upload["task_id"])
    document_id = upload["document_id"]
    folder = str(Path(get_paper_reader_root_dir(learner.username)) / document_id)
    workspace = workspace_for_task_folder(folder)
    store = get_artifact_store()
    at_call = []

    def parse(index, on_uploaded, call):
        at_call.append(store.head(workspace, "source.paper", call["pdf_file_name"]))
        return _result()

    calls = _install_mineru(monkeypatch, parse)
    task_id = _retry(client, document_id)
    parse_job.run_paper_parse(task_id)
    assert _task(task_id).status is TaskStatus.COMPLETED
    assert len(calls) == 1 and calls[0]["pdf_data"] == pdf
    source = at_call[0]
    assert source is not None
    assert source.content_ref["sha256"] == hashlib.sha256(pdf).hexdigest()
    assert source.content_ref["path"] == "retry-source.pdf"
    assert source.id == store.head(workspace, "source.paper", source.key).id
    layout = store.head(workspace, "paper.layout", "retry-source.json")
    assert artifact_ref(source) in layout.input_lineage["inputs"]
