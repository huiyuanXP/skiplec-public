"""Which chapter of the current note each stored quiz set or reading-progress entry belongs to.

Pure. One principle: a record goes to a chapter only when that chapter is certain to be its own,
and has no chapter otherwise, so that a score or a read never counts for another chapter. A record
remembers the outline the note had when it was last placed. Its chapter is the one that kept its
text; or that kept its title, when no other chapter can have taken the title over; or the only one
of the note that changed. A record that lost its chapter returns when its text is unique in the
note, and an old digest also needs its stored title.
"""

from __future__ import annotations

import hashlib
import re
from collections.abc import Collection, Iterator, Mapping, Sequence
from dataclasses import dataclass, replace
from functools import lru_cache
from typing import Protocol

from app.learning.chapters import MARKDOWN, MAX_CHAPTERS, Chapter
from app.learning.legacy_digests import UpgradedOrigin, is_legacy, legacy_digest, legacy_title
from app.learning.quiz_store import ChapterMark, ChapterPlace, Outline, QuizSet

_HTML_IMAGE = re.compile(r"<img\b[^>]*>", re.IGNORECASE)
_ESCAPED_NUMBER = re.compile(r"^\d{1,9}\\[.)][ \t]+")


class Placeable(Protocol):
    """A stored record that remembers which chapter it was last placed in."""

    @property
    def id(self) -> str: ...

    @property
    def chapter_index(self) -> int | None: ...

    @property
    def chapter_digest(self) -> str: ...

    @property
    def placed_title(self) -> str: ...

    @property
    def placed_digest(self) -> str: ...

    @property
    def placed_outline(self) -> Outline: ...


@dataclass(frozen=True)
class Placement:
    # The chapter the set belongs to, or the last place it held when no chapter matches.
    place: ChapterPlace
    # True when the chapter's text differs from what the questions were written from.
    stale: bool


@dataclass(frozen=True)
class PlacedSet:
    quiz_set: QuizSet
    chapter_index: int
    # True when the chapter's text changed since the questions were written.
    stale: bool


def current_sets(sets: Sequence[QuizSet], placements: Mapping[str, Placement]) -> dict[int, PlacedSet]:
    """Chapter index -> its newest set; a set without a chapter is left out."""
    current: dict[int, PlacedSet] = {}
    # The store lists the newest set first.
    for quiz_set in sets:
        placement = placements[quiz_set.id]
        index = placement.place.index
        if index is not None:
            current.setdefault(index, PlacedSet(quiz_set, index, placement.stale))
    return current


def _content(text: str) -> Iterator[str]:
    for block in MARKDOWN.parse(text):
        for token in block.children or (block,):
            if token.type == "text":
                content = token.content
                # The editor can turn an escaped item number into an ordered list.
                if block.children and token is block.children[0] and (number := _ESCAPED_NUMBER.match(block.content)):
                    content = content[number.end() - 1 :]
                yield "".join(content.split())
            elif token.type in ("code_inline", "code_block", "fence") or token.type.startswith("math_"):
                # Markdown normalizes NUL to U+FFFD, so these boundaries belong only to literal spans.
                if token.content:
                    yield "\0" + token.content + "\0"
            elif token.type == "link_open":
                yield "\0href:" + str(token.attrGet("href")) + "\0"
            elif token.type in ("html_inline", "html_block"):
                yield "".join(_HTML_IMAGE.sub("", token.content).split())


@lru_cache(maxsize=MAX_CHAPTERS + 1)
def chapter_digest(text: str) -> str:
    """Reuse the listed bodies and tail across progress, quizzes and the locked recheck."""
    plain = "".join(_content(text))
    return "2:" + hashlib.sha256(plain.encode("utf-8", "surrogatepass")).hexdigest()


# Chapters without text all look alike, so an empty text says nothing about which one it is.
_NO_TEXT = {chapter_digest(""), legacy_digest("")}


def title_mark(title: str) -> str:
    """Short hash of a chapter title; titles are only compared, and the mark must stay small."""
    return hashlib.sha256(title.encode("utf-8", "surrogatepass")).hexdigest()[:16]


def outline_of(chapters: Sequence[Chapter], *, legacy: bool = False) -> Outline:
    """A mark per chapter, and one more for the text of the chapters a long note does not list."""
    digest = legacy_digest if legacy else chapter_digest
    marks = [ChapterMark(title_mark(legacy_title(c) if legacy else c.title), digest(c.text)) for c in chapters]
    if chapters and chapters[-1].unlisted:
        marks.append(ChapterMark("", digest(chapters[-1].unlisted)))
    return tuple(marks)


def chapter_place(chapter: Chapter, chapters: Sequence[Chapter]) -> ChapterPlace:
    """Where a set written from `chapter`, one of the note's `chapters`, belongs."""
    return ChapterPlace(chapter.index, chapter.title, chapter_digest(chapter.text), outline_of(chapters))


def kept_outline(outline: Outline, digests: Collection[str]) -> Outline:
    """The part of an outline that decides whether a chapterless record can return.

    `_restored` only compares how many times each of its digests appears among the listed
    chapters, so two marks per digest tell a unique text from a shared one. A trailing unlisted
    mark stays at index `MAX_CHAPTERS`, padded after 60 marks, so `_closed` keeps its verdict.
    """
    wanted = set(digests)
    # A missing v1 origin can correspond to any v2 text. Retain those digests until it returns.
    # A one-character title distinguishes listed marks from the tail in the read codec.
    mixed = any(is_legacy(d) for d in wanted) and any(d.startswith("2:") for d in wanted)
    seen: dict[str, int] = {}
    kept: list[ChapterMark] = []
    for mark in outline[:MAX_CHAPTERS]:
        if not mixed and mark.digest not in wanted:
            continue
        count = seen.get(mark.digest, 0)
        if count >= 2:
            continue
        seen[mark.digest] = count + 1
        kept.append(ChapterMark("-", mark.digest) if mixed else mark)
    if len(outline) > MAX_CHAPTERS:
        kept = kept[:MAX_CHAPTERS]
        kept.extend(ChapterMark("", "") for _ in range(MAX_CHAPTERS - len(kept)))
        kept.append(outline[MAX_CHAPTERS])
    return tuple(kept)


def _closed(old: Outline, new: Outline) -> bool:
    """Whether no chapter can have moved between the listed ones and those a long note does not list."""
    return old[MAX_CHAPTERS:] == new[MAX_CHAPTERS:]


def _rewritten(old: Outline, new: Outline, index: int) -> bool:
    """Whether the chapter at `index` of `new` has a text none of the old chapters had."""
    digest = new[index].digest
    return digest in _NO_TEXT or all(mark.digest != digest for mark in old)


def _followed(old: Outline, new: Outline) -> dict[int, int]:
    """Old chapter index -> new, for the chapters that are certain to be the same."""
    before, after = old[:MAX_CHAPTERS], new[:MAX_CHAPTERS]
    found: dict[int, int] = {}
    # Same title and text. Copies are told apart by their order, which needs all of them to be there.
    for mark in set(before):
        if mark.digest not in _NO_TEXT:
            was = [index for index, other in enumerate(before) if other == mark]
            now = [index for index, other in enumerate(after) if other == mark]
            if len(was) == len(now):
                found.update(zip(was, now, strict=True))
    if not _closed(old, new):
        return found
    # Same text under another title, when no other chapter had or has that text.
    texts_before, texts_after = [mark.digest for mark in before], [mark.digest for mark in after]
    for index, digest in enumerate(texts_before):
        if digest not in _NO_TEXT and texts_before.count(digest) == texts_after.count(digest) == 1:
            found[index] = texts_after.index(digest)
    # Same title over a new text. Of several chapters with the title, the others must all be in their order.
    kept_text = dict(found)
    for index, mark in enumerate(before):
        if index not in kept_text:
            was = [other for other, m in enumerate(before) if m.title == mark.title]
            now = [other for other, m in enumerate(after) if m.title == mark.title]
            if len(was) != len(now):
                continue
            target = now[was.index(index)]
            others = all(kept_text.get(o) == n for o, n in zip(was, now, strict=True) if o != index)
            if others and _rewritten(old, new, target):
                found[index] = target
    return found


def _restored(quiz_set: Placeable, now: Outline, legacy: Outline) -> int | None:
    """The one chapter with the text the set was last placed on or written from, if no other chapter ever had it.

    A legacy digest drops operators such as `*` and `_`, so a legacy match proves the chapter of
    a record that lost its place only when no other chapter shares the digest and the stored
    title also matches. A record that keeps its chapter finds its original text by its digest.
    """
    before = [mark.digest for mark in quiz_set.placed_outline[:MAX_CHAPTERS]]
    title = title_mark(quiz_set.placed_title)
    for digest in (quiz_set.placed_digest, quiz_set.chapter_digest):
        # The last placement may already be current while the original text is still missing.
        source = legacy if is_legacy(digest) else now
        after = [mark.digest for mark in source[:MAX_CHAPTERS]]
        own = int(digest == quiz_set.placed_digest)
        if digest in _NO_TEXT or before.count(digest) != own or after.count(digest) != 1:
            continue
        index = after.index(digest)
        if quiz_set.chapter_index is None and is_legacy(digest) and title not in (
            now[index].title,
            legacy[index].title,
        ):
            continue
        # A returning v1 origin may already have belonged to a neighbour in the v2 outline.
        if now[index].digest == digest or now[index].digest not in before:
            return index
    return None


def _matching(quiz_set: Placeable, now: Outline, legacy: Outline, followed: Mapping[int, int]) -> int | None:
    """The current index of the set's chapter; `followed` starts from the set's own outline."""
    own = quiz_set.chapter_index
    if own is not None and own in followed:
        return followed[own]
    comparison = legacy if is_legacy(quiz_set.placed_digest) else now
    if not _closed(quiz_set.placed_outline, comparison):
        return None
    restored = _restored(quiz_set, now, legacy)
    if restored is not None or own is None:
        return restored
    # New title and new text: the chapter is the only one that changed when all others kept their places.
    old = quiz_set.placed_outline
    others = [index for index in range(len(old[:MAX_CHAPTERS])) if index != own]
    in_place = len(old) == len(comparison) and all(followed.get(index) == index for index in others)
    return own if in_place and _rewritten(old, comparison, own) else None


def _stored_place(quiz_set: Placeable) -> ChapterPlace:
    return ChapterPlace(
        quiz_set.chapter_index, quiz_set.placed_title, quiz_set.placed_digest, quiz_set.placed_outline
    )


def _home(quiz_set: Placeable) -> int | str:
    """The stored chapter of a set, or the text it lost; the sets of one chapter share it."""
    return quiz_set.placed_digest if quiz_set.chapter_index is None else quiz_set.chapter_index


def _strength(item: Placeable, index: int, now: Outline, legacy: Outline) -> int:
    """How well a record's own marks identify the chapter: exact text, v1 text or v2 title, v1 title alone."""
    digests = (item.placed_digest, item.chapter_digest)
    if now[index].digest in digests:
        return 3
    if legacy and legacy[index].digest in digests:
        return 1 if item.chapter_index is None else 2
    if item.chapter_index is not None and not is_legacy(item.placed_digest):
        return 2
    return 0


def place(sets: Sequence[Placeable], chapters: Sequence[Chapter]) -> dict[str, Placement]:
    """Record id -> placement: its own chapter where that is certain, else its last place with no index."""
    if not sets:
        return {}
    now = outline_of(chapters)
    needs_legacy = any(is_legacy(s.placed_digest) or is_legacy(s.chapter_digest) for s in sets)
    legacy = outline_of(chapters, legacy=True) if needs_legacy else ()
    followed: dict[Outline, dict[int, int]] = {}
    found: dict[str, int | None] = {}
    strength: dict[str, int] = {}
    for item in sets:
        old = item.placed_outline
        comparison = legacy if is_legacy(item.placed_digest) else now
        if item.chapter_index is not None and old not in followed:
            followed[old] = _followed(old, comparison)
        index = _matching(item, now, legacy, followed.get(old, {}))
        found[item.id] = index
        if index is not None:
            strength[item.id] = _strength(item, index, now, legacy)

    placed: dict[str, Placement] = {}
    for quiz_set in sets:
        index = found[quiz_set.id]
        # A chapter that holds the text of another chapter's set is that set's. A record without a
        # chapter returns by its own text alone (see `_restored`), so it joins the chapter's records.
        if index is None or (
            quiz_set.chapter_index is not None
            and strength[quiz_set.id] < 3
            and any(
                found[other.id] == index
                and _home(other) != _home(quiz_set)
                and strength[other.id] > strength[quiz_set.id]
                for other in sets
            )
        ):
            placed[quiz_set.id] = Placement(replace(_stored_place(quiz_set), index=None), stale=True)
            continue
        chapter = chapters[index]
        digest = now[index].digest
        same_text = is_legacy(quiz_set.chapter_digest) and legacy[index].digest == quiz_set.chapter_digest
        # A legacy digest drops operators such as `*`, so only a record that was already in this
        # chapter before the upgrade and kept its title confirms its original text. Every other
        # match keeps its old origin, so restoring the original text still recognizes the record.
        own = quiz_set.chapter_index
        upgrade = (
            same_text
            and is_legacy(quiz_set.placed_digest)
            and own is not None
            and own in followed.get(quiz_set.placed_outline, {})
            and quiz_set.placed_outline[own].title == legacy[index].title
        )
        target = UpgradedOrigin if upgrade else ChapterPlace
        placed[quiz_set.id] = Placement(
            target(index, chapter.title, digest, now), stale=not same_text and digest != quiz_set.chapter_digest
        )
    return placed


def placed_at(quiz_set: QuizSet, place: ChapterPlace) -> QuizSet:
    """The set, stored as belonging to `place`."""
    return replace(
        quiz_set,
        chapter_index=place.index,
        chapter_digest=place.digest if isinstance(place, UpgradedOrigin) else quiz_set.chapter_digest,
        placed_title=place.title,
        placed_digest=place.digest,
        placed_outline=place.outline,
    )


def moved_sets(sets: Sequence[QuizSet], placements: Mapping[str, Placement]) -> dict[str, ChapterPlace]:
    """The sets whose stored place differs from their placement."""
    return {
        quiz_set.id: placements[quiz_set.id].place
        for quiz_set in sets
        if placements[quiz_set.id].place != _stored_place(quiz_set)
    }
