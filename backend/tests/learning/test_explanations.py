"""One charge per replacement, including after an object-store outage."""

from __future__ import annotations

import errno
import json
import os
import shutil
import subprocess
import time
from concurrent.futures import ThreadPoolExecutor
from dataclasses import replace
from datetime import UTC, datetime, timedelta
from functools import partial
from pathlib import Path
from threading import Barrier, Event
from types import SimpleNamespace
from unittest.mock import Mock, patch
from uuid import uuid4

import pytest

from app.core.config import settings
from app.gateway.errors import AgentProviderError, UpstreamError, UpstreamTimeoutError
from app.kernel import retention
from app.kernel.artifacts import get_artifact_store
from app.kernel.note_source import NoteText
from app.learning import explanations as explanations_module
from app.learning.explanations import (
    ExplanationUnavailableError,
    NoEarlierExplanationError,
    PointExplanations,
    PointGoneError,
)
from app.learning.model_call import ModelChoice, ModelReplyError, call_model
from app.learning.models import KnowledgeKind, KnowledgePoint, MasterySource
from app.llm.reply import TRUNCATED
from app.shared.path_helper import UniversalFileHandler, get_app_path


@pytest.fixture(autouse=True)
def instant_save_retries(monkeypatch):
    monkeypatch.setattr(
        "app.learning.explanations.time", SimpleNamespace(sleep=lambda _: None, monotonic=time.monotonic)
    )


@pytest.fixture
def point():
    now = datetime.now(UTC)
    return KnowledgePoint(
        id=str(uuid4()),
        clerk_user_id="learner",
        term="TLB",
        term_key="tlb",
        kind=KnowledgeKind.CONCEPT,
        definition="地址翻译缓存",
        mastery=0,
        mastery_source=MasterySource.COMPUTED,
        reset_at=None,
        review_step=0,
        next_review_at=None,
        created_at=now,
        updated_at=now,
    )


@pytest.fixture
def store(data_tmp_path):
    return PointExplanations(data_tmp_path.parent.name)


@pytest.fixture
def model():
    with patch("app.learning.explanations.call_model", return_value="  ```markdown\n **缓存** \n```\n") as call:
        yield call


@pytest.fixture
def explanation_keys(point, monkeypatch):
    state = SimpleNamespace(key=point.explanation_key, broken=False)

    class KeyStore:
        def explanation_key(self, clerk_user_id: str, point_id: str) -> str | None:
            if state.broken:
                raise RuntimeError("Knowledge store unavailable")
            return state.key

    monkeypatch.setattr("app.learning.knowledge_backend.get_knowledge_store", lambda: KeyStore())
    return state


@pytest.fixture
def explain(store, point, explanation_keys):
    return partial(
        store.explain,
        point.id,
        read_point=lambda: point,
        replaces=None,
        language=None,
        note=None,
        choose_model=Mock(return_value=ModelChoice("learner", "provider", "model")),
    )


def test_two_tabs_replacing_the_same_entry_share_one_call(explain, model):
    first = explain()
    model.reset_mock()
    ready = Barrier(2)

    def regenerate():
        ready.wait(timeout=5)
        return explain(replaces=first.id)

    with ThreadPoolExecutor(max_workers=2) as pool:
        futures = [pool.submit(regenerate) for _ in range(2)]
        a, b = (future.result(timeout=10) for future in futures)
    assert a == b and a.id != first.id
    model.assert_called_once()


def test_stale_replaces_skips_even_model_selection(explain, model):
    current = explain()
    choose = Mock()
    assert explain(replaces=None, choose_model=choose) == current
    assert explain(replaces=str(uuid4()), choose_model=choose) == current
    choose.assert_not_called()
    model.assert_called_once()


def test_retry_uploads_the_paid_result(point, store, explain, model, data_tmp_path, failing_storage):
    old = explain()
    model.reset_mock()
    replaces = old.id
    path = data_tmp_path.parent / "knowledge" / "explanations" / f"{point.explanation_key}.json"
    with (
        failing_storage("PutObject", path.name),
        patch.object(UniversalFileHandler, "write_checkpoint", wraps=UniversalFileHandler.write_checkpoint) as save,
        pytest.raises(ExplanationUnavailableError),
    ):
        explain(replaces=replaces)
    assert save.call_count == 3
    assert store.read(point) == old
    local = json.loads(UniversalFileHandler.read_local_copy(str(path)))
    assert local["revision"] == 2
    assert local["current"]["model"] == "model"
    recovered = explain(replaces=replaces)
    assert recovered.id == local["current"]["id"]
    assert store.read(point) == recovered
    model.assert_called_once()


def test_retry_reuses_a_copy_imported_from_the_old_checkout(
    point, store, explain, model, data_tmp_path, failing_storage, tmp_path,
):
    path = data_tmp_path.parent / "knowledge" / "explanations" / f"{point.explanation_key}.json"
    with failing_storage("PutObject", path.name), pytest.raises(ExplanationUnavailableError):
        explain()
    local = json.loads(UniversalFileHandler.read_local_copy(str(path)))
    data_root = Path(get_app_path())
    checkout = tmp_path / "checkout-data"
    checkout_file = checkout / path.resolve().relative_to(data_root.resolve())
    checkout_file.parent.mkdir(parents=True, exist_ok=True)
    shutil.copy2(path, checkout_file)
    path.unlink()
    marker = data_root / ".checkout-data-imported"
    marker.unlink(missing_ok=True)
    try:
        subprocess.run(
            ["bash", str(Path(__file__).resolve().parents[2] / "scripts" / "import_checkout_data.sh")],
            check=True,
            env={**os.environ, "CHECKOUT_DATA_SOURCE": str(checkout), "APP_DATA_TARGET": str(data_root)},
        )
        recovered = explain()
        assert recovered.id == local["current"]["id"]
        assert store.read(point) == recovered
        model.assert_called_once()
    finally:
        marker.unlink(missing_ok=True)


def test_read_failure_prevents_billing(point, explain, model, failing_storage):
    choose = Mock()
    with failing_storage("GetObject", f"{point.explanation_key}.json"), pytest.raises(ExplanationUnavailableError):
        explain(choose_model=choose)
    choose.assert_not_called()
    model.assert_not_called()


def test_no_space_prevents_billing_until_storage_recovers(point, store, explain, model):
    with (
        patch("app.shared.path_helper.tempfile.NamedTemporaryFile", side_effect=OSError(errno.ENOSPC, "No space")),
        pytest.raises(ExplanationUnavailableError),
    ):
        explain()
    model.assert_not_called()
    assert store.read(point) is None

    recovered = explain()
    assert store.read(point) == recovered
    model.assert_called_once()


def test_reservation_file_is_released_before_save(point, store, explain, model, data_tmp_path):
    staged_at_save: list[list[str]] = []
    original = UniversalFileHandler.write_checkpoint

    def observe(path: str, content: str) -> None:
        staged_at_save.append([name for name in os.listdir(os.path.dirname(path)) if name.startswith(".skiplec-")])
        original(path, content)

    with patch.object(UniversalFileHandler, "write_checkpoint", side_effect=observe):
        explain()

    assert staged_at_save == [[]]
    path = data_tmp_path.parent / "knowledge" / "explanations" / f"{point.explanation_key}.json"
    assert not [name for name in os.listdir(path.parent) if name.startswith(".skiplec-")]


@pytest.mark.parametrize("reply", [" \n", "```md\n \n```", "```\n```"])
def test_empty_reply_leaves_no_file(point, store, explain, model, reply):
    model.return_value = reply
    with pytest.raises(ModelReplyError):
        explain()
    assert store.read(point) is None
    assert not UniversalFileHandler.exists(store.path(point.explanation_key))


class _Gateway:
    def __init__(self, *replies):
        self.replies = list(replies)
        self.calls: list[dict] = []

    def generate_response(self, **kwargs):
        self.calls.append(kwargs)
        return self.replies.pop(0)


@pytest.mark.usefixtures("configured_platform_provider")
def test_a_truncated_reply_keeps_the_old_explanation(learner, teacher, knowledge, monkeypatch):
    point = knowledge.get_point(learner.clerk_user_id, teacher.point("TLB"))
    gateway = _Gateway(
        {"choices": [{"message": {"content": "Old explanation"}, "finish_reason": "stop"}]},
        {"choices": [{"message": {"content": "Half an explanation"}, "finish_reason": "length"}]},
    )
    monkeypatch.setattr("app.gateway.service.get_chat_service", lambda *args, **kwargs: gateway)
    store = PointExplanations(learner.username)
    first = store.explain(
        point.id,
        read_point=lambda: point,
        replaces=None,
        language=None,
        note=None,
        choose_model=lambda: ModelChoice(learner.clerk_user_id, "builtin", "gpt-4o-mini"),
    )

    response = learner.client().post(
        f"/api/knowledge/points/{point.id}/explanation", json={"replaces": first.id}
    )

    assert (response.status_code, response.json()["detail"]) == (502, TRUNCATED)
    assert store.read(point) == first
    assert len(gateway.calls) == 2


def test_summary_is_the_first_paragraph(explain, model):
    model.return_value = "First paragraph.\nStill first.\n\nSecond paragraph."

    assert explain().summary == "First paragraph.\nStill first."


def test_summary_skips_a_leading_heading(explain, model):
    model.return_value = "# 标题\n\n标题后的第一段。\n\n第二段。"

    assert explain().summary == "标题后的第一段。"


@pytest.mark.parametrize("heading", ["**怎么用**", "__How to use it__"])
def test_summary_skips_a_bold_heading_line_and_keeps_a_bold_lead_in(explain, model, heading):
    model.return_value = f"{heading}\n\n**缓存**是最近读过的数据。\n\n第二段。"

    assert explain().summary == "**缓存**是最近读过的数据。"


def test_bold_heading_lines_are_saved_as_their_own_paragraphs(explain, model):
    model.return_value = "是什么。\n\n**怎么用**  \n**缓存**先查。\n\n**例子**\n\n读两次。"

    assert explain().text == "是什么。\n\n**怎么用**\n\n**缓存**先查。\n\n**例子**\n\n读两次。"


@pytest.mark.parametrize(
    ("definition", "expected", "absent"),
    [
        ("地址翻译缓存", "读者已经看到 definition 里的定义，从用法写起，不复述定义。", "首行直接写正文"),
        ("  ", "首行直接写正文，用一两句话说清它是什么，单独成段。", "读者已经看到 definition 里的定义"),
    ],
)
def test_prompt_starts_from_usage_when_a_definition_exists(point, explain, model, definition, expected, absent):
    explain(read_point=lambda: replace(point, definition=definition))
    system = model.call_args.args[1][0]["content"]
    assert expected in system and absent not in system


@pytest.mark.parametrize(
    ("language", "expected", "absent"),
    [
        ("zh", ["只用中文", "200–300 字", "**怎么用** 和 **例子**"], "How to use it"),
        ("en", ["只用英文", "120–200 词", "**How to use it** 和 **Example**"], "怎么用**"),
    ],
)
def test_prompt_names_only_the_requested_language(explain, model, language, expected, absent):
    explain(language=language)
    system = model.call_args.args[1][0]["content"]
    assert all(text in system for text in expected)
    assert absent not in system


def test_restore_swaps_versions_and_retries_are_idempotent(point, store, explain, model):
    first = explain()
    assert first.text == "**缓存**"
    assert not first.stale and not first.has_previous
    with pytest.raises(NoEarlierExplanationError):
        store.restore(point.id, read_point=lambda: point, replaces=first.id)
    model.return_value = "New"
    second = explain(replaces=first.id)
    assert second.has_previous and second.text == "New"
    restored = store.restore(point.id, read_point=lambda: point, replaces=second.id)
    assert restored == first.model_copy(update={"has_previous": True})
    assert store.restore(point.id, read_point=lambda: point, replaces=second.id) == restored
    assert store.restore(point.id, read_point=lambda: point, replaces=first.id) == second
    assert store.read(point) == second
    assert model.call_count == 2


def test_restore_walks_every_earlier_version_and_returns_to_latest(point, store, explain, model):
    first = explain()
    model.return_value = "B"
    second = explain(replaces=first.id)
    model.return_value = "C"
    third = explain(replaces=second.id)
    assert second.has_previous and third.has_previous

    texts: list[str] = []
    current = third
    for _ in range(3):
        current = store.restore(point.id, read_point=lambda: point, replaces=current.id)
        texts.append(current.text)

    assert texts == ["B", first.text, "C"]
    assert store.read(point) == current


@pytest.fixture
def history(learner, teacher, knowledge, model):
    point = knowledge.get_point(learner.clerk_user_id, teacher.point("TLB"))
    store = PointExplanations(learner.username)
    generate = partial(
        store.explain, point.id, read_point=lambda: point, language=None, note=None,
        choose_model=lambda: ModelChoice(learner.clerk_user_id, "provider", "model"),
    )
    first = generate(replaces=None)
    current = generate(replaces=first.id)
    return store, point, current, generate


def test_retention_expires_idle_history_in_one_write(learner, history):
    store, point, current, generate = history
    latest = generate(replaces=current.id)
    path = store.path(point.explanation_key)
    before = UniversalFileHandler.read_file(path, strict=True)
    expires = datetime.fromisoformat(latest.created_at) + timedelta(days=7)
    with patch.object(UniversalFileHandler, "write_file", wraps=UniversalFileHandler.write_file) as save:
        outcome = retention.run_retention(username=learner.username, now=expires)
    after = UniversalFileHandler.read_file(path, strict=True)
    assert outcome.pruned_versions == 2
    assert outcome.freed_bytes == len(before.encode()) - len(after.encode()) > 0
    assert json.loads(after)["revision"] == 4
    save.assert_called_once()
    assert store.read(point) == latest.model_copy(update={"has_previous": False})


@pytest.fixture
def note_versions(learner, history):
    artifacts = get_artifact_store()
    workspace = f"users/{learner.username}/tasks/note"
    try:
        old = artifacts.put_text(workspace, "note.final", "main", "original")
        head = artifacts.put_text(workspace, "note.final", "main", "edited")
        yield old, head
    finally:
        artifacts.delete_workspaces([workspace])


@pytest.mark.parametrize("explanation_first", [True, False])
def test_retention_quota_compares_note_and_explanation_by_replacement(learner, history, note_versions, explanation_first):
    store, point, current, _ = history
    old, head = note_versions
    path = store.path(point.explanation_key)
    document = json.loads(UniversalFileHandler.read_file(path, strict=True))
    offset = timedelta(hours=-1 if explanation_first else 1)
    document["earlier"][0]["replaced_at"] = (datetime.now(UTC) + offset).isoformat()
    UniversalFileHandler.write_checkpoint(path, json.dumps(document))
    earlier, complete = store.list_earlier(learner.clerk_user_id)
    assert complete and len(earlier) == 1
    usage = earlier[0].size + len(b"original")
    before = UniversalFileHandler.getsize(path)
    outcome = retention.run_retention(
        username=learner.username, clerk_user_id=learner.clerk_user_id, quota_bytes=usage - 1,
    )
    assert outcome.pruned_versions == 1
    assert outcome.remaining_bytes == (len(b"original") if explanation_first else earlier[0].size)
    assert outcome.freed_bytes == (before - UniversalFileHandler.getsize(path) if explanation_first else len(b"original"))
    assert store.read(point) == current.model_copy(update={"has_previous": not explanation_first})
    remaining = {row.id for row in get_artifact_store().list_artifacts([old.workspace])}
    assert remaining == ({old.id, head.id} if explanation_first else {head.id})


@pytest.mark.parametrize("failure", ["scandir", "ListObjectsV2", "GetObject", "prune_read", "PutObject", "ENOSPC"])
def test_retention_pauses_quota_until_explanation_recovers(
    learner, history, note_versions, failing_storage, failure, monkeypatch,
):
    store, point, current, _ = history
    old, head = note_versions
    artifacts = get_artifact_store()
    if failure == "scandir":
        monkeypatch.setattr("app.shared.storage_utils.use_object_storage", lambda: False)
        monkeypatch.setattr("app.shared.path_helper.use_object_storage", lambda: False)
        scan = os.scandir
        failed = False

        def fail_once(path):
            nonlocal failed
            if path == store._directory and not failed:
                failed = True
                raise OSError(errno.EIO, "Scan failed")
            return scan(path)

        fault = patch("os.scandir", side_effect=fail_once)
    elif failure == "ENOSPC":
        fault = patch(
            "app.shared.path_helper.tempfile.NamedTemporaryFile", side_effect=OSError(errno.ENOSPC, "No space"),
        )
    elif failure == "prune_read":
        fault = failing_storage("GetObject", f"{point.explanation_key}.json", skip=2)
    else:
        suffix = "knowledge/explanations/" if failure == "ListObjectsV2" else f"{point.explanation_key}.json"
        fault = failing_storage(failure, suffix)
    usage = len(b"original") + store.list_earlier(learner.clerk_user_id)[0][0].size
    sweep = partial(
        retention.run_retention, username=learner.username, clerk_user_id=learner.clerk_user_id,
        quota_bytes=usage - 1,
    )
    with fault:
        paused = sweep()
    assert store.read(point) == current
    assert {row.id for row in artifacts.list_artifacts([old.workspace])} == {old.id, head.id}
    assert paused.pruned_versions == 0
    assert paused.remaining_bytes == (None if failure in ("GetObject", "ListObjectsV2") else usage)

    retried = sweep()
    assert retried.pruned_versions == 1 and retried.remaining_bytes == len(b"original")
    assert store.read(point) == current.model_copy(update={"has_previous": False})
    assert {row.id for row in artifacts.list_artifacts([old.workspace])} == {old.id, head.id}


def test_pruning_an_earlier_explanation_shrinks_the_trashed_point(learner, history, knowledge):
    store, point, current, _ = history
    path = store.path(point.explanation_key)
    document = json.loads(UniversalFileHandler.read_file(path, strict=True))
    document["earlier"][0]["replaced_at"] = (datetime.now(UTC) - timedelta(hours=1)).isoformat()
    UniversalFileHandler.write_checkpoint(path, json.dumps(document))
    assert knowledge.delete_point(point.clerk_user_id, point.id)
    size = UniversalFileHandler.getsize(path)
    sweep = partial(
        retention.run_retention, username=learner.username, clerk_user_id=learner.clerk_user_id,
    )
    assert sweep(quota_bytes=size).remaining_bytes == size
    result = sweep(quota_bytes=size - 1)
    assert (result.pruned_versions, result.purged_trash) == (1, 0)
    assert result.remaining_bytes == UniversalFileHandler.getsize(path) == size - result.freed_bytes
    assert store.read(point) == current.model_copy(update={"has_previous": False})


def test_retention_corrupt_explanation_allows_note_quota_cleanup(learner, history, note_versions):
    store, point, _, _ = history
    old, head = note_versions
    path = store.path(point.explanation_key)
    UniversalFileHandler.write_checkpoint(path, "{")
    outcome = retention.run_retention(
        username=learner.username, clerk_user_id=learner.clerk_user_id,
        quota_bytes=len(b"original") - 1,
    )
    assert outcome.pruned_versions == 1
    assert {row.id for row in get_artifact_store().list_artifacts([old.workspace])} == {head.id}
    assert UniversalFileHandler.read_file(path, strict=True) == "{"


def test_workspace_retention_leaves_explanations_to_account_cleanup(learner, history):
    store, point, current, _ = history
    retention.run_retention(
        username=learner.username, workspace=f"users/{learner.username}/tasks/note",
        quota_bytes=0, now=datetime.now(UTC) + timedelta(days=8),
    )
    assert store.read(point) == current


def test_retention_isolates_corrupt_file_and_includes_trashed_points(learner, history, teacher, knowledge):
    store, point, current, _ = history
    broken = knowledge.get_point(learner.clerk_user_id, teacher.point("broken"))
    path = store.path(broken.explanation_key)
    UniversalFileHandler.write_checkpoint(path, "{")
    assert knowledge.delete_point(point.clerk_user_id, point.id)
    outcome = retention.run_retention(
        username=learner.username, clerk_user_id=point.clerk_user_id, now=datetime.now(UTC) + timedelta(days=8),
        purge_trash_age=False,
    )
    assert outcome.pruned_versions == 1
    assert store.read(point) == current.model_copy(update={"has_previous": False})
    assert UniversalFileHandler.read_file(path, strict=True) == "{"


def test_retention_sweep_includes_accounts_with_only_explanations(learner, history):
    store, point, current, _ = history
    assert not get_artifact_store().list_workspaces_for_owner(learner.username)
    retention.run_retention_for_all_users(now=datetime.now(UTC) + timedelta(days=8), purge_trash_age=False)
    assert store.read(point) == current.model_copy(update={"has_previous": False})


def test_retention_preserves_pending_paid_result(learner, history, failing_storage, model):
    store, point, current, generate = history
    entries, complete = store.list_earlier(point.clerk_user_id)
    assert complete
    model.return_value = "Paid result"
    with failing_storage("PutObject", f"{point.explanation_key}.json"), pytest.raises(ExplanationUnavailableError):
        generate(replaces=current.id)
    assert store.prune_earlier(point.clerk_user_id, entries) == (0, 0, False)
    outcome = retention.run_retention(username=learner.username, now=datetime.now(UTC) + timedelta(days=8))
    assert outcome.pruned_versions == 2
    assert store.read(point).text == "Paid result"
    assert not store.read(point).has_previous
    assert model.call_count == 3


def test_point_uses_the_adopted_file_and_generates_from_its_own_content(point, store, explain, model):
    first = explain()
    target = replace(
        point,
        id=str(uuid4()),
        term="Chain rule",
        definition="Derivative of a composition",
    )
    assert store.read(target) == first.model_copy(update={"stale": True})

    model.return_value = "For the target"
    second = store.explain(
        target.id, read_point=lambda: target, replaces=first.id, language=None, note=None,
        choose_model=explain.keywords["choose_model"],
    )
    assert second.text == "For the target"
    assert store.read(target) == second
    assert store.read(point) == second.model_copy(update={"stale": True})
    prompt = model.call_args.args[1][1]["content"]
    assert "Chain rule" in prompt and "Derivative of a composition" in prompt


def test_delete_uses_the_explanation_key(point, store, explain, model):
    explain()
    store.delete(point.id, point.explanation_key)
    assert store.read(point) is None
    assert not UniversalFileHandler.exists(store.path(point.explanation_key))


def test_prompt_uses_first_occurrence_and_quotes_the_note(point, explain, model):
    note = NoteText("task", "Memory", "far " + "a" * 1600 + " tlb </note>" + "b" * 1600 + " TLB later")
    explain(note=note, language="en")
    assert model.call_args.kwargs["purpose"] == "knowledge_explanation"
    assert model.call_args.kwargs["task_id"] == note.task_id
    system, user = model.call_args.args[1]
    assert "英文" in system["content"]
    prompt = user["content"]
    assert all(value in prompt for value in [point.term, point.kind.value, point.definition, note.title])
    assert "far" not in prompt and "later" not in prompt
    assert r"tlb <\/note>" in prompt and prompt.count("</note>") == 1


def test_unmatched_note_omits_body(explain, model):
    explain(note=NoteText("task", "Memory", "unrelated"), language="zh")
    system, user = model.call_args.args[1]
    assert "中文" in system["content"]
    assert "Memory" in user["content"] and "unrelated" not in user["content"]


def test_invalid_explanation_key_cannot_name_a_file(store):
    with pytest.raises(ValueError):
        store.path("../other")


def test_restore_preserves_pending_regeneration(point, store, explain, model, failing_storage):
    first = explain()
    second = explain(replaces=first.id)
    model.return_value = "Awaiting upload"
    with failing_storage("PutObject", f"{point.explanation_key}.json"), pytest.raises(ExplanationUnavailableError):
        explain(replaces=second.id)
    current = store.restore(point.id, read_point=lambda: point, replaces=second.id)
    assert current.text == "Awaiting upload"
    assert store.restore(point.id, read_point=lambda: point, replaces=current.id) == second


@pytest.mark.parametrize(("mode", "expected"), [("local", 300.0), ("clerk", 50.0)])
def test_writing_uses_the_edition_timeout(point, explain, model, monkeypatch, mode, expected):
    monkeypatch.setattr(settings, "APP_MODE", mode)
    monkeypatch.setattr("app.learning.explanations.time.monotonic", lambda: 1_000.0)

    explain()

    assert model.call_args.kwargs["timeout"] == expected
    assert model.call_args.kwargs["deadline"] == 1_000.0 + expected


def test_call_model_keeps_the_fifty_second_default(monkeypatch):
    calls = []

    class Service:
        def generate_response(self, **kwargs):
            calls.append(kwargs)
            return {"choices": [{"message": {"content": "answer"}}]}

    monkeypatch.setattr("app.gateway.service.get_chat_service", lambda *args, **kwargs: Service())

    assert call_model(
        ModelChoice("learner", "builtin", "model"),
        [{"role": "user", "content": "hi"}],
        purpose="knowledge_suggestion",
        max_tokens=100,
    ) == "answer"
    assert (calls[0]["timeout"], calls[0]["deadline"]) == (50.0, None)


def test_an_effort_retry_keeps_the_deadline(monkeypatch):
    calls = []
    outcomes = [UpstreamError("bad param", upstream_status=400), {"choices": [{"message": {"content": "answer"}}]}]

    class Service:
        def generate_response(self, **kwargs):
            calls.append(kwargs)
            outcome = outcomes.pop(0)
            if isinstance(outcome, Exception):
                raise outcome
            return outcome

    monkeypatch.setattr("app.gateway.service.get_chat_service", lambda *args, **kwargs: Service())

    result = call_model(
        ModelChoice("learner", "builtin", "glm-5.3-flash"),
        [{"role": "user", "content": "hi"}],
        purpose="knowledge_suggestion",
        max_tokens=100,
        timeout=300.0,
        deadline=1_234.0,
    )

    assert result == "answer"
    assert [call["timeout"] for call in calls] == [300.0, 300.0]
    assert [call["deadline"] for call in calls] == [1_234.0, 1_234.0]
    assert "reasoning_effort" in calls[0] and "reasoning_effort" not in calls[1]


def test_an_external_agent_timeout_is_reported_as_an_upstream_timeout(point, explain, model):
    model.side_effect = AgentProviderError("timeout", "The agent run timed out", provider="claude", call_id="call-1")

    with pytest.raises(UpstreamTimeoutError) as caught:
        explain()

    assert caught.value.status_code == 504
    assert caught.value.code == "upstream_timeout"
    assert caught.value.message == "Upstream request timed out"
    assert caught.value.call_id == "call-1"


def test_restoring_an_earlier_version_while_writing_keeps_every_version(point, store, explain, model):
    first = explain()
    model.return_value = "Second"
    second = explain(replaces=first.id)
    started, release = Event(), Event()

    def during(*args, **kwargs):
        started.set()
        assert release.wait(30)
        return "Third"

    model.side_effect = during
    with ThreadPoolExecutor(2) as pool:
        pending = pool.submit(explain, replaces=second.id)
        assert started.wait(30)
        restored = pool.submit(
            store.restore, point.id, read_point=lambda: point, replaces=second.id
        ).result(timeout=5)
        assert restored.text == first.text
        release.set()
        third = pending.result(30)

    assert third.text == "Third" and third.has_previous
    document = json.loads(UniversalFileHandler.read_file(store.path(point.explanation_key), strict=True))
    assert document["current"]["text"] == "Third"
    assert [item["text"] for item in document["earlier"]] == [first.text, "Second"]


def test_permanent_deletion_while_writing_removes_the_result(point, store, explain, model, explanation_keys):
    first = explain()
    started, release = Event(), Event()

    def during(*args, **kwargs):
        started.set()
        assert release.wait(30)
        return "Paid"

    model.side_effect = during
    with ThreadPoolExecutor(2) as pool:
        pending = pool.submit(explain, replaces=first.id)
        assert started.wait(30)
        explanation_keys.key = None
        pool.submit(store.delete, point.id, point.explanation_key).result(timeout=5)
        assert not UniversalFileHandler.exists(store.path(point.explanation_key))
        release.set()
        with pytest.raises(PointGoneError):
            pending.result(30)

    assert not UniversalFileHandler.exists(store.path(point.explanation_key))


@pytest.mark.parametrize("failure", ["key", "load", "lock"])
def test_a_paid_result_is_saved_when_the_save_path_fails(
    point, store, explain, model, explanation_keys, monkeypatch, failure
):
    first = explain()
    model.reset_mock()
    broken = Event()

    def during(*args, **kwargs):
        broken.set()
        return "Fresh"

    model.side_effect = during
    if failure == "key":
        explanation_keys.broken = True
    elif failure == "load":
        original_load = explanations_module._load

        def load(path, *, local=False):
            if broken.is_set():
                raise ExplanationUnavailableError("Storage unavailable")
            return original_load(path, local=local)

        monkeypatch.setattr("app.learning.explanations._load", load)
    else:
        real_held_lock = explanations_module.held_lock
        calls: list[str] = []

        def held_lock(name, **kwargs):
            calls.append(name)
            if len(calls) > 1:
                raise RuntimeError("Lock unavailable")
            return real_held_lock(name, **kwargs)

        monkeypatch.setattr("app.learning.explanations.held_lock", held_lock)

    saved = explain(replaces=first.id)

    assert saved.text == "Fresh" and saved.has_previous
    explanation_keys.broken = False
    broken.clear()
    assert store.read(point) == saved
