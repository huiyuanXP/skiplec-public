"""Recommended recipes for a recording's distinct frames and transcript."""

import os
from collections.abc import Callable, Mapping
from dataclasses import dataclass
from typing import Any

from app.document_parsing import transcript_pipeline
from app.document_parsing.helpers import frame_splitter
from app.document_parsing.image_descriptions import Selection, image_steps
from app.document_parsing.screenshot_pipeline import extract_screenshots
from app.document_parsing.sidenote_handler import dedup_frames
from app.document_parsing.task_specs import ScreenshotSpec, TranscriptSpec
from app.kernel.artifacts import Artifact
from app.kernel.recipe_runner import RecipeRun, RunOptions, recipe_run
from app.kernel.recipes import Budget, Goal, Recipe, Step, register_goal, register_recipe
from app.shared.stage_inputs import file_sha256, input_sha256
from app.shared.task_folders import note_folder


@dataclass(frozen=True)
class RecordingInputs:
    media_path: str
    params: ScreenshotSpec | TranscriptSpec
    subtitle_path: str | None = None
    strict: bool = False

    @property
    def frame_dir(self) -> str:
        return os.path.join(os.path.dirname(self.media_path), "frames")


@dataclass(frozen=True)
class FrameSelection(Selection):
    artifact: Artifact | None = None


def _extract(run: RecipeRun) -> tuple[list[str], bool]:
    inputs = run.inputs
    return extract_screenshots(inputs.media_path, inputs.frame_dir, inputs.params, strict_record=inputs.strict)


def _select(run: RecipeRun) -> FrameSelection:
    inputs = run.inputs
    frames, _ = run.value("extract")
    if not frames:
        return FrameSelection(inputs.frame_dir, frame_splitter, names=[])
    artifact, names, warnings = dedup_frames(
        inputs.frame_dir, inputs.params.similarity_threshold, run.options.task_id or "", strict_record=inputs.strict
    )
    return FrameSelection(inputs.frame_dir, frame_splitter, names=names, warnings=warnings, artifact=artifact)


def _extract_audio(run: RecipeRun) -> tuple[str, bool] | None:
    inputs, task_id = run.inputs, run.options.task_id or ""
    if inputs.subtitle_path:
        return None
    # The standalone extraction job promises a recording.audio artifact even after a transcript is available.
    if not inputs.strict:
        input_sha = input_sha256(source=file_sha256(inputs.media_path))
        if transcript_pipeline._stored_transcription(inputs.media_path, input_sha, task_id):
            return None
    return transcript_pipeline.extract_audio(task_id, inputs.media_path, strict_record=inputs.strict)


def _transcribe(run: RecipeRun) -> transcript_pipeline.TranscriptResult:
    inputs, options = run.inputs, run.options
    task_id = options.task_id or ""
    if inputs.subtitle_path:
        return transcript_pipeline.import_subtitles(
            task_id, inputs.media_path, inputs.subtitle_path, clerk_user_id=options.clerk_user_id
        )
    return transcript_pipeline.transcribe_speech(
        task_id,
        inputs.media_path,
        clerk_user_id=options.clerk_user_id,
        selection=inputs.params.transcription,
    )


SCREENSHOTS = register_recipe(
    Recipe(
        name="recording.screenshots",
        description="Select distinct frames from a video and describe their content.",
        purpose="recording_parse",
        params=ScreenshotSpec,
        steps=(
            Step(
                name="extract",
                description="Sample video frames at the requested interval.",
                prompt=(
                    "Call recording.extract_frames with the recording task_id and frame_interval_seconds as "
                    "interval_seconds. Poll job.get until the recording.frames/all list is ready."
                ),
                inputs=("source.recording",),
                produces="recording.frames",
                tools=("recording.extract_frames",),
                compute=_extract,
            ),
            Step(
                name="select",
                description="Keep visually distinct frames in chronological order.",
                prompt=(
                    "Call recording.dedup_frames with the same task_id and similarity_threshold. "
                    "Poll job.get for the selected recording.frame artifacts and keep any warnings."
                ),
                inputs=("recording.frames",),
                produces="recording.frame",
                tools=("recording.dedup_frames",),
                compute=_select,
            ),
            *image_steps(source="recording", images="recording.frame", description="recording.frame_description"),
        ),
    )
)

TRANSCRIPT = register_recipe(
    Recipe(
        name="recording.transcript",
        description="Produce a lecture transcript from speech or uploaded subtitles.",
        purpose="recording_parse",
        params=TranscriptSpec,
        steps=(
            Step(
                name="extract_audio",
                description="Prepare audio for speech recognition when needed.",
                prompt=(
                    "Skip conversion for subtitles, a reusable transcript or an audio recording. "
                    "For video, call recording.extract_audio with the recording task_id and poll job.get "
                    "until recording.audio is ready."
                ),
                inputs=("source.recording",),
                produces="recording.audio",
                tools=("recording.extract_audio",),
                compute=_extract_audio,
            ),
            Step(
                name="transcribe",
                description="Import subtitles or transcribe the prepared audio.",
                prompt=(
                    "For uploaded subtitles call recording.import_subtitles with the task_id. Otherwise call "
                    "recording.transcribe with the recording task_id to reuse saved work and transcribe any "
                    "remaining audio. Poll job.get for recording.transcript."
                ),
                inputs=("recording.audio", "source.subtitle"),
                produces="recording.transcript",
                tools=("recording.transcribe", "recording.import_subtitles"),
                compute=_transcribe,
            ),
        ),
    )
)

for recipe, sources in (
    (SCREENSHOTS, ("source.recording",)),
    (TRANSCRIPT, ("source.recording", "source.subtitle")),
):
    register_goal(
        Goal(
            name=recipe.name,
            description=recipe.description,
            target=recipe.steps[-1].produces,
            sources=sources,
            budget=Budget(tokens=1_000_000, minutes=60, submissions=5),
            recipe=recipe.name,
        )
    )


def run_screenshots(
    inputs: RecordingInputs,
    options: RunOptions,
    *,
    given: Mapping[str, Any] | None = None,
    until: str | None = None,
) -> Any:
    with recipe_run(SCREENSHOTS.name, note_folder(os.path.dirname(inputs.media_path)), options) as run:
        return run.execute(inputs, given=given, until=until)


def run_transcript(
    inputs: RecordingInputs,
    options: RunOptions,
    *,
    given: Mapping[str, Any] | None = None,
    until: str | None = None,
) -> Any:
    with recipe_run(TRANSCRIPT.name, note_folder(os.path.dirname(inputs.media_path)), options) as run:
        return run.execute(inputs, given=given, until=until)


def transcript_options(*, clerk_user_id: str, task_id: str, should_stop: Callable[[], bool]) -> RunOptions:
    return RunOptions(
        clerk_user_id=clerk_user_id,
        task_id=task_id,
        should_stop=lambda: should_stop() or transcript_pipeline._task_deleted(task_id),
    )
