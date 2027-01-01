"""Shared purpose catalog for API processes and background workers."""

from __future__ import annotations

import re
from collections.abc import Mapping
from dataclasses import dataclass, field
from typing import Literal

_PURPOSE_ID_RE = re.compile(r"^[a-z][a-z0-9_]{0,31}$")

PurposeNeeds = Literal["chat", "vision", "tools", "session"]


@dataclass(frozen=True)
class PurposeDefinition:
    purpose_id: str
    # Non-admin users may only pick the note-generation model list for this purpose.
    platform_note_models: bool = False
    # Capability an Agent Provider must satisfy to serve this purpose's default.
    needs: PurposeNeeds = "chat"
    # Resolve this purpose's model from another purpose when no saved default is usable.
    fallback_purpose: str | None = None
    # Sent as reasoning_effort for this purpose instead of the model-family default.
    reasoning_effort: str | None = None
    # The model catalog lists every purpose; Settings binds defaults only for defaultable ones.
    defaultable: bool = True
    plugin: str = ""
    usage_label: Mapping[str, str] = field(default_factory=dict)
    system_prompt: str = ""
    tools: tuple[str, ...] = ()
    on_finish: str | None = None


_purposes: dict[str, PurposeDefinition] = {}


def register_purpose(definition: PurposeDefinition | str) -> None:
    if isinstance(definition, str):
        definition = PurposeDefinition(definition)
    if not _PURPOSE_ID_RE.fullmatch(definition.purpose_id):
        raise ValueError(f"Invalid purpose id: {definition.purpose_id!r}")
    existing = _purposes.get(definition.purpose_id)
    if existing == definition:
        return
    if existing is not None:
        raise ValueError(f"Purpose {definition.purpose_id!r} is already registered")
    _purposes[definition.purpose_id] = definition


def unregister_purpose(purpose_id: str) -> None:
    _purposes.pop(purpose_id, None)


def remove_plugin(plugin_id: str) -> None:
    for definition in list_purposes():
        if plugin_id and definition.plugin == plugin_id:
            unregister_purpose(definition.purpose_id)


def get_purpose(purpose_id: str) -> PurposeDefinition | None:
    return _purposes.get(purpose_id)


def list_purposes() -> list[PurposeDefinition]:
    return list(_purposes.values())


register_purpose(PurposeDefinition("chat", needs="session"))
register_purpose(PurposeDefinition("note_generation", platform_note_models=True))
register_purpose(PurposeDefinition("translation"))
register_purpose(
    PurposeDefinition(
        "knowledge_suggestion",
        platform_note_models=True,
        fallback_purpose="note_generation",
        reasoning_effort="low",
    )
)
register_purpose(PurposeDefinition("slide_parsing", needs="vision", defaultable=False))
register_purpose(PurposeDefinition("lecture_parsing", needs="vision", defaultable=False))
register_purpose(PurposeDefinition("cheatsheet", platform_note_models=True))
register_purpose(PurposeDefinition("vibe_study", needs="session"))
