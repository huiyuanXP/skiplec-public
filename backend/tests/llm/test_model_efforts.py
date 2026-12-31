"""Effort lookup against the generated OpenRouter effort table."""

from app.llm.model_efforts import EFFORT_ORDER, supported_efforts


def test_full_and_bare_model_names_return_the_same_ordered_efforts():
    bare = supported_efforts("claude-opus-5-6")
    qualified = supported_efforts("anthropic/claude-opus-5.6")

    assert bare
    assert bare == qualified
    assert list(bare) == sorted(bare, key=EFFORT_ORDER.index)


def test_unknown_model_has_no_efforts():
    assert supported_efforts("provider-does-not-exist") == ()


def test_trailing_date_suffix_resolves_to_the_base_model():
    base = supported_efforts("claude-opus-5-6")

    assert supported_efforts("claude-opus-5-6-20261214") == base


def test_dated_model_id_and_undated_base_name_are_both_registered():
    dated = supported_efforts("deepseek/deepseek-v4.1-flash-1214")

    assert dated
    assert dated == supported_efforts("deepseek/deepseek-v4.1-flash")
