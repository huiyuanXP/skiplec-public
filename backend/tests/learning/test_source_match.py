"""Behavioral tests for the shared source-text matcher and the term matcher."""

import pytest

from app.learning.source_match import TermSpec, find_terms, locate, normalize_key, to_utf16_offsets


def test_exact_match_returns_location_and_method():
    source = "Gradient descent minimizes the loss."
    match = locate(source, "minimizes the loss")

    assert match is not None
    assert match.method == "exact"
    assert source[match.start : match.end] == "minimizes the loss"


def test_whitespace_differences_match_after_normalization():
    source = "The  gradient\n descent   method converges."
    match = locate(source, "gradient descent method")

    assert match is not None
    assert match.method == "normalized"
    assert source[match.start : match.end] == "gradient\n descent   method"


def test_full_width_source_matches_ascii_needle():
    source = "采用ＬＳＴＭ　模型进行预测。"
    match = locate(source, "LSTM 模型")

    assert match is not None
    assert match.method == "normalized"
    assert source[match.start : match.end] == "ＬＳＴＭ　模型"


def test_ascii_source_matches_full_width_needle():
    match = locate("use LSTM model", "ＬＳＴＭ　ｍｏｄｅｌ")

    assert match is not None
    assert match.method == "normalized"


def test_decomposed_accent_matches_composed_needle():
    source = "the café problem"
    match = locate(source, "café problem")

    assert match is not None
    assert source[match.start : match.end] == "café problem"


def test_absent_needle_returns_none():
    assert locate("Gradient descent", "backpropagation") is None


@pytest.mark.parametrize("needle", ["", "   ", "\n"])
def test_blank_needle_returns_none(needle):
    assert locate("some text", needle) is None


def test_case_is_significant_unless_ignored():
    assert locate("Gradient Descent", "gradient descent") is None
    match = locate("Gradient Descent", "gradient descent", ignore_case=True)
    assert match is not None
    assert (match.start, match.end) == (0, 16)


def test_whole_word_rejects_partial_word_hits():
    assert locate("many gradients here", "gradient", whole_word=True) is None
    assert locate("the pregradient term", "gradient", whole_word=True) is None


def test_whole_word_skips_partial_hit_and_finds_later_valid_hit():
    source = "gradients and then a gradient."
    match = locate(source, "gradient", whole_word=True)

    assert match is not None
    assert source[match.start : match.end] == "gradient"
    assert match.start == source.rindex("gradient")


def test_whole_word_is_not_blocked_by_adjacent_cjk_text():
    source = "使用gradient下降法"
    match = locate(source, "gradient", whole_word=True)

    assert match is not None
    assert source[match.start : match.end] == "gradient"


def test_whole_word_applies_in_normalized_stage():
    assert locate("the  gradients  vanish", "gradient", whole_word=True) is None
    match = locate("the  vanishing   gradient.", "vanishing gradient", whole_word=True)
    assert match is not None


def test_normalize_key_folds_case_width_and_whitespace():
    assert normalize_key("  Ｇradient　 Descent ") == "gradient descent"


def test_find_terms_returns_original_offsets():
    text = "Gradient descent uses the learning rate."
    occurrences = find_terms(text, [TermSpec("k1", "gradient descent"), TermSpec("k2", "learning rate")])

    assert [(o.key, text[o.start : o.end]) for o in occurrences] == [
        ("k1", "Gradient descent"),
        ("k2", "learning rate"),
    ]


def test_find_terms_does_not_hit_inside_longer_words():
    occurrences = find_terms("gradients and subgradient methods", [TermSpec("k", "gradient")])

    assert occurrences == []


def test_find_terms_prefers_longest_term_at_the_same_position():
    text = "machine learning is broad"
    occurrences = find_terms(text, [TermSpec("short", "machine"), TermSpec("long", "machine learning")])

    assert [(o.key, text[o.start : o.end]) for o in occurrences] == [("long", "machine learning")]


def test_find_terms_falls_back_to_shorter_term_when_longer_fails_boundary():
    text = "gradient descents"
    occurrences = find_terms(text, [TermSpec("long", "gradient descent"), TermSpec("short", "gradient")])

    assert [(o.key, text[o.start : o.end]) for o in occurrences] == [("short", "gradient")]


def test_find_terms_matches_cjk_terms_without_spaces():
    text = "梯度下降是一种优化方法，梯度下降很常用。"
    occurrences = find_terms(text, [TermSpec("k", "梯度下降")])

    assert [o.start for o in occurrences] == [0, text.index("，") + 1]
    assert all(text[o.start : o.end] == "梯度下降" for o in occurrences)


def test_find_terms_handles_full_width_text_and_whitespace_runs():
    text = "ＬＳＴＭ　models  and\nrecurrent   networks"
    occurrences = find_terms(text, [TermSpec("a", "lstm models"), TermSpec("b", "recurrent networks")])

    assert [(o.key, text[o.start : o.end]) for o in occurrences] == [
        ("a", "ＬＳＴＭ　models"),
        ("b", "recurrent   networks"),
    ]


def test_find_terms_reports_every_occurrence_in_order():
    text = "loss, then loss again, Loss."
    occurrences = find_terms(text, [TermSpec("k", "loss")])

    assert [o.start for o in occurrences] == [0, 11, 23]


def test_find_terms_ignores_blank_terms_and_empty_input():
    assert find_terms("anything", [TermSpec("k", "  ")]) == []
    assert find_terms("", [TermSpec("k", "loss")]) == []
    assert find_terms("loss", []) == []


def test_find_terms_escapes_regex_metacharacters():
    text = "the C++ compiler and f(x) notation"
    occurrences = find_terms(text, [TermSpec("a", "c++"), TermSpec("b", "f(x)")])

    assert [(o.key, text[o.start : o.end]) for o in occurrences] == [("a", "C++"), ("b", "f(x)")]


def test_utf16_offsets_count_astral_characters_twice():
    text = "😀a𝑥b"

    assert to_utf16_offsets(text, [0, 1, 2, 3, 4]) == [0, 2, 3, 5, 6]
    assert to_utf16_offsets("plain", [0, 5]) == [0, 5]


def test_find_terms_skips_terms_absent_from_the_text():
    terms = [TermSpec(f"k{i}", f"term number {i}") for i in range(200)] + [TermSpec("hit", "loss")]

    assert [o.key for o in find_terms("the loss curve", terms)] == ["hit"]
