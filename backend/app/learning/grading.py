"""Deterministic grading of choice and numeric answers, and the identity of a question.

Open questions are judged by a model (`quiz_judge.py`), whose evidence the server checks
before it touches mastery. Everything here is exact and free.
"""

from __future__ import annotations

import hashlib
import re
import unicodedata
from collections.abc import Sequence
from dataclasses import dataclass
from decimal import Decimal
from fractions import Fraction

from app.learning.models import QuestionType
from app.learning.source_match import normalize_key


class GradingInputError(ValueError):
    """The answer key itself is unusable (blank choice key, unparseable number)."""


@dataclass(frozen=True)
class Verdict:
    correct: bool
    reason: str


# --- choice ---


def _choice_set(values: Sequence[str]) -> frozenset[str]:
    return frozenset(key for key in (normalize_key(value) for value in values) if key)


def grade_choice(selected: Sequence[str], expected: Sequence[str]) -> Verdict:
    """Correct when the selected labels equal the key set, ignoring order, case and width."""
    key = _choice_set(expected)
    if not key or len(key) != len([value for value in expected if value.strip()]):
        raise GradingInputError("The choice answer key must contain distinct, non-blank labels")
    chosen = _choice_set(selected)
    if not chosen:
        return Verdict(False, "no_selection")
    return Verdict(chosen == key, "match" if chosen == key else "mismatch")


# --- numeric ---

_MAX_EXPONENT = 300
# Fold width one character at a time so superscripts stay distinct and unit offsets stay intact.
_WIDTH = {code: code - 0xFEE0 for code in range(0xFF01, 0xFF5F)}
_DECIMAL = r"(?:\d{1,3}(?:,\d{3})+(?:\.\d+)?|\d+(?:\.\d+)?|\.\d+)"
_NUMBER = re.compile(
    rf"""
    (?P<sign>[+-]?)\s*
    (?:
        (?:(?P<coefficient>{_DECIMAL})\s*[x×*·]\s*)?10
        (?: (?P<superscript>[⁺⁻]?[⁰¹²³⁴⁵⁶⁷⁸⁹]+)
          | \s*(?:\^|\*\*)\s*(?P<power>[+-]?\d+|\{{\s*[+-]?\d+\s*\}})
        )
      | (?P<fraction>\d+\s*/\s*\d+|½)
      | (?P<number>{_DECIMAL})(?:\s*[eE]\s*(?P<exp_e>[+-]?\d+))?
    )
    """,
    re.VERBOSE,
)

# Unit -> (dimension, size in the dimension's base unit).
_UNITS: dict[str, tuple[str, Decimal]] = {
    **{unit: ("length", Decimal(factor)) for unit, factor in {"mm": "0.001", "cm": "0.01", "m": "1", "km": "1000"}.items()},
    **{unit: ("mass", Decimal(factor)) for unit, factor in {"mg": "0.000001", "g": "0.001", "kg": "1"}.items()},
    **{unit: ("time", Decimal(factor)) for unit, factor in {"ms": "0.001", "s": "1", "min": "60", "h": "3600"}.items()},
    **{unit: ("frequency", Decimal(factor)) for unit, factor in {"Hz": "1", "kHz": "1000", "MHz": "1000000", "GHz": "1000000000"}.items()},
    **{unit: ("voltage", Decimal(factor)) for unit, factor in {"mV": "0.001", "V": "1", "kV": "1000"}.items()},
    **{unit: ("current", Decimal(factor)) for unit, factor in {"mA": "0.001", "A": "1"}.items()},
    **{unit: ("energy", Decimal(factor)) for unit, factor in {"J": "1", "kJ": "1000"}.items()},
    **{unit: ("power", Decimal(factor)) for unit, factor in {"W": "1", "kW": "1000", "MW": "1000000"}.items()},
    **{unit: ("pressure", Decimal(factor)) for unit, factor in {"Pa": "1", "kPa": "1000", "MPa": "1000000"}.items()},
}


@dataclass(frozen=True)
class Quantity:
    value: Fraction
    # Normalized for comparison; "" for a pure number.
    unit: str
    # The number as written, width and minus signs folded.
    number: str
    unit_text: str
    # Decimal precision implied by the notation. A fraction specifies an exact ratio.
    places: int | None


def normalize_unit(unit: str) -> str:
    unit = unicodedata.normalize("NFKC", unit).replace("μ", "u")
    return re.sub(r"[\s^·*]", "", unit)


# Superscript exponent characters; they belong to the number, never to a unit.
_SUPERSCRIPTS = frozenset("⁰¹²³⁴⁵⁶⁷⁸⁹⁺⁻")
# Characters that continue a numeric expression rather than start a unit.
_EXPRESSION_START = frozenset(".,^*×·+-−{}=")
# Characters whose following digit makes the remainder an expression.
_DIVISION_START = frozenset("/(⁄")


def _unit_start_ok(unit_text: str) -> bool:
    """Whether the text after the number reads as a unit rather than a continued expression."""
    folded = unit_text.translate(_WIDTH).replace("−", "-")
    first = folded[0]
    if first.isnumeric() or first in _SUPERSCRIPTS or first in _EXPRESSION_START:
        return False
    if first in _DIVISION_START:
        rest = folded[1:].lstrip()
        return not (rest and (rest[0].isnumeric() or rest[0] in _SUPERSCRIPTS))
    return True


def parse_quantity(text: str) -> Quantity | None:
    """Read one signed number followed by an optional unit."""
    text = text.strip()
    folded = text.translate(_WIDTH).replace("−", "-")
    match = _NUMBER.match(folded)
    if match is None:
        return None
    unit_text = text[match.end() :].strip()
    if unit_text and not _unit_start_ok(unit_text):
        return None
    unit = normalize_unit(unit_text)
    if re.match(r"[xXeE](?:$|[+−.\d-])", unit):
        return None
    if fraction := match["fraction"]:
        try:
            value = Fraction("1/2" if fraction == "½" else fraction)
        except ZeroDivisionError:
            return None
        places = None
    else:
        power = match["superscript"] or match["power"] or match["exp_e"] or "0"
        exponent = int(unicodedata.normalize("NFKC", power).replace("−", "-").strip("{}"))
        if abs(exponent) > _MAX_EXPONENT:
            return None
        coefficient = (match["coefficient"] or match["number"] or "1").replace(",", "")
        value = Fraction(f"{coefficient}e{exponent}")
        places = max(0, len(coefficient.partition(".")[2]) - exponent)
    if match["sign"] == "-":
        value = -value
    return Quantity(value, unit, match[0], unit_text, places)


def key_unit(expected: str) -> str:
    """The unit of a numeric answer key as the key spells it; "" for a pure number."""
    key = parse_quantity(expected)
    return key.unit_text if key else ""


def _in_unit(value: Fraction, from_unit: str, to_unit: str) -> Fraction | None:
    """`value` expressed in `to_unit`, or None when the units are incompatible."""
    if from_unit == to_unit:
        return value
    source, target = _UNITS.get(from_unit), _UNITS.get(to_unit)
    if source is None or target is None or source[0] != target[0]:
        return None
    return value * Fraction(source[1]) / Fraction(target[1])


def _round(value: Fraction, decimals: int) -> int:
    """Count rounded units of the last decimal place, with ties away from zero."""
    rounded = (abs(value) * 10**decimals + Fraction(1, 2)) // 1
    return -rounded if value < 0 else rounded


def grade_numeric(
    answer: str,
    expected: str,
    *,
    decimals: int | None = None,
    tolerance: Decimal | None = None,
    assume_key_unit: bool = False,
) -> Verdict:
    """Compare a typed quantity with the key, unit-aware.

    Without `decimals` or `tolerance` the values must be equal. `decimals`
    rounds both sides half-up before comparing; `tolerance` allows an absolute
    difference in the key's unit. Either one passing makes the answer correct.
    """
    key = parse_quantity(expected)
    if key is None:
        raise GradingInputError("The numeric answer key is not a number")
    given = parse_quantity(answer)
    if given is None:
        return Verdict(False, "unparseable_answer")
    unit = key.unit if assume_key_unit and not given.unit else given.unit
    value = _in_unit(given.value, unit, key.unit)
    if value is None:
        return Verdict(False, "unit_mismatch")

    if value == key.value:
        return Verdict(True, "match")
    if decimals is not None and _round(value, decimals) == _round(key.value, decimals):
        return Verdict(True, "match_rounded")
    if tolerance is not None and abs(value - key.value) <= tolerance:
        return Verdict(True, "match_within_tolerance")
    return Verdict(False, "mismatch")


_CHOICE_DELIMITERS = re.compile(r"[,;，；、|]+")


def choice_labels(value: str) -> list[str]:
    return [label for label in _CHOICE_DELIMITERS.split(value) if label.strip()]


def grade_closed(
    question_type: QuestionType,
    answer: str,
    expected: str,
    *,
    decimals: int | None = None,
    tolerance: Decimal | None = None,
) -> Verdict:
    """The verdict on a choice or numeric answer; a blank answer is wrong.

    A bare number is read in the key's unit: the question and its input show that unit.
    """
    if not answer.strip():
        return Verdict(False, "blank_answer")
    if question_type is QuestionType.CHOICE:
        return grade_choice(choice_labels(answer), choice_labels(expected))
    if question_type is QuestionType.NUMERIC:
        return grade_numeric(answer, expected, decimals=decimals, tolerance=tolerance, assume_key_unit=True)
    raise GradingInputError("An open question is judged by a model")


# --- question identity (restatement duplicates share it) ---

_TRAILING_PUNCTUATION = " .?!:;,。？！：；，"


def _canonical(text: str | None) -> str:
    return normalize_key(text or "").strip(_TRAILING_PUNCTUATION)


def question_fingerprint(
    *,
    point_id: str,
    task_id: str | None,
    source_sentence: str | None,
    stem: str,
    expected_answer: str,
) -> str:
    """Stable identity of a question: same point, source, stem and key give the same value."""
    parts = (point_id, task_id or "", _canonical(source_sentence), _canonical(stem), _canonical(expected_answer))
    return hashlib.sha256("\x1f".join(parts).encode("utf-8")).hexdigest()
