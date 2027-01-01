"""Image descriptions are metered per completed call across retries and interruptions.

The gateway writes real usage events and ledger rows; only the upstream protocol call is replaced.
"""

from __future__ import annotations

import base64
import hashlib
import json
import shutil
import threading
import uuid
from dataclasses import replace
from pathlib import Path

import pytest
from PIL import Image, ImageDraw
from sqlmodel import Session, delete, select

from app.auth.dependencies import CurrentUser
from app.core.config import settings
from app.core.db import engine
from app.core.db_models import AuthUser, TaskJob, TokenTransaction, UsageEvent
from app.document_parsing import recording_processor, slides_processor
from app.document_parsing.helpers import frame_splitter, slide_splitter
from app.document_parsing.image_descriptions import Selection, image_options
from app.document_parsing.recording_recipes import RecordingInputs, run_screenshots
from app.document_parsing.slides_recipe import SlidesInputs, run_slides
from app.document_parsing.task_service import TaskStatus, TaskType, task_manager
from app.document_parsing.task_specs import RecordingSpec, ScreenshotSpec, SlidesSpec
from app.gateway import endpoints as gateway_endpoints
from app.gateway import protocols
from app.gateway.billing import TokenUsage, charge_for
from app.gateway.errors import GatewayRequestError
from app.gateway.service import GatewayChatService
from app.kernel import recipe_runner
from app.kernel.artifact_legacy import record_frame_lists
from app.kernel.artifacts import get_artifact_store, workspace_for_task_folder
from app.kernel.operations import OperationCaller, execute_operation
from app.llm.base_service import BaseGPTService
from app.note_generation.prompts import picture_prompt
from app.shared.path_helper import UniversalFileHandler
from app.shared.stage_inputs import file_sha256, input_sha256
from app.shared.user_paths import get_user_app_dir
from tests.pdf_factory import Page, make_pdf

MODEL = "gpt-6-luna"
PROMPT_TOKENS = 10_000
COMPLETION_TOKENS = 2_000


def _image_bytes(messages) -> bytes:
    for message in messages:
        content = message["content"]
        if isinstance(content, list):
            for part in content:
                if isinstance(part, dict) and part.get("type") == "image_url":
                    url = part["image_url"]["url"]
                    return base64.b64decode(url.split(",", 1)[1])
    raise AssertionError("the model was called without its image")


class Upstream:
    """Stands in for the model API and remembers which image each sent request carried."""

    def __init__(self) -> None:
        self.current_image = ""
        self.last_image = b""
        self.content = "page"
        self.sent: list[str] = []
        self.on_send = lambda: None
        self._local = threading.local()

    def observe(self, image_path: str) -> None:
        self._local.image = Path(image_path).stem
        self._local.image_bytes = Path(image_path).read_bytes()

    def complete(self, _endpoint, messages, **_kwargs):
        data = _image_bytes(messages)
        expected = getattr(self._local, "image_bytes", None)
        assert expected == data, "the request image does not match the prepared message"
        self.current_image = self._local.image
        self.last_image = data
        self.sent.append(self.current_image)
        self.on_send()
        return {
            "choices": [{"message": {"role": "assistant", "content": self.content}, "finish_reason": "stop"}],
            "usage": {
                "prompt_tokens": PROMPT_TOKENS,
                "completion_tokens": COMPLETION_TOKENS,
                "total_tokens": PROMPT_TOKENS + COMPLETION_TOKENS,
            },
        }


@pytest.fixture
def upstream(monkeypatch, configured_platform_provider):
    stub = Upstream()
    real_create_messages = BaseGPTService.create_messages

    def observed_create_messages(picture_files=None, prompt=""):
        messages = real_create_messages(picture_files=picture_files, prompt=prompt)
        if picture_files:
            stub.observe(picture_files[0])
        return messages

    monkeypatch.setattr(settings, "APP_MODE", "clerk")
    monkeypatch.setattr(settings, "PICTURE_AGENT_MAX_CONCURRENCY", 1)
    monkeypatch.setattr(
        gateway_endpoints, "validate_provider_base_url", lambda base_url: base_url
    )
    monkeypatch.setattr(protocols, "openai_chat_complete", stub.complete)
    monkeypatch.setattr(BaseGPTService, "create_messages", staticmethod(observed_create_messages))
    monkeypatch.setattr(recipe_runner.RecipeRun, "_wait_retry", lambda self, attempts, opts: None)
    return stub


@pytest.fixture
def account(authenticated_client_with_user):
    client, username = authenticated_client_with_user
    clerk_id = f"clerk_{username}"
    _clear_usage(clerk_id)
    _set_balance(clerk_id, 1000)
    yield client, clerk_id
    _clear_usage(clerk_id)


@pytest.fixture
def image_task(account, request):
    kind = getattr(request, "param", TaskType.SLIDES)
    slides_task = kind == TaskType.SLIDES
    _client, clerk_id = account
    owner = clerk_id.removeprefix("clerk_")
    base = Path(get_user_app_dir(owner, "tasks")) / f"{kind.value}-{uuid.uuid4().hex[:8]}"
    (base / ("slides_img" if slides_task else "frames")).mkdir(parents=True)
    task = task_manager.create_task(
        task_type=kind,
        model=MODEL,
        original_filename="slides.pdf" if slides_task else "lecture.mp4",
        clerk_user_id=clerk_id,
        short_id=base.name,
    )
    yield task, base
    shutil.rmtree(base, ignore_errors=True)
    get_artifact_store().delete_workspaces([workspace_for_task_folder(str(base))])
    with Session(engine) as session:
        session.exec(delete(TaskJob).where(TaskJob.id == task.id))
        session.commit()


@pytest.fixture
def slides(image_task):
    return image_task


# Rectangle corners far enough apart that similarity filtering keeps every image.
_SHAPES = ((5, 9), (39, 14), (12, 37))


def _add_images(folder: Path, names: list[str]) -> None:
    folder.mkdir(parents=True, exist_ok=True)
    for name, (x, y) in zip(names, _SHAPES, strict=False):
        image = Image.new("RGB", (64, 64), "white")
        ImageDraw.Draw(image).rectangle((x, y, x + 19, y + 21), fill="black")
        image.save(folder / name)


def _add_pages(base: Path, count: int) -> None:
    _add_images(base / "slides_img", [f"page_{page:03d}.png" for page in range(1, count + 1)])


def _input_sha(image_path: Path) -> str:
    return input_sha256(prompt=picture_prompt, image=file_sha256(str(image_path)))


def _stored_page(folder: Path, page_key: str, markdown: str) -> Path:
    """A checkpoint written by another worker: in object storage, not on this machine."""
    path = folder / f"{page_key}.json"
    image = next(p for p in (folder / f"{page_key}.png", folder / f"{page_key}.jpg") if p.exists())
    checkpoint = {"detailed_markdown": markdown, "input_sha256": _input_sha(image)}
    assert UniversalFileHandler.write_file(str(path), json.dumps(checkpoint))
    path.unlink()
    return path


def _stored_all_pages(folder: Path) -> dict:
    content = UniversalFileHandler.read_file(str(folder / "all_pages.json"), strict=True)
    assert content is not None
    return json.loads(content)


def _all_pages(folder: Path) -> dict:
    return json.loads((folder / "all_pages.json").read_text(encoding="utf-8"))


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


def _assert_metered(clerk_id: str, task_id: str, calls: int, purpose: str = "slides_parse") -> None:
    """Exactly `calls` usage events and debits, each priced from the reported usage."""
    price = float(charge_for(MODEL, TokenUsage(input_tokens=PROMPT_TOKENS, output_tokens=COMPLETION_TOKENS)))
    assert price > 0
    with Session(engine) as session:
        events = session.exec(select(UsageEvent).where(UsageEvent.clerk_user_id == clerk_id)).all()
        ledger = session.exec(select(TokenTransaction).where(TokenTransaction.clerk_user_id == clerk_id)).all()
    assert [(event.purpose, event.task_id, event.status) for event in events] == [
        (purpose, task_id, "success")
    ] * calls
    assert [float(event.amount) for event in events] == pytest.approx([price] * calls)
    assert [row.transaction_type for row in ledger] == [purpose] * calls
    assert [float(row.amount) for row in ledger] == pytest.approx([-price] * calls)


def _parse(task_id: str, base: Path) -> None:
    slides_processor.process_slides_task(
        task_id=task_id,
        file_paths=[],
        model=MODEL,
        original_filenames=["slides.pdf"],
        spec=SlidesSpec(),
        provider="builtin",
        base_dir=str(base),
    )


def _describe_images(folder: Path, task_id: str, clerk_id: str, *, page_key=None):
    options = replace(
        image_options(clerk_user_id=clerk_id, task_id=task_id, model=MODEL, provider="builtin"),
        retry_wait=0,
    )
    task = folder.parent
    if folder.name == "slides_img":
        descriptions = run_slides(
            SlidesInputs(str(task), [], [], SlidesSpec()),
            options,
            given={"select": Selection(str(folder), slide_splitter, page_key=page_key)},
        )
    else:
        descriptions = run_screenshots(
            RecordingInputs(str(task / "lecture.mp4"), ScreenshotSpec()),
            options,
            given={"select": Selection(str(folder), frame_splitter)},
        )
    return descriptions.failed_images, descriptions.artifact


def test_retried_images_are_metered_once_each_and_cannot_be_resubmitted(account, slides, upstream):
    client, clerk_id = account
    task, base = slides
    _add_pages(base, 2)
    (base / "slides.pdf").write_bytes(make_pdf(2))
    keys = ["page_001", "page_002"]
    task_manager.update_task_status(
        task.id,
        TaskStatus.COMPLETED,
        progress=100,
        result={
            "image_folder": str(base / "slides_img"),
            "failed_images": [{"page_key": key, "error": "upstream failed"} for key in keys],
            "original_filenames": ["slides.pdf"],
            "inputs": {"keys": ["users/u/tasks/folder/slides.pdf"]},
        },
    )
    request = {"image_keys": keys, "model": MODEL, "provider": "builtin"}

    response = client.post(f"/api/file_parser/task/{task.id}/retry-images", json=request)

    assert response.status_code == 200, response.text
    assert response.json()["retried_count"] == 2
    assert upstream.sent == keys
    _assert_metered(clerk_id, task.id, 2)

    resubmitted = client.post(f"/api/file_parser/task/{task.id}/retry-images", json=request)

    assert resubmitted.status_code == 400
    assert upstream.sent == keys
    _assert_metered(clerk_id, task.id, 2)


def test_a_rerun_after_interruption_calls_and_meters_only_the_unfinished_image(account, slides, upstream):
    _client, clerk_id = account
    task, base = slides
    _add_pages(base, 3)

    def cancel_during_second_call() -> None:
        if len(upstream.sent) == 2:
            task_manager.update_task_status(task.id, TaskStatus.CANCELLED)

    upstream.on_send = cancel_during_second_call
    _parse(task.id, base)

    assert task_manager.get_task(task.id).status == TaskStatus.CANCELLED
    assert upstream.sent == ["page_001", "page_002"]
    _assert_metered(clerk_id, task.id, 2)

    upstream.on_send = lambda: None
    task_manager.reopen_task(task.id)
    _parse(task.id, base)

    assert task_manager.get_task(task.id).status == TaskStatus.COMPLETED
    assert upstream.sent == ["page_001", "page_002", "page_003"]
    _assert_metered(clerk_id, task.id, 3)
    assert len(_all_pages(base / "slides_img")) == 3


class WorkerKilled(BaseException):
    """The worker dies here: no `except Exception` records an outcome."""


def test_replacing_a_described_page_redescribes_only_it_and_the_unfinished_page(account, slides, upstream):
    _client, clerk_id = account
    task, base = slides
    folder = base / "slides_img"
    _add_pages(base, 3)

    def cancel_during_second_call() -> None:
        if len(upstream.sent) == 2:
            task_manager.update_task_status(task.id, TaskStatus.CANCELLED)

    upstream.on_send = cancel_during_second_call
    _parse(task.id, base)

    assert task_manager.get_task(task.id).status == TaskStatus.CANCELLED
    assert upstream.sent == ["page_001", "page_002"]
    _assert_metered(clerk_id, task.id, 2)

    upstream.on_send = lambda: None
    (folder / "page_001.png").write_bytes((folder / "page_003.png").read_bytes())
    calls_before = len(upstream.sent)
    task_manager.reopen_task(task.id)
    _parse(task.id, base)

    assert task_manager.get_task(task.id).status == TaskStatus.COMPLETED
    assert upstream.sent[calls_before:] == ["page_001", "page_003"]
    assert len(_all_pages(folder)) == 3
    _assert_metered(clerk_id, task.id, len(upstream.sent))
    with Session(engine) as session:
        events = session.exec(select(UsageEvent).where(UsageEvent.clerk_user_id == clerk_id)).all()
    assert len(events) == len(upstream.sent)


def test_a_redelivered_message_for_completed_slides_makes_no_call(account, slides, upstream):
    _client, clerk_id = account
    task, base = slides
    folder = base / "slides_img"
    _add_pages(base, 2)
    _stored_page(folder, "page_001", "described earlier")
    _complete_with_failures(task.id, folder, ["page_002"])

    _parse(task.id, base)

    assert upstream.sent == []
    _assert_metered(clerk_id, task.id, 0)
    assert task_manager.get_task(task.id).status == TaskStatus.COMPLETED
    assert _failed_keys(task.id) == ["page_002"]


def test_a_redelivered_message_for_a_completed_recording_makes_no_call(account, upstream):
    _client, clerk_id = account
    base = Path(get_user_app_dir(clerk_id.removeprefix("clerk_"), "tasks")) / f"recording-{uuid.uuid4().hex[:8]}"
    frames = base / "frames"
    _add_images(frames, ["frame_00_00.jpg", "frame_00_30.jpg"])
    _stored_page(frames, "frame_00_00", "described earlier")
    task = task_manager.create_task(
        task_type=TaskType.RECORDING,
        model=MODEL,
        original_filename="lecture.mp4",
        clerk_user_id=clerk_id,
        short_id=base.name,
    )
    _complete_with_failures(task.id, frames, ["frame_00_30"])
    try:
        recording_processor.process_recording_task(
            task_id=task.id,
            file_path=str(base / "lecture.mp4"),
            model=MODEL,
            original_filename="lecture.mp4",
            spec=RecordingSpec(sources=("screenshot",)),
            provider="builtin",
        )

        assert upstream.sent == []
        _assert_metered(clerk_id, task.id, 0, purpose="recording_parse")
        assert task_manager.get_task(task.id).status == TaskStatus.COMPLETED
        assert _failed_keys(task.id) == ["frame_00_30"]
    finally:
        shutil.rmtree(base, ignore_errors=True)
        get_artifact_store().delete_workspaces([workspace_for_task_folder(str(base))])
        with Session(engine) as session:
            session.exec(delete(TaskJob).where(TaskJob.id == task.id))
            session.commit()


def _complete_with_failures(task_id: str, image_folder: Path, keys: list[str], **result) -> None:
    task_manager.update_task_status(
        task_id,
        TaskStatus.COMPLETED,
        progress=100,
        result={
            "image_folder": str(image_folder),
            "failed_images": [{"page_key": key, "error": "upstream failed"} for key in keys],
            **result,
        },
    )


def _retry(client, task_id: str, keys: list[str]):
    return client.post(
        f"/api/file_parser/task/{task_id}/retry-images",
        json={"image_keys": keys, "model": MODEL, "provider": "builtin"},
    )


def _analysis_checkpoint(base, kind):
    store = get_artifact_store()
    workspace = workspace_for_task_folder(str(base))
    head = store.head(workspace, kind, "all_pages")
    assert head is not None
    return next(row for row in store.list_workspace_checkpoints(workspace) if row.artifact_id == head.id)


@pytest.mark.parametrize("image_task", [TaskType.SLIDES, TaskType.RECORDING], indirect=True)
def test_retry_after_partial_failure_records_user_and_charges_only_missing_image(account, image_task, upstream):
    client, clerk_id = account
    task, base = image_task
    transform = None
    if task.type == TaskType.SLIDES:
        folder = base / "slides_img"
        _add_pages(base, 2)
        pdf = base / "slides.pdf"
        pdf.write_bytes(make_pdf(2))
        transform = slides_processor._slides_page_key_transform([pdf.name], [str(pdf)])
        result = {"image_folder": str(folder), "inputs": {"keys": [pdf.name]}}
        failed_key, purpose = "page_002", "slides_parse"
    else:
        folder = base / "frames"
        names = ["frame_00_00.jpg", "frame_00_30.jpg"]
        _add_images(folder, names)
        record_frame_lists(str(base), names, names, producer="recipe:recording")
        result = {"frame_dir": str(folder)}
        failed_key, purpose = "frame_00_30", "recording_parse"

    def reject_one_image():
        if upstream.current_image == failed_key:
            raise GatewayRequestError("image rejected")

    upstream.on_send = reject_one_image
    failed, first = _describe_images(folder, task.id, clerk_id, page_key=transform)
    assert [image["page_key"] for image in failed] == [failed_key]
    assert first is not None
    assert task_manager.update_task_status(
        task.id, TaskStatus.COMPLETED, progress=100, result={**result, "failed_images": failed}
    )
    _assert_metered(clerk_id, task.id, 1, purpose)
    upstream.on_send = lambda: None
    upstream.sent.clear()
    response = _retry(client, task.id, [failed_key])

    assert response.status_code == 200, response.text
    assert response.json() == {
        "message": "Retried 1 images: 1 succeeded, 0 still failed",
        "failed_images": [],
        "retried_count": 1,
    }
    assert upstream.sent == [failed_key]
    _assert_metered(clerk_id, task.id, 2, purpose)
    record = _analysis_checkpoint(base, f"{task.type.value}.page_analysis")
    assert record.artifact_id != first.id
    assert (record.writer_type, record.writer_id, record.run_id) == ("user", clerk_id.removeprefix("clerk_"), None)


def test_image_retry_records_the_agent_run(account, slides, upstream):
    _, clerk_id = account
    task, base = slides
    _partly_described_slides(task.id, base)
    user = CurrentUser(username=clerk_id.removeprefix("clerk_"), clerk_user_id=clerk_id, role="user")
    caller = OperationCaller(user, frozenset({"sources:write"}), writer_type="run", writer_id="agent", run_id="run-1")
    result = execute_operation(
        "job.retry_images", {"job_id": task.id, "image_keys": ["page_002"], "model": MODEL, "provider": "builtin"}, caller
    )
    assert result.failed_images == []
    assert upstream.sent == ["page_002"]
    _assert_metered(clerk_id, task.id, 1)
    record = _analysis_checkpoint(base, "slides.page_analysis")
    assert (record.writer_type, record.writer_id, record.run_id) == ("run", "agent", "run-1")


def test_retrying_one_failed_page_calls_and_meters_only_that_page(account, slides, upstream):
    client, clerk_id = account
    task, base = slides
    _add_pages(base, 3)
    (base / "slides.pdf").write_bytes(make_pdf(3))
    (base / "slides_img" / "page_001.json").write_text(
        json.dumps(
            {
                "detailed_markdown": "described earlier",
                "input_sha256": _input_sha(base / "slides_img" / "page_001.png"),
            }
        ),
        encoding="utf-8",
    )
    _complete_with_failures(
        task.id,
        base / "slides_img",
        ["page_002", "page_003"],
        original_filenames=["slides.pdf"],
        inputs={"keys": ["users/u/tasks/folder/slides.pdf"]},
    )

    response = _retry(client, task.id, ["page_002"])

    assert response.status_code == 200, response.text
    assert response.json()["retried_count"] == 1
    assert [image["page_key"] for image in response.json()["failed_images"]] == ["page_003"]
    assert upstream.sent == ["page_002"]
    _assert_metered(clerk_id, task.id, 1)
    assert not (base / "slides_img" / "page_003.json").exists()
    assert sorted(value["detailed_markdown"] for value in _all_pages(base / "slides_img").values()) == [
        "described earlier",
        "page",
    ]


def test_a_balance_that_turns_negative_fails_the_task_and_keeps_the_described_image(account, slides, upstream):
    _client, clerk_id = account
    task, base = slides
    _add_pages(base, 3)
    _set_balance(clerk_id, 0)  # zero still admits one call, whose charge turns the balance negative

    _parse(task.id, base)

    stored = task_manager.get_task(task.id)
    assert stored.status == TaskStatus.FAILED
    assert "Insufficient token balance" in (stored.error_message or "")
    assert upstream.sent == ["page_001"]
    _assert_metered(clerk_id, task.id, 1)
    assert (base / "slides_img" / "page_001.json").exists()


def test_a_rerun_with_an_unreadable_checkpoint_stops_instead_of_paying_again(
    account, slides, upstream, unreadable_object
):
    _client, clerk_id = account
    task, base = slides
    folder = base / "slides_img"
    _add_pages(base, 3)

    def cancel_during_second_call() -> None:
        if len(upstream.sent) == 2:
            task_manager.update_task_status(task.id, TaskStatus.CANCELLED)

    upstream.on_send = cancel_during_second_call
    _parse(task.id, base)
    upstream.on_send = lambda: None
    (folder / "page_001.json").unlink()  # the rerun lands on another worker

    task_manager.reopen_task(task.id)
    with unreadable_object(folder / "page_001.json"):
        _parse(task.id, base)

    assert task_manager.get_task(task.id).status == TaskStatus.FAILED
    assert upstream.sent == ["page_001", "page_002"]
    _assert_metered(clerk_id, task.id, 2)

    task_manager.reopen_task(task.id)
    _parse(task.id, base)

    assert task_manager.get_task(task.id).status == TaskStatus.COMPLETED
    assert upstream.sent == ["page_001", "page_002", "page_003"]
    _assert_metered(clerk_id, task.id, 3)


def _partly_described_slides(task_id: str, base: Path) -> Path:
    """Page 1 described and summarised, page 2 failed."""
    folder = base / "slides_img"
    _add_pages(base, 2)
    (base / "slides.pdf").write_bytes(make_pdf(2))
    _complete_with_failures(
        task_id,
        folder,
        ["page_002"],
        original_filenames=["slides.pdf"],
        inputs={"keys": ["users/u/tasks/folder/slides.pdf"]},
    )
    page_key = f"{hashlib.sha256(b'slides.pdf').hexdigest()[:8]}_001"
    summary = json.dumps({page_key: {"detailed_markdown": "described earlier"}})
    assert UniversalFileHandler.write_file(str(folder / "all_pages.json"), summary)
    return folder


def test_retry_with_unreadable_results_answers_503_and_keeps_them(
    account, slides, upstream, unreadable_object
):
    client, clerk_id = account
    task, base = slides
    folder = _partly_described_slides(task.id, base)
    _stored_page(folder, "page_001", "described earlier")
    before = _stored_all_pages(folder)

    with unreadable_object(folder / "all_pages.json"):
        (folder / "all_pages.json").unlink()
        response = _retry(client, task.id, ["page_002"])

    assert response.status_code == 503, response.text
    assert upstream.sent == []
    assert _stored_all_pages(folder) == before
    stored = task_manager.get_task(task.id)
    assert stored.status == TaskStatus.COMPLETED
    assert [image["page_key"] for image in stored.result["failed_images"]] == ["page_002"]


def test_retry_keeps_a_described_page_that_has_no_checkpoint(account, slides, upstream):
    client, clerk_id = account
    task, base = slides
    folder = _partly_described_slides(task.id, base)

    response = _retry(client, task.id, ["page_002"])

    assert response.status_code == 200, response.text
    assert upstream.sent == ["page_002"]
    assert [value["detailed_markdown"] for value in _stored_all_pages(folder).values()] == [
        "described earlier",
        "page",
    ]
    _assert_metered(clerk_id, task.id, 1)


def test_frame_retry_with_an_unreadable_selection_answers_503(account, upstream, unreadable_object):
    client, clerk_id = account
    base = Path(get_user_app_dir(clerk_id.removeprefix("clerk_"), "tasks")) / f"recording-{uuid.uuid4().hex[:8]}"
    frames = base / "frames"
    _add_images(frames, ["frame_00_00.jpg", "frame_00_30.jpg"])
    summary = json.dumps({"frame_00_00": {"detailed_markdown": "described earlier"}})
    assert UniversalFileHandler.write_file(str(frames / "all_pages.json"), summary)
    task = task_manager.create_task(
        task_type=TaskType.RECORDING,
        model=MODEL,
        original_filename="lecture.mp4",
        clerk_user_id=clerk_id,
        short_id=base.name,
    )
    _complete_with_failures(task.id, frames, ["frame_00_30"])
    try:
        with unreadable_object(frames / "all_pages.json"):
            response = _retry(client, task.id, ["frame_00_30"])

        assert response.status_code == 503, response.text
        assert upstream.sent == []
        assert _stored_all_pages(frames) == json.loads(summary)
    finally:
        shutil.rmtree(base, ignore_errors=True)
        with Session(engine) as session:
            session.exec(delete(TaskJob).where(TaskJob.id == task.id))
            session.commit()


def _move_to_storage(folder: Path) -> None:
    """Leave the folder only in object storage, as after a worker uploaded and cleaned it up."""
    for path in folder.iterdir():
        assert UniversalFileHandler.upload_file(str(path))
        path.unlink()


def _failed_keys(task_id: str) -> list[str]:
    return [image["page_key"] for image in task_manager.get_task(task_id).result["failed_images"]]


def test_retry_with_an_unlistable_image_folder_answers_503_and_stays_retryable(
    account, slides, upstream, failing_storage
):
    client, clerk_id = account
    task, base = slides
    folder = _partly_described_slides(task.id, base)
    _stored_page(folder, "page_001", "described earlier")
    _move_to_storage(folder)
    before = _stored_all_pages(folder)

    with failing_storage("ListObjectsV2", f"{base.name}/slides_img/"):
        response = _retry(client, task.id, ["page_002"])

    assert response.status_code == 503, response.text
    assert upstream.sent == []
    assert _stored_all_pages(folder) == before
    assert _failed_keys(task.id) == ["page_002"]

    recovered = _retry(client, task.id, ["page_002"])

    assert recovered.status_code == 200, recovered.text
    assert upstream.sent == ["page_002"]
    assert len(_stored_all_pages(folder)) == 2
    assert _failed_keys(task.id) == []
    _assert_metered(clerk_id, task.id, 1)


def test_retry_whose_summary_upload_fails_stays_retryable_and_is_paid_once(
    account, slides, upstream, failing_storage
):
    client, clerk_id = account
    task, base = slides
    folder = _partly_described_slides(task.id, base)
    _stored_page(folder, "page_001", "described earlier")
    _move_to_storage(folder)
    before = _stored_all_pages(folder)

    with failing_storage("PutObject", f"{base.name}/slides_img/all_pages.json"):
        response = _retry(client, task.id, ["page_002"])

    assert response.status_code == 503, response.text
    assert upstream.sent == ["page_002"]
    assert _stored_all_pages(folder) == before
    assert _failed_keys(task.id) == ["page_002"]
    _assert_metered(clerk_id, task.id, 1)

    recovered = _retry(client, task.id, ["page_002"])

    assert recovered.status_code == 200, recovered.text
    assert upstream.sent == ["page_002"]
    assert len(_stored_all_pages(folder)) == 2
    assert _failed_keys(task.id) == []
    _assert_metered(clerk_id, task.id, 1)


def test_retry_keeps_a_requested_page_without_an_image_in_the_failed_list(account, slides, upstream):
    client, clerk_id = account
    task, base = slides
    folder = _partly_described_slides(task.id, base)
    (folder / "page_002.png").unlink()

    response = _retry(client, task.id, ["page_002"])

    assert response.status_code == 200, response.text
    assert response.json()["retried_count"] == 0
    assert upstream.sent == []
    assert _failed_keys(task.id) == ["page_002"]


def test_a_parse_with_an_unlistable_image_folder_fails_and_resumes_every_page(
    account, slides, upstream, failing_storage
):
    _client, clerk_id = account
    task, base = slides
    folder = base / "slides_img"
    _add_pages(base, 2)
    # Page 2 is only in object storage, so a local listing alone would silently drop it.
    assert UniversalFileHandler.upload_file(str(folder / "page_002.png"))
    (folder / "page_002.png").unlink()

    with failing_storage("ListObjectsV2", f"{base.name}/slides_img/"):
        _parse(task.id, base)

    assert task_manager.get_task(task.id).status == TaskStatus.FAILED
    assert upstream.sent == []

    task_manager.reopen_task(task.id)
    _parse(task.id, base)

    assert task_manager.get_task(task.id).status == TaskStatus.COMPLETED
    assert upstream.sent == ["page_001", "page_002"]
    _assert_metered(clerk_id, task.id, 2)


def _store_only(path: Path) -> None:
    assert UniversalFileHandler.upload_file(str(path))
    path.unlink()


def test_a_parse_with_an_unreadable_image_fails_and_calls_no_later_page(account, slides, upstream, failing_storage):
    _client, clerk_id = account
    task, base = slides
    folder = base / "slides_img"
    _add_pages(base, 2)
    for page in ("page_001.png", "page_002.png"):
        _store_only(folder / page)

    with failing_storage("GetObject", f"{base.name}/slides_img/page_001.png"):
        _parse(task.id, base)

    assert task_manager.get_task(task.id).status == TaskStatus.FAILED
    assert upstream.sent == []

    task_manager.reopen_task(task.id)
    _parse(task.id, base)

    assert task_manager.get_task(task.id).status == TaskStatus.COMPLETED
    assert upstream.sent == ["page_001", "page_002"]
    _assert_metered(clerk_id, task.id, 2)


def test_a_parse_whose_checkpoint_upload_fails_stops_after_that_page(
    account, slides, upstream, failing_storage
):
    _client, clerk_id = account
    task, base = slides
    folder = base / "slides_img"
    _add_pages(base, 3)

    with failing_storage("PutObject", f"{base.name}/slides_img/page_001.json"):
        _parse(task.id, base)

    assert task_manager.get_task(task.id).status == TaskStatus.FAILED
    assert upstream.sent == ["page_001"]
    _assert_metered(clerk_id, task.id, 1)
    assert (folder / "page_001.json").exists()  # this machine keeps the paid result

    task_manager.reopen_task(task.id)
    _parse(task.id, base)

    assert task_manager.get_task(task.id).status == TaskStatus.COMPLETED
    assert upstream.sent == ["page_001", "page_002", "page_003"]
    _assert_metered(clerk_id, task.id, 3)


def test_retry_during_a_lasting_checkpoint_outage_makes_no_new_call(account, slides, upstream, failing_storage):
    """A description only this machine holds is stored before it is reused."""
    client, clerk_id = account
    task, base = slides
    folder = _partly_described_slides(task.id, base)
    _stored_page(folder, "page_001", "described earlier")
    _add_pages(base, 3)
    (base / "slides.pdf").write_bytes(make_pdf(3))
    failed = ["page_002", "page_003"]
    _complete_with_failures(
        task.id,
        folder,
        failed,
        original_filenames=["slides.pdf"],
        inputs={"keys": ["users/u/tasks/folder/slides.pdf"]},
    )
    _move_to_storage(folder)
    before = _stored_all_pages(folder)
    checkpoint = str(folder / "page_002.json")

    with failing_storage("PutObject", f"{base.name}/slides_img/page_002.json"):
        for _attempt in range(2):
            response = _retry(client, task.id, failed)

            assert response.status_code == 503, response.text
            assert upstream.sent == ["page_002"]
            assert _failed_keys(task.id) == failed
            assert _stored_all_pages(folder) == before
            assert UniversalFileHandler.read_file(checkpoint, strict=True) is None
            _assert_metered(clerk_id, task.id, 1)

    recovered = _retry(client, task.id, failed)

    assert recovered.status_code == 200, recovered.text
    assert upstream.sent == ["page_002", "page_003"]
    assert _failed_keys(task.id) == []
    assert UniversalFileHandler.read_file(checkpoint, strict=True) is not None
    _assert_metered(clerk_id, task.id, 2)


def test_a_rerun_after_an_interrupted_image_retry_reports_no_failed_image(account, slides, upstream, monkeypatch):
    client, clerk_id = account
    task, base = slides
    folder = _partly_described_slides(task.id, base)
    _stored_page(folder, "page_001", "described earlier")
    _add_pages(base, 3)
    (base / "slides.pdf").write_bytes(make_pdf(3))
    failed = ["page_002", "page_003"]
    _complete_with_failures(
        task.id,
        folder,
        failed,
        original_filenames=["slides.pdf"],
        inputs={"keys": ["users/u/tasks/folder/slides.pdf"]},
    )

    page_003_bytes = (folder / "page_003.png").read_bytes()
    original_generate = GatewayChatService.generate_response

    def die_on_page_003(self, messages, model, **kwargs):
        # Raised ahead of the gateway, which would record a cancelled call; a killed process records nothing.
        if _image_bytes(messages) == page_003_bytes:
            raise WorkerKilled
        return original_generate(self, messages, model, **kwargs)

    with monkeypatch.context() as patch:
        patch.setattr(GatewayChatService, "generate_response", die_on_page_003)
        with pytest.raises(WorkerKilled):
            _retry(client, task.id, failed)

    assert upstream.sent == ["page_002"]
    _assert_metered(clerk_id, task.id, 1)
    assert (folder / "page_002.json").exists()
    assert not (folder / "page_003.json").exists()

    task_manager.fail_api_process_tasks()  # the API process starts again
    assert task_manager.get_task(task.id).status == TaskStatus.FAILED
    assert _failed_keys(task.id) == failed

    task_manager.reopen_task(task.id)
    _parse(task.id, base)

    assert task_manager.get_task(task.id).status == TaskStatus.COMPLETED
    assert _failed_keys(task.id) == []
    assert upstream.sent == ["page_002", "page_003"]
    _assert_metered(clerk_id, task.id, 2)
    assert len(_all_pages(folder)) == 3


def test_retry_with_an_unreadable_source_pdf_answers_503(account, slides, upstream, failing_storage):
    client, clerk_id = account
    task, base = slides
    _partly_described_slides(task.id, base)
    _store_only(base / "slides.pdf")

    with failing_storage("GetObject", f"{base.name}/slides.pdf"):
        response = _retry(client, task.id, ["page_002"])

    assert response.status_code == 503, response.text
    assert upstream.sent == []
    assert _failed_keys(task.id) == ["page_002"]


# Inset the bars so their perceptual hashes stay distinct during slide deduplication.
# tests/notes and tests/note_generation build their decks with these.
_SLIDE_PATTERNS = {
    "top": ((20, 15, 280, 135),),
    "left": ((15, 20, 135, 280),),
    "center": ((75, 75, 225, 225),),
    "corners": ((0, 0, 150, 150), (150, 150, 300, 300)),
}


def _write_slide_pdf(path: Path, pages: list[str]) -> None:
    slides = [Page(size=(300, 300), rects=[(rect, (0, 0, 0)) for rect in _SLIDE_PATTERNS[name]]) for name in pages]
    path.write_bytes(make_pdf(slides))


def _parse_pdf(task_id: str, base: Path, pdf: Path) -> None:
    slides_processor.process_slides_task(
        task_id=task_id,
        file_paths=[str(pdf)],
        model=MODEL,
        original_filenames=["slides.pdf"],
        spec=SlidesSpec(),
        provider="builtin",
        base_dir=str(base),
    )
