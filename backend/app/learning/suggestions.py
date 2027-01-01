"""Knowledge points proposed from a note's text, until the user accepts or ignores them.

A suggestion lives in its own table, so lists, counts, reviews and progress see confirmed points
only. Accepting one creates the knowledge point under the suggestion's id through the same
`KnowledgeStore.create_point` rules as a manual one. An ignored or accepted row stays, and its
names keep the concept from being suggested again.
"""

from __future__ import annotations

from collections.abc import Mapping, Sequence
from dataclasses import dataclass, field
from datetime import datetime
from enum import StrEnum
from typing import Any, TypedDict

from app.learning.models import KnowledgeKind

MAX_ALIASES = 8


class PassageMeanings(TypedDict, total=False):
    """What the names tied to one passage mean, split by where each name appears.

    `text` holds names the passage's own text mentions; `headings` holds names that only appear in
    headings above the passage. Keys are normalized name keys in both fields.
    """

    text: Mapping[str, str]
    headings: Mapping[str, str]


class SuggestionState(StrEnum):
    SUGGESTED = "suggested"
    ACCEPTED = "accepted"
    IGNORED = "ignored"


class DefinitionSource(StrEnum):
    """Where a definition's text comes from."""

    USER = "user"
    NOTE = "note"
    WIKIPEDIA = "wikipedia"


@dataclass(frozen=True)
class MatchSuggestion:
    id: str
    term: str
    term_key: str
    aliases: tuple[str, ...]


@dataclass(frozen=True)
class Suggestion:
    id: str
    clerk_user_id: str
    term: str
    term_key: str
    kind: KnowledgeKind
    definition: str
    aliases: tuple[str, ...]
    # The encyclopedia entry about the same concept; None while it is unknown or uncertain.
    source_url: str | None
    definition_source: DefinitionSource
    source_task_id: str
    state: SuggestionState
    created_at: datetime
    updated_at: datetime


@dataclass(frozen=True)
class NoteScan:
    """What extraction already did for one note."""

    # Digest of each passage a reply was paid for -> its names' meanings, split by source.
    seen: Mapping[str, PassageMeanings] = field(default_factory=dict)
    # Name key -> id of the point or suggestion it means in the current text; "" means something else.
    meanings: Mapping[str, str] = field(default_factory=dict)
    # Paid model replies not yet turned into suggestions; a retry settles them first.
    pending: Mapping[str, Any] | None = None
    enabled: bool = True


@dataclass(frozen=True)
class EntryLink:
    """An encyclopedia entry confirmed to describe a waiting suggestion."""

    suggestion_id: str
    source_url: str
    # None keeps the definition taken from the note.
    definition: str | None = None


def note_meanings(seen: Mapping[str, PassageMeanings], order: Sequence[str]) -> dict[str, str]:
    """What each name means in the note's current text.

    Passages that were removed no longer count. When passages disagree about a name, leave it
    unmarked rather than attach a wrong definition. Passages that write a name themselves decide
    it, because unrelated passages under a heading must not attest an old meaning.
    """
    groups: dict[str, tuple[list[str], list[str]]] = {}
    for digest in order:
        passage = seen.get(digest, {})
        for key, target in passage.get("text", {}).items():
            groups.setdefault(key, ([], []))[0].append(target)
        for key, target in passage.get("headings", {}).items():
            groups.setdefault(key, ([], []))[1].append(target)
    meanings: dict[str, str] = {}
    for key, (text_values, heading_values) in groups.items():
        values = text_values or heading_values
        non_empty = [value for value in values if value]
        distinct = set(non_empty)
        if len(distinct) == 1:
            target = non_empty[0]
            if len(non_empty) > len(values) - len(non_empty):
                meanings[key] = target
                continue
        meanings[key] = ""
    return meanings
