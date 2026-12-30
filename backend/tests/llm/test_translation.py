"""Blocks go through the shared translation engine with the shared prompts."""

from unittest.mock import patch
from uuid import uuid4

import pytest
from fastapi import HTTPException

from app.gateway.errors import EndpointNotConfiguredError, ModelNotPricedError
from app.kernel.recipe_runner import Outcome, RecipeRun, RunOptions, SavedResult, StepFailed
from app.kernel.recipes import Recipe
from app.llm.endpoint_config_service import BuiltinEndpointNotConfiguredError
from app.llm.translation import (
    split_text_for_translation,
    translate_step,
    translation_call,
    translation_errors,
    translation_messages,
)
from app.llm.translation_errors import RejectedReplyError, TranslationError

GENERATE = "app.llm.gpt_handler.gpt_handler.generate_response"
STEP = translate_step(inputs=("source",), produces="translation", plan=lambda run: [run.inputs])
RECIPE = Recipe("test.translate", "Translate one block", "translation", (STEP,), exclusive=False)


TABLE = "| Term | Meaning |\n| :--- | ---: |\n| **Loss** | $L = \\sum_i l_i$ |\n| `lr` | [step size](https://example.com/lr) |"


PROTECTED_TABLE = TABLE.replace("$L = \\sum_i l_i$", "⟦F1⟧")


def _reply(text: str) -> dict:
    return {"choices": [{"message": {"content": text}}]}


class MemoryCheckpoint:
    saved = SavedResult()

    def read(self) -> SavedResult:
        return self.saved

    def save(self, outcome: Outcome) -> None:
        self.saved = SavedResult(value=outcome.value)


def _translate(text: str, target_language: str = "zh-CN", *, user: str = "clerk", model: str = "model") -> str:
    options = RunOptions(clerk_user_id=user, endpoint="cli", model=model, effort=None)
    run = RecipeRun(RECIPE, "test", options)
    checkpoint = MemoryCheckpoint()
    scope = f"translation-test:{uuid4().hex}"
    call = translation_call("block", text, target_language, scope=scope, attempt=scope, checkpoint=checkpoint)
    with translation_errors(run):
        result = run.execute(call)
    assert checkpoint.saved.value == result
    return result


@pytest.mark.parametrize(
    ("target_language", "language"),
    [("zh-CN", "Simplified Chinese"), ("en", "English")],
)
def test_prompts_for_zh_cn_and_en(target_language, language):
    with patch(GENERATE, return_value=_reply("translated")) as generate:
        assert _translate("## Loss function", target_language) == "translated"

    generate.assert_called_once()
    assert generate.call_args.kwargs["max_tokens"] is None
    assert generate.call_args.kwargs["temperature"] == 0.1
    assert generate.call_args.kwargs["messages"] == [
        {
            "role": "system",
            "content": (
                f"You are a professional book translator. Translate given paragraphs into {language} "
                f"and be faithful and fluent. Return translated {language} paragraphs only.\n"
                "- Never change the Markdown markup structure. Don't add or remove links. Do not change any URL.\n"
                "- Never touch or change the contents of code blocks even if they appear to have a bug.\n"
                "- Always preserve the original line breaks. Do not add or remove blank lines.\n"
                "- Placeholders such as ⟦F1⟧ stand for formulas. Keep every placeholder unchanged and use each exactly "
                "once; it may move with the word order."
            ),
        },
        {
            "role": "user",
            "content": (
                f"Translate the following paragraphs into {language}. Text:\n\n"
                "<text>\n## Loss function\n</text>"
            ),
        },
    ]


def test_messages_pass_other_target_languages_through():
    messages = translation_messages("fr-FR", "## Loss function")

    assert messages[0]["content"].startswith("You are a professional book translator.")
    assert "into fr-FR and be faithful and fluent." in messages[0]["content"]
    assert messages[1]["content"] == (
        "Translate the following paragraphs into fr-FR. Text:\n\n<text>\n## Loss function\n</text>"
    )


def test_multiline_markdown_reaches_the_model_unchanged():
    translated = TABLE.replace("Term", "术语").replace("Meaning", "含义")
    reply = translated.replace("$L = \\sum_i l_i$", "⟦F1⟧")
    with patch(GENERATE, return_value=_reply(reply)) as generate:
        assert _translate(TABLE) == translated

    user = generate.call_args.kwargs["messages"][1]
    assert user == {
        "role": "user",
        "content": f"Translate the following paragraphs into Simplified Chinese. Text:\n\n<text>\n{PROTECTED_TABLE}\n</text>",
    }


def test_prompt_and_sampling_settings():
    language = "Simplified Chinese"
    with patch(GENERATE, return_value=_reply("translated")) as generate:
        assert _translate("## Loss function") == "translated"

    generate.assert_called_once()
    assert generate.call_args.kwargs["max_tokens"] is None
    assert generate.call_args.kwargs["temperature"] == 0.1
    assert generate.call_args.kwargs["messages"] == [
        {
            "role": "system",
            "content": (
                f"You are a professional book translator. Translate given paragraphs into {language} "
                f"and be faithful and fluent. Return translated {language} paragraphs only.\n"
                "- Never change the Markdown markup structure. Don't add or remove links. Do not change any URL.\n"
                "- Never touch or change the contents of code blocks even if they appear to have a bug.\n"
                "- Always preserve the original line breaks. Do not add or remove blank lines.\n"
                "- Placeholders such as ⟦F1⟧ stand for formulas. Keep every placeholder unchanged and use each exactly "
                "once; it may move with the word order."
            ),
        },
        {
            "role": "user",
            "content": (
                f"Translate the following paragraphs into {language}. Text:\n\n"
                "<text>\n## Loss function\n</text>"
            ),
        },
    ]


def test_closing_text_tag_in_a_note_is_escaped_and_restored():
    source = "- wrap it in `<text>`\n- close it with `</text>`"
    sent: list[str] = []

    def echo(**kwargs):
        content = kwargs["messages"][1]["content"]
        sent.append(content)
        wrapped = content[content.index("<text>\n") :]
        return _reply(wrapped.removeprefix("<text>\n").removesuffix("\n</text>"))

    with patch(GENERATE, side_effect=echo):
        assert _translate(source) == source

    assert sent == [
        "Translate the following paragraphs into Simplified Chinese. Text:\n\n"
        "<text>\n- wrap it in `&lt;text>`\n- close it with `&lt;/text>`\n</text>"
    ]


@pytest.mark.parametrize(
    ("reply", "expected"),
    [
        ("<text>\n局限性\n</text>", "局限性"),
        ("使用 <text> 标签包裹，再用 </text> 结束", "使用 <text> 标签包裹，再用 </text> 结束"),
        ("<text>甲</text> 和 <text>乙</text>", "<text>甲</text> 和 <text>乙</text>"),
    ],
)
def test_reply_unwraps_only_a_wrapping_text_tag_pair(reply, expected):
    with patch(GENERATE, return_value=_reply(reply)) as generate:
        assert _translate("Limitations") == expected
    generate.assert_called_once()


@pytest.mark.parametrize(
    ("reply", "expected"),
    [
        ("<text>\n局限性", "局限性"),
        ("局限性\n</text>  \n", "局限性"),
        ("<text>&lt;text>", "<text>"),
        ("使用 <text> 标签", "使用 <text> 标签"),
        ("局限性</text> 之后", "局限性</text> 之后"),
    ],
    ids=["leading", "trailing-with-whitespace", "unescaped-after-stripping", "inner-opening", "inner-closing"],
)
def test_reply_unwraps_a_single_leading_or_trailing_text_tag(reply, expected):
    with patch(GENERATE, return_value=_reply(reply)) as generate:
        assert _translate("Limitations") == expected
    generate.assert_called_once()


def test_a_leading_text_tag_still_validates_and_restores_formulas():
    with patch(GENERATE, return_value=_reply("<text>\n损失是 ⟦F1⟧。\n")):
        assert _translate("The loss is $x$.") == "损失是 $x$。"


@pytest.mark.parametrize(
    ("reply", "expected"),
    [
        ("<text>\n局限性\n</text>", "局限性"),
        ("<text>\n局限性", "局限性"),
        ("使用 <text> 标签包裹，再用 </text> 结束", "使用 <text> 标签包裹，再用 </text> 结束"),
    ],
    ids=["wrapping", "leading", "inner"],
)
def test_reply_unwraps_only_outer_text_tags(reply, expected):
    with patch(GENERATE, return_value=_reply(reply)) as generate:
        assert _translate("Limitations") == expected
    generate.assert_called_once()


@pytest.mark.parametrize("reply", ["<text>\n", "  \n</text>  "])
def test_stripping_a_single_text_tag_to_nothing_rejects_the_reply(reply):
    with patch(GENERATE, return_value=_reply(reply)) as generate:
        with pytest.raises(RejectedReplyError, match="Translation model returned empty content"):
            _translate("Limitations")
    generate.assert_called_once()


@pytest.mark.parametrize(
    ("source", "target", "translation"),
    [
        ("你想做什么？", "en", "What do you want to do?"),
        ("I can't help him.", "zh-CN", "我帮不了他。"),
        ("You didn't give a reason.", "zh-CN", "你没有给出理由。"),
        ("把字符串发给服务器", "en", "Send the string to the server"),
        ("我能为您做些什么？", "en", "How can I help you?"),
        ("输入文本", "en", "Input text"),
        ("能举个例子吗？", "en", "Can you give an example?"),
        ("Type the translated word", "zh-CN", "输入翻译后的单词"),
        ("请提供需要翻译的文本。", "en", "Please provide the text to translate."),
        ("我无法翻译这首诗。", "en", "I cannot translate this poem."),
        ("Enter your name", "zh-CN", "请输入您的姓名"),
        ("对不起，我迟到了。", "en", "I'm sorry, I'm late."),
        ("Explain why.", "zh-CN", "请说明原因。"),
        ("我忍不住笑了。", "en", "I can't help laughing."),
    ],
)
def test_short_blocks_keep_their_translation(source, target, translation):
    with patch(GENERATE, return_value=_reply(translation)):
        assert _translate(source, target) == translation


def test_a_short_block_rejects_an_overlong_or_blank_reply():
    source = "Total"
    limit = 100 + 3 * len(source)
    with patch(GENERATE, return_value=_reply("x" * (limit + 1))):
        with pytest.raises(RejectedReplyError, match="answered instead of translating"):
            _translate(source, "zh-CN")
    with patch(GENERATE, return_value=_reply("x" * limit)):
        assert _translate(source, "zh-CN") == "x" * limit
    with patch(GENERATE, return_value=_reply("   ")):
        with pytest.raises(RejectedReplyError, match="Translation model returned empty content"):
            _translate(source, "zh-CN")


@pytest.mark.parametrize(
    "reply",
    [
        "I'm sorry, but I can't help with that.",
        "How can I help you today?",
        "Could you please provide more context?",
        "It seems the text is incomplete. Could you provide more context?",
        "Please provide the text.",
        "请提供文本。",
        "请提供完整的句子。",
        "请提供需要翻译的论文片段。",
        "您想让我做什么？",
    ],
)
def test_short_replies_about_the_text_are_returned_as_translations(reply):
    with patch(GENERATE, return_value=_reply(reply)):
        assert _translate("Total", "zh-CN") == reply


@pytest.mark.parametrize(
    ("source", "translation"),
    [
        ("Untranslatable", "无法翻译"),
        ("Untranslatable words", "无法翻译的词"),
        ("Missing text", "文字缺失"),
        ("Empty content", "内容为空"),
        ("Enter the text to translate", "请输入要翻译的文本"),
    ],
)
def test_short_fragments_keep_their_translation(source, translation):
    with patch(GENERATE, return_value=_reply(translation)):
        assert _translate(source, "zh-CN") == translation


def test_a_short_reply_about_the_text_is_returned_as_the_translation():
    with patch(GENERATE, return_value=_reply("请提供文本。")):
        assert _translate("Total", "zh-CN") == "请提供文本。"


@pytest.mark.parametrize("name", ["BERT", "GPT-4o", "ResNet-50"])
def test_a_name_returned_unchanged_is_a_successful_translation(name):
    with patch(GENERATE, return_value=_reply(name)) as generate:
        assert _translate(name) == name
    assert generate.call_count == 1


@pytest.mark.parametrize(
    "text",
    [
        "$x^2 + y_1$",
        r"$$\frac{a}{b}$$",
        r"$\alpha + \beta$",
        "12345",
        "3.14 / 2",
        "→ 42%",
        "2024-12-25",
    ],
)
def test_pure_numbers_formulas_and_symbols_skip_the_model(text):
    with patch(GENERATE) as generate:
        assert _translate(text) == text
    generate.assert_not_called()


@pytest.mark.parametrize("text", ["", " \n\t "])
def test_blank_text_is_rejected_without_a_model_call(text):
    with patch(GENERATE) as generate:
        with pytest.raises(RejectedReplyError, match="Translation model returned empty content"):
            _translate(text)
    generate.assert_not_called()


def test_mineru_formulas_are_protected_sent_and_restored_verbatim():
    formulas = [
        "$h _ { t }$",
        r"$\begin{array}{cc} a & b \end{array}$",
        r"$\alpha _ { 1 } + \beta$",
    ]
    source = f"状态 {formulas[0]} 与 {formulas[1]} 及 {formulas[2]} 更新。"
    reply = "State ⟦F1⟧ and ⟦F2⟧ with ⟦F3⟧ updated."

    with patch(GENERATE, return_value=_reply(reply)) as generate:
        result = _translate(source, "en")

    sent = generate.call_args.kwargs["messages"][1]["content"]
    assert result == f"State {formulas[0]} and {formulas[1]} with {formulas[2]} updated."
    for placeholder, formula in zip(("⟦F1⟧", "⟦F2⟧", "⟦F3⟧"), formulas, strict=True):
        assert placeholder in sent
        assert formula not in sent


def test_lost_formula_placeholder_reports_the_formula_error():
    with patch(GENERATE, return_value=_reply("能量 成立。")):
        with pytest.raises(RejectedReplyError, match="Translation did not keep the formulas intact"):
            _translate("The energy $E = mc^2$ holds.")


def test_rejects_a_truncated_reply():
    reply = {"choices": [{"finish_reason": "length", "message": {"content": "## 损失"}}]}
    with patch(GENERATE, return_value=reply):
        with pytest.raises(RejectedReplyError, match="Translation model truncated the reply"):
            _translate("## Loss function")


@pytest.mark.parametrize(
    "choice",
    [
        {"finish_reason": "refusal", "message": {"content": ""}},
        {"finish_reason": "stop", "message": {"content": "I'm sorry", "refusal": "cannot translate"}},
        {"finish_reason": None, "message": {"content": "抱歉", "refusal": "policy"}},
    ],
)
def test_rejects_a_refused_reply(choice):
    with patch(GENERATE, return_value={"choices": [choice]}):
        with pytest.raises(RejectedReplyError, match="Translation model refused to translate"):
            _translate("## Loss function")


@pytest.mark.parametrize("finish_reason", ["stop", None])
def test_keeps_a_complete_reply(finish_reason):
    reply = {
        "choices": [
            {
                "finish_reason": finish_reason,
                "message": {"content": "## 损失函数", "refusal": None},
            }
        ]
    }
    with patch(GENERATE, return_value=reply):
        assert _translate("## Loss function") == "## 损失函数"


def test_keeps_a_complete_reply_without_a_finish_reason():
    reply = {
        "choices": [
            {
                "finish_reason": None,
                "message": {"content": "## 损失函数", "refusal": None},
            }
        ]
    }
    with patch(GENERATE, return_value=reply):
        assert _translate("## Loss function") == "## 损失函数"


@pytest.mark.parametrize(
    "error",
    [
        HTTPException(status_code=429, detail="busy"),
        BuiltinEndpointNotConfiguredError("missing built-in endpoint"),
        EndpointNotConfiguredError("missing endpoint"),
        ModelNotPricedError("missing price"),
    ],
)
def test_model_errors_with_http_handlers_reach_the_handler_unchanged(error):
    with patch(GENERATE, side_effect=error) as generate, pytest.raises(type(error)) as raised:
        _translate("## Loss function")
    assert raised.value is error
    generate.assert_called_once()


def test_upstream_failure_is_a_plain_translation_error():
    with patch(GENERATE, side_effect=RuntimeError("provider down")):
        with pytest.raises(TranslationError) as raised:
            _translate("## Loss function")
    assert not isinstance(raised.value, RejectedReplyError)


@pytest.mark.parametrize("choices", [[], [{"finish_reason": "length"}]])
def test_a_reply_error_field_is_a_service_failure_with_the_fixed_reason(choices):
    with patch(GENERATE, return_value={"error": "boom", "choices": choices}):
        with pytest.raises(TranslationError) as raised:
            _translate("## Loss function")
    assert not isinstance(raised.value, RejectedReplyError)
    assert str(raised.value) == "Translation model returned an error"


def test_fails_whole_block_when_a_later_chunk_is_truncated():
    text = f"{'A' * 6000}. {'B' * 6000}."
    replies = [
        _reply("第一段"),
        {"choices": [{"finish_reason": "length", "message": {"content": "第二段"}}]},
    ]
    with patch(GENERATE, side_effect=replies) as generate:
        with pytest.raises(RejectedReplyError, match="truncated"):
            _translate(text)
    assert generate.call_count == 2


def test_hard_split_never_cuts_a_formula_placeholder():
    text = "A" * 10 + "⟦F12⟧" + "B" * 10

    chunks = split_text_for_translation(text, max_chars=12)

    assert chunks == ["A" * 10, "⟦F12⟧" + "B" * 7, "BBB"]
    assert "".join(chunks) == text


@pytest.mark.parametrize(
    "reply",
    [
        {"choices": []},
        {"choices": None},
        {"choices": [{"message": None}]},
        {"choices": [{"message": {}}]},
        {"choices": [{"finish_reason": "stop", "message": {"content": None}}]},
    ],
    ids=["no-choices", "null-choices", "null-message", "no-content", "null-content"],
)
def test_unreadable_reply_shapes_are_rejected_replies(reply):
    with patch(GENERATE, return_value=reply):
        with pytest.raises(RejectedReplyError, match="returned empty content"):
            _translate("## Loss function")


def test_an_unreadable_reply_shape_is_a_rejected_reply():
    with patch(GENERATE, return_value={"choices": [{"message": None}]}):
        with pytest.raises(RejectedReplyError, match="returned empty content"):
            _translate("## Loss function")


def test_formula_restore_failure_is_a_rejected_reply():
    with patch(GENERATE, return_value=_reply("能量 成立。")):
        with pytest.raises(RejectedReplyError) as raised:
            _translate("The energy $E = mc^2$ holds.")
    assert str(raised.value) == "Translation did not keep the formulas intact"
    assert isinstance(raised.value.__cause__, StepFailed)
