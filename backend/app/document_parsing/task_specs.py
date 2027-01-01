"""Per-task parameter definitions for slides and recording parsing.

A spec is built once at the request boundary, persisted in the task's
``result.workflow`` (``slides`` / ``recording`` blocks), and read back by every
runtime (Celery, Lambda, ECS one-off, retry) through ``from_task_result``.
"""

from typing import Any, Literal

from pydantic import BaseModel, ConfigDict, Field

from app.media_processing.image_comparator import DEFAULT_SIMILARITY_THRESHOLD
from app.transcription.settings_service import TranscriptionSelection

DEFAULT_FRAME_INTERVAL_SECONDS = 30
RecordingSource = Literal["transcript", "screenshot"]
SOURCE_TRANSCRIPT: RecordingSource = "transcript"
SOURCE_SCREENSHOT: RecordingSource = "screenshot"
RECORDING_SOURCES = (SOURCE_TRANSCRIPT, SOURCE_SCREENSHOT)


class SimilaritySpec(BaseModel):
    similarity_threshold: int = Field(
        default=DEFAULT_SIMILARITY_THRESHOLD,
        ge=0,
        strict=True,
        description="Maximum perceptual hash distance for an image to count as a repeat of the last kept image.",
    )


class SlidesSpec(SimilaritySpec):
    model_config = ConfigDict(frozen=True)

    def to_dict(self) -> dict[str, Any]:
        return {"similarity_threshold": self.similarity_threshold}

    @classmethod
    def from_dict(cls, data: dict[str, Any] | None) -> "SlidesSpec":
        data = data or {}
        return cls(similarity_threshold=int(data.get("similarity_threshold", DEFAULT_SIMILARITY_THRESHOLD)))

    @classmethod
    def from_task_result(cls, result: dict[str, Any] | None) -> "SlidesSpec":
        """Read the spec from a task's ``result``; missing keys take the defaults."""
        return cls.from_dict(_workflow(result).get("slides"))


class ScreenshotSpec(SimilaritySpec):
    model_config = ConfigDict(frozen=True)

    frame_interval_seconds: int = Field(
        default=DEFAULT_FRAME_INTERVAL_SECONDS,
        ge=1,
        strict=True,
        description="Seconds between frames sampled from the recording.",
    )


class TranscriptSpec(BaseModel):
    model_config = ConfigDict(frozen=True)

    transcription: TranscriptionSelection | None = None


class RecordingSpec(ScreenshotSpec, TranscriptSpec):
    """Which recording pipelines run (``sources``), screenshot settings and transcription choice."""

    sources: tuple[RecordingSource, ...] = Field(
        default=RECORDING_SOURCES, min_length=1, description="Recording pipelines to run."
    )

    @property
    def screenshot_enabled(self) -> bool:
        return SOURCE_SCREENSHOT in self.sources

    @property
    def transcript_enabled(self) -> bool:
        return SOURCE_TRANSCRIPT in self.sources

    def to_dict(self) -> dict[str, Any]:
        return {
            "sources": list(self.sources),
            "frame_interval_seconds": self.frame_interval_seconds,
            "similarity_threshold": self.similarity_threshold,
            "transcription": self.transcription.to_dict() if self.transcription is not None else None,
        }

    @classmethod
    def from_dict(cls, data: dict[str, Any] | None) -> "RecordingSpec":
        data = data or {}
        return cls(
            sources=tuple(data.get("sources") or RECORDING_SOURCES),
            frame_interval_seconds=int(data.get("frame_interval_seconds", DEFAULT_FRAME_INTERVAL_SECONDS)),
            similarity_threshold=int(data.get("similarity_threshold", DEFAULT_SIMILARITY_THRESHOLD)),
            transcription=TranscriptionSelection.from_dict(data.get("transcription")),
        )

    @classmethod
    def from_task_result(cls, result: dict[str, Any] | None) -> "RecordingSpec":
        """Read the spec from a task's ``result``; missing keys take the defaults.

        A row stored without a ``recording`` block still names its sources in
        ``selected_sources`` (workflow or inputs); those are honored so a retry
        does not pay for a pipeline the user never selected.
        """
        workflow = _workflow(result)
        block = workflow.get("recording")
        if isinstance(block, dict):
            return cls.from_dict(block)
        inputs = (result or {}).get("inputs") if isinstance(result, dict) else None
        sources = workflow.get("selected_sources") or (inputs or {}).get("selected_sources")
        if isinstance(sources, str):
            sources = [source.strip().lower() for source in sources.split(",") if source.strip()]
        return cls.from_dict({"sources": sources})


def _workflow(result: dict[str, Any] | None) -> dict[str, Any]:
    workflow = result.get("workflow") if isinstance(result, dict) else None
    return workflow if isinstance(workflow, dict) else {}
