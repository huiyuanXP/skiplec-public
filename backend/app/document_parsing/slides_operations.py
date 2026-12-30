"""Render and describe slide images or extract embedded PDF text."""

import os

from pydantic import BaseModel, Field

from app.document_parsing.helpers import slide_splitter
from app.document_parsing.sidenote_handler import dedup_slides, generate_picture_descriptions_for_folder
from app.document_parsing.slides_processor import SLIDES_RENDER_DPI, _slides_page_key_transform, render_slide_pages
from app.document_parsing.source_jobs import (
    SourceFile,
    SourceInput,
    SourceJob,
    Sources,
    check_paid_vision,
    resolve_source,
    source_job,
    step_result,
)
from app.document_parsing.task_specs import SlidesSpec
from app.kernel import operations as ops
from app.kernel.artifacts import get_artifact_store, input_lineage_of, record_json_artifact, stale_artifacts
from app.kernel.projection_locks import workspace_projection_lock
from app.llm.task_calls import list_task_calls
from app.note_generation.step_jobs import step_slot
from app.note_generation.step_operations import StepArtifact
from app.notes.source_materials_state import pdf_hash_for_name
from app.shared.path_helper import UniversalFileHandler
from app.shared.pdf import open_pdf
from app.shared.stage_inputs import file_sha256, input_sha256, stage_is_current


def _slides(sources: Sources) -> list[SourceFile]:
    slides = sources.files("slides")
    if not slides:
        raise ops.conflict("Upload PDF slides first")
    return slides


def _check_slides(request: SourceInput, call: ops.OperationCall) -> None:
    _slides(Sources.from_call(call))


@source_job(
    "slides.render_pages",
    description=(
        "Render uploaded PDF slides for a task_id from source.list. Poll job.get for slides.pages artifacts, "
        "then run slides.describe_pages to analyze the images."
    ),
    input=SourceInput,
    family="slides",
    check=_check_slides,
)
def render_pages(job: SourceJob) -> dict:
    slides = _slides(job.sources)
    artifacts, reused = render_slide_pages(
        job.sources.folder,
        [slide.path for slide in slides],
        progress=lambda percent: job.progress("converting_pdf", percent),
        strict_record=True,
    )
    return step_result(artifacts, reused)


class DescribePages(SourceInput):
    model: str = Field(min_length=1, pattern=r"\S")
    provider: str = ""
    similarity_threshold: int = Field(default=SlidesSpec().similarity_threshold, ge=0, strict=True)


def _current_pages(sources: Sources) -> tuple[str, list[SourceFile]]:
    directory = os.path.join(sources.folder, "slides_img")
    files = UniversalFileHandler.list_files(directory, strict=True)
    pages = [path for path in files if slide_splitter(os.path.basename(path))]
    message = "Run slides.render_pages first for the current slides"
    if not pages:
        raise ops.conflict(message)

    slides = sources.files("slides")
    marker = os.path.join(directory, "pages.input.json")
    if marker in files:
        fingerprint = input_sha256(pdfs=[file_sha256(slide.path) for slide in slides], dpi=SLIDES_RENDER_DPI)
        if not slides or not stage_is_current(marker, fingerprint):
            raise ops.conflict(message)
    elif slides:
        # A same-name replacement can leave the old source head when registration fails.
        if any((slide.artifact.content_ref or {}).get("sha256") != file_sha256(slide.path) for slide in slides):
            raise ops.conflict(message)
        workspace = slides[0].artifact.workspace
        heads = {a.key: a for a in get_artifact_store().list_heads(workspace, kind="slides.pages")}
        stale = stale_artifacts(sources.folder, "slides.pages")
        keys = {slide.artifact.key for slide in slides}
        for page in pages:
            key = os.path.splitext(os.path.basename(page))[0]
            head = heads.get(key)
            if not head or (head.kind, key) in stale or (head.content_ref or {}).get("sha256") != file_sha256(page):
                raise ops.conflict(message)
            lineage = head.input_lineage
            inputs = lineage.get("inputs", []) if isinstance(lineage, dict) else lineage or []
            if {ref["key"] for ref in inputs if ref.get("kind") == "source.slides"} != keys:
                raise ops.conflict(message)
    return directory, slides


def _check_pages(request: DescribePages, call: ops.OperationCall) -> None:
    _current_pages(Sources.from_call(call))
    request.provider = check_paid_vision(call, request.model, request.provider, "slide_parsing")


@source_job(
    "slides.describe_pages",
    description=(
        "Describe distinct slide images after slides.render_pages. Poll job.get for slides.page_analysis "
        "and failed_images. Retry to describe only missing or failed images, then read results with artifact.get."
    ),
    input=DescribePages,
    family="slides",
    check=_check_pages,
)
def describe_pages(job: SourceJob) -> dict:
    directory, slides = _current_pages(job.sources)
    job.progress("analyzing_slides", 5)
    selected, warnings = dedup_slides(directory, job.params["similarity_threshold"], job.task.id)
    _, tokens, failures, artifact = generate_picture_descriptions_for_folder(
        image_folder=directory,
        splitter=slide_splitter,
        model=job.params["model"],
        provider=job.params["provider"],
        task_id=job.task.id,
        clerk_user_id=job.sources.user_id,
        selected_files=selected,
        progress_start=5,
        progress_end=95,
        should_cancel=job.should_stop,
        page_key_transform=_slides_page_key_transform(
            [slide.original_name for slide in slides], [slide.path for slide in slides], strict=True
        ),
    )
    if artifact is None:
        raise RuntimeError("Could not register slides.page_analysis. Retry this step.")
    reused = not tokens and not failures and not list_task_calls(job.sources.user_id, [job.task.id])
    return step_result([artifact], reused, tokens, failed_images=failures, warnings=warnings)


class PageTextResult(BaseModel):
    artifact: StepArtifact
    page_count: int
    blank_pages: list[str]


@ops.operation(
    "slides.extract_text",
    description=(
        "Extract embedded text from uploaded PDF slides for a task_id from source.list. Read the page map with "
        "artifact.get. Scanned pages without a text layer yield empty strings. For those pages, run "
        "slides.render_pages and then slides.describe_pages."
    ),
    input=SourceInput,
    output=PageTextResult,
    scope="sources:write",
    side_effect="write",
    idempotent=True,
    undo="none",
    mode="sync",
    resolve=resolve_source,
)
def extract_text(request: SourceInput, call: ops.OperationCall) -> PageTextResult:
    with step_slot(request.task_id, call.caller.user.clerk_user_id, "slides"):
        slides = _slides(Sources.from_call(call))
        pages = {}
        for slide in slides:
            prefix = pdf_hash_for_name(slide.original_name)
            with open_pdf(slide.path) as document:
                for index in range(document.page_count):
                    pages[f"{prefix}_{index + 1:03d}"] = document.text(index).strip()

        workspace = slides[0].artifact.workspace
        lineage = input_lineage_of(*(slide.artifact for slide in slides))
        store = get_artifact_store()
        with workspace_projection_lock("slides.page_text", workspace):
            head = store.head(workspace, "slides.page_text", "all_pages")
            if not head or head.input_lineage != lineage or store.read_json(head, migrate=False) != pages:
                head = record_json_artifact(
                    call.target,
                    "slides.page_text",
                    "all_pages",
                    pages,
                    producer="operation:slides.extract_text",
                    input_lineage=lineage,
                )
        return PageTextResult(
            artifact=StepArtifact.model_validate(head, from_attributes=True),
            page_count=len(pages),
            blank_pages=[key for key, text in pages.items() if not text],
        )
