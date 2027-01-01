"""A single failed registration must preserve paid work, current inputs and completion semantics."""

import hashlib
import json
import re
import shutil
from collections import Counter
from pathlib import Path

import pytest

from app.auth.dependencies import CurrentUser
from app.document_parsing import enrichment_job, recording_processor, slides_processor, transcript_pipeline
from app.document_parsing.task_service import TaskStatus, TaskType, task_manager
from app.document_parsing.task_specs import RecordingSpec
from app.gateway import protocols
from app.kernel import recipe_runner
from app.kernel.artifact_legacy import ensure_task_artifacts, record_note_final
from app.kernel.artifacts import get_artifact_store, workspace_for_task_folder
from app.kernel.operations import OperationCaller, OperationError, execute_operation
from app.note_generation import step_jobs
from app.note_generation.chaptered.models import Usage
from app.note_generation.stepwise import pipeline
from app.shared.path_helper import UniversalFileHandler as Files
from app.shared.user_paths import resolve_user_task_folder
from app.transcription.chunks import Transcript
from tests.document_parsing import test_image_metering as metering
from tests.note_generation import test_enrich_operation as enrichment
from tests.note_generation import test_step_jobs as jobs
from tests.notes import test_stepwise_regenerate_api as regen

account, upstream = metering.account, metering.upstream
created, dispatch, enrich_dispatch = regen.created, jobs.dispatch, enrichment.dispatch
MODEL = metering.MODEL


def _markers(text):
    return " ".join(sorted(set(re.findall(r"(?:OLD|NEW)_[A-Za-z0-9]+", text))))


class PaidCalls:
    """Count model inputs by content across different task ids and scratch paths."""

    def __init__(self):
        self.inputs = Counter()
        self.prompts = []
        self.enrich = enrichment.FakeLLM(enrichment.ALIGNMENT)

    def record(self, stage, value):
        data = json.dumps(value, sort_keys=True, ensure_ascii=False)
        digest = hashlib.sha256(data.encode()).hexdigest()
        self.inputs[stage, digest] += 1
        markers = f"NEW_{digest[:12]}" if stage == "image" else _markers(data)
        self.prompts.append((stage, markers))
        return markers

    def transcribe(self, path, *args, **kwargs):
        audio = Path(path).read_text()
        return Transcript(enrichment.VTT.replace("midterm", self.record("audio", audio)))

    def write(self, payload, *args, **kwargs):
        markers = self.record("chapter", [payload["system"], payload["messages"]])
        label = "Chapter"
        if "NEW_OUTLINE" in markers:
            label = "NEW_SIBLING" if "## Graphs" in payload["messages"][0]["content"] else "NEW_CHAPTER"
        return {"final_text": f"## {label}\n\n{markers} chapter text"}

    def outline(self, messages) -> str:
        markers = self.record("outline", messages)
        keys = sorted(set(re.findall(r"[0-9a-f]{8}_\d{3}", str(messages))))
        outline = json.loads(jobs.OUTLINE)
        label = "NEW_OUTLINE" if "NEW_" in markers else "Outline"
        outline["lecture_title"] = f"{markers} {label}"
        chapter = outline["chapters"][0]
        chapter.update(title=f"{markers} section", slide_keys=keys)
        outline["chapters"] = [chapter]
        return json.dumps(outline)

    def complete(self, messages, *args, **kwargs):
        images = [
            part["image_url"]
            for message in messages
            if isinstance(message["content"], list)
            for part in message["content"]
            if part["type"] == "image_url"
        ]
        if images:
            return self.record("image", images), Usage(input_tokens=10, output_tokens=5)
        if (kwargs.get("json_schema") or {}).get("title") == "OutlineDraft":
            return self.outline(messages), Usage(input_tokens=10, output_tokens=5)
        marks = self.record("enrich", messages)
        reply, usage = self.enrich(messages, *args, **kwargs)
        if not kwargs.get("json_schema") and marks:
            reply += f" {marks}"
        return reply, usage

    def gateway(self, endpoint, messages, **kwargs):
        images = [
            part["image_url"]
            for message in messages
            if isinstance(message["content"], list)
            for part in message["content"]
            if part["type"] == "image_url"
        ]
        if images:
            text = self.record("image", images)
        else:
            text = self.outline(messages)
        return {
            "choices": [{"message": {"role": "assistant", "content": text}, "finish_reason": "stop"}],
            "usage": {"prompt_tokens": 10, "completion_tokens": 5, "total_tokens": 15},
        }


@pytest.fixture
def paid(monkeypatch, upstream):
    calls = PaidCalls()
    monkeypatch.setattr(protocols, "openai_chat_complete", calls.gateway)
    monkeypatch.setattr(transcript_pipeline, "transcribe_audio", calls.transcribe)

    def recipe_stream(payload, _on_event=None, **kwargs):
        return calls.write(payload)

    monkeypatch.setattr(recipe_runner, "complete", calls.complete)
    monkeypatch.setattr(recipe_runner, "run_agent_stream", recipe_stream)
    return calls


class Run:
    def __init__(self, client, username, folder, created, paid):
        self.client, self.username, self.folder = client, username, folder
        self.created, self.paid = created, paid
        self.workspace = workspace_for_task_folder(str(folder))
        user = CurrentUser(username=username, clerk_user_id=f"clerk_{username}", role="user")
        self.caller = OperationCaller.session(user)
        self.attempts = {}
        self.injected = []
        self.results = {}
        self.mismatches = []

    def fail_once(self, monkeypatch, kind):
        store = type(get_artifact_store())

        def check(workspace, actual, name):
            if not self.injected and workspace == self.workspace and kind == actual:
                self.injected.append((actual, name))
                raise OSError(f"registration failed for {actual}/{name}")

        def wrap(method):
            def put(store, workspace, kind, key, *args, **kwargs):
                check(workspace, kind, key)
                return method(store, workspace, kind, key, *args, **kwargs)

            return put

        batch, amend = store.put_json_batch, store.amend_text

        def put_batch(store, workspace, entries, **kwargs):
            for actual, name, _ in entries:
                check(workspace, actual, name)
            return batch(store, workspace, entries, **kwargs)

        def amend_text(store, workspace, previous, *args, **kwargs):
            check(workspace, previous.kind, previous.key)
            return amend(store, workspace, previous, *args, **kwargs)

        monkeypatch.setattr(store, "put_text", wrap(store.put_text))
        monkeypatch.setattr(store, "put_json", wrap(store.put_json))
        monkeypatch.setattr(store, "put_json_batch", put_batch)
        monkeypatch.setattr(store, "amend_text", amend_text)

    def read(self, relative):
        return Files.read_current_file(str(self.folder / relative))

    def capture(self, kind, key, relative=None):
        store = get_artifact_store()
        head = store.head(self.workspace, kind, key)
        text = store.read_text(head) if head else None
        self.results[kind] = text
        if relative:
            content = self.read(relative)
            self.results[relative] = content
            if relative.endswith(".json"):
                matches = text and content and json.loads(text) == json.loads(content)
            elif kind == "recording.transcript":
                matches = text and json.loads(text)["content"] == content
            else:
                matches = content == text
            if not matches:
                self.mismatches.append(relative)

    def summary(self):
        return {
            "injected": self.injected,
            "attempts": self.attempts,
            "paid": self.paid.prompts,
            "mismatches": self.mismatches,
            "results": {key: _markers(value or "") for key, value in self.results.items()},
        }

    def verify(self, *, first=None, **counts):
        summary = self.summary()
        print(summary)
        assert len(self.injected) == 1, summary
        assert self.results, summary
        assert Counter(stage for stage, _ in self.paid.inputs) == counts, summary
        assert set(self.paid.inputs.values()) == {1}, summary
        assert not self.mismatches, summary
        for result, value in self.results.items():
            assert value and "NEW_" in value and "OLD_" not in value, (result, summary)
        assert all("OLD_" not in markers for _, markers in self.paid.prompts), summary
        if first:
            assert self.attempts[first] == ["done"], summary

    def retry(self, name, attempt):
        body = self.read("note.md")
        attempts = self.attempts[name] = []
        for retry in (False, True):
            try:
                error = attempt(retry)
            except (OSError, OperationError) as exc:
                error = str(exc) or type(exc).__name__
            attempts.append(error or "done")
            assert self.injected, self.summary()
            if not error:
                return
            assert self.read("note.md") == body, self.summary()
        pytest.fail(str(self.summary()))

    def job(self, operation, **params):
        def attempt(_retry):
            data = {"task_id": self.folder.name, "model": MODEL, **params}
            handle = execute_operation("job.start", {"operation": operation, "input": data}, self.caller)
            self.created.append(handle.job_id)
            worker = enrichment_job.run_note_enrichment if operation == "note.enrich" else step_jobs.run_note_step
            worker(handle.job_id)
            return self.outcome(handle.job_id)

        self.retry(operation, attempt)

    @staticmethod
    def outcome(task_id):
        task = task_manager.get_task(task_id)
        assert task.status in (TaskStatus.COMPLETED, TaskStatus.FAILED)
        if task.status == TaskStatus.FAILED:
            return task.error_message or "failed"

    def regenerate(self, step):
        def attempt(retry):
            catalog = self.client.get(regen.CATALOG_URL).json()
            if retry:
                saved = catalog["unfinished"]
                assert saved, self.summary()
                plan = {"steps": saved["steps"]}
                options = {name: saved[name] or "" for name in ("model", "provider", "language")}
            else:
                plan = json.loads(regen._plan(catalog, {step}))
                options = {"model": MODEL, "language": "English"}
            choice = next(item for item in plan["steps"] if item["id"] == step)
            assert choice["action"] == "regenerate"
            if step == "slides":
                choice.update(model=MODEL, provider="builtin")
            response = regen._post(self.client, json.dumps(plan), **options)
            assert response.status_code == 200, response.text
            self.created.append(response.headers["X-Task-Id"])
            event = regen._events(response)[-1]
            assert event["type"] in ("done", "error"), event
            if event["type"] == "error":
                return event.get("message") or str(event)

        self.retry(step, attempt)

    def parse(self, *, task_id, task_folder, model, provider, spec, **inputs):
        self.created.append(task_id)
        folder = self.folder.parent / task_folder
        folder.mkdir(parents=True, exist_ok=True)
        slides_processor.process_slides_task(
            task_id=task_id,
            model=model,
            provider=provider,
            base_dir=str(folder),
            file_paths=[str(self.folder / Path(k).name) for k in inputs["file_keys"]],
            original_filenames=inputs["original_filenames"],
            spec=spec,
        )


@pytest.fixture
def run(account, paid, created, dispatch, enrich_dispatch, monkeypatch):
    client, clerk_id = account
    username = clerk_id.removeprefix("clerk_")
    folder = Path(resolve_user_task_folder(username, "test-task"))
    folder.mkdir()
    run = Run(client, username, folder, created, paid)
    monkeypatch.setattr(pipeline, "dispatch_slides_task", run.parse)
    yield run
    shutil.rmtree(folder)
    get_artifact_store().delete_workspaces([run.workspace])


def _seed_parts(run, step):
    base = run.folder
    template = regen._chaptered_folder(base.parent)
    template.replace(base)
    template.parent.rmdir()

    parts = base / "note_parts"
    outline = regen._outline()
    if step == "chapter:1":
        outline.lecture_title = "NEW_OUTLINE"
        (parts / "ch_01.md").write_text("## Intro\n\nOLD_CHAPTER")
    (parts / "outline.json").write_text(outline.model_dump_json())

    if step == "slides":
        metering._write_slide_pdf(base / "slides.pdf", ["top", "left"])
        (base / "slides_img" / "all_pages.json").write_text('{"aaaa0000_001":{"detailed_markdown":"OLD_PAGE"}}')
    for path in base.rglob("*"):
        if path.is_file() and ".artifacts" not in path.parts:
            assert Files.upload_file(str(path))
    ensure_task_artifacts(str(base))
    # Complete schema migrations before enabling faults on the next real write.
    store = get_artifact_store()
    for head in store.list_heads(run.workspace):
        if head.kind in ("slides.page_analysis", "recording.page_analysis", "recording.transcript", "note.outline"):
            store.read_json(head)


def test_source_registration(run, monkeypatch):
    path = "slides_img/all_pages.json"
    _seed_parts(run, "slides")
    run.fail_once(monkeypatch, "slides.page_analysis")
    run.regenerate("slides")
    run.capture("slides.page_analysis", "all_pages", path)
    run.job("note.plan_outline")
    run.capture("note.outline", "outline", "note_parts/outline.json")
    pages = json.loads(run.results[path])
    assert len(pages) == 2, run.summary()
    descriptions = {page["detailed_markdown"] for page in pages.values()}
    assert descriptions == {m for stage, m in run.paid.prompts if stage == "image"}, run.summary()
    assert all(text in run.results["note.outline"] for text in descriptions), run.summary()
    run.verify(first="slides", image=2, outline=1)


def test_stepwise_results_reach_write_and_merge(run, monkeypatch):
    _seed_parts(run, "chapter:1")
    run.fail_once(monkeypatch, "note.chapter")
    run.regenerate("chapter:1")
    # A different language requests a fresh writer prompt. Writing the sibling keeps chapter 1 intact.
    run.job("note.write_chapter", chapter_id=2, language="中文")
    merged = execute_operation("note.merge", {"task_id": run.folder.name}, run.caller)
    run.results["merge"] = merged.markdown
    run.capture("note.merged", "note")
    assert merged.markdown == run.results["note.merged"]
    run.verify(first="chapter:1", chapter=2)
    assert "NEW_OUTLINE" in run.paid.prompts[-1][1], run.summary()
    assert "NEW_CHAPTER" in merged.markdown and "NEW_OUTLINE" in merged.markdown, run.summary()


def test_paid_job_registration(run, monkeypatch):
    _seed_parts(run, "chapter:1")
    run.fail_once(monkeypatch, "note.chapter")
    run.job("note.write_chapter", chapter_id=1)
    run.capture("note.chapter", "ch_01", "note_parts/ch_01.md")
    run.verify(chapter=1)


def test_recording_enrichment_registration(run, monkeypatch):
    base = run.folder
    audio = base / "recording.wav"
    audio.write_bytes(b"NEW_AUDIO")
    assert Files.upload_file(str(audio))
    ensure_task_artifacts(str(base))
    assert Files.write_file(str(base / "note.md"), enrichment.NOTE)
    record_note_final(str(base), enrichment.NOTE, file_name="note.md")
    old = enrichment.VTT.replace("midterm", "OLD_AUDIO")
    assert Files.write_file(str(base / "transcription.vtt"), old)
    transcript_pipeline._record_transcript(str(base), str(base / "transcription.vtt"))
    task = task_manager.create_task(
        TaskType.RECORDING, MODEL, audio.name, run.caller.user.clerk_user_id, short_id=base.name
    )
    run.created.append(task.id)

    def process(retry):
        if retry:
            assert task_manager.reopen_task(task.id)
        recording_processor.process_recording_task(
            task.id, str(audio), MODEL, audio.name, spec=RecordingSpec(sources=("transcript",))
        )
        return run.outcome(task.id)

    run.fail_once(monkeypatch, "recording.transcript")
    run.retry("recording", process)

    run.job("note.enrich", recording_task_id=task.id)
    run.capture("recording.transcript", "transcript", "transcription.vtt")
    run.capture("note.final", "note", "note.md")
    assert run.paid.prompts.count(("enrich", "NEW_AUDIO")) >= 2, run.summary()
    assert Counter(run.paid.enrich.calls) == enrichment.EXPECTED_CALLS, run.summary()
    run.verify(first="recording", enrich=4, audio=1)
