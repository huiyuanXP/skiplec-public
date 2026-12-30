"""Wikipedia lookups: redirect chains, rejection rules, cache behavior and request shape."""

from __future__ import annotations

import json
from collections.abc import Callable, Sequence
from datetime import datetime
from typing import Any

import httpx
import pytest

from app.learning import encyclopedia
from app.learning.encyclopedia import Entry, lookup


class MemoryStore:
    """In-memory form of SuggestionStore.lookups and save_lookups."""

    def __init__(self) -> None:
        self.rows: dict[tuple[str, str], dict[str, Any]] = {}
        self.saved_languages: list[str] = []
        self.fresh_after: list[datetime] = []

    def lookups(self, title_keys: Sequence[str], language: str, *, fresh_after: datetime) -> dict[str, dict[str, Any]]:
        self.fresh_after.append(fresh_after)
        wanted = set(title_keys)
        return {key: payload for (key, lang), payload in self.rows.items() if lang == language and key in wanted}

    def save_lookups(self, language: str, payloads: dict[str, dict[str, Any]]) -> None:
        self.saved_languages.append(language)
        for key, payload in payloads.items():
            self.rows[(key, language)] = payload


class FailedLog:
    def __init__(self) -> None:
        self.records: list[tuple[str, dict[str, Any]]] = []

    def warning(self, message: str, **kwargs: Any) -> None:
        self.records.append((message, kwargs))


def page(
    title: str,
    *,
    extract: str = "A definition.",
    fullurl: str | None = None,
    langlinks: list[dict[str, str]] | None = None,
    disambiguation: bool = False,
    missing: bool = False,
) -> dict[str, Any]:
    item: dict[str, Any] = {
        "title": title,
        "fullurl": fullurl or f"https://en.wikipedia.org/wiki/{title.replace(' ', '_')}",
    }
    if missing:
        item["missing"] = True
        return item
    item["extract"] = extract
    props: dict[str, str] = {}
    if disambiguation:
        props["disambiguation"] = ""
    item["pageprops"] = props
    if langlinks is not None:
        item["langlinks"] = langlinks
    return item


def handler_for(responses: list[httpx.Response | Exception | Callable[[httpx.Request], httpx.Response]]):
    requests: list[httpx.Request] = []

    def handler(request: httpx.Request) -> httpx.Response:
        requests.append(request)
        item = responses[min(len(requests) - 1, len(responses) - 1)]
        if isinstance(item, Exception):
            raise item
        if callable(item):
            return item(request)
        return item

    return handler, requests


def make_client(handler: Callable[[httpx.Request], httpx.Response]) -> httpx.Client:
    return httpx.Client(transport=httpx.MockTransport(handler))


def json_response(payload: Any) -> httpx.Response:
    return httpx.Response(200, json=payload)


def test_redirect_chain_across_continuation_finds_the_original_title():
    first = json_response(
        {
            "continue": {"excontinue": 1, "continue": "||"},
            "query": {
                "normalized": [{"from": "q learning", "to": "Q learning"}],
                "redirects": [
                    {"from": "Q learning", "to": "Q-learning (reinforcement learning)"},
                    {"from": "Q-learning (reinforcement learning)", "to": "Q-learning"},
                ],
                "pages": [],
            },
        }
    )
    second = json_response(
        {
            "query": {
                "pages": [
                    page(
                        "Q-learning",
                        extract="Q-learning is a model-free algorithm.",
                        fullurl="https://en.wikipedia.org/wiki/Q-learning",
                    )
                ]
            }
        }
    )
    handler, requests = handler_for([first, second])
    store = MemoryStore()
    with make_client(handler) as client:
        result = lookup(["q learning"], chinese=False, store=store, client=client)

    assert result == {
        "q learning": Entry(
            "Q-learning",
            "https://en.wikipedia.org/wiki/Q-learning",
            "Q-learning is a model-free algorithm.",
            "Q-learning is a model-free algorithm.",
        )
    }
    assert len(requests) == 2
    assert requests[1].url.params["continue"] == "||"
    assert requests[1].url.params["excontinue"] == "1"
    assert store.rows[("q learning", "en")]["title"] == "Q-learning"


def test_a_continued_page_keeps_the_properties_of_the_first_response():
    zh = [{"lang": "zh", "title": "过拟合"}]
    url = "https://en.wikipedia.org/wiki/Overfitting"
    first = page("Overfitting", extract="Overfitting fits noise.", fullurl=url, langlinks=zh)
    repeated = {"title": "Overfitting", "pageid": 1}
    chinese_page = page("过拟合", extract="过拟合是模型过度贴合训练数据的现象。", fullurl="https://zh.wikipedia.org/wiki/X")
    handler, _ = handler_for(
        [
            json_response({"continue": {"llcontinue": "9|zh", "continue": "||"}, "query": {"pages": [first]}}),
            json_response({"query": {"pages": [repeated]}}),
            json_response({"query": {"pages": [chinese_page]}}),
        ]
    )
    with make_client(handler) as client:
        result = lookup(["Overfitting"], chinese=True, store=MemoryStore(), client=client)

    assert result["Overfitting"].definition == "过拟合是模型过度贴合训练数据的现象。"


def test_disambiguation_section_redirect_and_missing_titles_are_cached_misses():
    en_response = json_response(
        {
            "query": {
                "redirects": [
                    {"from": "Section", "to": "Target", "tofragment": "History"},
                ],
                "pages": [
                    page("Dab", extract="Dab may refer to.", disambiguation=True),
                    page("Target", extract="A target."),
                    page("Absent", missing=True),
                ],
            }
        }
    )
    handler, requests = handler_for([en_response])
    store = MemoryStore()
    with make_client(handler) as client:
        result = lookup(["Dab", "Section", "Absent"], chinese=False, store=store, client=client)

    assert result == {}
    assert len(requests) == 1
    assert {key for key, language in store.rows if language == "en"} == {"Dab", "Section", "Absent"}
    assert all(store.rows[(title, "en")] == {} for title in ("Dab", "Section", "Absent"))

    def unexpected(_request: httpx.Request) -> httpx.Response:
        raise AssertionError("cached misses must not request again")

    with make_client(unexpected) as client:
        assert lookup(["Dab", "Section", "Absent"], chinese=False, store=store, client=client) == {}


def test_rate_limit_returns_first_batch_and_does_not_cache_failed_titles():
    titles = [f"Term {index}" for index in range(25)]

    def handler(request: httpx.Request) -> httpx.Response:
        batch = request.url.params["titles"].split("|")
        if len(batch) == 5:
            return httpx.Response(429, text="slow down")
        return json_response({"query": {"pages": [page(title, extract=f"{title} is a concept.") for title in batch]}})

    transport_handler, requests = handler_for([handler])
    store = MemoryStore()
    with make_client(transport_handler) as client:
        result = lookup(titles, chinese=False, store=store, client=client)

    assert len(requests) == 2
    assert set(result) == set(titles[:20])
    assert result["Term 0"].summary == "Term 0 is a concept."
    assert {key for key, language in store.rows if language == "en"} == set(titles[:20])
    assert all(title not in {key for key, _ in store.rows} for title in titles[20:])


def test_cache_hits_and_cached_misses_make_no_request():
    store = MemoryStore()
    store.rows[("Mitochondria", "en")] = {
        "title": "Mitochondrion",
        "url": "https://en.wikipedia.org/wiki/Mitochondrion",
        "summary": "A mitochondrion is an organelle.",
    }
    store.rows[("Deadlock", "en")] = {}

    def unexpected(_request: httpx.Request) -> httpx.Response:
        raise AssertionError("the cache should answer both titles")

    with make_client(unexpected) as client:
        result = lookup(["Mitochondria", "Deadlock"], chinese=False, store=store, client=client)

    assert result == {
        "Mitochondria": Entry(
            "Mitochondrion",
            "https://en.wikipedia.org/wiki/Mitochondrion",
            "A mitochondrion is an organelle.",
            "A mitochondrion is an organelle.",
        )
    }


def test_chinese_lookup_requests_simplified_variant_and_uses_chinese_url():
    en_page = page(
        "Gradient descent",
        extract="Gradient descent is an optimization method.",
        fullurl="https://en.wikipedia.org/wiki/Gradient_descent",
        langlinks=[{"lang": "zh", "title": "梯度下降"}],
    )
    zh_page = page(
        "梯度下降",
        extract="梯度下降是一种优化方法。",
        fullurl="https://zh.wikipedia.org/wiki/%E6%A2%AF%E5%BA%A6%E4%B8%8B%E9%99%8D",
    )
    zh_page["fullurl"] = "https://zh.wikipedia.org/wiki/%E6%A2%AF%E5%BA%A6%E4%B8%8B%E9%99%8D"

    calls: list[httpx.Request] = []

    def handler(request: httpx.Request) -> httpx.Response:
        calls.append(request)
        if request.url.host == "en.wikipedia.org":
            return json_response({"query": {"pages": [en_page]}})
        assert request.url.host == "zh.wikipedia.org"
        assert request.url.params["variant"] == "zh-cn"
        assert request.url.params["titles"] == "梯度下降"
        return json_response({"query": {"pages": [zh_page]}})

    store = MemoryStore()
    with make_client(handler) as client:
        result = lookup(["Gradient descent"], chinese=True, store=store, client=client)

    assert result["Gradient descent"] == Entry(
        "Gradient descent",
        "https://zh.wikipedia.org/zh-cn/%E6%A2%AF%E5%BA%A6%E4%B8%8B%E9%99%8D",
        "Gradient descent is an optimization method.",
        "梯度下降是一种优化方法。",
    )
    assert len(calls) == 2
    assert store.rows[("梯度下降", "zh")]["summary"] == "梯度下降是一种优化方法。"

    with make_client(lambda _request: (_ for _ in ()).throw(AssertionError("cached"))) as client:
        again = lookup(["Gradient descent"], chinese=True, store=store, client=client)
    assert again == result


def test_chinese_without_entry_falls_back_to_english_url_without_definition():
    en_page = page(
        "Thompson sampling",
        extract="Thompson sampling is a heuristic.",
        langlinks=[{"lang": "zh", "title": "汤姆森抽样"}],
    )
    zh_page = page("汤姆森抽样", missing=True)

    def handler(request: httpx.Request) -> httpx.Response:
        if request.url.host == "en.wikipedia.org":
            return json_response({"query": {"pages": [en_page]}})
        return json_response({"query": {"pages": [zh_page]}})

    store = MemoryStore()
    with make_client(handler) as client:
        result = lookup(["Thompson sampling"], chinese=True, store=store, client=client)

    assert result["Thompson sampling"] == Entry(
        "Thompson sampling",
        "https://en.wikipedia.org/wiki/Thompson_sampling",
        "Thompson sampling is a heuristic.",
        None,
    )
    assert store.rows[("汤姆森抽样", "zh")] == {}


def test_requests_carry_only_titles_and_the_generic_user_agent():
    response = json_response({"query": {"pages": [page("UCB1", extract="A bound method.")]}})
    handler, requests = handler_for([response])
    store = MemoryStore()
    with make_client(handler) as client:
        lookup(["Unrelated testing title"], chinese=False, store=store, client=client)

    request = requests[0]
    params = request.url.params
    assert request.url.host == "en.wikipedia.org"
    assert request.headers["user-agent"] == "glossary-lookup/1.0"
    assert set(params.keys()) == {*encyclopedia._EN_QUERY, "titles"}
    assert params["titles"] == "Unrelated testing title"
    assert params["prop"] == "pageprops|extracts|langlinks|info"
    assert params["lllang"] == "zh"
    assert params["inprop"] == "url"


@pytest.mark.parametrize(
    "failure",
    [
        httpx.Response(503, text="unavailable"),
        httpx.Response(429, text="slow"),
        httpx.Response(200, text="<html>not json"),
        httpx.Response(200, json={"query": {"pages": "not a list"}}),
        httpx.Response(200, json={"error": {"code": "bad"}}),
        httpx.ConnectError("offline"),
        httpx.ReadTimeout("timeout"),
    ],
    ids=["503", "429", "bad-json", "bad-shape", "api-error", "offline", "timeout"],
)
def test_failure_returns_empty_without_caching_and_logs_once_without_terms(failure, monkeypatch):
    if isinstance(failure, Exception):
        handler, requests = handler_for([failure])
    else:
        handler, requests = handler_for([failure])
    log = FailedLog()
    monkeypatch.setattr(encyclopedia, "logger", log)
    store = MemoryStore()
    with make_client(handler) as client:
        result = lookup(["Secret term"], chinese=False, store=store, client=client)

    assert result == {}
    assert len(requests) == 1
    assert store.rows == {}
    assert len(log.records) == 1
    message, kwargs = log.records[0]
    assert "Secret term" not in message
    assert kwargs["extra"]["event_action"] == "encyclopedia_lookup"
    assert "Secret term" not in json.dumps(kwargs, ensure_ascii=False)


@pytest.mark.parametrize(
    ("extract", "chinese", "expected"),
    [
        ("Mitochondria (/ˌmaɪtəˈkɒndriə/) are organelles.", False, "Mitochondria are organelles."),
        ("Foo () is a bar.", False, "Foo is a bar."),
        ("X (1 is a y.", False, None),
        ("A concept with $\\displaystyle x$ is here.", False, None),
        ("A concept with {braces} is here.", False, None),
        ("A concept without ending punctuation", False, None),
        ("A" * 239 + ".", False, "A" * 239 + "."),
        ("A" * 240 + ".", False, None),
        ("这是一个中文定义。", True, "这是一个中文定义。"),
        ("一" * 159 + "。", True, "一" * 159 + "。"),
        ("一" * 160 + "。", True, None),
        ("中文定义（/ˌtest/）。", True, "中文定义。"),
    ],
)
def test_definition_cleaning_rules(extract, chinese, expected):
    assert encyclopedia._clean_definition(extract, chinese=chinese) == expected


def test_lookup_skips_model_titles_that_are_not_plain_wikipedia_titles():
    response = json_response({"query": {"pages": [page("Valid title", extract="Valid is a concept.")]}})
    handler, requests = handler_for([response])
    store = MemoryStore()
    titles = [
        "Valid title",
        "X",
        "x" * 121,
        "Bad|title",
        "Bad#title",
        "Bad<title>",
        "Bad[title]",
        "Bad{title}",
        "Bad\ntitle",
        "Bad\rtitle",
    ]
    with make_client(handler) as client:
        result = lookup(titles, chinese=False, store=store, client=client)

    assert list(result) == ["Valid title"]
    assert len(requests) == 1
    assert requests[0].url.params["titles"] == "Valid title"
