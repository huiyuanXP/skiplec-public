"""Name ownership and note-local abbreviation meanings."""

import pytest

from app.learning.point_names import Named, find_names, is_abbreviation, is_common_word, merge_aliases
from app.learning.source_match import TermSpec, find_terms
from app.learning.suggestions import MAX_ALIASES

ATTACK = Named("attack", "Attack success rate", ("攻击成功率", "ASR"))
SPEECH = Named("speech", "语音识别", ("Automatic speech recognition", "ASR"))


@pytest.mark.parametrize("name", ["UCB1", "MSE", "KNN", "k-NN", "A3C", "AB12345678"])
def test_abbreviation(name):
    assert is_abbreviation(name)


@pytest.mark.parametrize("name", ["Adam", "inode", "epsilon-greedy", "AB123456789", "A B", "AB中", "ABカ", "AB한"])
def test_regular_name(name):
    assert not is_abbreviation(name)


@pytest.mark.parametrize("name", ["词", "利用", "探索", "かな", "회귀", "regression", "Exploration", "café"])
def test_common_word(name):
    assert is_common_word(name)


@pytest.mark.parametrize("name", ["", "过拟合", "梯度下降", "A中", "gradient descent", "A\tB", "x-ray", "BERT", "L2"])
def test_distinctive_name_or_abbreviation(name):
    assert not is_common_word(name)


def test_aliases_keep_first_spelling_and_respect_storage_limit():
    aliases = merge_aliases("Mean error", ("", "  ", " ME ", "Mean  Error"), ["ｍｅ", "平均误差"], map(str, range(20)))
    assert aliases == ("ME", "平均误差", *map(str, range(MAX_ALIASES - 2)))


def test_primary_terms_have_the_same_order_boundaries_and_offsets_as_find_terms():
    items = [Named("a", "gradient"), Named("b", "gradient descent"), Named("c", "Ｇradient")]
    text = "Gradients. gradient\n descent 比 gradient 长。"
    assert find_names(text, items) == find_terms(text, [TermSpec(p.key, p.term) for p in items])


def test_primary_term_wins_over_alias_and_later_primary_terms():
    items = [ATTACK, Named("first", "ASR"), Named("last", "asr")]
    assert [hit.key for hit in find_names("ASR", items)] == ["first"]


def test_note_meaning_can_override_a_primary_term_or_supply_a_missing_alias():
    items = [Named("primary", "ASR"), SPEECH, Named("new", "Attack success rate")]
    hits = find_names("ASR and ＡＳＲ", items, {"asr": "new"})
    assert [hit.key for hit in hits] == ["new", "new"]
    assert find_names("ASR", items, {"ASR": ""}) == []
    assert find_names("ASR", items, {"asr": "deleted"})[0].key == "primary"
    assert find_names("ASR", [items[-1]], {"asr": "new"})[0].key == "new"


def test_unique_long_alias_matches_and_shared_long_alias_stays_ambiguous():
    other = Named("other", "Another measure", ("攻击成功率",))
    assert find_names("估计攻击成功率", [ATTACK])[0].key == "attack"
    assert find_names("攻击成功率", [ATTACK, other]) == []


def test_one_full_name_disambiguates_even_an_earlier_short_form():
    points = [ATTACK, SPEECH]
    assert find_names("ASR", [ATTACK]) == []
    assert find_names("ASR", points) == []
    assert [hit.key for hit in find_names("ASR 是攻击成功率。", points)] == ["attack", "attack"]
    assert [hit.key for hit in find_names("Automatic speech recognition (ASR)", points)] == ["speech", "speech"]
    assert [hit.key for hit in find_names("ASR 语音识别，攻击成功率。", points)] == ["speech", "attack"]
    assert [hit.key for hit in find_names("ASR 语音识别", points, {"asr": ""})] == ["speech"]


def test_common_names_need_a_distinctive_name_to_support_each_other():
    point = Named("p", "过拟合", ("overfitting", "拟合", "OF"))
    assert find_names("overfitting 拟合 OF", [point]) == []
    assert [hit.key for hit in find_names("overfitting 拟合 OF 过拟合", [point])] == ["p"] * 4
    assert [hit.key for hit in find_names("拟合 OF", [point], {"拟合": "p"})] == ["p"]
    assert [hit.key for hit in find_names("学习 OF", [point], {"学习": "p"})] == ["p"]


def test_unconfirmed_common_alias_leaves_overlapping_primary_name_visible():
    points = [Named("r", "Linear regression", ("回归",)), Named("n", "归一化")]
    assert [hit.key for hit in find_names("返回归一化结果", points)] == ["n"]


def test_alias_vocabulary_matches_source_offsets_and_whole_word_fallback():
    names = ["gradient", "gradient descent", "梯度", "梯度下降", "café", "C++", "Straße"]
    items = [Named(str(i), name, (f"alias{i}",)) for i, name in enumerate(names)]
    items += [Named(str(i), f"point{i}", tuple(f"name{i}-{j}" for j in range(8))) for i in range(7, 80)]
    text = "梯度下降的ＧRADIENT\n descent, gradient descents, café cafe\u0301 C++ STRASSE, name73-2."
    specs = [TermSpec(p.key, p.term) for p in items[:7]] + [TermSpec("73", "name73-2")]
    assert find_names(text, items) == find_terms(text, specs)


def test_rejected_name_leaves_other_matches_available():
    items = [Named("method", "gradient descent"), Named("part", "gradient")]
    assert [hit.key for hit in find_names("gradient descent", items, {"gradient descent": ""})] == ["part"]
    assert find_names("", items) == []
