"""Fixtures for PaperReader library and Lens workspace tests: real users, courses and storage."""

from __future__ import annotations

import json
from io import BytesIO

import pytest

from tests.cheatsheet.conftest import Learner, learner, learners, other_learner

__all__ = ["Learner", "learner", "learners", "other_learner", "papers", "upload_paper"]


def mineru_payload(text: str = "Uploaded paper paragraph.") -> dict:
    return {
        "pdf_info": [
            {
                "page_idx": 0,
                "page_size": [612, 792],
                "para_blocks": [{"index": 1, "type": "text", "bbox": [72, 96, 320, 128], "content": text}],
            }
        ]
    }


def translation_payload(*texts: str) -> dict:
    payload = mineru_payload()
    page = payload["pdf_info"][0]
    first = page["para_blocks"][0]
    page["para_blocks"] = [
        {**first, "index": index, "content": text}
        for index, text in enumerate(texts or ("First paragraph.", "Second paragraph.", "Third paragraph."), 1)
    ]
    for block in page["para_blocks"]:
        if "$" in block["content"]:
            parts = block.pop("content").split("$")
            block["lines"] = [{"spans": [
                {"type": "inline_equation" if i % 2 else "text", "content": part}
                for i, part in enumerate(parts) if part
            ]}]
    return payload


def upload_paper(client, name: str = "Library Paper", *, payload: dict | None = None) -> str:
    """Upload one PDF + MinerU JSON pair through the API and return the document id."""
    stem = name.lower().replace(" ", "-")
    response = client.post(
        "/api/paper_reader/upload",
        data={"display_name": name},
        files={
            "pdf_file": (f"{stem}.pdf", BytesIO(b"%PDF-1.4 fake"), "application/pdf"),
            "json_file": (f"{stem}.json", BytesIO(json.dumps(payload or mineru_payload(name)).encode()), "application/json"),
        },
    )
    assert response.status_code == 200, response.text
    return response.json()["task_id"]


@pytest.fixture
def papers(learner):
    client = learner.client()
    return client, upload_paper(client)


@pytest.fixture
def paper_route(monkeypatch, test_data_dir):
    """Seed the layout used by translation requests and publish new versions for reparse tests."""
    from app.core.config import settings
    from app.kernel.artifact_legacy import record_paper_layout
    from app.paper_reader import storage_service

    root = test_data_dir / "PaperReader"
    monkeypatch.setattr(storage_service, "get_paper_reader_root_dir", lambda username: str(root / username))
    monkeypatch.setattr(storage_service, "use_object_storage", lambda: False)

    def mark(username: str, task_id: str, *texts: str) -> None:
        owner = settings.LOCAL_USER_USERNAME if settings.APP_MODE == "local" else username
        folder = root / owner / task_id
        payload = translation_payload(*texts)
        if folder.exists():
            (folder / "paper.json").write_text(json.dumps(payload), encoding="utf-8")
            record_paper_layout(str(folder), "paper.json", payload)
            return
        storage_service.create_paper_reader_document(
            username=owner, document_id=task_id, display_name="Paper",
            pdf_name="paper.pdf", pdf_data=b"%PDF-1.4 fake",
            json_name="paper.json", json_data=json.dumps(payload).encode(),
        )

    return mark
