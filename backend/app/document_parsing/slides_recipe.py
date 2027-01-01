"""Render, select and describe slide pages in the note's workspace."""

import os
from collections.abc import Callable, Mapping
from dataclasses import dataclass
from typing import Any

from app.document_parsing.helpers import slide_splitter
from app.document_parsing.image_descriptions import Selection, image_steps
from app.document_parsing.sidenote_handler import dedup_slides
from app.document_parsing.slides_processor import _slides_page_key_transform, render_slide_pages
from app.document_parsing.task_specs import SlidesSpec
from app.kernel.artifacts import Artifact
from app.kernel.recipe_runner import RecipeRun, RunOptions, recipe_run
from app.kernel.recipes import Budget, Goal, Recipe, Step, register_goal, register_recipe
from app.shared.task_folders import note_folder


@dataclass(frozen=True)
class SlidesInputs:
    folder: str
    file_paths: list[str]
    original_names: list[str]
    params: SlidesSpec
    strict: bool = False
    on_page: Callable[[int], None] | None = None


def _render(run: RecipeRun) -> tuple[list[Artifact], bool]:
    inputs: SlidesInputs = run.inputs
    return render_slide_pages(inputs.folder, inputs.file_paths, progress=inputs.on_page, strict_record=inputs.strict)


def _select(run: RecipeRun) -> Selection:
    inputs: SlidesInputs = run.inputs
    folder = os.path.join(inputs.folder, "slides_img")
    names, warnings = dedup_slides(folder, inputs.params.similarity_threshold, run.options.task_id or "")
    if not any(slide_splitter(name) for name in names):
        raise ValueError(f"No files found in directory: {folder}")
    page_key = _slides_page_key_transform(inputs.original_names, inputs.file_paths, strict=inputs.strict)
    return Selection(folder, slide_splitter, names, warnings, page_key)


RECIPE = register_recipe(
    Recipe(
        name="slides.parse",
        description="Render PDF slides and describe distinct pages in the original slide order.",
        purpose="slides_parse",
        params=SlidesSpec,
        steps=(
            Step(
                name="render",
                description="Render uploaded slides as ordered page images.",
                prompt=(
                    "Call slides.render_pages with the source task_id. Wait for the job to finish and "
                    "check its slides.pages artifacts before describing pages."
                ),
                inputs=("source.slides",),
                produces="slides.pages",
                tools=("slides.render_pages",),
                compute=_render,
            ),
            Step(
                name="select",
                description="Select distinct slides and map each page to its source PDF.",
                prompt=(
                    "Pass similarity_threshold, task_id and a vision model to slides.describe_pages. "
                    "The same job selects and describes the pages, so submit it only once."
                ),
                inputs=("slides.pages",),
                produces="slides.selected_pages",
                tools=("slides.describe_pages",),
                compute=_select,
            ),
            *image_steps(source="slides", images="slides.selected_pages", description="slides.page_description"),
        ),
    )
)

GOAL = register_goal(
    Goal(
        name=RECIPE.name,
        description="Produce ordered Markdown descriptions for the distinct pages of the uploaded slides.",
        target="slides.page_analysis",
        sources=("source.slides",),
        budget=Budget(tokens=1_000_000, minutes=60, submissions=5),
        recipe=RECIPE.name,
    )
)


def run_slides(
    inputs: SlidesInputs,
    options: RunOptions,
    *,
    given: Mapping[str, Any] | None = None,
    until: str | None = None,
) -> Any:
    with recipe_run(RECIPE.name, note_folder(inputs.folder), options) as run:
        return run.execute(inputs, given=given, until=until)
