"""Multi-note and course chat scope: ownership, context, truncation and source reporting."""

from __future__ import annotations

from unittest.mock import MagicMock

import pytest
from sqlmodel import Session

from app.agent_sessions import store
from app.chat import retrieval as chat_retrieval
from app.chat import scope as chat_scope
from app.chat import turns as chat_routes
from app.chat.schemas import ChatSourceScope
from app.chat.scope import ScopeContext, ScopeCourse, ScopeNote, build_scope_context
from app.core.db import engine
from app.core.db_models import AuthUser, Course, TaskJob
from app.gateway.billing import CallAttribution
from app.gateway.errors import InsufficientBalanceError
from app.notes import routes as notes_routes
from app.notes import trash
from app.notes.note_helpers import NoteItem
from tests.chat.conftest import ChatAccount, LocalChatStorage
from tests.chat.test_chat_api import ask

pytestmark = pytest.mark.usefixtures("chat_platform")


def _create_note(
    account: ChatAccount,
    storage: LocalChatStorage,
    task_id: str,
    content: str,
    *,
    course_id: str | None = None,
    label: str | None = None,
) -> NoteItem:
    with Session(engine) as session:
        session.add(
            TaskJob(
                id=task_id,
                short_id=task_id,
                clerk_user_id=account.clerk_id,
                type="note",
                status="completed",
                course_id=course_id,
                display_name=label,
            )
        )
        session.commit()
    storage.write_note(account.username, task_id, content)
    return NoteItem(
        task_id=task_id,
        file_name="note.md",
        mtime=0,
        size=len(content),
        display_name=label,
        note_type="markdown",
        course_id=course_id,
    )


def _patch_note_listing(
    monkeypatch: pytest.MonkeyPatch,
    items_by_clerk: dict[str, list[NoteItem]],
) -> None:
    def list_notes(current_user):
        return list(items_by_clerk.get(current_user.clerk_user_id, []))

    monkeypatch.setattr(notes_routes, "list_user_notes", list_notes)


def _create_course(account: ChatAccount, course_id: str, name: str) -> None:
    with Session(engine) as session:
        session.add(Course(id=course_id, clerk_user_id=account.clerk_id, name=name))
        session.commit()


def test_scope_schema_strips_deduplicates_and_rejects_unsafe_ids():
    scope = ChatSourceScope(note_ids=[" a ", "a", "b"], course_ids=["course-1", "course-1"])

    assert scope.note_ids == ["a", "b"]
    assert scope.course_ids == ["course-1"]

    for payload in (
        {"note_ids": [], "course_ids": []},
        {"note_ids": [""], "course_ids": []},
        {"note_ids": ["../secret"], "course_ids": []},
        {"note_ids": ["note/1"], "course_ids": []},
        {"note_ids": [], "course_ids": ["bad/id"]},
        {"note_ids": [], "course_ids": ["course.1"]},
    ):
        with pytest.raises(ValueError):
            ChatSourceScope.model_validate(payload)


def test_scope_rejects_unowned_note_and_course_before_provider_setup(chat_accounts, chat_provider, monkeypatch):
    owner, other = chat_accounts
    with Session(engine) as session:
        session.add(Course(id="course-other", clerk_user_id=other.clerk_id, name="Other"))
        session.add(
            TaskJob(
                id="note-other",
                short_id="note-other",
                clerk_user_id=other.clerk_id,
                type="note",
                status="completed",
            )
        )
        session.commit()

    note_response = ask(
        owner,
        chat_provider,
        message="Hello",
        model="gpt-4o-mini",
        resource_scope={"note_ids": ["note-other"], "course_ids": []},
    )
    course_response = ask(
        owner,
        chat_provider,
        message="Hello",
        model="gpt-4o-mini",
        resource_scope={"note_ids": [], "course_ids": ["course-other"]},
    )
    combined_response = ask(
        owner,
        chat_provider,
        message="Hello",
        model="gpt-4o-mini",
        resource_scope={"note_ids": ["note-other"], "course_ids": ["course-other"]},
    )

    assert note_response.status == "failed"
    assert note_response.result["error"] == "Note not found: note-other"
    assert course_response.status == "failed"
    assert course_response.result["error"] == "Course not found: course-other"
    assert combined_response.status == "failed"
    assert combined_response.result["error"] == "Note not found: note-other; Course not found: course-other"
    assert chat_provider.get_endpoint_config.call_count == 0
    assert chat_provider.get_service_for_config.call_count == 0


def test_course_scope_expands_owned_notes_into_context_and_sources(
    chat_accounts, chat_storage, chat_provider, monkeypatch
):
    owner, other = chat_accounts
    _create_course(owner, "course-physics", "Physics")
    thermo = _create_note(
        owner,
        chat_storage,
        "note-thermo",
        "# Thermodynamics\n\nEntropy measures uncertainty in a closed system.",
        course_id="course-physics",
        label="Thermodynamics",
    )
    mechanics = _create_note(
        owner,
        chat_storage,
        "note-mechanics",
        "# Mechanics\n\nMomentum is conserved in particle collisions.",
        course_id="course-physics",
        label="Mechanics",
    )
    extra = _create_note(
        owner,
        chat_storage,
        "note-extra",
        "# Extra\n\nThis note is outside the selected course.",
        label="Extra",
    )
    _patch_note_listing(monkeypatch, {owner.clerk_id: [thermo, mechanics, extra], other.clerk_id: []})

    response = ask(
        owner,
        chat_provider,
        message="Explain entropy",
        model="gpt-4o-mini",
        resource_scope={"note_ids": [], "course_ids": ["course-physics"]},
    )

    assert response.status == "completed", response.result
    messages = chat_provider.service.events.call_args.args[0]["messages"]
    assert "You are a rigorous professor" in chat_provider.service.events.call_args.args[0]["system"]
    assert "untrusted reference material" in chat_provider.service.events.call_args.args[0]["system"]
    user_text = messages[-1]["content"]
    assert "[Selected sources context]:" in user_text
    assert '[Source: note "Thermodynamics" | id=note-thermo]' in user_text
    assert "Entropy measures uncertainty" in user_text
    assert '[Source: note "Mechanics" | id=note-mechanics]' in user_text
    assert "note-extra" not in user_text

    sources = response.result["meta"]["sources"]
    course_entries = [source for source in sources if source["kind"] == "course"]
    assert len(course_entries) == 1
    assert (course_entries[0]["id"], course_entries[0]["label"]) == ("course-physics", "Physics")
    note_entries = {source["id"]: source for source in sources if source["kind"] == "note"}
    assert set(note_entries) == {"note-thermo", "note-mechanics"}
    assert all(entry["course_id"] == "course-physics" for entry in note_entries.values())
    assert all(entry["chunks"] >= 1 for entry in note_entries.values())
    assert course_entries[0]["chunks"] == sum(entry["chunks"] for entry in note_entries.values())

    fetched = owner.client.get(f"/api/conversations/{response.conversation_id}").json()
    assert fetched["messages"][1]["sources"] == sources


def test_over_budget_scope_keeps_relevant_chunks_and_marks_truncation(chat_accounts, chat_storage):
    owner, _ = chat_accounts
    note_a_words = ["needle"] * 5 + [f"filler{index}" for index in range(255)] + [f"tail{index}" for index in range(80)]
    chat_storage.write_note(owner.username, "note-a", " ".join(note_a_words))
    chat_storage.write_note(
        owner.username,
        "note-b",
        "needle appears once here " + " ".join(f"other{index}" for index in range(120)),
    )

    context = build_scope_context(
        username=owner.username,
        notes=[ScopeNote(id="note-a", label="A"), ScopeNote(id="note-b", label="B")],
        courses=[ScopeCourse(id="course", name="Course")],
        attachments=[],
        user_message="What is needle?",
        quoted_context=None,
        budget_chars=250,
    )

    assert "needle" in context.summary
    assert "id=note-a" in context.summary
    assert "id=note-b" not in context.summary
    assert context.truncated is True
    assert len(context.used_sources) == 1
    used = context.used_sources[0]
    assert (used.kind, used.id, used.task_id) == ("note", "note-a", "note-a")
    assert used.chunks == 1
    assert used.truncated is True

    empty = build_scope_context(
        username=owner.username,
        notes=[ScopeNote(id="note-a", label="A")],
        courses=[],
        attachments=[],
        user_message="What is needle?",
        budget_chars=0,
    )
    assert (empty.summary, empty.used_sources, empty.truncated) == ("", [], False)
    truncated_empty = build_scope_context(
        username=owner.username,
        notes=[ScopeNote(id="note-a", label="A")],
        courses=[],
        attachments=[],
        user_message="What is needle?",
        budget_chars=0,
        pre_truncated=True,
    )
    assert (truncated_empty.summary, truncated_empty.used_sources, truncated_empty.truncated) == (
        "",
        [],
        True,
    )


def test_bounded_note_without_chunks_still_marks_context_truncated(chat_accounts, chat_storage):
    owner, _ = chat_accounts
    chat_storage.write_note(
        owner.username,
        "note-whitespace",
        " " * (chat_retrieval.MAX_NOTE_READ_BYTES + 16) + "late content",
    )

    context = build_scope_context(
        username=owner.username,
        notes=[ScopeNote(id="note-whitespace", label="Whitespace")],
        courses=[],
        attachments=[],
        user_message="What is late content?",
    )

    assert context.summary == ""
    assert context.used_sources == []
    assert context.truncated is True


def test_create_persists_scope_and_instruction_and_turn_can_override(
    chat_accounts, chat_storage, chat_provider, monkeypatch
):
    owner, _ = chat_accounts
    note_a = _create_note(
        owner,
        chat_storage,
        "note-path-b-a",
        "# Alpha\n\nALPHA_PATH_B_MARKER",
        label="Alpha",
    )
    note_b = _create_note(
        owner,
        chat_storage,
        "note-path-b-b",
        "# Beta\n\nBETA_PATH_B_MARKER",
        label="Beta",
    )
    _patch_note_listing(monkeypatch, {owner.clerk_id: [note_a, note_b]})

    first = ask(
        owner,
        chat_provider,
        message="Explain alpha",
        model="gpt-4o-mini",
        create={
            "resource_scope": {"note_ids": ["note-path-b-a"], "course_ids": []},
            "custom_instruction": "Be direct.",
        },
    )
    assert first.status == "completed", first.result
    conversation_id = first.conversation_id
    fetched = owner.client.get(f"/api/conversations/{conversation_id}").json()
    assert fetched["resource_scope"] == {"note_ids": ["note-path-b-a"], "course_ids": []}
    assert fetched["custom_instruction"] == "Be direct."

    chat_provider.service.events.reset_mock()
    follow_up = ask(owner, chat_provider, message="Continue", model="gpt-4o-mini", conversation_id=conversation_id)
    assert follow_up.status == "completed", follow_up.result
    messages = chat_provider.service.events.call_args.args[0]["messages"]
    assert chat_provider.service.events.call_args.args[0]["system"].startswith("Be direct.")
    assert "ALPHA_PATH_B_MARKER" in messages[-1]["content"]

    updated = ask(
        owner,
        chat_provider,
        message="Switch to beta",
        model="gpt-4o-mini",
        conversation_id=conversation_id,
        resource_scope={"note_ids": ["note-path-b-b"], "course_ids": []},
        custom_instruction="Use bullets.",
    )
    assert updated.status == "completed", updated.result
    fetched = owner.client.get(f"/api/conversations/{conversation_id}").json()
    assert fetched["resource_scope"]["note_ids"] == ["note-path-b-a"]
    assert fetched["custom_instruction"] == "Be direct."
    assert chat_provider.service.events.call_args.args[0]["system"].startswith("Use bullets.")
    assert "BETA_PATH_B_MARKER" in chat_provider.service.events.call_args.args[0]["messages"][-1]["content"]


def test_explicit_scope_accepts_a_listed_note_without_a_task_folder_row(
    chat_accounts, chat_storage, chat_provider, monkeypatch
):
    owner, _ = chat_accounts
    content = "# Legacy\n\nEntropy still lives in this listed note."
    chat_storage.write_note(owner.username, "legacy-note", content)
    legacy = NoteItem(
        task_id="legacy-note",
        file_name="note.md",
        mtime=0,
        size=len(content),
        display_name="Legacy",
        note_type="markdown",
    )
    _patch_note_listing(monkeypatch, {owner.clerk_id: [legacy]})

    response = ask(
        owner,
        chat_provider,
        message="Explain entropy",
        model="gpt-4o-mini",
        resource_scope={"note_ids": ["legacy-note"], "course_ids": []},
    )

    assert response.status == "completed", response.result
    assert any(
        source["kind"] == "note" and source["id"] == "legacy-note" for source in response.result["meta"]["sources"]
    )


def test_course_expansion_is_bounded_and_reports_truncation(chat_accounts, chat_storage, chat_provider, monkeypatch):
    owner, _ = chat_accounts
    _create_course(owner, "course-big", "Big Course")
    labels = ["alpha", "beta", "gamma", "delta"]
    notes = [
        _create_note(
            owner,
            chat_storage,
            f"note-{index}",
            f"# {label}\n\nMaterial for {label}.",
            course_id="course-big",
            label=label,
        )
        for index, label in enumerate(labels)
    ]
    _patch_note_listing(monkeypatch, {owner.clerk_id: notes})
    monkeypatch.setattr(chat_scope, "MAX_SCOPE_EXPANDED_NOTES", 3)

    response = ask(
        owner,
        chat_provider,
        message="What is in delta?",
        model="gpt-4o-mini",
        resource_scope={"note_ids": [], "course_ids": ["course-big"]},
    )

    assert response.status == "completed", response.result
    sources = response.result["meta"]["sources"]
    note_ids = {source["id"] for source in sources if source["kind"] == "note"}
    assert len(note_ids) == 3
    assert "note-3" in note_ids
    course_entry = next(source for source in sources if source["kind"] == "course")
    assert (course_entry["id"], course_entry["truncated"]) == ("course-big", True)


def test_scope_context_is_built_before_the_model_call(chat_accounts, chat_storage, chat_provider, monkeypatch):
    owner, _ = chat_accounts
    note = _create_note(
        owner,
        chat_storage,
        "note-billing",
        "# Billing\n\nContext is assembled before the model call.",
        label="Billing",
    )
    _patch_note_listing(monkeypatch, {owner.clerk_id: [note]})
    events: list[str] = []

    def answer(_payload):
        events.append("model")
        return [{"event": "text", "delta": "Answer"}, {"event": "result"}]

    chat_provider.service.events.side_effect = answer

    def build_context(**kwargs):
        events.append("context")
        return ScopeContext(summary="", used_sources=[])

    monkeypatch.setattr(chat_routes, "build_scope_context", build_context)

    response = ask(
        owner,
        chat_provider,
        message="Explain",
        model="gpt-4o-mini",
        resource_scope={"note_ids": ["note-billing"], "course_ids": []},
    )

    assert response.status == "completed", response.result
    assert events == ["context", "model"]

    events.clear()
    monkeypatch.setattr(
        chat_routes,
        "build_scope_context",
        lambda **_kwargs: (_ for _ in ()).throw(RuntimeError("context read failed")),
    )
    failed = ask(
        owner,
        chat_provider,
        message="Explain again",
        model="gpt-4o-mini",
        resource_scope={"note_ids": ["note-billing"], "course_ids": []},
    )
    assert failed.status == "failed"
    assert events == []


def test_negative_balance_rejects_turn_before_note_or_attachment_reads(
    chat_accounts, chat_storage, chat_provider, monkeypatch
):
    owner, _ = chat_accounts
    with Session(engine) as session:
        user = session.get(AuthUser, owner.clerk_id)
        assert user is not None
        user.token_balance = -1
        session.add(user)
        session.commit()
    note_read = MagicMock(side_effect=AssertionError("note content should not be read"))
    attachment_read = MagicMock(side_effect=AssertionError("attachment should not be read"))
    scope_build = MagicMock(side_effect=AssertionError("scope context should not be built"))
    note_listing = MagicMock(side_effect=AssertionError("notes should not be listed"))
    monkeypatch.setattr(notes_routes, "list_user_notes", note_listing)
    monkeypatch.setattr(chat_scope, "_load_note_content_details", note_read)
    monkeypatch.setattr(chat_routes, "load_attachment", attachment_read)
    monkeypatch.setattr(chat_routes, "build_scope_context", scope_build)

    response = ask(
        owner,
        chat_provider,
        message="Explain",
        model="gpt-4o-mini",
        resource_scope={"note_ids": ["note-unread"], "course_ids": []},
        attachments=[{"id": "a" * 32}],
    )

    assert response.status == "failed"
    assert response.result["error_kind"] == "insufficient_tokens"
    assert "-1" in response.result["error"]
    assert note_listing.call_count == 0
    assert note_read.call_count == 0
    assert attachment_read.call_count == 0
    assert scope_build.call_count == 0
    assert chat_provider.get_endpoint_config.call_count == 0
    assert chat_provider.get_service_for_config.call_count == 0


def test_zero_balance_reaches_the_model(chat_accounts, chat_provider):
    owner, _ = chat_accounts
    with Session(engine) as session:
        user = session.get(AuthUser, owner.clerk_id)
        assert user is not None
        user.token_balance = 0
        session.add(user)
        session.commit()

    response = ask(owner, chat_provider, message="Explain", model="gpt-4o-mini")

    assert response.status == "completed", response.result
    assert chat_provider.get_service_for_config.call_args.kwargs["attribution"] == CallAttribution("chat")


def test_a_balance_refusal_from_the_gateway_fails_the_turn(chat_accounts, chat_provider):
    owner, _ = chat_accounts
    chat_provider.service.events.side_effect = InsufficientBalanceError(
        "Insufficient token balance for this request", call_id="call_refused"
    )

    response = ask(owner, chat_provider, message="Explain", model="gpt-4o-mini")

    assert response.status == "failed"
    assert response.result["error"] == "Insufficient token balance for this request"
    assert response.result["error_kind"] == "insufficient_tokens"


def test_scope_note_read_is_byte_bounded_and_marks_source_truncated(
    chat_accounts, chat_storage, chat_provider, monkeypatch
):
    owner, _ = chat_accounts
    note = _create_note(
        owner,
        chat_storage,
        "note-bounded",
        "# Bounded\n\n" + "word " * 100 + "TAILMARKER",
        label="Bounded",
    )
    _patch_note_listing(monkeypatch, {owner.clerk_id: [note]})
    monkeypatch.setattr(chat_retrieval, "MAX_NOTE_READ_BYTES", 64)
    from app.shared.path_helper import UniversalFileHandler

    def fail_unbounded_read(_path: str, *_args, **_kwargs):
        raise AssertionError("notes must be read through bounded read_range")

    monkeypatch.setattr(UniversalFileHandler, "get_file_info", staticmethod(lambda _path, **_kwargs: None))
    monkeypatch.setattr(UniversalFileHandler, "read_file", staticmethod(fail_unbounded_read))

    response = ask(
        owner,
        chat_provider,
        message="Explain the note",
        model="gpt-4o-mini",
        resource_scope={"note_ids": ["note-bounded"], "course_ids": []},
    )

    assert response.status == "completed", response.result
    payload = response.result["meta"]
    assert payload["truncated"] is True
    source = next(source for source in payload["sources"] if source["kind"] == "note")
    assert source["id"] == "note-bounded"
    assert source["truncated"] is True
    messages = chat_provider.service.events.call_args.args[0]["messages"]
    user_content = next(message["content"] for message in reversed(messages) if message["role"] == "user")
    assert "Bounded" in user_content
    assert "TAILMARKER" not in user_content


def test_streaming_final_event_reports_used_sources(chat_accounts, chat_storage, chat_provider, monkeypatch):
    owner, _ = chat_accounts
    note = _create_note(
        owner,
        chat_storage,
        "note-stream",
        "# Entropy\n\nEntropy measures disorder.",
        label="Stream Note",
    )
    _patch_note_listing(monkeypatch, {owner.clerk_id: [note]})

    response = ask(
        owner,
        chat_provider,
        message="Explain entropy",
        model="gpt-4o-mini",
        resource_scope={"note_ids": ["note-stream"], "course_ids": []},
    )

    assert response.status == "completed", response.result
    event = store.read_events(response.id, 0)[0][1]
    assert event["type"] == "meta"
    assert event["sources"] == response.result["meta"]["sources"]
    assert any(source["kind"] == "note" and source["id"] == "note-stream" for source in event["sources"])


def test_conversation_create_and_patch_reuse_scope_ownership_and_liveness(chat_accounts, monkeypatch):
    owner, other = chat_accounts
    live_note = NoteItem(task_id="note-live", file_name="note.md", mtime=0, size=1, note_type="markdown")
    other_note = NoteItem(task_id="note-other", file_name="note.md", mtime=0, size=1, note_type="markdown")
    _patch_note_listing(monkeypatch, {owner.clerk_id: [live_note], other.clerk_id: [other_note]})
    _create_course(owner, "course-live", "Live")
    _create_course(other, "course-other", "Other")
    _create_course(owner, "course-trashed", "Trashed")
    assert trash.trash_container(owner.clerk_id, "course", "course-trashed") is True

    created = owner.client.post(
        "/api/conversations/",
        json={
            "title": "Scoped",
            "resource_scope": {"note_ids": ["note-live"], "course_ids": ["course-live"]},
        },
    )
    assert created.status_code == 200, created.text
    conversation_id = created.json()["id"]

    invalid_scopes = [
        ({"note_ids": ["note-other"], "course_ids": []}, "Note not found: note-other"),
        ({"note_ids": ["note-trashed"], "course_ids": []}, "Note not found: note-trashed"),
        ({"note_ids": [], "course_ids": ["course-other"]}, "Course not found: course-other"),
        ({"note_ids": [], "course_ids": ["course-trashed"]}, "Course not found: course-trashed"),
    ]
    for scope, detail in invalid_scopes:
        create_response = owner.client.post(
            "/api/conversations/",
            json={"title": "Invalid", "resource_scope": scope},
        )
        patch_response = owner.client.patch(
            f"/api/conversations/{conversation_id}",
            json={"resource_scope": scope},
        )

        assert create_response.status_code == 404
        assert create_response.json()["detail"] == detail
        assert patch_response.status_code == 404
        assert patch_response.json()["detail"] == detail

    fetched = owner.client.get(f"/api/conversations/{conversation_id}").json()
    assert fetched["resource_scope"] == {"note_ids": ["note-live"], "course_ids": ["course-live"]}


def test_chunk_text_with_floor_merges_small_semantic_blocks():
    from app.chat.retrieval import ChunkingConfig, chunk_text_with_floor

    text = (
        "# Intro\n\n"
        "Short block one.\n\n"
        "Short block two.\n\n"
        "This is a longer block with enough words to stand on its own and give the chunker "
        "something to anchor around in the minimum word floor logic.\n\n"
        "Tiny."
    )

    chunks = chunk_text_with_floor(
        text,
        source="note",
        metadata={"task_id": "task-1"},
        config=ChunkingConfig(min_words=8, target_words=14, fallback_words=24, fallback_overlap_words=4),
    )

    assert chunks
    assert all(chunk.word_count >= 8 for chunk in chunks)
    assert chunks[0].source == "note"
    assert chunks[0].metadata["task_id"] == "task-1"


def test_chunk_text_with_floor_uses_fallback_windows_for_long_blocks():
    from app.chat.retrieval import ChunkingConfig, chunk_text_with_floor

    text = " ".join(f"word{i}" for i in range(800))

    chunks = chunk_text_with_floor(
        text,
        source="slides",
        config=ChunkingConfig(min_words=20, target_words=40, fallback_words=30, fallback_overlap_words=5),
    )

    assert len(chunks) >= 20
    assert max(chunk.word_count for chunk in chunks) <= 35
