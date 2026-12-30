import app.validator_catalog  # noqa: F401
from app.kernel.validation import BASIC_KINDS, validated_kinds


def test_all_basic_kinds_have_validators():
    assert BASIC_KINDS <= validated_kinds()
