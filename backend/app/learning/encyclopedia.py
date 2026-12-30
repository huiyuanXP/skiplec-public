"""Shared Wikipedia lookups for knowledge point suggestions.

Requests carry titles only. The cache is shared across accounts because the response for a title
does not depend on the user, and the returned text is attributed to Wikipedia where it is shown.
"""

from __future__ import annotations

import importlib.util
import re
import time
from collections.abc import Sequence
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from typing import Any
from urllib.parse import quote

import httpx

from app.learning.suggestion_store import SuggestionStore
from app.shared.logger import get_logger

logger = get_logger(__name__)

USER_AGENT = "glossary-lookup/1.0"
CACHE_TTL = timedelta(days=90)
LOOKUP_TIMEOUT_SECONDS = 20.0
BATCH_SIZE = 20

EN_HOST = "en.wikipedia.org"
ZH_HOST = "zh.wikipedia.org"

# HTTP/2 only when the h2 package is installed in the deployment image.
_HAS_H2 = importlib.util.find_spec("h2") is not None

_EN_QUERY: dict[str, str | int] = {
    "action": "query",
    "format": "json",
    "formatversion": 2,
    "redirects": 1,
    "prop": "pageprops|extracts|langlinks|info",
    "ppprop": "disambiguation",
    "inprop": "url",
    "exintro": 1,
    "explaintext": 1,
    "exsentences": 1,
    "exlimit": 20,
    "lllang": "zh",
    "lllimit": "max",
}
_ZH_QUERY: dict[str, str | int] = {
    "action": "query",
    "format": "json",
    "formatversion": 2,
    "redirects": 1,
    "prop": "pageprops|extracts|info",
    "ppprop": "disambiguation",
    "inprop": "url",
    "exintro": 1,
    "explaintext": 1,
    "exsentences": 1,
    "exlimit": 20,
    "variant": "zh-cn",
}

_PARENS = re.compile(r"\(([^()]*)\)|（([^（）]*)）")
_LATEX_RESIDUE = re.compile(r"displaystyle|[\\{}]")
_WHITESPACE = re.compile(r"\s+")
_SPACE_BEFORE_PUNCTUATION = re.compile(r"\s+([,.;:!?，。；：！？])")
_SENTENCE_ENDINGS = frozenset(".!?。！？")

# IPA marks and letters that do not occur in ordinary parenthetical prose. An ordinary
# parenthesis made only of ASCII letters (such as "(a)") is kept.
_IPA_MARKERS = frozenset("ˈˌːˑəɪʊɛɔæɑɒʌɜɚɝθðʃʒŋɡɫɹɾɻʔβχɣʝɲʎʟʋɥʍçɟʄɠʛɦɬɮɯɰɱɳɴɸʂʈʐʑɺɧɞʉɘɵɤɨɐɯøœ")
_IPA_SPACE = frozenset(" .'()[]/-–—")


@dataclass(frozen=True)
class Entry:
    title: str
    url: str
    summary: str
    definition: str | None


class _LookupFailure(RuntimeError):
    def __init__(self, reason: str, status: int | None = None) -> None:
        super().__init__(reason)
        self.reason = reason
        self.status = status


class _Trouble:
    """Stops further requests and emits one structured log without terms."""

    def __init__(self) -> None:
        self.stopped = False
        self._logged = False

    def fail(self, reason: str, status: int | None = None, *, stop: bool = True) -> None:
        if stop:
            self.stopped = True
        if self._logged:
            return
        self._logged = True
        fields: dict[str, Any] = {"status": reason}
        if status is not None:
            fields["http_status_code"] = status
        logger.warning(
            "Encyclopedia lookup stopped after a failed request",
            extra={
                "event_domain": "learning",
                "event_action": "encyclopedia_lookup",
                "event_outcome": "failure",
                "fields": fields,
            },
        )


def _collapse(text: str) -> str:
    return _WHITESPACE.sub(" ", text).strip()


def _phonetic(content: str) -> bool:
    text = content.strip()
    if not text:
        return True
    if len(text) >= 2 and text[0] in "/[" and text[-1] in "/]":
        return True
    if not any(char in _IPA_MARKERS for char in text):
        return False
    return all(char.isalpha() or char in _IPA_SPACE or char in _IPA_MARKERS for char in text)


def _strip_removable_parens(text: str) -> str:
    while True:
        updated = _PARENS.sub(
            lambda match: (
                "" if _phonetic(match.group(1) if match.group(1) is not None else match.group(2)) else match.group(0)
            ),
            text,
        )
        if updated == text:
            return updated
        text = updated


def _balanced_parens(text: str) -> bool:
    matching = {"(": ")", "（": "）"}
    closing = frozenset(matching.values())
    stack: list[str] = []
    for char in text:
        if char in matching:
            stack.append(matching[char])
        elif char in closing:
            if not stack or stack.pop() != char:
                return False
    return not stack


def _clean_definition(text: str, *, chinese: bool) -> str | None:
    cleaned = _collapse(_strip_removable_parens(text))
    cleaned = _SPACE_BEFORE_PUNCTUATION.sub(r"\1", cleaned).strip()
    if not cleaned or len(cleaned) > (160 if chinese else 240):
        return None
    if not _balanced_parens(cleaned) or _LATEX_RESIDUE.search(cleaned):
        return None
    if cleaned[-1] not in _SENTENCE_ENDINGS:
        return None
    return cleaned


def _article_url(host: str, path: str, title: str) -> str:
    quoted = quote(title.replace(" ", "_"), safe="/")
    return f"https://{host}/{path}/{quoted}"


def _zh_variant_url(fullurl: str | None, title: str) -> str:
    if fullurl:
        if "/zh-cn/" in fullurl:
            return fullurl
        if "/wiki/" in fullurl:
            return fullurl.replace("/wiki/", "/zh-cn/", 1)
    return _article_url(ZH_HOST, "zh-cn", title)


def _request_json(
    client: httpx.Client,
    url: str,
    params: dict[str, Any],
    deadline: float,
) -> dict[str, Any]:
    remaining = deadline - time.monotonic()
    if remaining <= 0:
        raise _LookupFailure("timeout")
    try:
        response = client.get(
            url,
            params=params,
            headers={"User-Agent": USER_AGENT},
            timeout=max(0.001, remaining),
        )
    except httpx.TimeoutException as exc:
        raise _LookupFailure("timeout") from exc
    except httpx.HTTPError as exc:
        raise _LookupFailure("network") from exc
    if response.status_code != 200:
        raise _LookupFailure("http", response.status_code)
    try:
        data = response.json()
    except ValueError as exc:
        raise _LookupFailure("invalid_response", response.status_code) from exc
    if not isinstance(data, dict) or "error" in data:
        raise _LookupFailure("invalid_response", response.status_code)
    return data


def _query_pages(
    client: httpx.Client,
    host: str,
    base_params: dict[str, Any],
    titles: list[str],
    deadline: float,
) -> tuple[list[dict[str, Any]], list[dict[str, Any]], list[dict[str, Any]]]:
    url = f"https://{host}/w/api.php"
    params: dict[str, Any] = {**base_params, "titles": "|".join(titles)}
    pages: list[dict[str, Any]] = []
    normalized: list[dict[str, Any]] = []
    redirects: list[dict[str, Any]] = []
    continuation: dict[str, str] = {}
    seen_continue: set[tuple[tuple[str, str], ...]] = set()
    for _ in range(100):
        data = _request_json(client, url, {**params, **continuation}, deadline)
        query = data.get("query")
        if not isinstance(query, dict):
            raise _LookupFailure("invalid_response")
        batch_pages = query.get("pages")
        if not isinstance(batch_pages, list):
            raise _LookupFailure("invalid_response")
        pages.extend(batch_pages)
        for key, sink in (("normalized", normalized), ("redirects", redirects)):
            items = query.get(key, [])
            if items is None:
                items = []
            if not isinstance(items, list):
                raise _LookupFailure("invalid_response")
            sink.extend(items)
        next_continue = data.get("continue")
        if next_continue is None:
            return pages, normalized, redirects
        if not isinstance(next_continue, dict) or not next_continue:
            raise _LookupFailure("invalid_response")
        token = tuple(sorted((str(key), str(value)) for key, value in next_continue.items()))
        if token in seen_continue:
            raise _LookupFailure("invalid_response")
        seen_continue.add(token)
        continuation = {str(key): str(value) for key, value in next_continue.items()}
    raise _LookupFailure("invalid_response")


def _edge_map(items: list[dict[str, Any]]) -> dict[str, tuple[str, bool]]:
    edges: dict[str, tuple[str, bool]] = {}
    for item in items:
        if not isinstance(item, dict):
            raise _LookupFailure("invalid_response")
        source = item.get("from")
        target = item.get("to")
        if not isinstance(source, str) or not isinstance(target, str):
            raise _LookupFailure("invalid_response")
        edges[source] = (target, bool(item.get("tofragment")))
    return edges


def _pages_by_title(pages: list[dict[str, Any]]) -> dict[str, dict[str, Any]]:
    indexed: dict[str, dict[str, Any]] = {}
    for page in pages:
        if not isinstance(page, dict):
            raise _LookupFailure("invalid_response")
        title = page.get("title")
        if not isinstance(title, str) or not title:
            raise _LookupFailure("invalid_response")
        # A continuation repeats every page with only the properties that did not fit before.
        indexed.setdefault(title, {}).update(page)
    return indexed


def _final_page(
    requested: str,
    edges: dict[str, tuple[str, bool]],
    pages: dict[str, dict[str, Any]],
) -> dict[str, Any] | None:
    current = requested
    section_redirect = False
    seen: set[str] = set()
    while current in edges:
        if current in seen:
            return None
        seen.add(current)
        target, fragment = edges[current]
        section_redirect = section_redirect or fragment
        current = target
    page = pages.get(current)
    if page is None or section_redirect or page.get("missing") or page.get("invalid"):
        return None
    props = page.get("pageprops", {})
    if props is None:
        props = {}
    if not isinstance(props, dict):
        raise _LookupFailure("invalid_response")
    if "disambiguation" in props:
        return None
    return page


def _page_summary(page: dict[str, Any]) -> str:
    extract = page.get("extract", "")
    if extract is None:
        extract = ""
    if not isinstance(extract, str):
        raise _LookupFailure("invalid_response")
    return _collapse(extract)


def _page_fullurl(page: dict[str, Any], host: str, title: str) -> str:
    fullurl = page.get("fullurl")
    if fullurl is not None and not isinstance(fullurl, str):
        raise _LookupFailure("invalid_response")
    return fullurl or _article_url(host, "wiki", title)


def _canonical_title(requested: str, edges: dict[str, tuple[str, bool]]) -> str:
    current = requested
    seen: set[str] = set()
    while current in edges and current not in seen:
        seen.add(current)
        current = edges[current][0]
    return current


def _english_payloads(
    titles: list[str],
    pages: list[dict[str, Any]],
    normalized: list[dict[str, Any]],
    redirects: list[dict[str, Any]],
) -> dict[str, dict[str, Any]]:
    edges = _edge_map(normalized)
    edges.update(_edge_map(redirects))
    indexed = _pages_by_title(pages)
    payloads: dict[str, dict[str, Any]] = {}
    for requested in titles:
        page = _final_page(requested, edges, indexed)
        if page is None:
            payloads[requested] = {}
            continue
        title = _canonical_title(requested, edges) or page["title"]
        url = _page_fullurl(page, EN_HOST, title)
        summary = _page_summary(page)
        links = page.get("langlinks", [])
        if links is None:
            links = []
        if not isinstance(links, list):
            raise _LookupFailure("invalid_response")
        zh_title: str | None = None
        for link in links:
            if not isinstance(link, dict):
                raise _LookupFailure("invalid_response")
            candidate = link.get("title")
            if link.get("lang") == "zh" and isinstance(candidate, str) and candidate:
                zh_title = candidate
                break
        payload: dict[str, Any] = {"title": title, "url": url, "summary": summary}
        if zh_title:
            payload["zh_title"] = zh_title
        payloads[requested] = payload
    return payloads


def _chinese_payloads(
    titles: list[str],
    pages: list[dict[str, Any]],
    normalized: list[dict[str, Any]],
    redirects: list[dict[str, Any]],
) -> dict[str, dict[str, Any]]:
    edges = _edge_map(normalized)
    edges.update(_edge_map(redirects))
    indexed = _pages_by_title(pages)
    payloads: dict[str, dict[str, Any]] = {}
    for requested in titles:
        page = _final_page(requested, edges, indexed)
        if page is None:
            payloads[requested] = {}
            continue
        title = _canonical_title(requested, edges) or page["title"]
        url = _zh_variant_url(_page_fullurl(page, ZH_HOST, title), title)
        payloads[requested] = {"url": url, "summary": _page_summary(page)}
    return payloads


def _read_cache(
    store: SuggestionStore,
    titles: list[str],
    language: str,
    fresh_after: datetime,
    trouble: _Trouble,
) -> dict[str, dict[str, Any]]:
    if not titles:
        return {}
    try:
        stored = store.lookups(titles, language, fresh_after=fresh_after)
    except Exception:  # noqa: BLE001 - the cache must never fail a lookup
        trouble.fail("cache", stop=False)
        return {}
    if not isinstance(stored, dict):
        return {}
    return {title: payload for title, payload in stored.items() if title in titles and isinstance(payload, dict)}


def _save_cache(
    store: SuggestionStore,
    language: str,
    payloads: dict[str, dict[str, Any]],
    trouble: _Trouble,
) -> None:
    if not payloads:
        return
    try:
        store.save_lookups(language, payloads)
    except Exception:  # noqa: BLE001 - the cache must never fail a lookup
        trouble.fail("cache", stop=False)


def _fetch_missing(
    client: httpx.Client,
    host: str,
    base_params: dict[str, Any],
    titles: list[str],
    cached: dict[str, dict[str, Any]],
    *,
    store: SuggestionStore,
    language: str,
    deadline: float,
    trouble: _Trouble,
    build_payloads: Any,
) -> dict[str, dict[str, Any]]:
    missing = [title for title in titles if title not in cached]
    fetched: dict[str, dict[str, Any]] = {}
    for start in range(0, len(missing), BATCH_SIZE):
        if trouble.stopped:
            break
        batch = missing[start : start + BATCH_SIZE]
        try:
            pages, normalized, redirects = _query_pages(client, host, base_params, batch, deadline)
            payloads = build_payloads(batch, pages, normalized, redirects)
        except _LookupFailure as exc:
            trouble.fail(exc.reason, exc.status)
            break
        except Exception:  # noqa: BLE001 - malformed upstream data stops the lookup
            trouble.fail("invalid_response")
            break
        fetched.update(payloads)
        _save_cache(store, language, payloads, trouble)
    return fetched


def _valid_english(payload: dict[str, Any] | None) -> bool:
    return (
        isinstance(payload, dict)
        and isinstance(payload.get("title"), str)
        and isinstance(payload.get("url"), str)
        and isinstance(payload.get("summary", ""), str)
    )


def _valid_chinese(payload: dict[str, Any] | None) -> bool:
    return (
        isinstance(payload, dict)
        and isinstance(payload.get("url"), str)
        and isinstance(payload.get("summary", ""), str)
    )


_TITLE_MIN_LENGTH = 2
_TITLE_MAX_LENGTH = 120
_TITLE_FORBIDDEN = frozenset("|#<>[]{}")


def _valid_title(title: object) -> bool:
    return (
        isinstance(title, str)
        and _TITLE_MIN_LENGTH <= len(title) <= _TITLE_MAX_LENGTH
        and not _TITLE_FORBIDDEN.intersection(title)
        and "\n" not in title
        and "\r" not in title
    )


def lookup(
    titles: Sequence[str],
    *,
    chinese: bool,
    store: SuggestionStore,
    client: httpx.Client | None = None,
) -> dict[str, Entry]:
    """Encyclopedia entries for English standard titles, keyed by the requested title.

    Only model-supplied titles that are 2-120 characters long and free of wiki markup and
    newlines are requested. Missing, disambiguation and section-redirect titles have no entry.
    Cached hits and confirmed misses are reused for 90 days. Network and response failures stop
    further requests and return what was already found.
    """
    ordered = list(dict.fromkeys(title for title in titles if _valid_title(title)))
    if not ordered:
        return {}

    trouble = _Trouble()
    deadline = time.monotonic() + LOOKUP_TIMEOUT_SECONDS
    fresh_after = datetime.now(UTC) - CACHE_TTL
    owns_client = client is None
    if client is None:
        client = httpx.Client(http2=_HAS_H2)

    entries: dict[str, Entry] = {}
    try:
        cached_en = _read_cache(store, ordered, "en", fresh_after, trouble)
        fetched_en = _fetch_missing(
            client,
            EN_HOST,
            _EN_QUERY,
            ordered,
            cached_en,
            store=store,
            language="en",
            deadline=deadline,
            trouble=trouble,
            build_payloads=_english_payloads,
        )
        en_payloads = {**cached_en, **fetched_en}

        zh_titles: list[str] = []
        if chinese:
            for title in ordered:
                payload = en_payloads.get(title)
                if isinstance(payload, dict) and _valid_english(payload):
                    zh_title = payload.get("zh_title")
                    if isinstance(zh_title, str) and zh_title and zh_title not in zh_titles:
                        zh_titles.append(zh_title)
        cached_zh = _read_cache(store, zh_titles, "zh", fresh_after, trouble) if chinese else {}
        fetched_zh = (
            _fetch_missing(
                client,
                ZH_HOST,
                _ZH_QUERY,
                zh_titles,
                cached_zh,
                store=store,
                language="zh",
                deadline=deadline,
                trouble=trouble,
                build_payloads=_chinese_payloads,
            )
            if chinese
            else {}
        )
        zh_payloads = {**cached_zh, **fetched_zh}

        for title in ordered:
            payload = en_payloads.get(title)
            if not isinstance(payload, dict) or not payload:
                continue
            if not _valid_english(payload):
                continue
            en_title = payload["title"]
            en_url = payload["url"]
            summary = payload.get("summary", "")
            if not chinese:
                entries[title] = Entry(en_title, en_url, summary, _clean_definition(summary, chinese=False))
                continue
            zh_title = payload.get("zh_title")
            zh_payload = zh_payloads.get(zh_title) if isinstance(zh_title, str) else None
            if _valid_chinese(zh_payload) and zh_payload:
                entries[title] = Entry(
                    en_title,
                    zh_payload["url"],
                    summary,
                    _clean_definition(zh_payload.get("summary", ""), chinese=True),
                )
            else:
                entries[title] = Entry(en_title, en_url, summary, None)
    except Exception:  # noqa: BLE001 - lookup failures leave existing entries and suggestions usable
        trouble.fail("unexpected")
    finally:
        if owns_client:
            try:
                client.close()
            except Exception:  # noqa: BLE001 - closing a failed client is best effort
                pass
    return entries
