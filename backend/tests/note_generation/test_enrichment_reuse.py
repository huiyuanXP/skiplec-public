"""Enrichment retries and transcript edits call only the affected model work.

The gateway writes real usage events; only the upstream protocol call is replaced.
"""

import json
import re
import shutil
from collections import Counter
from datetime import UTC, datetime
from pathlib import Path

import pytest
from sqlmodel import Session, delete, select

from app.core.config import settings
from app.core.db import engine
from app.core.db_models import AuthUser, TokenTransaction, UsageEvent
from app.document_parsing import transcript_pipeline
from app.gateway import endpoints as gateway_endpoints
from app.gateway import protocols
from app.gateway.billing import TokenUsage, charge_for
from app.gateway.errors import UpstreamError
from app.kernel.artifacts import get_artifact_store, workspace_for_task_folder
from app.note_generation.enrichment.pipeline import EnrichmentFailed, load_enrich_inputs
from app.note_generation.enrichment.sections import split_note
from app.shared.path_helper import UniversalFileHandler
from tests.note_generation.test_enrichment import enrich

MODEL = "claude-opus-5-5"
PROMPT_TOKENS = 1_000
COMPLETION_TOKENS = 200

SPAN = '<span data-citation="" data-hash="ab1234c5" data-page="{p}" data-label="p.{p}"></span>'

NOTE = (
    "# EX1001-L2 Markov\n\n"
    "Intro paragraph before any chapter.\n\n"
    "## 一、Markov 基础\n\n"
    f"Markov chain is memoryless.{SPAN.format(p=3)}\n\n"
    "```python\n## not a heading inside code\n```\n\n"
    "---\n\n"
    "## 二、Poisson 分布\n\n"
    f"$$P(X=x)=e^{{-\\lambda}}$$ {SPAN.format(p=4)}\n\n"
    "![](frames/frame_01_30.jpg)\n"
)

VTT = (
    "WEBVTT\n\n"
    "00:00:05.000 --> 00:00:20.000\nToday we talk about Markov chains, they are memoryless.\n\n"
    "00:02:00.000 --> 00:02:30.000\nThis memoryless property will be on the midterm, remember it.\n\n"
    "00:05:00.000 --> 00:05:40.000\nPoisson counts arrivals in a fixed interval, for example web requests.\n\n"
    "00:09:00.000 --> 00:09:20.000\nAdmin: the project deadline moved to week 10.\n"
)

ALIGNMENT = {
    "chapters": [
        {"id": 1, "ranges": [{"start": "00:00", "end": "03:00"}]},
        {"id": 2, "ranges": [{"start": "04:30", "end": "06:00"}]},
    ],
    "extra": [{"start": "08:50", "end": "09:30"}],
}

NOW = datetime(2026, 11, 1, 8, 30, 0, tzinfo=UTC)


class Upstream:
    """Stands in for the model API and records which enrichment request each call served."""

    def __init__(self):
        self.chapters = split_note(NOTE).chapters
        self.calls: list[str] = []
        self.succeeded: list[str] = []
        self.fail: set[str] = set()

    def complete(self, endpoint, messages, *, call_id=None, extra=None, **kwargs):
        user = messages[-1]["content"]
        if extra and "response_format" in extra:
            label, content = "align", json.dumps(ALIGNMENT)
        else:
            chapter = next((c for c in self.chapters if c.text.strip() in user), None)
            if chapter is not None:
                label = f"chapter:{chapter.index}"
                stamp = re.search(r"\[(\d\d:\d\d)\]", user).group(1)
                content = f"{chapter.text.strip()}\n\n> **[{stamp}] 老师强调**：这一点会考。"
            else:
                label = "extra"
                content = "## 课堂补充\n\n> **[09:00] 课堂补充**：项目截止日期改到第 10 周。"
        self.calls.append(label)
        if label in self.fail:
            raise UpstreamError("Upstream returned HTTP 503", upstream_status=503, call_id=call_id)
        self.succeeded.append(label)
        return {
            "choices": [{"message": {"role": "assistant", "content": content}, "finish_reason": "stop"}],
            "usage": {
                "prompt_tokens": PROMPT_TOKENS,
                "completion_tokens": COMPLETION_TOKENS,
                "total_tokens": PROMPT_TOKENS + COMPLETION_TOKENS,
            },
        }


def _task(folder: Path) -> str:
    (folder / "EX1001-L2.md").write_text(NOTE, encoding="utf-8")
    (folder / "slides_img").mkdir()
    (folder / "slides_img" / "all_pages.json").write_text(
        json.dumps({f"ab1234c5_{p:03d}": {"detailed_markdown": f"# Slide {p}\n\nslide {p} text"} for p in (3, 4)}),
        encoding="utf-8",
    )
    (folder / "transcription.vtt").write_text(VTT, encoding="utf-8")
    return str(folder)


def _clear_usage(clerk_id: str) -> None:
    with Session(engine) as session:
        session.exec(delete(UsageEvent).where(UsageEvent.clerk_user_id == clerk_id))
        session.exec(delete(TokenTransaction).where(TokenTransaction.clerk_user_id == clerk_id))
        session.commit()


def _set_balance(clerk_id: str, balance: float) -> None:
    with Session(engine) as session:
        user = session.exec(select(AuthUser).where(AuthUser.clerk_user_id == clerk_id)).one()
        user.token_balance = balance
        session.add(user)
        session.commit()


@pytest.fixture
def upstream(monkeypatch, configured_platform_provider):
    stub = Upstream()
    monkeypatch.setattr(settings, "APP_MODE", "clerk")
    monkeypatch.setattr(
        gateway_endpoints, "validate_provider_base_url", lambda base_url: base_url
    )
    monkeypatch.setattr(protocols, "openai_chat_complete", stub.complete)
    return stub


@pytest.fixture
def account(authenticated_client_with_user):
    _client, username = authenticated_client_with_user
    clerk_id = f"clerk_{username}"
    _clear_usage(clerk_id)
    _set_balance(clerk_id, 1000)
    yield clerk_id
    _clear_usage(clerk_id)


@pytest.fixture
def folder(tmp_path):
    task = _task(tmp_path)
    yield task
    shutil.rmtree(task, ignore_errors=True)
    get_artifact_store().delete_workspaces([workspace_for_task_folder(task)])


def _enrich(folder: str, clerk_id: str, *, save_note, job_id: str):
    return enrich(
        folder,
        "EX1001-L2.md",
        MODEL,
        inputs=load_enrich_inputs(folder),
        save_note=save_note,
        job_id=job_id,
        clerk_user_id=clerk_id,
        retry_wait=0,
        now=NOW,
    )


def _usage(clerk_id: str) -> tuple[list[UsageEvent], list[TokenTransaction]]:
    with Session(engine) as session:
        events = session.exec(select(UsageEvent).where(UsageEvent.clerk_user_id == clerk_id)).all()
        ledger = session.exec(select(TokenTransaction).where(TokenTransaction.clerk_user_id == clerk_id)).all()
    return list(events), list(ledger)


def _assert_successful_calls_are_paid(
    clerk_id: str, upstream: Upstream, expected_task_ids: list[str]
) -> tuple[list[UsageEvent], list[UsageEvent]]:
    price = float(charge_for(MODEL, TokenUsage(input_tokens=PROMPT_TOKENS, output_tokens=COMPLETION_TOKENS)))
    assert price > 0
    events, ledger = _usage(clerk_id)
    successes = [e for e in events if e.status == "success"]
    failures = [e for e in events if e.status != "success"]
    assert len(events) == len(upstream.calls)
    assert len(successes) == len(upstream.succeeded)
    assert sorted(e.task_id for e in successes) == sorted(expected_task_ids)
    assert [round(float(e.amount), 6) for e in successes] == pytest.approx([round(price, 6)] * len(successes))
    assert [float(e.amount) for e in failures] == [0.0] * len(failures)
    assert len(ledger) == len(successes)
    assert {row.transaction_type for row in ledger} == {"note_generation"}
    assert [round(float(row.amount), 6) for row in ledger] == pytest.approx([-round(price, 6)] * len(ledger))
    return successes, failures


def test_retry_calls_only_the_chapter_that_failed_and_never_pays_twice(account, folder, upstream):
    upstream.fail = {"chapter:2", "extra"}
    saved: list[str] = []

    with pytest.raises(EnrichmentFailed, match="provider failed"):
        _enrich(folder, account, save_note=saved.append, job_id="job-1")

    assert saved == []
    assert (Path(folder) / "EX1001-L2.md").read_text(encoding="utf-8") == NOTE
    assert Counter(upstream.calls) == {"align": 1, "chapter:1": 1, "chapter:2": 3, "extra": 3}
    assert Counter(upstream.succeeded) == {"align": 1, "chapter:1": 1}
    first_calls = len(upstream.calls)
    first_succeeded = len(upstream.succeeded)

    upstream.fail.clear()
    result = _enrich(folder, account, save_note=saved.append, job_id="job-2")

    retry_calls = upstream.calls[first_calls:]
    retry_succeeded = upstream.succeeded[first_succeeded:]
    assert Counter(retry_calls) == {"chapter:2": 1, "extra": 1}
    assert Counter(retry_succeeded) == {"chapter:2": 1, "extra": 1}
    assert Counter(upstream.calls)["align"] == 1
    assert Counter(upstream.calls)["chapter:1"] == 1
    assert len(saved) == 1
    assert result.manifest.job_id == "job-2"
    assert "> **[00:05] 老师强调**" in saved[0]
    assert "> **[05:00] 老师强调**" in saved[0]
    assert saved[0].rstrip().endswith("项目截止日期改到第 10 周。")

    successes, failures = _assert_successful_calls_are_paid(
        account, upstream, ["job-1", "job-1", "job-2", "job-2"]
    )
    assert len(successes) == 4
    assert len(failures) == 6
    assert {event.task_id for event in failures} == {"job-1"}


def test_editing_one_transcript_line_recomputes_alignment_and_that_chapter_only(account, folder, upstream):
    def failing_save(_markdown: str) -> None:
        raise RuntimeError("storage down")

    with pytest.raises(EnrichmentFailed, match="storage down"):
        _enrich(folder, account, save_note=failing_save, job_id="job-1")

    assert (Path(folder) / "EX1001-L2.md").read_text(encoding="utf-8") == NOTE
    assert Counter(upstream.calls) == {"align": 1, "chapter:1": 1, "chapter:2": 1, "extra": 1}
    enrich_dir = Path(folder) / "note_parts" / "enrich"
    for name in ("align.json", "ch_01.md", "ch_02.md", "extra.md"):
        assert (enrich_dir / name).exists(), name
    first_calls = len(upstream.calls)
    first_succeeded = len(upstream.succeeded)

    transcript_path = Path(folder) / "transcription.vtt"
    original_vtt = transcript_path.read_text(encoding="utf-8")
    edited_vtt = original_vtt.replace(
        "Poisson counts arrivals in a fixed interval, for example web requests.",
        "Poisson counts arrivals at a constant rate, for example web requests.",
    )
    assert edited_vtt != original_vtt
    assert UniversalFileHandler.write_file(str(transcript_path), edited_vtt)
    transcript_pipeline._record_transcript(folder, str(transcript_path))

    saved: list[str] = []
    result = _enrich(folder, account, save_note=saved.append, job_id="job-2")

    assert upstream.calls[first_calls:] == ["align", "chapter:2"]
    assert upstream.succeeded[first_succeeded:] == ["align", "chapter:2"]
    assert len(saved) == 1
    assert result.manifest.job_id == "job-2"
    assert "> **[00:05] 老师强调**" in saved[0]
    assert "> **[05:00] 老师强调**" in saved[0]
    assert saved[0].rstrip().endswith("项目截止日期改到第 10 周。")

    successes, failures = _assert_successful_calls_are_paid(account, upstream, ["job-1"] * 4 + ["job-2"] * 2)
    assert len(successes) == 6
    assert failures == []


def test_the_completed_manifest_is_announced_before_the_note_is_saved(account, folder, upstream):
    events: list[tuple] = []

    def before_save(markdown, manifest):
        events.append(("before_save", markdown, manifest.status, manifest.usage.output_tokens))

    def save(markdown):
        events.append(("save", markdown))

    result = enrich(
        folder,
        "EX1001-L2.md",
        MODEL,
        inputs=load_enrich_inputs(folder),
        save_note=save,
        job_id="job-1",
        clerk_user_id=account,
        retry_wait=0,
        now=NOW,
        before_save=before_save,
    )

    assert [event[0] for event in events] == ["before_save", "save"]
    assert events[0][1] == events[1][1] == result.markdown
    assert events[0][2] == "completed"
    assert events[0][3] == result.manifest.usage.output_tokens
    assert events[0][3] > 0
