"""Exercise the shared acceptance contract with temporary artifact kinds."""

from unittest.mock import Mock, patch

import pytest
from pydantic import ValidationError

from app.kernel import validation
from app.kernel.validation import (
    MAX_ISSUES,
    MAX_SOURCE_CHARS,
    Candidate,
    ValidationContext,
    ValidationIssue,
    ValidationOptions,
    ValidationReport,
    ValidationUnavailable,
    acceptance,
    report_of,
    validate,
    validated_kinds,
    validator,
    validator_for,
)
from app.shared.path_helper import StorageReadError


@pytest.fixture
def candidate(monkeypatch: pytest.MonkeyPatch) -> Candidate:
    monkeypatch.setattr(validation, "_registry", {})
    return Candidate("test.primary", "item", "text", {}, ValidationContext("/test"))


def test_registration_is_atomic(candidate: Candidate) -> None:
    @validator(candidate.kind, "test.secondary")
    def check(item: Candidate) -> ValidationReport:
        return report_of([], {"length": len(item.content)})

    with pytest.raises(ValueError, match=candidate.kind):
        validator("test.third", candidate.kind)(check)
    with pytest.raises(ValueError, match="test.third"):
        validator("test.third", "test.third")(check)
    assert validated_kinds() == {candidate.kind, "test.secondary"}
    assert validator_for("test.secondary") is check
    assert acceptance(candidate) == {"passed": True, "issues": [], "issue_count": 0, "metrics": {"length": 4}}


def test_missing_validator(candidate: Candidate) -> None:
    assert validator_for(candidate.kind) is None
    with pytest.raises(LookupError, match=candidate.kind):
        validate(candidate)


def test_errors_take_priority_over_warnings_before_truncation() -> None:
    warnings = [
        ValidationIssue(code="low_coverage", severity="warning", message=f"Check page {i}")
        for i in range(MAX_ISSUES + 1)
    ]
    source = "文" * MAX_SOURCE_CHARS + "end"
    first = ValidationIssue(code="bad_page", severity="error", message="Invalid page", source=source)
    second = ValidationIssue(code="empty_page", severity="error", message="Empty page")
    assert first.source == source[:MAX_SOURCE_CHARS]
    assert report_of(warnings).passed

    report = report_of([*warnings, first, second], {"coverage": 0.5, "duration": None})
    assert not report.passed
    assert report.issue_count == len(warnings) + 2
    assert report.issues == [first, second, *warnings[: MAX_ISSUES - 2]]
    assert report.metrics == {"coverage": 0.5, "duration": None}


def test_context_shares_facts_and_loads_store_on_demand() -> None:
    options = ValidationOptions(language="en", skipped_pages={"page": "Title slide"})
    with patch.object(validation, "get_artifact_store") as get_store:
        context = ValidationContext("/test", options)
        assert context.folder == "/test"
        assert context.options == options
        get_store.assert_not_called()
        assert context.store is context.store
        get_store.assert_called_once_with()

    compute = Mock(return_value=0)
    assert context.memo("duration", compute) == 0
    assert context.memo("duration", compute) == 0
    compute.assert_called_once_with()


def test_failed_fact_is_read_once_per_batch() -> None:
    context = ValidationContext("alice/tasks/failing-facts")
    compute = Mock(side_effect=StorageReadError("offline"))
    for _page in range(3):
        with pytest.raises(StorageReadError, match="offline"):
            context.memo("deck_counts", compute)
    compute.assert_called_once()


def test_options_require_explicit_fields_and_nonblank_reasons() -> None:
    with pytest.raises(ValidationError):
        ValidationOptions.model_validate({"unknown": True})
    for reason in ("", "  \t"):
        with pytest.raises(ValidationError):
            ValidationOptions(skipped_pages={"page": reason})


def test_storage_failure_preserves_cause(candidate: Candidate) -> None:
    failure = StorageReadError("Read failed")
    validator(candidate.kind)(Mock(side_effect=failure))
    with pytest.raises(ValidationUnavailable) as caught:
        validate(candidate)
    assert caught.value.__cause__ is failure


def test_generation_can_continue_after_validator_failure(candidate: Candidate) -> None:
    validator(candidate.kind)(Mock(side_effect=RuntimeError("Check failed")))
    with pytest.raises(RuntimeError, match="Check failed"):
        validate(candidate)
    with patch.object(validation.logger, "warning") as warning:
        assert acceptance(candidate) == {
            "passed": None,
            "issues": [],
            "issue_count": 0,
            "metrics": {},
            "error": "RuntimeError",
        }
    warning.assert_called_once()
    assert warning.call_args.kwargs["exc_info"] is True
