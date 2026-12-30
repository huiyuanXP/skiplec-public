"""Pure review-statistics summary: a year of daily activity, current and longest streaks."""

from __future__ import annotations

from collections.abc import Mapping
from dataclasses import dataclass
from datetime import date, timedelta

STATS_WINDOW_DAYS = 365


@dataclass(frozen=True)
class ReviewDay:
    day: date
    count: int


@dataclass(frozen=True)
class ReviewSummary:
    today: date
    days: tuple[ReviewDay, ...]
    current_streak: int
    longest_streak: int
    total_reviews: int


def summarize_reviews(counts: Mapping[date, int], today: date) -> ReviewSummary:
    """Build the 365-day heatmap ending on `today` and the streaks inside that window.

    The current streak ends on `today` when it has reviews, otherwise on yesterday, so a
    day that has not finished yet does not break the streak.
    """
    start = today - timedelta(days=STATS_WINDOW_DAYS - 1)
    days = [
        ReviewDay(start + timedelta(days=offset), counts.get(start + timedelta(days=offset), 0))
        for offset in range(STATS_WINDOW_DAYS)
    ]

    longest = 0
    running = 0
    for day in days:
        if day.count > 0:
            running += 1
            longest = max(longest, running)
        else:
            running = 0

    cursor = today if counts.get(today, 0) > 0 else today - timedelta(days=1)
    current = 0
    while cursor >= start and counts.get(cursor, 0) > 0:
        current += 1
        cursor -= timedelta(days=1)

    return ReviewSummary(
        today=today,
        days=tuple(days),
        current_streak=current,
        longest_streak=longest,
        total_reviews=sum(day.count for day in days),
    )
