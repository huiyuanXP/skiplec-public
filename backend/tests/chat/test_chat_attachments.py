"""Chat attachments: upload validation, storage, vision content parts and message metadata."""

from __future__ import annotations

import base64
import io
from pathlib import Path

import pytest
from sqlmodel import Session

from app.agent_sessions import store
from app.chat import attachment_routes
from app.chat import attachments as attachment_store
from app.chat import turns as chat_routes
from app.chat.attachments import sanitize_attachment_name
from app.core.db import engine
from app.core.db_models import ChatMessage
from tests.chat.test_chat_api import ask
from tests.pdf_factory import make_pdf

pytestmark = pytest.mark.usefixtures("chat_platform")


def _png_bytes() -> bytes:
    from PIL import Image

    buffer = io.BytesIO()
    Image.new("RGB", (2, 2), (255, 0, 0)).save(buffer, "PNG")
    return buffer.getvalue()


def _decompression_bomb_png_bytes() -> bytes:
    import struct
    import zlib

    def chunk(kind: bytes, data: bytes) -> bytes:
        checksum = zlib.crc32(kind + data) & 0xFFFFFFFF
        return struct.pack(">I", len(data)) + kind + data + struct.pack(">I", checksum)

    header = struct.pack(">IIBBBBB", 20000, 20000, 8, 2, 0, 0, 0)
    return b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", header) + chunk(b"IDAT", zlib.compress(b"\x00")) + chunk(b"IEND", b"")


def _upload(account, name: str, data: bytes, content_type: str = "application/octet-stream"):
    return account.client.post(
        "/api/chat/attachments",
        files={"file": (name, data, content_type)},
    )


def test_upload_accepts_image_text_and_pdf_and_serves_bytes(chat_accounts, chat_storage):
    owner, _ = chat_accounts
    cases = [
        ("diagram.png", _png_bytes(), "image/png", "image"),
        ("notes.txt", b"Entropy is uncertainty.", "text/plain", "text"),
        ("paper.pdf", make_pdf(["PDF entropy passage"]), "application/pdf", "pdf"),
    ]

    for name, data, mime_type, kind in cases:
        response = _upload(owner, name, data, "application/octet-stream")

        assert response.status_code == 200, response.text
        attachment = response.json()
        assert attachment["name"] == name
        assert attachment["mime_type"] == mime_type
        assert attachment["kind"] == kind
        assert attachment["size"] == len(data)
        assert len(attachment["id"]) == 32

        fetched = owner.client.get(f"/api/chat/attachments/{attachment['id']}")
        assert fetched.status_code == 200
        assert fetched.content == data
        assert fetched.headers["content-type"].startswith(mime_type)
        assert fetched.headers["cache-control"] == "private, max-age=300"
        assert fetched.headers["x-content-type-options"] == "nosniff"
        expected_disposition = "attachment" if kind in {"text", "pdf"} else "inline"
        assert fetched.headers["content-disposition"].startswith(f"{expected_disposition}; ")
        assert f'filename="{name}"' in fetched.headers["content-disposition"]
        attachment_dir = Path(chat_storage.app_dir(owner.username, f"chat_attachments/{attachment['id']}"))
        assert (attachment_dir / "meta.json").exists()
        assert (attachment_dir / f"content{Path(name).suffix}").exists()


def test_upload_preserves_non_ascii_filenames_in_content_disposition(chat_accounts):
    owner, _ = chat_accounts
    name = "课堂笔记.txt"

    uploaded = _upload(owner, name, b"entropy", "text/plain")

    assert uploaded.status_code == 200, uploaded.text
    assert uploaded.json()["name"] == name
    fetched = owner.client.get(f"/api/chat/attachments/{uploaded.json()['id']}")
    assert fetched.status_code == 200
    disposition = fetched.headers["content-disposition"]
    assert "filename*=UTF-8''%E8%AF%BE%E5%A0%82%E7%AC%94%E8%AE%B0.txt" in disposition
    assert 'filename="attachment.txt"' in disposition


def test_upload_rejects_unsupported_corrupt_and_oversized_files(chat_accounts, monkeypatch):
    owner, _ = chat_accounts

    unsupported = _upload(owner, "malware.exe", b"MZ", "application/octet-stream")
    bad_image = _upload(owner, "broken.png", b"not an image", "image/png")
    bomb_image = _upload(owner, "huge.png", _decompression_bomb_png_bytes(), "image/png")
    bad_pdf = _upload(owner, "broken.pdf", b"not a pdf", "application/pdf")
    monkeypatch.setattr(attachment_routes, "MAX_ATTACHMENT_BYTES", 8)
    monkeypatch.setattr(attachment_store, "MAX_ATTACHMENT_BYTES", 8)
    oversized = _upload(owner, "large.txt", b"123456789", "text/plain")

    assert unsupported.status_code == 400
    assert unsupported.json()["detail"] == "Unsupported attachment type"
    assert bad_image.status_code == 400
    assert bad_image.json()["detail"] == "Invalid image file"
    assert bomb_image.status_code == 400
    assert bomb_image.json()["detail"] == "Invalid image file"
    assert bad_pdf.status_code == 400
    assert bad_pdf.json()["detail"] == "Invalid PDF file"
    assert oversized.status_code == 413
    assert oversized.json()["detail"] == "Attachment is too large"


def test_upload_sanitizes_traversal_filenames(chat_accounts):
    owner, _ = chat_accounts

    traversal = _upload(owner, "../../evil.txt", b"safe text", "text/plain")
    windows = _upload(owner, "..\\..\\folder\\note.txt", b"safe text", "text/plain")

    assert traversal.status_code == 200, traversal.text
    assert traversal.json()["name"] == "evil.txt"
    assert windows.status_code == 200, windows.text
    assert windows.json()["name"] == "note.txt"
    assert sanitize_attachment_name("..") == "attachment"
    assert sanitize_attachment_name("  ") == "attachment"
    assert sanitize_attachment_name("a" * 300 + ".txt").endswith(".txt")
    assert len(sanitize_attachment_name("a" * 300 + ".txt")) == 200


def test_cross_user_attachment_is_rejected_before_provider_setup(chat_accounts, chat_provider, monkeypatch):
    owner, other = chat_accounts
    attachment_id = _upload(owner, "notes.txt", b"private notes", "text/plain").json()["id"]

    fetched = other.client.get(f"/api/chat/attachments/{attachment_id}")
    sent = ask(other, chat_provider, message="Read this", model="gpt-4o-mini", attachments=[{"id": attachment_id}])

    assert fetched.status_code == 404
    assert fetched.json()["detail"] == "Attachment not found"
    assert sent.status == "failed"
    assert sent.result["error"] == "Attachment not found"
    assert chat_provider.get_endpoint_config.call_count == 0
    assert chat_provider.get_service_for_config.call_count == 0


def test_image_is_sent_to_vision_models_and_skipped_for_text_only_models(chat_accounts, chat_provider):
    owner, _ = chat_accounts
    png = _png_bytes()
    attachment_id = _upload(owner, "diagram.png", png, "image/png").json()["id"]

    vision = ask(
        owner, chat_provider, message="What is in this image?", model="gpt-4o-mini", attachments=[{"id": attachment_id}]
    )

    assert vision.status == "completed", vision.result
    messages = chat_provider.service.events.call_args.args[0]["messages"]
    user_content = next(message["content"] for message in reversed(messages) if message["role"] == "user")
    assert user_content == "What is in this image?"
    images = messages[-1]["images"]
    assert len(images) == 1
    assert images[0]["mime_type"] == "image/png"
    assert base64.b64decode(images[0]["data"]) == png
    assert any(
        source["kind"] == "attachment" and source["id"] == attachment_id for source in vision.result["meta"]["sources"]
    )

    chat_provider.service.events.reset_mock()
    text_only = ask(
        owner,
        chat_provider,
        message="What is in this image?",
        model="gpt-3.5-turbo",
        attachments=[{"id": attachment_id}],
    )

    assert text_only.status == "completed", text_only.result
    messages = chat_provider.service.events.call_args.args[0]["messages"]
    user_content = next(message["content"] for message in reversed(messages) if message["role"] == "user")
    assert isinstance(user_content, str)
    assert "not sent" in user_content
    assert "diagram.png" in user_content
    assert messages[-1]["images"] == []
    assert text_only.result["meta"]["sources"] == []


def test_text_and_pdf_content_enter_context_and_message_metadata(chat_accounts, chat_provider):
    owner, _ = chat_accounts
    text_id = _upload(owner, "notes.txt", b"Alpha text from attachment.", "text/plain").json()["id"]
    pdf_id = _upload(
        owner,
        "paper.pdf",
        make_pdf(["PDF entropy passage"]),
        "application/pdf",
    ).json()["id"]

    response = ask(
        owner,
        chat_provider,
        message="What is entropy?",
        model="gpt-4o-mini",
        attachments=[{"id": text_id}, {"id": pdf_id}],
    )

    assert response.status == "completed", response.result
    messages = chat_provider.service.events.call_args.args[0]["messages"]
    user_content = next(message["content"] for message in reversed(messages) if message["role"] == "user")
    assert isinstance(user_content, str)
    assert "[Selected sources context]:" in user_content
    assert "Alpha text from attachment." in user_content
    assert "PDF entropy passage" in user_content
    assert '[Attachment: "notes.txt" (text)]' in user_content
    assert '[Attachment: "paper.pdf" (pdf)]' in user_content
    sources = response.result["meta"]["sources"]
    assert {source["id"] for source in sources if source["kind"] == "attachment"} == {text_id, pdf_id}
    assert all(source["chunks"] >= 1 for source in sources if source["kind"] == "attachment")

    fetched = owner.client.get(f"/api/conversations/{response.conversation_id}").json()
    user_message, assistant_message = fetched["messages"]
    assert [attachment["id"] for attachment in user_message["attachments"]] == [text_id, pdf_id]
    assert user_message["attachments"][0]["name"] == "notes.txt"
    assert assistant_message["sources"] == sources
    with Session(engine) as session:
        stored_user = session.get(ChatMessage, user_message["id"])
        stored_assistant = session.get(ChatMessage, assistant_message["id"])
        assert [item["id"] for item in stored_user.extra_metadata["attachments"]] == [text_id, pdf_id]
        assert stored_assistant.extra_metadata["sources"] == sources


def test_responses_protocol_translates_image_content_parts():
    from app.gateway.endpoints import GatewayEndpoint
    from app.gateway.protocols import responses_payload

    endpoint = GatewayEndpoint(
        provider_id="responses-test",
        display_name="Local responses-test",
        driver="openai_responses",
        protocol="openai_responses",
        base_url="https://gateway.example/v1",
        api_key="test-key",
        model="test-model",
        default_model="test-model",
    )
    payload = responses_payload(
        endpoint,
        [
            {
                "role": "user",
                "content": [
                    {"type": "text", "text": "Look at this"},
                    {
                        "type": "image_url",
                        "image_url": {"url": "data:image/png;base64,AAA", "detail": "auto"},
                    },
                ],
            }
        ],
        tools=None,
        max_tokens=None,
        temperature=0.7,
    )

    assert payload["input"] == [
        {
            "role": "user",
            "content": [
                {"type": "input_text", "text": "Look at this"},
                {"type": "input_image", "image_url": "data:image/png;base64,AAA"},
            ],
        }
    ]


def test_image_attachment_reads_bytes_once_per_turn_and_get_reads_once(
    chat_accounts, chat_storage, chat_provider, monkeypatch
):
    from app.shared.path_helper import UniversalFileHandler

    owner, _ = chat_accounts
    png = _png_bytes()
    attachment_id = _upload(owner, "diagram.png", png, "image/png").json()["id"]
    events: list[str] = []
    original_read = UniversalFileHandler.read_bytes

    def counting_read(path: str, **kwargs):
        events.append("read")
        return original_read(path, **kwargs)

    monkeypatch.setattr(UniversalFileHandler, "read_bytes", staticmethod(counting_read))

    sent = ask(
        owner, chat_provider, message="What is in this image?", model="gpt-4o-mini", attachments=[{"id": attachment_id}]
    )

    assert sent.status == "completed", sent.result
    assert events == ["read"]

    events.clear()
    fetched = owner.client.get(f"/api/chat/attachments/{attachment_id}")

    assert fetched.status_code == 200
    assert fetched.content == png
    assert events == ["read"]


def test_turn_attachment_totals_are_bounded_before_the_model_call(
    chat_accounts, chat_storage, chat_provider, monkeypatch
):
    owner, _ = chat_accounts
    png = _png_bytes()
    image_a = _upload(owner, "a.png", png, "image/png").json()["id"]
    image_b = _upload(owner, "b.png", png, "image/png").json()["id"]
    monkeypatch.setattr(attachment_store, "MAX_TOTAL_IMAGE_BYTES", len(png))
    image_response = ask(
        owner,
        chat_provider,
        message="Compare these",
        model="gpt-4o-mini",
        attachments=[{"id": image_a}, {"id": image_b}],
    )
    assert image_response.status == "failed"
    assert image_response.result["error"] == "Total image attachment size is too large"

    text_a = _upload(owner, "a.txt", b"0123456789", "text/plain").json()["id"]
    text_b = _upload(owner, "b.txt", b"abcdefghij", "text/plain").json()["id"]
    monkeypatch.setattr(attachment_store, "MAX_TOTAL_ATTACHMENT_TEXT_CHARS", 5)
    text_response = ask(
        owner, chat_provider, message="Compare these", model="gpt-4o-mini", attachments=[{"id": text_a}, {"id": text_b}]
    )
    assert text_response.status == "failed"
    assert text_response.result["error"] == "Total attachment text is too large"
    assert chat_provider.service.events.call_count == 0


def test_upstream_image_rejection_returns_readable_error_outside_500(chat_accounts, chat_storage, chat_provider):
    owner, _ = chat_accounts
    png = _png_bytes()
    attachment_id = _upload(owner, "diagram.png", png, "image/png").json()["id"]
    upstream_error = "Error code: 400 - This model does not support image input."
    chat_provider.service.events.side_effect = RuntimeError(upstream_error)

    turn = ask(
        owner, chat_provider, message="What is in this image?", model="gpt-4o-mini", attachments=[{"id": attachment_id}]
    )

    assert turn.status == "failed"
    assert turn.result["error"] == attachment_store.IMAGE_REJECTION_MESSAGE
    assert turn.result["client_error"] is True


def test_truncated_context_is_reported_by_turn_and_events(chat_accounts, chat_storage, chat_provider, monkeypatch):
    owner, _ = chat_accounts
    attachment_id = _upload(
        owner,
        "notes.txt",
        b"Entropy and the second law of thermodynamics. " * 10,
        "text/plain",
    ).json()["id"]
    monkeypatch.setattr(chat_routes, "SCOPE_CONTEXT_BUDGET_CHARS", 40)

    turn = ask(
        owner, chat_provider, message="Explain entropy", model="gpt-4o-mini", attachments=[{"id": attachment_id}]
    )

    assert turn.status == "completed", turn.result
    payload = turn.result["meta"]
    assert payload["truncated"] is True
    attachment_source = next(source for source in payload["sources"] if source["kind"] == "attachment")
    assert attachment_source["truncated"] is True

    assert store.read_events(turn.id, 0)[0][1] == {"type": "meta", "sources": payload["sources"], "truncated": True}


def test_follow_up_reincludes_prior_text_and_pdf_attachments_but_not_images(chat_accounts, chat_storage, chat_provider):
    owner, _ = chat_accounts
    pdf_id = _upload(owner, "paper.pdf", make_pdf(["PDF entropy passage"]), "application/pdf").json()["id"]
    image_id = _upload(owner, "diagram.png", _png_bytes(), "image/png").json()["id"]

    seeded = ask(
        owner,
        chat_provider,
        message="What does the paper say next?",
        model="gpt-4o-mini",
        history=[
            {"role": "user", "content": "Summarize the paper", "attachments": [{"id": pdf_id}, {"id": image_id}]},
            {"role": "assistant", "content": "It is about entropy."},
        ],
    )

    assert seeded.status == "completed", seeded.result
    messages = chat_provider.service.events.call_args.args[0]["messages"]
    user_content = next(message["content"] for message in reversed(messages) if message["role"] == "user")
    assert isinstance(user_content, str)
    assert "PDF entropy passage" in user_content
    source_ids = {source["id"] for source in seeded.result["meta"]["sources"] if source["kind"] == "attachment"}
    assert pdf_id in source_ids
    assert image_id not in source_ids

    chat_provider.service.events.reset_mock()
    first = ask(owner, chat_provider, message="Read the first paper", model="gpt-4o-mini", attachments=[{"id": pdf_id}])
    assert first.status == "completed", first.result
    chat_provider.service.events.reset_mock()
    follow_up = ask(
        owner,
        chat_provider,
        message="What does it say about entropy?",
        model="gpt-4o-mini",
        conversation_id=first.conversation_id,
    )

    assert follow_up.status == "completed", follow_up.result
    messages = chat_provider.service.events.call_args.args[0]["messages"]
    user_content = next(message["content"] for message in reversed(messages) if message["role"] == "user")
    assert isinstance(user_content, str)
    assert "PDF entropy passage" in user_content
    assert any(
        source["kind"] == "attachment" and source["id"] == pdf_id for source in follow_up.result["meta"]["sources"]
    )


def test_prior_image_ref_is_skipped_without_reading(chat_accounts, chat_storage, chat_provider, monkeypatch):
    owner, _ = chat_accounts
    image_id = _upload(owner, "diagram.png", _png_bytes(), "image/png").json()["id"]
    text_id = _upload(owner, "notes.txt", b"prior text content", "text/plain").json()["id"]
    original_load = chat_routes.load_attachment
    read_ids: list[str] = []

    def tracking_load(username, attachment_id, *args, **kwargs):
        read_ids.append(attachment_id)
        return original_load(username, attachment_id, *args, **kwargs)

    monkeypatch.setattr(chat_routes, "load_attachment", tracking_load)
    response = ask(
        owner,
        chat_provider,
        message="Continue",
        model="gpt-4o-mini",
        history=[
            {
                "role": "user",
                "content": "Read files",
                "attachments": [{"id": image_id, "kind": "image"}, {"id": text_id, "kind": "text"}],
            },
            {"role": "assistant", "content": "Read."},
        ],
    )

    assert response.status == "completed", response.result
    assert image_id not in read_ids
    assert read_ids == [text_id]
    assert [source["id"] for source in response.result["meta"]["sources"]] == [text_id]
    assert response.result["meta"]["truncated"] is False


def test_model_accepts_images_matches_text_only_markers_at_id_segments():
    from app.chat.attachments import model_accepts_images

    assert model_accepts_images("gpt-4.1-context-preview")
    assert model_accepts_images("openai/gpt-4o")
    assert not model_accepts_images("gpt-3.5-turbo")
    assert not model_accepts_images("openai/gpt-3.5-turbo")
    assert not model_accepts_images("text-embedding-3-small")
    assert not model_accepts_images("openai/text-embedding-3-small")


def test_prior_attachments_follow_budget_newest_first_and_mark_truncation(
    chat_accounts, chat_storage, chat_provider, monkeypatch
):
    owner, _ = chat_accounts
    old_id = _upload(owner, "old.txt", b"OLD CONTEXT SHOULD NOT APPEAR", "text/plain").json()["id"]
    new_id = _upload(
        owner,
        "new.txt",
        b"NEWEST CONTEXT " * 8,
        "text/plain",
    ).json()["id"]
    monkeypatch.setattr(chat_routes, "SCOPE_CONTEXT_BUDGET_CHARS", 70)

    response = ask(
        owner,
        chat_provider,
        message="Continue",
        model="gpt-4o-mini",
        history=[
            {"role": "user", "content": "older", "attachments": [{"id": old_id}]},
            {"role": "assistant", "content": "ok"},
            {"role": "user", "content": "newer", "attachments": [{"id": new_id}]},
            {"role": "assistant", "content": "ok"},
        ],
    )

    assert response.status == "completed", response.result
    payload = response.result["meta"]
    messages = chat_provider.service.events.call_args.args[0]["messages"]
    user_content = next(message["content"] for message in reversed(messages) if message["role"] == "user")
    assert "NEWEST CONTEXT" in user_content
    assert "OLD CONTEXT" not in user_content
    attachment_sources = [source for source in payload["sources"] if source["kind"] == "attachment"]
    assert [source["id"] for source in attachment_sources] == [new_id]
    assert attachment_sources[0]["truncated"] is True
    assert payload["truncated"] is True


def test_follow_up_after_prior_attachments_exceed_current_turn_total_limit(chat_accounts, chat_storage, chat_provider):
    owner, _ = chat_accounts
    attachment_ids = [
        _upload(owner, f"notes-{index}.txt", b"a" * 20000, "text/plain").json()["id"] for index in range(4)
    ]
    history = []
    for index, attachment_id in enumerate(attachment_ids):
        history.append(
            {
                "role": "user",
                "content": f"Read notes {index}",
                "attachments": [{"id": attachment_id}],
            }
        )
        history.append({"role": "assistant", "content": "Read."})

    response = ask(
        owner, chat_provider, message="Continue with the earlier files", model="gpt-4o-mini", history=history
    )

    assert response.status == "completed", response.result
    payload = response.result["meta"]
    assert payload["truncated"] is True
    assert payload["sources"][0]["id"] == attachment_ids[-1]
    assert payload["sources"][0]["truncated"] is True


def test_prior_attachment_loading_stops_at_context_budget(chat_accounts, chat_storage, chat_provider, monkeypatch):
    owner, _ = chat_accounts
    attachment_ids = [_upload(owner, f"turn-{index}.txt", b"x" * 40, "text/plain").json()["id"] for index in range(3)]
    original_load = chat_routes.load_attachment
    read_ids: list[str] = []

    def tracking_load(username, attachment_id, *args, **kwargs):
        read_ids.append(attachment_id)
        return original_load(username, attachment_id, *args, **kwargs)

    monkeypatch.setattr(chat_routes, "load_attachment", tracking_load)
    monkeypatch.setattr(chat_routes, "SCOPE_CONTEXT_BUDGET_CHARS", 80)
    history = []
    for index, attachment_id in enumerate(attachment_ids):
        history.append({"role": "user", "content": f"Read {index}", "attachments": [{"id": attachment_id}]})
        history.append({"role": "assistant", "content": "Read."})

    response = ask(owner, chat_provider, message="Continue", model="gpt-4o-mini", history=history)

    assert response.status == "completed", response.result
    assert read_ids == [attachment_ids[2], attachment_ids[1]]
    payload = response.result["meta"]
    assert payload["truncated"] is True
    assert attachment_ids[0] not in [source["id"] for source in payload["sources"]]


def test_missing_prior_attachment_marks_response_truncated(chat_accounts, chat_storage, chat_provider):
    owner, _ = chat_accounts
    attachment_id = _upload(owner, "gone.txt", b"content to remove", "text/plain").json()["id"]
    assert owner.client.delete(f"/api/chat/attachments/{attachment_id}").status_code == 204

    response = ask(
        owner,
        chat_provider,
        message="Follow up",
        model="gpt-4o-mini",
        history=[
            {"role": "user", "content": "Read the file", "attachments": [{"id": attachment_id}]},
            {"role": "assistant", "content": "Read."},
        ],
    )

    assert response.status == "completed", response.result
    payload = response.result["meta"]
    assert payload["truncated"] is True
    assert payload["sources"] == []


def test_upload_text_truncation_is_reported_by_context_and_chat(
    chat_accounts, chat_storage, chat_provider, monkeypatch
):
    owner, _ = chat_accounts
    attachment_id = _upload(owner, "long.txt", b"b" * 20010, "text/plain").json()["id"]
    context = owner.client.get(f"/api/chat/attachments/{attachment_id}/context")
    assert context.status_code == 200, context.text
    assert len(context.json()["text"]) == attachment_store.MAX_ATTACHMENT_TEXT_CHARS
    assert context.json()["text_truncated"] is True

    monkeypatch.setattr(chat_routes, "SCOPE_CONTEXT_BUDGET_CHARS", 100000)
    response = ask(
        owner,
        chat_provider,
        message="Summarize the uploaded text",
        model="gpt-4o-mini",
        attachments=[{"id": attachment_id}],
    )

    assert response.status == "completed", response.result
    payload = response.result["meta"]
    assert payload["truncated"] is True
    assert payload["sources"][0]["kind"] == "attachment"
    assert payload["sources"][0]["truncated"] is True


def test_delete_pending_attachment_removes_files_for_owner_only(chat_accounts, chat_storage):
    owner, other = chat_accounts
    attachment_id = _upload(owner, "pending.txt", b"pending notes", "text/plain").json()["id"]
    attachment_dir = Path(chat_storage.app_dir(owner.username, f"chat_attachments/{attachment_id}"))
    assert (attachment_dir / "meta.json").exists()

    foreign_delete = other.client.delete(f"/api/chat/attachments/{attachment_id}")
    assert foreign_delete.status_code == 404
    assert (attachment_dir / "meta.json").exists()

    deleted = owner.client.delete(f"/api/chat/attachments/{attachment_id}")

    assert deleted.status_code == 204
    assert not list(attachment_dir.rglob("*"))
    assert not attachment_dir.exists()
    assert owner.client.get(f"/api/chat/attachments/{attachment_id}").status_code == 404
    assert owner.client.delete(f"/api/chat/attachments/{attachment_id}").status_code == 404


def test_deleting_an_attachment_referenced_by_a_message_conflicts_and_keeps_the_file(
    chat_accounts, chat_storage, chat_provider
):
    owner, _ = chat_accounts
    attachment_id = _upload(owner, "kept.txt", b"referenced notes", "text/plain").json()["id"]
    attachment_dir = Path(chat_storage.app_dir(owner.username, f"chat_attachments/{attachment_id}"))
    sent = ask(
        owner,
        chat_provider,
        message="Read this",
        model="gpt-4o-mini",
        attachments=[{"id": attachment_id}],
    )
    assert sent.status == "completed", sent.result

    deleted = owner.client.delete(f"/api/chat/attachments/{attachment_id}")

    assert deleted.status_code == 409
    assert deleted.json()["detail"]["code"] == "ATTACHMENT_IN_USE"
    assert deleted.json()["detail"]["message"]
    assert (attachment_dir / "meta.json").exists()
    assert owner.client.get(f"/api/chat/attachments/{attachment_id}").status_code == 200


def test_deleting_an_attachment_referenced_by_a_trashed_conversation_conflicts(
    chat_accounts, chat_storage, chat_provider
):
    owner, _ = chat_accounts
    attachment_id = _upload(owner, "trashed.txt", b"trashed notes", "text/plain").json()["id"]
    sent = ask(
        owner,
        chat_provider,
        message="Read this",
        model="gpt-4o-mini",
        attachments=[{"id": attachment_id}],
    )
    assert sent.status == "completed", sent.result
    assert owner.client.delete(f"/api/conversations/{sent.conversation_id}").status_code == 200

    deleted = owner.client.delete(f"/api/chat/attachments/{attachment_id}")

    assert deleted.status_code == 409
    assert deleted.json()["detail"]["code"] == "ATTACHMENT_IN_USE"
    assert owner.client.get(f"/api/chat/attachments/{attachment_id}").status_code == 200


def test_deleting_an_attachment_keeps_the_file_when_reference_lookup_fails(
    chat_accounts, chat_storage, monkeypatch
):
    from app.chat import service as chat_service

    owner, _ = chat_accounts
    attachment_id = _upload(owner, "pending.txt", b"pending notes", "text/plain").json()["id"]
    attachment_dir = Path(chat_storage.app_dir(owner.username, f"chat_attachments/{attachment_id}"))

    def fail_lookup(clerk_user_id, attachment_ids):
        raise RuntimeError("database down")

    monkeypatch.setattr(chat_service.conversation_service, "referenced_attachment_ids", fail_lookup)

    deleted = owner.client.delete(f"/api/chat/attachments/{attachment_id}")

    assert deleted.status_code == 503
    assert (attachment_dir / "meta.json").exists()
    assert owner.client.get(f"/api/chat/attachments/{attachment_id}").status_code == 200


def test_missing_attachment_requests_do_not_create_directories(chat_accounts, chat_storage):
    owner, _ = chat_accounts
    missing_id = "a" * 32
    user_dir = Path(chat_storage.app_path(owner.username))
    attachments_dir = Path(chat_storage.app_path(owner.username, "chat_attachments"))
    assert not user_dir.exists()

    responses = [
        owner.client.get(f"/api/chat/attachments/{missing_id}"),
        owner.client.get(f"/api/chat/attachments/{missing_id}/context"),
        owner.client.delete(f"/api/chat/attachments/{missing_id}"),
    ]

    assert [response.status_code for response in responses] == [404, 404, 404]
    assert not user_dir.exists()
    assert not attachments_dir.exists()


def test_conversation_purge_deletes_its_unshared_attachments(chat_accounts, chat_storage, chat_provider, monkeypatch):
    from app.auth.dependencies import CurrentUser
    from app.chat import service as chat_service
    from app.notes import trash

    owner, _ = chat_accounts
    attachment_id = _upload(owner, "paper.txt", b"private attachment", "text/plain").json()["id"]
    attachment_dir = Path(chat_storage.app_dir(owner.username, f"chat_attachments/{attachment_id}"))
    referenced_calls: list[tuple[str, list[str]]] = []
    original_referenced = chat_service.conversation_service.referenced_attachment_ids

    def tracking_referenced(clerk_user_id, attachment_ids):
        referenced_calls.append((clerk_user_id, list(attachment_ids)))
        return original_referenced(clerk_user_id, attachment_ids)

    monkeypatch.setattr(
        chat_service.conversation_service,
        "referenced_attachment_ids",
        tracking_referenced,
    )
    conversation_id = owner.client.post("/api/conversations/", json={"title": "Attached"}).json()["id"]
    sent = ask(
        owner,
        chat_provider,
        message="Read this",
        model="gpt-4o-mini",
        conversation_id=conversation_id,
        attachments=[{"id": attachment_id}],
    )
    assert sent.status == "completed", sent.result
    assert trash.trash_container(owner.clerk_id, "conversation", conversation_id) is True

    purged = trash.purge_item(
        CurrentUser(clerk_user_id=owner.clerk_id, username=owner.username, role="user"),
        "conversation",
        conversation_id,
    )

    assert purged is True
    assert not list(attachment_dir.rglob("*"))
    assert not attachment_dir.exists()
    assert referenced_calls == [(owner.clerk_id, [attachment_id])]
    assert owner.client.get(f"/api/conversations/{conversation_id}").status_code == 404


def test_shared_attachment_survives_one_conversation_purge(chat_accounts, chat_storage, chat_provider):
    from app.auth.dependencies import CurrentUser
    from app.notes import trash

    owner, _ = chat_accounts
    attachment_id = _upload(owner, "shared.txt", b"shared attachment", "text/plain").json()["id"]
    attachment_dir = Path(chat_storage.app_dir(owner.username, f"chat_attachments/{attachment_id}"))
    first_id = owner.client.post("/api/conversations/", json={"title": "First"}).json()["id"]
    second_id = owner.client.post("/api/conversations/", json={"title": "Second"}).json()["id"]
    for conversation_id in (first_id, second_id):
        sent = ask(
            owner,
            chat_provider,
            message="Use this",
            model="gpt-4o-mini",
            conversation_id=conversation_id,
            attachments=[{"id": attachment_id}],
        )
        assert sent.status == "completed", sent.result
    assert trash.trash_container(owner.clerk_id, "conversation", first_id) is True

    assert trash.purge_item(
        CurrentUser(clerk_user_id=owner.clerk_id, username=owner.username, role="user"),
        "conversation",
        first_id,
    )
    assert (attachment_dir / "meta.json").exists()

    assert trash.trash_container(owner.clerk_id, "conversation", second_id) is True
    assert trash.purge_item(
        CurrentUser(clerk_user_id=owner.clerk_id, username=owner.username, role="user"),
        "conversation",
        second_id,
    )
    assert not list(attachment_dir.rglob("*"))


def test_account_deletion_removes_attachments_through_user_prefix(chat_accounts, chat_storage):
    from app.auth.service import delete_user as delete_account

    owner, _ = chat_accounts
    attachment_id = _upload(owner, "account.txt", b"account attachment", "text/plain").json()["id"]
    attachment_dir = Path(chat_storage.app_dir(owner.username, f"chat_attachments/{attachment_id}"))
    assert (attachment_dir / "meta.json").exists()

    assert delete_account(owner.username) is True
    assert not attachment_dir.exists()


def test_account_deletion_stays_retryable_when_attachment_cleanup_fails(chat_accounts, chat_storage, monkeypatch):
    from app.auth import account_deletion
    from app.auth import runtime as auth_runtime
    from app.auth.service import delete_user as delete_account
    from app.core.config import settings

    owner, _ = chat_accounts
    attachment_id = _upload(owner, "retry.txt", b"retry attachment", "text/plain").json()["id"]
    attachment_dir = Path(chat_storage.app_dir(owner.username, f"chat_attachments/{attachment_id}"))
    original_purge = account_deletion.purge_user_storage

    def failing_purge(_username: str) -> None:
        raise RuntimeError("attachment cleanup failed")

    monkeypatch.setattr(account_deletion, "purge_user_storage", failing_purge)
    with pytest.raises(RuntimeError, match="attachment cleanup failed"):
        delete_account(owner.username)
    assert auth_runtime.get_account_store().get_by_storage_owner_key(settings.CLERK_ISSUER, owner.username) is not None
    assert (attachment_dir / "meta.json").exists()

    monkeypatch.setattr(account_deletion, "purge_user_storage", original_purge)
    assert delete_account(owner.username) is True
    assert not attachment_dir.exists()


def test_periodic_cleanup_reclaims_orphan_attachments_older_than_24_hours(chat_accounts, chat_storage, chat_provider):
    import os
    import time

    from app.notes.trash_tasks import purge_expired_trash_task

    owner, _ = chat_accounts
    referenced_id = _upload(owner, "used.txt", b"referenced content", "text/plain").json()["id"]
    old_orphan_id = _upload(owner, "old.txt", b"old orphan", "text/plain").json()["id"]
    recent_orphan_id = _upload(owner, "recent.txt", b"recent orphan", "text/plain").json()["id"]
    sent = ask(
        owner,
        chat_provider,
        message="Use the referenced file",
        model="gpt-4o-mini",
        attachments=[{"id": referenced_id}],
    )
    assert sent.status == "completed", sent.result
    referenced_dir = Path(chat_storage.app_dir(owner.username, f"chat_attachments/{referenced_id}"))
    old_orphan_dir = Path(chat_storage.app_dir(owner.username, f"chat_attachments/{old_orphan_id}"))
    recent_orphan_dir = Path(chat_storage.app_dir(owner.username, f"chat_attachments/{recent_orphan_id}"))
    content_only_dir = Path(chat_storage.app_dir(owner.username, "chat_attachments/contentonly1"))
    content_only_dir.mkdir(parents=True, exist_ok=True)
    content_only_file = content_only_dir / "content.txt"
    content_only_file.write_bytes(b"partial upload")
    stale = time.time() - 25 * 60 * 60
    for directory in (referenced_dir, old_orphan_dir):
        for path in directory.rglob("*"):
            if path.is_file():
                os.utime(path, (stale, stale))
    os.utime(content_only_file, (stale, stale))

    purge_expired_trash_task()

    assert (referenced_dir / "meta.json").exists()
    assert not list(old_orphan_dir.rglob("*"))
    assert (recent_orphan_dir / "meta.json").exists()
    assert not list(content_only_dir.rglob("*"))


def test_orphan_cleanup_lists_user_prefixes_and_resolves_references_once(
    chat_accounts, chat_storage, chat_provider, monkeypatch
):
    import os
    import time

    from app.chat import service as chat_service
    from app.chat.attachments import reclaim_orphan_attachments
    from app.shared.path_helper import UniversalFileHandler

    owner, _ = chat_accounts
    referenced_id = _upload(owner, "used.txt", b"referenced content", "text/plain").json()["id"]
    orphan_id = _upload(owner, "orphan.txt", b"orphan content", "text/plain").json()["id"]
    sent = ask(
        owner,
        chat_provider,
        message="Use the referenced file",
        model="gpt-4o-mini",
        attachments=[{"id": referenced_id}],
    )
    assert sent.status == "completed", sent.result
    stale = time.time() - 25 * 60 * 60
    for attachment_id in (referenced_id, orphan_id):
        directory = Path(chat_storage.app_dir(owner.username, f"chat_attachments/{attachment_id}"))
        for path in directory.rglob("*"):
            if path.is_file():
                os.utime(path, (stale, stale))

    listed: list[str] = []
    original_list_tree = UniversalFileHandler.list_tree

    def tracking_list_tree(path: str):
        listed.append(path)
        return original_list_tree(path)

    monkeypatch.setattr(UniversalFileHandler, "list_tree", staticmethod(tracking_list_tree))
    query_calls: list[list[tuple[str, str]]] = []
    original_referenced = chat_service.conversation_service.referenced_attachment_ids

    def tracking_referenced(candidates):
        query_calls.append(list(candidates))
        return original_referenced(candidates)

    monkeypatch.setattr(
        chat_service.conversation_service,
        "referenced_attachment_ids",
        tracking_referenced,
    )

    reclaimed = reclaim_orphan_attachments(now=time.time() + 10)

    assert reclaimed == 1
    assert len(query_calls) == 1
    assert set(query_calls[0]) == {
        (owner.clerk_id, referenced_id),
        (owner.clerk_id, orphan_id),
    }
    owner_prefix = chat_storage.app_path(owner.username, "chat_attachments")
    assert owner_prefix in listed
    user_root = chat_storage.app_path(owner.username)
    users_root = str(Path(user_root).parent)
    assert user_root not in listed
    assert users_root not in listed
    assert all(Path(path).name == "chat_attachments" or owner_prefix in path for path in listed)
    assert (Path(chat_storage.app_path(owner.username, f"chat_attachments/{referenced_id}")) / "meta.json").exists()
    assert not Path(chat_storage.app_path(owner.username, f"chat_attachments/{orphan_id}")).exists()


def test_orphan_cleanup_skips_head_for_referenced_attachments(chat_accounts, chat_storage, chat_provider, monkeypatch):
    import os
    import time

    from app.chat.attachments import reclaim_orphan_attachments
    from app.shared.path_helper import UniversalFileHandler

    owner, _ = chat_accounts
    referenced_id = _upload(owner, "used.txt", b"referenced content", "text/plain").json()["id"]
    orphan_id = _upload(owner, "orphan.txt", b"orphan content", "text/plain").json()["id"]
    sent = ask(
        owner,
        chat_provider,
        message="Use the referenced file",
        model="gpt-4o-mini",
        attachments=[{"id": referenced_id}],
    )
    assert sent.status == "completed", sent.result
    stale = time.time() - 25 * 60 * 60
    for attachment_id in (referenced_id, orphan_id):
        directory = Path(chat_storage.app_dir(owner.username, f"chat_attachments/{attachment_id}"))
        for path in directory.rglob("*"):
            if path.is_file():
                os.utime(path, (stale, stale))

    original_get_file_info = UniversalFileHandler.get_file_info
    head_paths: list[str] = []

    def tracking_get_file_info(path: str, **kwargs):
        head_paths.append(path)
        return original_get_file_info(path, **kwargs)

    monkeypatch.setattr(UniversalFileHandler, "get_file_info", staticmethod(tracking_get_file_info))

    reclaimed = reclaim_orphan_attachments(now=time.time() + 10)

    assert reclaimed == 1
    assert not any(referenced_id in path for path in head_paths)
    assert any(orphan_id in path for path in head_paths)
    assert (Path(chat_storage.app_path(owner.username, f"chat_attachments/{referenced_id}")) / "meta.json").exists()


def test_orphan_cleanup_uses_listing_metadata_without_head(chat_accounts, chat_storage, chat_provider, monkeypatch):
    import time

    from app.chat.attachments import reclaim_orphan_attachments
    from app.shared.path_helper import TreeListing, UniversalFileHandler

    owner, _ = chat_accounts
    referenced_id = _upload(owner, "used.txt", b"referenced content", "text/plain").json()["id"]
    orphan_id = _upload(owner, "orphan.txt", b"orphan content", "text/plain").json()["id"]
    sent = ask(
        owner,
        chat_provider,
        message="Use the referenced file",
        model="gpt-4o-mini",
        attachments=[{"id": referenced_id}],
    )
    assert sent.status == "completed", sent.result
    stale = time.time() - 25 * 60 * 60
    owner_prefix = chat_storage.app_path(owner.username, "chat_attachments")
    original_list_tree = UniversalFileHandler.list_tree

    def stale_listing(path: str):
        if path != owner_prefix:
            return original_list_tree(path)
        entries = []
        for attachment_id in (referenced_id, orphan_id):
            for name in ("content.txt", "meta.json"):
                entries.append(
                    {
                        "path": f"{attachment_id}/{name}",
                        "size": 1,
                        "modified_at": stale,
                    }
                )
        return TreeListing(sorted(entries, key=lambda entry: entry["path"]))

    head_paths: list[str] = []

    def failing_head(path: str, **_kwargs):
        head_paths.append(path)
        raise AssertionError("listing metadata should avoid HEAD")

    monkeypatch.setattr(UniversalFileHandler, "list_tree", staticmethod(stale_listing))
    monkeypatch.setattr(UniversalFileHandler, "get_file_info", staticmethod(failing_head))

    reclaimed = reclaim_orphan_attachments(now=time.time() + 10)

    assert reclaimed == 1
    assert head_paths == []
    assert (Path(chat_storage.app_path(owner.username, f"chat_attachments/{referenced_id}")) / "meta.json").exists()


def test_orphan_cleanup_logs_reference_failure_and_keeps_purge_completion_log(chat_accounts, chat_storage, monkeypatch):
    import logging
    import os
    import time

    from app.chat import service as chat_service
    from app.notes import trash, trash_tasks

    owner, _ = chat_accounts
    orphan_id = _upload(owner, "orphan.txt", b"orphan content", "text/plain").json()["id"]
    orphan_dir = Path(chat_storage.app_dir(owner.username, f"chat_attachments/{orphan_id}"))
    stale = time.time() - 25 * 60 * 60
    for path in orphan_dir.rglob("*"):
        if path.is_file():
            os.utime(path, (stale, stale))

    def failing_reference_lookup(candidates):
        raise RuntimeError("reference lookup failed")

    monkeypatch.setattr(
        chat_service.conversation_service,
        "referenced_attachment_ids",
        failing_reference_lookup,
    )
    monkeypatch.setattr(trash, "purge_expired", lambda: trash.PurgeOutcome(purged=2, failed=1))

    class Capture(logging.Handler):
        def __init__(self) -> None:
            super().__init__()
            self.records: list[logging.LogRecord] = []

        def emit(self, record: logging.LogRecord) -> None:
            self.records.append(record)

    handler = Capture()
    attachment_store.logger.addHandler(handler)
    trash_tasks.logger.addHandler(handler)
    try:
        purged = trash_tasks.purge_expired_trash_task()
    finally:
        attachment_store.logger.removeHandler(handler)
        trash_tasks.logger.removeHandler(handler)

    assert purged == 2
    assert (orphan_dir / "meta.json").exists()
    assert any(
        record.__dict__.get("event_domain") == "chat"
        and record.__dict__.get("event_action") == "attachment_cleanup"
        and record.__dict__.get("event_outcome") == "failure"
        and record.__dict__.get("_structured_exception_type") == "RuntimeError"
        for record in handler.records
    )
    assert any(
        "Trash purge finished: 2 item(s) deleted, 1 failed, 0 orphan attachment(s) reclaimed" in record.getMessage()
        for record in handler.records
    )


def test_an_unreadable_image_attachment_fails_before_any_model_call(
    chat_accounts, chat_provider, failing_storage
):
    owner, _ = chat_accounts
    attachment_id = _upload(owner, "diagram.png", _png_bytes(), "image/png").json()["id"]

    with failing_storage("GetObject", f"chat_attachments/{attachment_id}/content.png"):
        sent = ask(
            owner,
            chat_provider,
            message="What is in this image?",
            model="gpt-4o-mini",
            attachments=[{"id": attachment_id}],
        )

    assert sent.status == "failed"
    assert sent.result["client_error"] is False
    chat_provider.service.events.assert_not_called()
