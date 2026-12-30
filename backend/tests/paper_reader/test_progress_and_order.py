"""Paper reading progress and manual paper order on real Postgres and object storage."""

from __future__ import annotations

import json

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import text

from app.core.db import engine
from app.kernel.artifacts import workspace_for_task_folder
from app.kernel.operations import OperationCaller, OperationError, execute_operation
from app.learning.progress_service import ProgressService
from app.learning.progress_store import ProgressStoreError
from app.main import app
from app.paper_reader import document_routes
from app.paper_reader.order_operations import get_paper_order_path
from app.paper_reader.storage_service import resolve_document_dir
from app.shared.path_helper import StorageReadError, UniversalFileHandler
from app.shared.storage_utils import use_object_storage
from tests.paper_reader.conftest import upload_paper

PAPER_PREFIX = "/api/paper_reader"
PROGRESS_PREFIX = "/api/progress"
TRASH_PREFIX = "/api/html_notes/trash"


@pytest.fixture(autouse=True)
def clean_progress(learners):
    yield
    owners = {"a": learners[0].clerk_user_id, "b": learners[1].clerk_user_id}
    with engine.begin() as connection:
        connection.execute(
            text("DELETE FROM note_reading_progress WHERE clerk_user_id IN (:a, :b)"),
            owners,
        )


def _paper_orders(client) -> dict[str, int]:
    return {item["task_id"]: item["sort_order"] for item in client.get(f"{PAPER_PREFIX}/list").json()}


def test_paper_progress_and_reorder_require_authentication(learner):
    anonymous = TestClient(app)

    assert anonymous.get(f"{PROGRESS_PREFIX}/papers/paper-1").status_code == 401
    assert anonymous.put(f"{PROGRESS_PREFIX}/papers/paper-1/reading", json={"furthest_fraction": 0.5}).status_code == 401
    assert anonymous.patch(f"{PAPER_PREFIX}/task/reorder", json={"task_ids": []}).status_code == 401


def test_paper_reading_progress_only_increases_and_is_scoped_to_its_owner(learner, other_learner, papers):
    client, paper_id = papers
    url = f"{PROGRESS_PREFIX}/papers/{paper_id}"

    assert client.get(url).json() == {"paper_id": paper_id, "read_fraction": 0.0, "opened": False}
    first = client.put(f"{url}/reading", json={"furthest_fraction": 0.4})
    assert first.status_code == 200
    assert first.json() == {"paper_id": paper_id, "read_fraction": 0.4, "opened": True}
    assert client.put(f"{url}/reading", json={"furthest_fraction": 0.2}).json()["read_fraction"] == 0.4
    assert client.put(f"{url}/reading", json={"furthest_fraction": 0.4}).status_code == 200
    assert client.get(url).json()["read_fraction"] == 0.4

    other = other_learner.client()
    assert other.get(url).status_code == 404
    assert other.put(f"{url}/reading", json={"furthest_fraction": 0.5}).status_code == 404
    assert client.get(f"{PROGRESS_PREFIX}/papers/no-such-paper").status_code == 404
    assert client.put(
        f"{PROGRESS_PREFIX}/papers/no-such-paper/reading", json={"furthest_fraction": 0.5}
    ).status_code == 404
    assert client.get(f"{PROGRESS_PREFIX}/notes/{paper_id}").status_code == 404
    assert client.put(f"{url}/reading", json={"furthest_fraction": 1.1}).status_code == 422


def test_paper_progress_survives_trash_and_purge_removes_the_row(learner, papers):
    client, paper_id = papers
    url = f"{PROGRESS_PREFIX}/papers/{paper_id}"
    assert client.put(f"{url}/reading", json={"furthest_fraction": 0.6}).status_code == 200

    assert client.delete(f"{PAPER_PREFIX}/task/{paper_id}").status_code == 200
    assert client.get(url).status_code == 404
    assert client.put(f"{url}/reading", json={"furthest_fraction": 0.8}).status_code == 404

    assert client.post(f"{TRASH_PREFIX}/paper/{paper_id}/restore").status_code == 200
    assert client.get(url).json() == {"paper_id": paper_id, "read_fraction": 0.6, "opened": True}

    assert client.delete(f"{PAPER_PREFIX}/task/{paper_id}").status_code == 200
    assert client.delete(f"{TRASH_PREFIX}/paper/{paper_id}").status_code == 200
    with engine.connect() as connection:
        rows = connection.execute(
            text("SELECT count(*) FROM note_reading_progress WHERE clerk_user_id = :user AND task_id = :task"),
            {"user": learner.clerk_user_id, "task": paper_id},
        ).scalar_one()
    assert rows == 0


def test_paper_progress_reports_storage_failures_as_503(learner, papers, monkeypatch):
    client, paper_id = papers
    url = f"{PROGRESS_PREFIX}/papers/{paper_id}"

    def unavailable(*_args, **_kwargs):
        raise StorageReadError("Could not check the paper")

    monkeypatch.setattr(document_routes, "is_paper_reader_document", unavailable)
    assert client.get(url).status_code == 503
    assert client.put(f"{url}/reading", json={"furthest_fraction": 0.5}).status_code == 503
    monkeypatch.undo()

    def broken(self, *args, **kwargs):
        raise ProgressStoreError("Reading progress lookup failed")

    monkeypatch.setattr(ProgressService, "paper_progress", broken)
    monkeypatch.setattr(ProgressService, "save_paper_reading", broken)
    failed = client.post("/api/operations/progress.get_paper", json={"paper_id": paper_id})
    assert failed.status_code == 503
    assert failed.json()["code"] == "unavailable"
    assert client.get(url).status_code == 503
    assert client.put(f"{url}/reading", json={"furthest_fraction": 0.5}).status_code == 503


def test_reorder_sets_positions_and_later_writes_keep_unmentioned_papers(learner):
    client = learner.client()
    first = upload_paper(client, "First Paper")
    second = upload_paper(client, "Second Paper")
    assert _paper_orders(client) == {first: 0, second: 0}

    assert client.patch(f"{PAPER_PREFIX}/task/reorder", json={"task_ids": [second, first]}).status_code == 200
    assert _paper_orders(client) == {first: 1, second: 0}

    third = upload_paper(client, "Third Paper")
    assert client.patch(f"{PAPER_PREFIX}/task/reorder", json={"task_ids": [third]}).status_code == 200
    assert _paper_orders(client) == {first: 1, second: 0, third: 0}
    stored = json.loads(UniversalFileHandler.read_file(get_paper_order_path(learner.username), strict=True))
    assert stored == {first: 1, second: 0, third: 0}


def test_reorder_rejects_foreign_ids_without_writing(learner, other_learner):
    client = learner.client()
    mine = upload_paper(client, "Mine")
    foreign = upload_paper(other_learner.client(), "Foreign")

    response = client.patch(f"{PAPER_PREFIX}/task/reorder", json={"task_ids": [mine, foreign]})

    assert response.status_code == 404
    assert _paper_orders(client) == {mine: 0}
    assert UniversalFileHandler.read_file(get_paper_order_path(learner.username), strict=True) is None


def test_list_ignores_an_unreadable_order_file_and_reorder_answers_503(learner, monkeypatch):
    client = learner.client()
    paper_id = upload_paper(client, "First Paper")
    path = get_paper_order_path(learner.username)
    assert UniversalFileHandler.write_file(path, "{bad", require_s3_sync=use_object_storage())
    warnings: list[tuple] = []
    monkeypatch.setattr(document_routes.logger, "warning", lambda *args, **kwargs: warnings.append(args))

    listed = client.get(f"{PAPER_PREFIX}/list")

    assert listed.status_code == 200
    assert _paper_orders(client) == {paper_id: 0}
    assert warnings
    assert client.patch(f"{PAPER_PREFIX}/task/reorder", json={"task_ids": [paper_id]}).status_code == 503


def test_reorder_keeps_trashed_papers_and_drops_purged_ones(learner):
    client = learner.client()
    first = upload_paper(client, "First Paper")
    second = upload_paper(client, "Second Paper")
    assert client.patch(f"{PAPER_PREFIX}/task/reorder", json={"task_ids": [first, second]}).status_code == 200
    assert _paper_orders(client) == {first: 0, second: 1}

    assert client.delete(f"{PAPER_PREFIX}/task/{second}").status_code == 200
    assert client.patch(f"{PAPER_PREFIX}/task/reorder", json={"task_ids": [first]}).status_code == 200
    path = get_paper_order_path(learner.username)
    assert json.loads(UniversalFileHandler.read_file(path, strict=True)) == {first: 0, second: 1}

    assert client.post(f"{TRASH_PREFIX}/paper/{second}/restore").status_code == 200
    assert _paper_orders(client) == {first: 0, second: 1}

    assert client.delete(f"{PAPER_PREFIX}/task/{second}").status_code == 200
    assert client.delete(f"{TRASH_PREFIX}/paper/{second}").status_code == 200
    assert client.patch(f"{PAPER_PREFIX}/task/reorder", json={"task_ids": [first]}).status_code == 200
    assert json.loads(UniversalFileHandler.read_file(path, strict=True)) == {first: 0}


def test_paper_operations_share_order_and_furthest_fraction_with_routes(learner, papers):
    client, first = papers
    second = upload_paper(client, "Another Paper")
    order = {"task_ids": [second, first]}
    progress = {"paper_id": first, "furthest_fraction": 0.75}
    for _ in range(2):
        assert client.post("/api/operations/paper.reorder", json=order).json() == {"success": True}
        saved = client.post("/api/operations/progress.report_paper_reading", json=progress)
        assert saved.json() == {"paper_id": first, "read_fraction": 0.75, "opened": True}
    assert _paper_orders(client) == {first: 1, second: 0}
    url = f"{PROGRESS_PREFIX}/papers/{first}"
    assert client.put(f"{url}/reading", json={"furthest_fraction": 0.2}).json() == saved.json()
    assert client.post("/api/operations/progress.get_paper", json={"paper_id": first}).json() == saved.json()


def test_paper_operations_reject_foreign_missing_and_trashed_papers(learner, other_learner, papers):
    client, trashed = papers
    foreign = upload_paper(other_learner.client(), "Foreign")
    assert client.delete(f"{PAPER_PREFIX}/task/{trashed}").status_code == 200
    for paper_id in (foreign, "missing", trashed):
        for name, payload in (
            ("paper.reorder", {"task_ids": [paper_id]}),
            ("progress.get_paper", {"paper_id": paper_id}),
            ("progress.report_paper_reading", {"paper_id": paper_id, "furthest_fraction": 0.5}),
        ):
            response = client.post(f"/api/operations/{name}", json=payload)
            assert response.status_code == 404
            assert response.json()["code"] == "not_found"
    assert client.post(f"{TRASH_PREFIX}/paper/{trashed}/restore").status_code == 200
    assert client.get(f"{PROGRESS_PREFIX}/papers/{trashed}").json()["opened"] is False
    assert UniversalFileHandler.read_file(get_paper_order_path(learner.username), strict=True) is None


def test_progress_token_is_limited_to_its_paper_workspace(learner, papers):
    client, paper_id = papers
    workspace = workspace_for_task_folder(str(resolve_document_dir(learner.username, paper_id)))
    caller = OperationCaller(
        learner.current_user, frozenset({"progress:read", "progress:write"}), workspaces=frozenset({workspace})
    )
    assert execute_operation("progress.get_paper", {"paper_id": paper_id}, caller).opened is False
    other = upload_paper(client, "Another Paper")
    with pytest.raises(OperationError) as error:
        execute_operation("progress.report_paper_reading", {"paper_id": other, "furthest_fraction": 1}, caller)
    assert (error.value.status_code, error.value.code) == (403, "forbidden")
    assert client.get(f"{PROGRESS_PREFIX}/papers/{other}").json()["opened"] is False
