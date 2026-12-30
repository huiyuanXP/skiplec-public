"""Match the names of a knowledge point in the context of one note."""

from __future__ import annotations

import re
from collections import defaultdict
from collections.abc import Iterable, Mapping, Sequence
from dataclasses import dataclass, field

from app.learning.source_match import TermOccurrence, TermSpec, _is_whole_word, _normalize, find_terms, normalize_key
from app.learning.suggestions import MAX_ALIASES

_CJK_OR_SPACE = re.compile(
    r"[\s\u1100-\u11ff\u3040-\u31ff\u3400-\u9fff\uac00-\ud7af\uf900-\ufaff\uff66-\uffdc\U00020000-\U000323af]"
)


@dataclass(frozen=True)
class Named:
    key: str
    term: str
    aliases: tuple[str, ...] = ()


def is_abbreviation(name: str) -> bool:
    return len(name) <= 10 and not _CJK_OR_SPACE.search(name) and sum(c.isupper() for c in name) >= 2


def is_common_word(name: str) -> bool:
    if not name.isalpha():
        return False
    if _CJK_OR_SPACE.search(name):
        return len(name) <= 2 and all(_CJK_OR_SPACE.fullmatch(char) for char in name)
    return not is_abbreviation(name)


def needs_context(name: str) -> bool:
    return is_abbreviation(name) or is_common_word(name)


def merge_aliases(term: str, *groups: Iterable[str]) -> tuple[str, ...]:
    """Keep the first spelling of each alias, in group order."""
    seen = {"", normalize_key(term)}
    aliases = []
    for group in groups:
        for name in group:
            key = normalize_key(name)
            if key not in seen:
                seen.add(key)
                aliases.append(name.strip())
                if len(aliases) == MAX_ALIASES:
                    return tuple(aliases)
    return tuple(aliases)


@dataclass
class _Prefix:
    children: dict[str, _Prefix] = field(default_factory=dict)
    name: str = ""


def _occurrences(text: str, names: Iterable[str]) -> list[TermOccurrence]:
    """Use the source matcher's boundaries, offsets and leftmost-longest ordering."""
    specs = [TermSpec(name, name) for name in names if name]
    if len(specs) <= 512:
        return find_terms(text, specs)

    # Thousands of aliases would each scan the entire note in find_terms' substring filter.
    root = _Prefix()
    for spec in specs:
        node = root
        for char in spec.term:
            node = node.children.setdefault(char, _Prefix())
        node.name = spec.key

    source = _normalize(text, casefold=True)
    hits = []
    start = 0
    while start < len(source.text):
        node = root
        longest = ""
        end = start
        while end < len(source.text) and (child := node.children.get(source.text[end])):
            node = child
            end += 1
            if node.name and _is_whole_word(source.text, start, end):
                longest = node.name
        if longest:
            end = start + len(longest)
            hits.append(TermOccurrence(longest, source.starts[start], source.ends[end - 1]))
            start = end
        else:
            start += 1
    return hits


def find_names(text: str, items: Sequence[Named], meanings: Mapping[str, str] | None = None) -> list[TermOccurrence]:
    """A note's recorded meaning takes precedence even over a point's primary name."""
    if not text or not items:
        return []
    if not meanings and not any(item.aliases for item in items):
        return find_terms(text, [TermSpec(item.key, item.term) for item in items])

    owners: dict[str, set[str]] = defaultdict(set)
    chosen: dict[str, str] = {}
    contextual: set[str] = set()
    for item in items:
        chosen.setdefault(normalize_key(item.term), item.key)
        for name in (item.term, *item.aliases):
            key = normalize_key(name)
            owners[key].add(item.key)
            if needs_context(name):
                contextual.add(key)

    valid = {item.key for item in items}
    for name, target in (meanings or {}).items():
        if not target or target in valid:
            chosen[normalize_key(name)] = target
    for key, keys in owners.items():
        if key not in contextual and len(keys) == 1:
            chosen.setdefault(key, next(iter(keys)))

    # Unconfirmed words must leave overlapping names available to the matcher.
    names = {key for key, target in chosen.items() if target}
    hits = _occurrences(text, names)
    supported = {chosen[hit.key] for hit in hits if hit.key in owners and hit.key not in contextual}
    additions = set()
    for key in contextual - chosen.keys():
        matches = owners[key] & supported
        if len(matches) == 1:
            chosen[key] = matches.pop()
            additions.add(key)
    if additions:
        hits = _occurrences(text, names | additions)
    return [TermOccurrence(chosen[hit.key], hit.start, hit.end) for hit in hits]
