"""Register structured outputs of slide and recording processing for owned notes."""

from functools import partial

from app.kernel.artifact_legacy import _TRANSCRIPT_FORMATS
from app.kernel.artifact_submission import register_output_submission
from app.notes.submission_kinds import owned_note_folder

_register = partial(register_output_submission, owned_folder=owned_note_folder)

_register(
    "slides.page_text", key="all_pages", inputs=(("source.slides", "*"),),
)
_register(
    "slides.page_analysis", key="all_pages",
    inputs=(("slides.pages", "*"), ("source.slides", "*")), files=("slides_img/all_pages.json",),
)
_register(
    "recording.page_analysis", key="all_pages",
    inputs=(("recording.frame", "*"), ("source.recording", "*")), files=("frames/all_pages.json",),
)
_register(
    "recording.transcript", key="transcript", inputs=(("source.recording", "*"),),
    files=tuple(f"transcription.{ext}" for ext in _TRANSCRIPT_FORMATS),
)
