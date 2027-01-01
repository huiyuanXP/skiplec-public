"""Plugin jobs: tool tasks, recipe tasks, failures, cancellation and disablement."""

from __future__ import annotations

import shutil
import threading
import time
import uuid
from collections.abc import Callable, Iterator
from pathlib import Path
from types import ModuleType
from typing import Any

import pytest

from app.auth.access_tokens import create_personal_token, verify
from app.auth.dependencies import CurrentUser
from app.document_parsing import execution
from app.document_parsing.task_service import TaskStatus, task_manager
from app.kernel.operations import OperationCaller, OperationError, execute_operation
from app.notes import trash_store
from app.persistence import plugin_state
from app.plugin_host import host
from app.plugin_host import tasks as plugin_tasks
from app.shared.s3_service import S3Service
from app.shared.user_paths import get_user_base_dir
from tests.conftest import create_user

MakePlugin = Callable[..., Path]

FAILING_SERVER = '''from mcp.server.mcpserver import MCPServer
from mcp.server.mcpserver.exceptions import ToolError
from skiplec_sdk.contributions import Contributions, Task
from skiplec_sdk.plugin import contribute

server = MCPServer("failing-kit")


@server.tool()
def explode(count: int) -> dict:
    """Fail with a message for the user."""
    raise ToolError("The list is too long")


contribute(
    server,
    Contributions(
        tasks=[Task(name="explode", description="Fail on purpose.", scope="jobs:run", tool="explode")]
    ),
)
'''


def _clean_user(user: CurrentUser) -> None:
    with trash_store._transaction(independent=True) as tx:
        params = {"user": user.clerk_user_id}
        for statement in (
            "DELETE FROM plugin_document_links WHERE document_id IN "
            "(SELECT id FROM plugin_documents WHERE clerk_user_id = CAST(:user AS text))",
            "DELETE FROM plugin_documents WHERE clerk_user_id = CAST(:user AS text)",
            "DELETE FROM task_jobs WHERE clerk_user_id = CAST(:user AS text)",
            "DELETE FROM access_tokens WHERE clerk_user_id = CAST(:user AS text)",
            "DELETE FROM usage_events WHERE clerk_user_id = CAST(:user AS text)",
            "DELETE FROM token_transactions WHERE clerk_user_id = CAST(:user AS text)",
            "DELETE FROM plugin_settings WHERE clerk_user_id = CAST(:user AS text)",
            "DELETE FROM plugin_events WHERE clerk_user_id = CAST(:user AS text)",
            "DELETE FROM auth_users WHERE clerk_user_id = CAST(:user AS text)",
        ):
            tx.execute(statement, params)
        workspace = f"users/{user.username}/plugin_documents"
        for table in ("artifacts", "artifact_heads", "op_records", "workspace_migrations"):
            tx.execute(f"DELETE FROM {table} WHERE workspace = :workspace", {"workspace": workspace})
    try:
        service = S3Service()
        for obj in service.list_files(prefix=f"users/{user.username}/"):
            service.delete_file(obj["name"])
    except Exception:
        pass
    shutil.rmtree(get_user_base_dir(user.username), ignore_errors=True)


@pytest.fixture
def new_user() -> Iterator[Callable[[str], CurrentUser]]:
    created: list[CurrentUser] = []

    def create(prefix: str = "job") -> CurrentUser:
        username = f"{prefix}_{uuid.uuid4().hex[:10]}"
        clerk_user_id = create_user(username)
        user = CurrentUser(clerk_user_id=clerk_user_id, username=username, role="user")
        created.append(user)
        return user

    yield create
    for user in reversed(created):
        _clean_user(user)


@pytest.fixture
def dispatch(monkeypatch: pytest.MonkeyPatch) -> list[str]:
    """Record the Celery-style dispatch and mark each task as a Lambda run, without executing it."""
    dispatched: list[str] = []

    def fake_dispatch(*, task_id: str) -> None:
        dispatched.append(task_id)
        execution.start_run("lambda", task_id)

    monkeypatch.setattr(plugin_tasks, "dispatch_plugin_task", fake_dispatch)
    return dispatched


class Hold(threading.Event):
    """A HOLD event that signals when the expected number of workers are waiting on it."""

    def __init__(self, expected: int) -> None:
        super().__init__()
        self.entered = threading.Event()
        self._expected = expected
        self._waiting = 0
        self._lock = threading.Lock()

    def wait(self, timeout: float | None = None) -> bool:
        with self._lock:
            self._waiting += 1
            if self._waiting >= self._expected:
                self.entered.set()
        return super().wait(timeout)


def _wait_for(predicate: Callable[[], bool], timeout: float = 10.0) -> None:
    deadline = time.monotonic() + timeout
    while not predicate():
        assert time.monotonic() < deadline, "condition did not become true"
        time.sleep(0.01)


def _start_job(user: CurrentUser, operation: str, payload: dict[str, Any]) -> str:
    return execute_operation(
        "job.start", {"operation": operation, "input": payload}, OperationCaller.session(user)
    ).job_id


def _job(user: CurrentUser, job_id: str):
    return execute_operation("job.get", {"job_id": job_id}, OperationCaller.session(user))


def _cards(user: CurrentUser) -> list[Any]:
    listed = execute_operation("plugin_document.list", {"collection": "cards"}, OperationCaller.session(user))
    return listed.documents


def test_digest_job_runs_its_tool_and_saves_a_card(
    plugin_host: Any, new_user: Callable[[str], CurrentUser], dispatch: list[str]
) -> None:
    user = new_user()
    job_id = _start_job(user, "sample-kit.digest", {"words": ["alpha", "beta"]})
    assert dispatch == [job_id]

    plugin_tasks.run_plugin_task(job_id)

    job = _job(user, job_id)
    assert job.status == TaskStatus.COMPLETED
    assert job.progress == 100
    assert job.result["output"] == {"count": 2}
    assert job.current_step in {"alpha", "beta"}
    docs = _cards(user)
    assert len(docs) == 1
    doc = docs[0]
    assert (doc.plugin_id, doc.collection, doc.key, doc.title) == ("sample-kit", "cards", "digest", "digest")
    content = execute_operation("plugin_document.get", {"document_id": doc.id}, OperationCaller.session(user))
    assert content.markdown == "alpha beta"
    assert content.data == {"front": "alpha beta"}


def test_recipe_job_passes_the_first_step_result_to_the_next(
    plugin_host: Any, new_user: Callable[[str], CurrentUser], dispatch: list[str]
) -> None:
    user = new_user()
    job_id = _start_job(user, "sample-kit.build", {"topic": "entropy"})
    assert dispatch == [job_id]

    plugin_tasks.run_plugin_task(job_id)

    job = _job(user, job_id)
    assert job.status == TaskStatus.COMPLETED
    assert job.progress == 100
    assert job.result["output"] == {"final": "polished: entropy"}


def test_failing_tool_marks_job_failed_with_its_message(
    tmp_path: Path,
    make_plugin: MakePlugin,
    new_user: Callable[[str], CurrentUser],
    dispatch: list[str],
) -> None:
    make_plugin(
        tmp_path,
        "failing-kit",
        package={"skiplec": {"permissions": ["jobs:run"]}},
        server=FAILING_SERVER,
    )
    user = new_user()
    host.start(tmp_path, monitor=False)
    try:
        job_id = _start_job(user, "failing-kit.explode", {"count": 1})
        plugin_tasks.run_plugin_task(job_id)
        job = _job(user, job_id)
        assert job.status == TaskStatus.FAILED
        assert job.error_message == "The list is too long"
    finally:
        host.stop()


def test_dispatch_failure_fails_the_task_and_answers_503(
    plugin_host: Any, new_user: Callable[[str], CurrentUser], monkeypatch: pytest.MonkeyPatch
) -> None:
    user = new_user()

    def refuse_dispatch(*, task_id: str) -> None:
        raise RuntimeError("broker unreachable")

    monkeypatch.setattr(plugin_tasks, "dispatch_plugin_task", refuse_dispatch)

    with pytest.raises(OperationError) as caught:
        _start_job(user, "sample-kit.digest", {"words": ["alpha"]})
    assert (caught.value.code, caught.value.status_code) == ("unavailable", 503)
    assert str(caught.value.detail) == "Could not dispatch plugin task sample-kit.digest"
    tasks = task_manager.get_all_tasks(user.clerk_user_id)
    assert len(tasks) == 1
    task = next(iter(tasks.values()))
    assert task.status == TaskStatus.FAILED
    assert task.error_message == "Could not dispatch plugin task sample-kit.digest"


def test_cancel_stops_a_held_digest_and_rejects_later_writes(
    plugin_host: Any,
    sample: ModuleType,
    new_user: Callable[[str], CurrentUser],
    dispatch: list[str],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    user = new_user()
    hold = Hold(expected=1)
    sample.HOLD = hold
    writes: list[BaseException | None] = []
    original_put = sample._put_card

    def record_put(*args: Any, **kwargs: Any) -> Any:
        try:
            value = original_put(*args, **kwargs)
        except BaseException as exc:
            writes.append(exc)
            raise
        writes.append(None)
        return value

    monkeypatch.setattr(sample, "_put_card", record_put)
    job_id = _start_job(user, "sample-kit.digest", {"words": ["alpha"]})
    worker = threading.Thread(target=plugin_tasks.run_plugin_task, args=(job_id,))
    worker.start()
    try:
        assert hold.entered.wait(timeout=10)
        cancel = execute_operation("job.cancel", {"job_id": job_id}, OperationCaller.session(user))
        assert cancel.message
        assert _job(user, job_id).status == TaskStatus.CANCELLED
        worker.join(timeout=10)
        assert not worker.is_alive()
    finally:
        hold.set()

    _wait_for(lambda: bool(writes))
    failure = writes[0]
    assert isinstance(failure, Exception)
    assert (getattr(failure, "code", None), getattr(failure, "status", None)) == ("invalid_token", 401)
    job = _job(user, job_id)
    assert job.status == TaskStatus.CANCELLED
    assert _cards(user) == []


def test_disabling_plugin_cancels_that_users_running_job_and_leaves_another(
    plugin_host: Any,
    sample: ModuleType,
    new_user: Callable[[str], CurrentUser],
    dispatch: list[str],
) -> None:
    first = new_user("first")
    second = new_user("second")
    hold = Hold(expected=2)
    sample.HOLD = hold
    first_job = _start_job(first, "sample-kit.digest", {"words": ["first"]})
    second_job = _start_job(second, "sample-kit.digest", {"words": ["second"]})
    first_worker = threading.Thread(target=plugin_tasks.run_plugin_task, args=(first_job,))
    second_worker = threading.Thread(target=plugin_tasks.run_plugin_task, args=(second_job,))
    first_worker.start()
    second_worker.start()
    try:
        assert hold.entered.wait(timeout=10)
        execute_operation(
            "plugin.set_enabled",
            {"plugin_id": "sample-kit", "enabled": False},
            OperationCaller.session(first),
        )
        assert _job(first, first_job).status == TaskStatus.CANCELLED
        assert _job(second, second_job).status == TaskStatus.PROCESSING
    finally:
        hold.set()
        first_worker.join(timeout=10)
        second_worker.join(timeout=10)
    assert not first_worker.is_alive()
    assert not second_worker.is_alive()

    assert _job(first, first_job).status == TaskStatus.CANCELLED
    second_view = _job(second, second_job)
    assert second_view.status == TaskStatus.COMPLETED
    assert second_view.result["output"] == {"count": 1}
    assert _cards(first) == []
    docs = _cards(second)
    assert [(doc.key, doc.title) for doc in docs] == [("digest", "digest")]
    content = execute_operation("plugin_document.get", {"document_id": docs[0].id}, OperationCaller.session(second))
    assert content.markdown == "second"


def test_queued_job_fails_without_running_tools_when_plugin_is_disabled(
    plugin_host: Any,
    sample: ModuleType,
    new_user: Callable[[str], CurrentUser],
    dispatch: list[str],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    user = new_user()
    writes: list[Any] = []
    original_put = sample._put_card

    def record_put(*args: Any, **kwargs: Any) -> Any:
        writes.append("attempt")
        return original_put(*args, **kwargs)

    monkeypatch.setattr(sample, "_put_card", record_put)
    job_id = _start_job(user, "sample-kit.digest", {"words": ["alpha"]})
    with trash_store._transaction(independent=True) as tx:
        plugin_state.save_setting(tx, user.clerk_user_id, "sample-kit", False)

    plugin_tasks.run_plugin_task(job_id)

    job = _job(user, job_id)
    assert job.status == TaskStatus.FAILED
    assert job.error_message == "Plugin is disabled: sample-kit"
    assert job.result.get("output") is None
    assert writes == []
    assert _cards(user) == []


def test_read_only_token_cannot_start_a_job(plugin_host: Any, new_user: Callable[[str], CurrentUser]) -> None:
    user = new_user()
    created = create_personal_token(user, name="read-only", write_tier="read")
    caller = verify(created.token)
    assert caller is not None
    with pytest.raises(OperationError) as caught:
        execute_operation(
            "job.start",
            {"operation": "sample-kit.digest", "input": {"words": ["alpha"]}},
            caller,
        )
    assert (caught.value.status_code, caught.value.code) == (403, "forbidden")
    assert "read-only" in str(caught.value.detail)
    assert task_manager.get_all_tasks(user.clerk_user_id) == {}
