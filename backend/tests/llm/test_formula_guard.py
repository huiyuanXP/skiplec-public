"""Formula placeholders keep note translations parseable by the reading view."""

from __future__ import annotations

import json
from pathlib import Path

import pytest

from app.llm.formula_guard import FormulaError, find_formulas, protect

SAMPLES = json.loads(Path(__file__).with_name("note_formulas.json").read_text(encoding="utf-8"))
BLOCK_SAMPLES = json.loads(Path(__file__).with_name("note_block_translations.json").read_text(encoding="utf-8"))


def _formula_texts(markdown: str) -> list[str]:
    return [formula.text for formula in find_formulas(markdown)]


@pytest.mark.parametrize("sample", SAMPLES, ids=[sample["name"] for sample in SAMPLES])
def test_shared_formula_samples_identify_and_round_trip(sample):
    markdown = sample["markdown"]
    expected = sample["formulas"]
    formulas = find_formulas(markdown)

    assert [formula.text for formula in formulas] == expected
    for formula in formulas:
        assert markdown[formula.start : formula.end] == formula.text

    guarded = protect(markdown)
    assert list(guarded.formulas) == expected
    restored = guarded.restore(guarded.text)
    assert _formula_texts(restored) == expected
    if sample["name"] == "one price":
        assert restored == markdown.replace("$5", r"\$5")
    else:
        assert restored == markdown


def test_escaped_dollar_before_inline_formula_round_trips():
    source = r"Costs \$$x$ each."
    guarded = protect(source)

    assert guarded.text == r"Costs \$⟦F1⟧ each."
    assert guarded.restore(guarded.text) == source


@pytest.mark.parametrize("sample", BLOCK_SAMPLES, ids=[sample["name"] for sample in BLOCK_SAMPLES])
def test_shared_note_block_samples_round_trip(sample):
    guarded = protect(sample["source"])

    assert len(guarded.formulas) == sample["formulas"]
    assert guarded.restore(sample["reply"]) == sample["translated"]


def test_placeholders_can_change_order():
    guarded = protect("A $x$ B $y$ C")

    assert guarded.text == "A ⟦F1⟧ B ⟦F2⟧ C"
    assert guarded.restore("甲 ⟦F2⟧ 乙 ⟦F1⟧ 丙") == "甲 $y$ 乙 $x$ 丙"


@pytest.mark.parametrize(
    "reply",
    [
        "A  B",
        "A ⟦F1⟧ B ⟦F1⟧",
        "A [[F1]] B",
        "A ⟦F9⟧ B",
    ],
)
def test_missing_duplicate_or_rewritten_placeholders_fail(reply):
    guarded = protect("A $x$ B")

    with pytest.raises(FormulaError):
        guarded.restore(reply)


@pytest.mark.parametrize(
    "reply",
    [
        "能量 ⟦F1⟧ 即 $y$。",
        r"能量 ⟦F1⟧ 即 \(y\)。",
        "能量 ⟦F1⟧。\n\n\\begin{aligned}a &= b\\end{aligned}",
        "能量 ⟦F1⟧ $。",
    ],
)
def test_added_formulas_and_standalone_dollars_fail(reply):
    guarded = protect("Energy is $E$.")

    with pytest.raises(FormulaError):
        guarded.restore(reply)


@pytest.mark.parametrize(
    ("reply", "expected"),
    [
        ("It costs US$ 5 and US$ 10.", r"It costs US\$ 5 and US\$ 10."),
        ("It costs $.50.", r"It costs \$.50."),
    ],
)
def test_currency_amounts_in_translation_of_text_without_dollars(reply, expected):
    assert protect("它只要 5 美元。").restore(reply) == expected


def test_dollars_and_five_dollars_translate_both_ways():
    assert find_formulas("A ticket costs $5 and $10 today.") == []
    assert protect("Tickets cost $5 and $10.").restore("票价是 $5 和 $10。") == r"票价是 \$5 和 \$10。"
    assert (
        protect("票价 5 美元到 10 美元。").restore("Tickets cost $5 to $ 10.")
        == r"Tickets cost \$5 to \$ 10."
    )

    guarded = protect("它只要 5 美元。")
    assert guarded.restore("It costs $5.") == r"It costs \$5."
    assert protect("It costs $5.").restore("它只要 5 美元。") == "它只要 5 美元。"


def test_source_placeholder_literal_shifts_numbering():
    source = "Literal ⟦F1⟧ and $x$."
    guarded = protect(source)

    assert guarded.text == "Literal ⟦F1⟧ and ⟦F2⟧."
    assert guarded.restore(guarded.text) == source


def test_multiline_display_math_inside_blockquote_and_list():
    blockquote = "> $$\n> a = b\n> $$"
    assert _formula_texts(blockquote) == ["$$\n> a = b\n> $$"]
    guarded = protect(blockquote)
    assert guarded.text == "> ⟦F1⟧"
    assert guarded.restore(guarded.text) == blockquote

    listed = "- $$\n  a = b\n  $$"
    assert _formula_texts(listed) == ["$$\n  a = b\n  $$"]
    guarded = protect(listed)
    assert guarded.text == "- ⟦F1⟧"
    assert guarded.restore(guarded.text) == listed


def test_standalone_multiline_block_formula_round_trips():
    source = "甲\n$$\nF = E\n$$\n乙"
    guarded = protect(source)

    assert guarded.text == "甲\n⟦F1⟧\n乙"
    assert guarded.restore(guarded.text) == source


@pytest.mark.parametrize(
    ("source", "reply"),
    [
        ("甲\n$$\nF = E\n$$\n乙", "甲 能量为 ⟦F1⟧\n乙"),
        ("甲\n$$\nF = E\n$$\n乙", "甲\n⟦F1⟧ 其中\n乙"),
        ("\\[\na = b\n\\]\n", "成立 ⟦F1⟧\n"),
        ("> $$\n> a = b\n> $$", "> 译文 ⟦F1⟧"),
        ("- $$\n  a = b\n  $$", "- ⟦F1⟧ 译文"),
    ],
)
def test_standalone_multiline_block_formula_must_stay_on_its_own_line(source, reply):
    guarded = protect(source)

    with pytest.raises(FormulaError):
        guarded.restore(reply)


@pytest.mark.parametrize(
    "source",
    [
        "能量为 $$\nF = E\n$$",
        "$$\nF = E\n$$ 其中 F 是力",
        "\\[\na = b\n\\] 成立",
    ],
)
def test_multiline_formula_sharing_a_line_needs_no_own_line(source):
    guarded = protect(source)

    assert guarded.restore(guarded.text) == source


def test_inline_math_across_a_line_break_round_trips():
    source = "Let $a +\nb$ be small."
    guarded = protect(source)

    assert guarded.text == "Let ⟦F1⟧ be small."
    assert guarded.restore(guarded.text) == source


@pytest.mark.parametrize(
    ("source", "formula"),
    [
        ("> Let $a +\n> b$ be small.", "$a +\n> b$"),
        ("- Let $a +\n  b$ be small.", "$a +\n  b$"),
    ],
)
def test_inline_math_across_a_line_break_in_quote_and_list(source, formula):
    assert _formula_texts(source) == [formula]
    guarded = protect(source)
    assert guarded.restore(guarded.text) == source


@pytest.mark.parametrize(
    "text",
    [
        "Let $a +\n\nb$ be small.",
        "Let $5 +\n$10 be small.",
        "Let $a{\n b$ be small.",
    ],
)
def test_cross_line_dollar_spans_rejected_when_blank_currency_or_invalid_latex(text):
    assert _formula_texts(text) == []


@pytest.mark.parametrize(
    ("source", "formula"),
    [
        ("Let $中文\n文字$ be small.", "$中文\n文字$"),
        ("> Let $速度\n> = 1$ be small.", "$速度\n> = 1$"),
    ],
)
def test_cross_line_cjk_formula_is_protected(source, formula):
    assert _formula_texts(source) == [formula]
    guarded = protect(source)
    assert guarded.restore(guarded.text) == source


@pytest.mark.parametrize(
    "formula",
    [
        "$速度 = \\frac{距离}{时间}$",
        "$P = 单价 \\times 数量$",
        "$x_目标$",
        "$P = TP / 预测为正$",
    ],
)
def test_inline_formula_with_top_level_cjk_is_protected(formula):
    source = f"其中 {formula} 成立。"
    assert _formula_texts(source) == [formula]
    guarded = protect(source)
    assert guarded.text == "其中 ⟦F1⟧ 成立。"
    assert guarded.restore(guarded.text) == source


@pytest.mark.parametrize(
    "source",
    [
        "Add $HOME 添加到 $PATH.",
        "变量 $ 速度 $ 的和。",
        "| 指标 | 公式 |\n| --- | --- |\n| 速度 | $ 速度 = 1 $ |",
    ],
)
def test_cjk_dollar_spans_with_whitespace_edges_stay_prose(source):
    assert _formula_texts(source) == []


def test_url_inside_a_formula_stays_in_the_formula():
    source = "See $\\href{https://a.org/x}{y}$ now."
    assert _formula_texts(source) == ["$\\href{https://a.org/x}{y}$"]
    guarded = protect(source)

    assert guarded.text == "See ⟦F1⟧ now."
    assert guarded.restore(guarded.text) == source
    with pytest.raises(FormulaError):
        guarded.restore("See ⟦F1⟧ and $\\href{https://a.org/x}{y}$.")


@pytest.mark.parametrize(
    ("source", "translation"),
    [
        ("详见（https://a.com）中公式$x$。", "See (https://a.com) for formula ⟦F1⟧."),
        ("访问https://a.com看$x$。", "Visit https://a.com to see ⟦F1⟧."),
    ],
)
def test_url_glued_to_text_leaves_the_following_formula_visible(source, translation):
    assert _formula_texts(source) == ["$x$"]
    guarded = protect(source)
    assert "⟦F1⟧" in guarded.text
    assert guarded.restore(translation) == translation.replace("⟦F1⟧", "$x$")


def test_markdown_link_destination_stays_literal():
    source = "[见 $x$](/files/$5)"
    assert _formula_texts(source) == ["$x$"]
    guarded = protect(source)

    assert guarded.text == "[见 ⟦F1⟧](/files/$5)"
    assert guarded.restore("[See ⟦F1⟧](/files/$5)") == "[See $x$](/files/$5)"


def test_parenthesized_urls_and_destinations_stay_literal():
    source = "See $x$ at https://example.com/Foo_(bar)/$var and [notes](/files/(v1)/$5)."
    assert _formula_texts(source) == ["$x$"]
    guarded = protect(source)

    assert guarded.restore(guarded.text) == source


def test_reference_definition_destination_stays_literal():
    source = "正文 $x$。\n\n[ref]: /files/(v1)/$version\n\n见 [ref]。"
    guarded = protect(source)

    assert guarded.text == "正文 ⟦F1⟧。\n\n[ref]: /files/(v1)/$version\n\n见 [ref]。"
    assert guarded.restore(guarded.text) == source


def test_placeholder_moved_into_footnote_text_still_renders():
    guarded = protect("正文 $x$。\n\n[^1]: 注释")

    assert guarded.restore("Body.\n\n[^1]: note ⟦F1⟧") == "Body.\n\n[^1]: note $x$"


@pytest.mark.parametrize(
    "reply",
    [
        "[See](/files/(v1)/⟦F1⟧)",
        "![See](/files/(v1)/⟦F1⟧)",
        '[See](/files "title (v1) ⟦F1⟧")',
        "[ref]: /files/(v1)/⟦F1⟧\n\nSee [ref].",
    ],
)
def test_placeholder_moved_into_parenthesized_or_reference_destination_fails(reply):
    guarded = protect("公式 $x$ 的值。")

    with pytest.raises(FormulaError):
        guarded.restore(reply)


@pytest.mark.parametrize(
    "reply",
    [
        "[See](⟦F1⟧)",
        '<span title="⟦F1⟧">note</span>',
        "<!-- ⟦F1⟧ -->",
        "![⟦F1⟧](a.png)",
    ],
)
def test_placeholder_moved_where_markdown_does_not_render_math_fails(reply):
    guarded = protect("公式 $x$ 的值。")

    with pytest.raises(FormulaError):
        guarded.restore(reply)


@pytest.mark.parametrize("formula", ["$E[X](t) = 1$", "$x <y = z$ 与 $a >b$"])
def test_formula_that_reads_like_a_link_or_tag_is_protected(formula):
    guarded = protect(f"设 {formula} 成立。")

    assert "$" not in guarded.text
    assert guarded.restore(guarded.text) == guarded.source


def test_formula_inside_html_still_round_trips():
    source = "<span>$x$</span>"
    assert _formula_texts(source) == ["$x$"]
    guarded = protect(source)

    assert guarded.restore("<span>⟦F1⟧</span>") == source


def test_adjacent_formula_placeholders_fail():
    guarded = protect("$x$ $y$")
    assert guarded.text == "⟦F1⟧ ⟦F2⟧"

    with pytest.raises(FormulaError):
        guarded.restore("⟦F1⟧⟦F2⟧")

    source = r"\(x\)\(y\) holds"
    assert protect(source).restore("⟦F1⟧⟦F2⟧ 成立") == r"\(x\)\(y\) 成立"


def test_dollar_signs_in_code_and_urls_stay_literal():
    source = "Run `echo $HOME $PATH` with $n$.\n\n```sh\necho $A $B\n```"
    assert _formula_texts(source) == ["$n$"]
    guarded = protect(source)
    assert "$HOME" in guarded.text
    assert "⟦F1⟧" in guarded.text
    assert guarded.restore(guarded.text) == source

    url_source = "See https://example.com/$5/report for $n$."
    assert _formula_texts(url_source) == ["$n$"]
    assert protect(url_source).restore(protect(url_source).text) == url_source


def test_table_cell_formula_with_escaped_pipe_round_trips():
    source = "| Name | Value |\n| --- | --- |\n| Norm | $\\|x\\|$ |"

    assert _formula_texts(source) == ["$\\|x\\|$"]
    guarded = protect(source)
    assert guarded.restore(guarded.text) == source


@pytest.mark.parametrize(
    ("source", "formulas"),
    [
        ("费用 $5，其中 $x$ 是单价", ["$x$"]),
        ("$HOME和$PATH", []),
        ("获 $200，其他人；第 1 名 $8,000", []),
    ],
)
def test_rejected_dollar_lets_the_following_formula_open_and_chinese_prose_stays_text(source, formulas):
    assert _formula_texts(source) == formulas
    assert list(protect(source).formulas) == formulas


@pytest.mark.parametrize(
    ("source", "formulas"),
    [
        ("从 $5 到 $10，$x$ 表示数量", ["$x$"]),
        ("$5k 到 $10k，$x^2$", ["$x^2$"]),
        ("价格 $5, $6, $x$", ["$x$"]),
        ("$5 到 $1,000。$x$", ["$x$"]),
        ("$10$，$x$", ["$10$", "$x$"]),
        ("$a，b$", ["$a，b$"]),
        ("$1,2$", ["$1,2$"]),
        ("$5!$", ["$5!$"]),
    ],
)
def test_currency_amount_followed_by_punctuation_is_text(source, formulas):
    assert _formula_texts(source) == formulas
    assert list(protect(source).formulas) == formulas


@pytest.mark.parametrize(
    ("source", "formulas"),
    [
        ("取 $1,$ 则 $x$", ["$1,$", "$x$"]),
        ("$0.95,$ and $x$", ["$0.95,$", "$x$"]),
        ("for $1,$ $2,$ and $3$", ["$1,$", "$2,$", "$3$"]),
        ("比例 $3:$ $x$", ["$3:$", "$x$"]),
        ("（$1,2,$）", ["$1,2,$"]),
        ("从 $5 到 $10，$x$ 表示数量", ["$x$"]),
        ("$5k 到 $10k，$x^2$", ["$x^2$"]),
        ("价格 $5, $6, $x$", ["$x$"]),
        ("$5 到 $1,000。$x$", ["$x$"]),
        ("变量 $HOME 和 $PATH，$x$ 为数量", ["$x$"]),
        ("变量 $X_MAX 和 $Y_MAX，$x$ 为数量", ["$x$"]),
        ("变量 $N_GPU 和 $X_MAX，$x$ 为数量", ["$x$"]),
        ("取 $X_1,$ 则 $x$", ["$X_1,$", "$x$"]),
        ("取 $X_N,$ 则 $x$", ["$X_N,$", "$x$"]),
        ("从 $5 到 $10，$|x|$ 表示距离", ["$|x|$"]),
        ("成本 $5，变量 $HOME，$x$", ["$x$"]),
        ("$5!$", ["$5!$"]),
        ("$1,2$", ["$1,2$"]),
        ("$AB，$ 与", ["$AB，$"]),
    ],
)
def test_punctuation_inside_formula_stays_a_formula(source, formulas):
    assert _formula_texts(source) == formulas
    assert list(protect(source).formulas) == formulas


@pytest.mark.parametrize(
    ("source", "formulas"),
    [
        (r"置信度 $\geq $ 95%，误差 $\pm $ 2。", [r"$\geq $", r"$\pm $"]),
        (r"当 $n = $ 5 时，$m$ 取 1。", [r"$n = $", r"$m$"]),
        (r"$ \alpha $ 0.5", [r"$ \alpha $"]),
        (r"$k \leq $ 10 时", [r"$k \leq $"]),
        (r"$3 \times $ 3 卷积", [r"$3 \times $"]),
        (r"$10^{-3}$2 次，范围 $1\sim$5 层", [r"$10^{-3}$", r"$1\sim$"]),
        (r"$2^n$3", [r"$2^n$"]),
        (r"$0.5\pm$0.1", [r"$0.5\pm$"]),
        (r"$2x$5", [r"$2x$"]),
        (r"$3\times$3", [r"$3\times$"]),
        (r"$x $ 5", [r"$x $"]),
        ("$a，b$", ["$a，b$"]),
        ("$2 倍速度$，$x$", ["$x$"]),
    ],
)
def test_formulas_before_numbers_and_chinese_prose(source, formulas):
    assert _formula_texts(source) == formulas
    assert list(protect(source).formulas) == formulas


@pytest.mark.parametrize(
    "source",
    [
        "$5 到 $10",
        "$5 and $10",
        "$ 5 and $ 10",
        "US$5–US$10",
        "$5k-$10k",
        "x=$5 and y=$10",
        "奖金 $200 到 $8,000",
        "$HOME 和 $PATH",
        "$HOME costs $5",
        "$10$20",
    ],
)
def test_prices_and_prose_dollar_spans_are_not_formulas(source):
    assert _formula_texts(source) == []
    assert list(protect(source).formulas) == []
