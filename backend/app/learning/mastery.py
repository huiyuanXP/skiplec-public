"""Mastery score of one knowledge point, 0-100.

The score is the recency-weighted accuracy of the last five answers, held under
a cap that grows with the amount of long-term evidence: one consolidated
answer allows at most 50, two at most 80, and 100 needs three or more. An
answer counts as long-term evidence only when it comes at least six hours after
the previous counted answer, so cramming one question repeatedly adds nothing.
"""

from __future__ import annotations

from collections.abc import Sequence
from datetime import datetime, timedelta
from typing import Protocol

# Oldest to newest; with fewer answers the newest weights apply.
RECENCY_WEIGHTS: tuple[float, ...] = (0.5, 0.7, 0.85, 0.95, 1.0)
CONSOLIDATION_WINDOW = timedelta(hours=6)
_EVIDENCE_CAPS = {0: 0, 1: 50, 2: 80}


class Evidence(Protocol):
    @property
    def answered_at(self) -> datetime: ...

    @property
    def correct(self) -> bool: ...


def consolidated_times(answers: Sequence[Evidence]) -> list[datetime]:
    """Times of the answers that count as new long-term evidence, oldest first."""
    counted: list[datetime] = []
    for answer in sorted(answers, key=lambda item: item.answered_at):
        if not counted or answer.answered_at - counted[-1] >= CONSOLIDATION_WINDOW:
            counted.append(answer.answered_at)
    return counted


def compute_mastery(answers: Sequence[Evidence]) -> int:
    """Mastery percent (0-100) from the answers recorded for one knowledge point."""
    ordered = sorted(answers, key=lambda item: item.answered_at)
    if not ordered:
        return 0
    recent = ordered[-len(RECENCY_WEIGHTS) :]
    weights = RECENCY_WEIGHTS[-len(recent) :]
    accuracy = sum(weight for weight, answer in zip(weights, recent, strict=True) if answer.correct) / sum(weights)
    cap = _EVIDENCE_CAPS.get(len(consolidated_times(ordered)), 100)
    return min(int(accuracy * 100 + 0.5), cap)
