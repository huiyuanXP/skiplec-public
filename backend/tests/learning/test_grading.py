"""Deterministic graders and the restatement-duplicate check."""

from dataclasses import dataclass
from decimal import Decimal

import pytest

from app.learning.grading import (
    GradingInputError,
    grade_choice,
    grade_closed,
    grade_numeric,
    key_unit,
    question_fingerprint,
)
from app.learning.models import QuestionType

# --- choice ---


def test_single_choice_matches_the_key():
    assert grade_choice(["B"], ["B"]).correct is True
    assert grade_choice(["A"], ["B"]).correct is False


def test_choice_ignores_case_width_and_surrounding_space():
    assert grade_choice([" ｂ "], ["B"]).correct is True


def test_multi_select_needs_exactly_the_key_set_in_any_order():
    assert grade_choice(["C", "A"], ["A", "C"]).correct is True
    assert grade_choice(["A"], ["A", "C"]).correct is False
    assert grade_choice(["A", "B", "C"], ["A", "C"]).correct is False


def test_choice_with_no_selection_is_wrong():
    verdict = grade_choice([], ["A"])

    assert verdict.correct is False
    assert verdict.reason == "no_selection"


def test_choice_with_blank_key_is_an_input_error():
    with pytest.raises(GradingInputError):
        grade_choice(["A"], ["  "])
    with pytest.raises(GradingInputError):
        grade_choice(["A"], [])


# --- numeric ---


@pytest.mark.parametrize(
    ("answer", "key", "reason"),
    [
        ("+2", "2", "match"),
        ("−2.5", "-2.5", "match"),
        (".5", "0.5", "match"),
        ("１，２３４．５", "1234.5", "match"),
        ("1/2", ".5", "match"),
        ("-3/4 m", "-75 cm", "match"),
        ("½", "0.5 m", "match"),
        ("−½ m", "-50 cm", "match"),
        ("２／３ m", "200/3 cm", "match"),
        ("2/3", "0.6666666666666666666666666667", "mismatch"),
        ("2e3", "2000", "match"),
        ("2E-3", ".002", "match"),
        ("2×10^3", "2000", "match"),
        ("2x10^3", "2000", "match"),
        ("2*10^3", "2000", "match"),
        ("2·10^3", "2000", "match"),
        ("2×10^{-3}", ".002", "match"),
        ("2*10**3", "2000", "match"),
        ("2×10³", "2000 ms", "match"),
        ("2×10⁻³ s", "2 ms", "match"),
        ("－２ｘ１０⁺³ ｍ", "-2 km", "match"),
        ("10^3", "1000", "match"),
        ("−10³", "-1000", "match"),
        ("10 m/s", "10 m/s", "match"),
        ("2 m²", "2 m^2", "match"),
        ("2 m/s²", "2 m/s^2", "match"),
        ("5$", "5 $", "match"),
        ("3 €/kg", "3 €/kg", "match"),
        ("10/s", "10 /s", "match"),
        ("30″", "30 ″", "match"),
        ("10 (m/s)", "10 (m/s)", "match"),
        ("5 €", "5 $", "unit_mismatch"),
        ("2×100 ms", "2 ms", "unparseable_answer"),
        ("2*1000", "2", "unparseable_answer"),
        ("2×10", "20", "unparseable_answer"),
        ("2×103", "2000", "unparseable_answer"),
        ("2x103", "2000", "unparseable_answer"),
        ("2×10-3", ".002", "unparseable_answer"),
        ("2×10^{3", "2000", "unparseable_answer"),
        ("2e³", "2000", "unparseable_answer"),
        ("2²", "22", "unparseable_answer"),
        ("2^2", "4", "unparseable_answer"),
        ("1/0", "1", "unparseable_answer"),
        ("1/2/3", "1", "unparseable_answer"),
        ("1½", "1.5", "unparseable_answer"),
        ("2 100", "2", "unparseable_answer"),
        ("2 (3)", "6", "unparseable_answer"),
        ("2⁄3", "2", "unparseable_answer"),
        ("2 ／ ³", "2", "unparseable_answer"),
        ("2 ＋ 3", "5", "unparseable_answer"),
        ("2 − 1", "1", "unparseable_answer"),
        ("2·3", "6", "unparseable_answer"),
        ("2=2", "2", "unparseable_answer"),
        ("2{3}", "2", "unparseable_answer"),
        ("2.3.4", "2.3", "unparseable_answer"),
        ("2,3", "2", "unparseable_answer"),
    ],
)
def test_numeric_answer_notation(answer: str, key: str, reason: str) -> None:
    verdict = grade_closed(QuestionType.NUMERIC, answer, key)
    assert (verdict.correct, verdict.reason) == (reason == "match", reason)
    if reason == "unparseable_answer":
        with pytest.raises(GradingInputError):
            grade_numeric(key, answer)


def test_fraction_rounding_and_tolerance_in_the_keys_unit() -> None:
    assert grade_numeric("-1/8", "-0.13", decimals=2).reason == "match_rounded"
    assert grade_numeric("2/3 m", "67 cm", tolerance=Decimal("0.34")).reason == "match_within_tolerance"


def test_key_unit_preserves_the_displayed_unit() -> None:
    assert key_unit("２×１０⁻³ ｍ/s²") == "ｍ/s²"
    assert key_unit("200/3 cm") == "cm"
    assert key_unit("2×100 ms") == ""


def test_plain_numbers_compare_by_value():
    assert grade_numeric("3.14", "3.140").correct is True
    assert grade_numeric("3.1400001", "3.14").correct is False


def test_units_must_agree():
    assert grade_numeric("9.81 m/s²", "9.81 m/s^2").correct is True
    assert grade_numeric("9.81m/s2", "9.81 m/s^2").correct is True

    missing = grade_numeric("9.81", "9.81 m/s^2")
    assert (missing.correct, missing.reason) == (False, "unit_mismatch")
    assert grade_numeric("9.81 m/s", "9.81 m/s^2").correct is False
    assert grade_numeric("9.81 kg", "9.81").correct is False


def test_compatible_units_convert():
    assert grade_numeric("1.5 km", "1500 m").correct is True
    assert grade_numeric("90 s", "1.5 min").correct is True
    assert grade_numeric("2 km", "1500 m").correct is False


def test_rounding_digits_compare_rounded_values():
    assert grade_numeric("3.14159", "3.14", decimals=2).correct is True
    assert grade_numeric("3.14", "3.14159", decimals=2).correct is True
    assert grade_numeric("3.1", "3.14159", decimals=2).correct is False
    assert grade_numeric("3.145", "3.14", decimals=2).correct is False


def test_rounding_uses_half_up():
    assert grade_numeric("0.125", "0.13", decimals=2).correct is True


def test_tolerance_allows_an_absolute_difference():
    assert grade_numeric("3.14", "3.1416", tolerance=Decimal("0.01")).correct is True
    assert grade_numeric("3.2", "3.1416", tolerance=Decimal("0.01")).correct is False


def test_scientific_notation_forms():
    assert grade_numeric("3×10^8 m/s", "3e8 m/s").correct is True
    assert grade_numeric("3.0e8 m/s", "3e8 m/s").correct is True
    assert grade_numeric("6.02 x 10^-3", "0.00602").correct is True


def test_thousands_separators_full_width_digits_and_unicode_minus():
    assert grade_numeric("1,234.5", "1234.5").correct is True
    assert grade_numeric("３．１４", "3.14").correct is True
    assert grade_numeric("−5", "-5").correct is True


def test_percent_is_a_unit():
    assert grade_numeric("50 %", "50%").correct is True
    assert grade_numeric("50", "50%").correct is False


def test_non_numeric_answer_is_wrong():
    verdict = grade_numeric("about three", "3")

    assert (verdict.correct, verdict.reason) == (False, "unparseable_answer")


def test_unparseable_key_is_an_input_error():
    with pytest.raises(GradingInputError):
        grade_numeric("3", "three")


# --- restatement duplicates ---


@dataclass(frozen=True)
class Existing:
    fingerprint: str
    correct: bool


def fingerprint(**overrides: str | None) -> str:
    fields = {
        "point_id": "p1",
        "task_id": "t1",
        "source_sentence": "Gradient descent minimizes the loss.",
        "stem": "What does gradient descent minimize?",
        "expected_answer": "the loss",
    }
    fields.update(overrides)
    return question_fingerprint(**fields)  # type: ignore[arg-type]


def test_fingerprint_ignores_whitespace_case_width_and_trailing_punctuation():
    original = fingerprint()
    restated = fingerprint(
        stem="  what does  GRADIENT descent minimize ？ ",
        expected_answer="The Loss ",
        source_sentence="Gradient  descent minimizes\nthe loss.",
    )

    assert original == restated


@pytest.mark.parametrize(
    "change",
    [
        {"point_id": "p2"},
        {"task_id": "t2"},
        {"task_id": None},
        {"source_sentence": "Another sentence."},
        {"stem": "What does gradient descent update?"},
        {"expected_answer": "the weights"},
    ],
)
def test_fingerprint_changes_with_point_source_stem_or_answer(change):
    assert fingerprint(**change) != fingerprint()


# --- closed questions as the learner types them ---


@pytest.mark.parametrize("question_type", list(QuestionType))
def test_a_blank_answer_is_wrong_for_every_question_type(question_type):
    verdict = grade_closed(question_type, "  ", "A")

    assert (verdict.correct, verdict.reason) == (False, "blank_answer")


def test_typed_choice_labels_are_split_on_delimiters():
    assert grade_closed(QuestionType.CHOICE, "c; a", "A,C").correct is True
    assert grade_closed(QuestionType.CHOICE, "a", "A,C").correct is False


def test_a_bare_number_is_read_in_the_keys_unit():
    assert grade_closed(QuestionType.NUMERIC, "170", "170 ns").correct is True
    assert grade_closed(QuestionType.NUMERIC, "１７０", "170 ns").correct is True
    assert grade_closed(QuestionType.NUMERIC, "1.7e2", "170 ns").correct is True
    assert grade_closed(QuestionType.NUMERIC, "0.95", "95 %").correct is False
    # A unit the learner writes still has to fit.
    assert grade_closed(QuestionType.NUMERIC, "170 ms", "170 ns").reason == "unit_mismatch"
    assert grade_closed(QuestionType.NUMERIC, "170 ns", "170").reason == "unit_mismatch"


def test_a_closed_numeric_answer_is_graded_with_units_and_rounding():
    assert grade_closed(QuestionType.NUMERIC, "9.81 m/s²", "9.81 m/s^2").correct is True
    assert grade_closed(QuestionType.NUMERIC, "9.81 m/s", "9.81 m/s^2").reason == "unit_mismatch"
    assert grade_closed(QuestionType.NUMERIC, "3.14159", "3.14", decimals=2).correct is True


@pytest.mark.parametrize(
    ("question_type", "expected"),
    [(QuestionType.NUMERIC, "three"), (QuestionType.CHOICE, " , "), (QuestionType.OPEN, "a model answer")],
)
def test_a_key_the_grader_cannot_use_is_an_error(question_type, expected):
    with pytest.raises(GradingInputError):
        grade_closed(question_type, "3", expected)
