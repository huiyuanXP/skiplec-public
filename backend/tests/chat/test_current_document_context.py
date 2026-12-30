"""Behavior tests for the current-document context tool boundary."""

import hashlib
import json
from pathlib import Path

import pytest

from app.auth.dependencies import CurrentUser
from app.chat.pi_agent import context_tool
from app.document_parsing.task_service import task_manager
from app.kernel.operations import OperationCaller, OperationError, execute_operation
from app.paper_reader import storage_service as paper_storage
from app.shared.path_helper import UniversalFileHandler
from app.vibe_study.branches import note_text

USER = CurrentUser(clerk_user_id="clerk_alice", username="alice", role="user")

NOTE_SCOPE = {"kind": "html_note", "task_id": "short-note-1", "file_name": "renamed-lecture.md"}
CONTEXT_REQUEST = {
    "resource_scope": NOTE_SCOPE,
    "query": "chain",
    "sources": ["markdown", "transcript", "image_analysis"],
    "max_chars": 4000,
}


def _read(payload: dict, user: CurrentUser = USER):
    return execute_operation("source.document_context", payload, OperationCaller.session(user))


def test_paper_reader_context_returns_markdown_and_json_text(monkeypatch):
    calls: list[tuple[str, str, str]] = []

    monkeypatch.setattr(
        paper_storage,
        "is_paper_reader_document",
        lambda candidate_username, document_id: candidate_username == USER.username and document_id == "paper-1",
    )
    monkeypatch.setattr(
        paper_storage,
        "read_document_text_file",
        lambda candidate_username, document_id, file_name: (
            calls.append((candidate_username, document_id, file_name))
            or "# Thermodynamics\n\nEntropy measures dispersal."
        ),
    )
    monkeypatch.setattr(
        paper_storage,
        "get_document_mineru_layout",
        lambda candidate_username, document_id: {
            "pages": [
                {
                    "pageIndex": 2,
                    "blocks": [
                        {
                            "id": "block-7",
                            "type": "text",
                            "text": "The second law describes entropy increase.",
                        }
                    ],
                }
            ]
        },
    )

    response = _read(
        {
            "resource_scope": {
                "kind": "paper_reader",
                "task_id": "paper-1",
                "file_name": "note.md",
            },
            "query": "entropy",
            "max_chars": 4000,
        },
    )

    assert "Entropy measures dispersal" in response.content
    assert "second law describes entropy increase" in response.content
    assert {item.source for item in response.items} == {"markdown", "document_json"}
    assert calls == [(USER.username, "paper-1", "note.md")]
    assert "/Users/" not in response.content
    assert response.note_sha256 is None


def test_html_note_context_reads_renamed_note_transcript_and_image_analysis(monkeypatch):
    ownership_calls: list[tuple[str, str]] = []

    def owns_folder(task_id: str, clerk_user_id: str) -> bool:
        ownership_calls.append((task_id, clerk_user_id))
        return task_id == "short-note-1" and clerk_user_id == USER.clerk_user_id

    def read_file(path: str, encoding: str = "utf-8") -> str | None:
        del encoding
        normalized = path.replace("\\", "/")
        if Path(path).name == "renamed-lecture.md":
            return "# Renamed lecture\n\nA Markov chain changes state over time."
        if normalized.endswith("/transcription.txt"):
            return "At minute five, the lecturer explains stationary distributions."
        if normalized.endswith("/slides_img/all_pages.json"):
            return json.dumps({"slide-hash_003": {"detailed_markdown": "Slide 3 defines a transition matrix."}})
        if normalized.endswith("/frames/all_pages.json"):
            return json.dumps([{"timestamp": "00:05", "summary": "The board shows an ergodic chain."}])
        return None

    monkeypatch.setattr(task_manager, "tasks_exist_for_folder", owns_folder)
    monkeypatch.setattr(UniversalFileHandler, "read_file", staticmethod(read_file))
    monkeypatch.setattr(
        context_tool,
        "_read_file_content",
        lambda *_args, **_kwargs: "# Renamed lecture\n\nA Markov chain changes state over time.",
    )

    response = _read(
        {
            "resource_scope": NOTE_SCOPE,
            "query": "chain transition stationary",
            "max_chars": 8000,
        },
    )

    assert "Markov chain changes state" in response.content
    assert "stationary distributions" in response.content
    assert "transition matrix" in response.content
    assert "ergodic chain" in response.content
    assert {item.source for item in response.items} == {
        "markdown",
        "transcript",
        "image_analysis",
    }
    assert ownership_calls == [("short-note-1", USER.clerk_user_id)]


def _use_note_files(monkeypatch, files: dict[str, str]) -> None:
    def owns_folder(task_id: str, clerk_user_id: str) -> bool:
        return task_id == "short-note-1" and clerk_user_id == USER.clerk_user_id

    def read_file(path: str, encoding: str = "utf-8") -> str | None:
        del encoding
        return files.get(Path(path).name)

    monkeypatch.setattr(task_manager, "tasks_exist_for_folder", owns_folder)
    monkeypatch.setattr(UniversalFileHandler, "read_file", staticmethod(read_file))
    monkeypatch.setattr(
        context_tool,
        "_read_file_content",
        lambda username, task_id, file_name, **_kwargs: files.get(file_name),
    )


def test_current_document_context_reads_on_by_offset(monkeypatch):
    note = "# Lecture\n\n" + ("Minimizing MSE weights large errors. " * 70)
    transcript = "The second half turns from MSE to cross entropy and likelihood. " * 30
    _use_note_files(
        monkeypatch,
        {"renamed-lecture.md": note, "transcription.txt": transcript},
    )
    full_text = f"[markdown] renamed-lecture.md\n{note.strip()}\n\n[transcript] transcription.txt\n{transcript.strip()}"

    chunks: list[str] = []
    seen_sources: set[str] = set()
    offset = 0
    while True:
        response = _read(
            {
                "resource_scope": NOTE_SCOPE,
                "query": "",
                "sources": ["markdown", "transcript"],
                "max_chars": 1000,
                "offset": offset,
            },
        )

        chunks.append(response.content)
        seen_sources.update(item.source for item in response.items)
        for item in response.items:
            assert item.text and item.text in response.content
        if response.next_offset is None:
            assert response.truncated is False
            break
        assert response.truncated is True
        assert response.next_offset == offset + 1000
        offset = response.next_offset

    assert len(chunks) > 2
    assert "".join(chunks) == full_text
    assert seen_sources == {"markdown", "transcript"}
    assert response.next_offset is None
    assert chunks[0].startswith("[markdown] renamed-lecture.md\n")


@pytest.mark.parametrize(("options", "limit"), [({}, 12000), ({"max_chars": 19500}, 19500)])
def test_current_document_context_continues_at_character_limit(monkeypatch, options, limit):
    note = "x" * 20000
    _use_note_files(monkeypatch, {"renamed-lecture.md": note, "transcription.txt": "Excluded transcript"})
    request = {"resource_scope": NOTE_SCOPE, "sources": ["markdown"], **options}
    first = _read(request)
    assert first.truncated and first.next_offset == len(first.content) == limit
    second = _read({**request, "offset": first.next_offset})
    assert not second.truncated
    assert first.content + second.content == f"[markdown] renamed-lecture.md\n{note}"


def test_current_document_context_offset_past_end_returns_empty(monkeypatch):
    _use_note_files(monkeypatch, {"renamed-lecture.md": "Short note."})

    response = _read(
        {
            "resource_scope": NOTE_SCOPE,
            "query": "",
            "sources": ["markdown"],
            "max_chars": 1000,
            "offset": 10000,
        },
    )

    assert response.model_dump() == {
        "content": "",
        "items": [],
        "truncated": False,
        "next_offset": None,
        "note_sha256": hashlib.sha256(b"Short note.").hexdigest(),
    }


def test_note_sha256_matches_note_text_on_every_page(monkeypatch, data_tmp_path):
    username = data_tmp_path.parent.name
    user = CurrentUser(clerk_user_id=f"clerk_{username}", username=username, role="user")
    task_id = "task-one"
    raw = "\ufeff  中文笔记  \r\n\r\n" + ("链式法则把复合函数的导数拆成每一步。" * 80) + "\r\n  "
    note_path = data_tmp_path / task_id / "note.md"
    assert UniversalFileHandler.write_bytes(str(note_path), raw.encode("utf-8"), require_s3_sync=True)
    monkeypatch.setattr(
        task_manager,
        "tasks_exist_for_folder",
        lambda candidate, clerk: candidate == task_id and clerk == user.clerk_user_id,
    )

    scope = {"kind": "html_note", "task_id": task_id, "file_name": "note.md"}
    request = {"resource_scope": scope, "sources": ["markdown"], "max_chars": 1000}
    first = _read(request, user)
    assert first.truncated and first.next_offset is not None
    second = _read({**request, "offset": first.next_offset}, user)

    assert note_text(username, task_id) == raw
    expected = hashlib.sha256(note_text(username, task_id).encode("utf-8")).hexdigest()
    assert first.note_sha256 == second.note_sha256 == expected


def test_current_document_context_requires_authentication(client):
    response = client.post("/api/operations/source.document_context", json=CONTEXT_REQUEST)
    assert response.status_code == 401


@pytest.mark.parametrize(
    "request_body",
    [
        {},
        {"resource_scope": {**NOTE_SCOPE, "task_id": "../another-user/task"}},
        {
            "resource_scope": NOTE_SCOPE,
            "sources": ["markdown", "document_json", "transcript", "image_analysis", "markdown"],
        },
        {"resource_scope": NOTE_SCOPE, "max_chars": 19501},
    ],
)
def test_current_document_context_rejects_invalid_input(request_body):
    with pytest.raises(OperationError) as invalid:
        _read(request_body)
    assert (invalid.value.code, invalid.value.status_code) == ("invalid_input", 422)


@pytest.mark.parametrize("kind", ["html_note", "paper_reader"])
def test_current_document_context_hides_unowned_document(kind, monkeypatch):
    monkeypatch.setattr(task_manager, "tasks_exist_for_folder", lambda task_id, user_id: user_id == "clerk_bob")
    monkeypatch.setattr(paper_storage, "is_paper_reader_document", lambda username, task_id: username == "bob")

    def unexpected_read(*_args, **_kwargs):
        pytest.fail("Read another user's document")

    monkeypatch.setattr(UniversalFileHandler, "read_file", staticmethod(unexpected_read))
    monkeypatch.setattr(paper_storage, "read_document_text_file", unexpected_read)
    monkeypatch.setattr(paper_storage, "get_document_mineru_layout", unexpected_read)

    with pytest.raises(OperationError) as missing:
        _read({"resource_scope": {**NOTE_SCOPE, "kind": kind}})
    assert (missing.value.code, missing.value.status_code) == ("not_found", 404)
    assert missing.value.detail == "Current document not found"


def test_current_document_context_hides_a_paper_scope_with_a_dot_id():
    with pytest.raises(OperationError) as missing:
        _read({"resource_scope": {"kind": "paper_reader", "task_id": ".", "file_name": "note.md"}})
    assert (missing.value.code, missing.value.status_code) == ("not_found", 404)
