"""Shared value semantics for note and cross-entity search filters.

The browser sends the local day boundaries it computed as ISO 8601; one parse keeps
every search route reading the same interval: `after` inclusive, `before` exclusive.
"""

from dataclasses import dataclass
from datetime import UTC, datetime


@dataclass(frozen=True)
class DateRange:
    """A half-open modification-time interval, in epoch seconds (fractional) and in UTC datetimes."""

    after: float | None = None
    before: float | None = None

    @property
    def active(self) -> bool:
        return self.after is not None or self.before is not None

    def lower_utc(self) -> datetime | None:
        return None if self.after is None else datetime.fromtimestamp(self.after, tz=UTC)

    def upper_utc(self) -> datetime | None:
        return None if self.before is None else datetime.fromtimestamp(self.before, tz=UTC)

    def lower_naive(self) -> datetime | None:
        """The lower bound without an offset, for the tables that store naive UTC timestamps."""
        lower = self.lower_utc()
        return None if lower is None else lower.replace(tzinfo=None)

    def upper_naive(self) -> datetime | None:
        upper = self.upper_utc()
        return None if upper is None else upper.replace(tzinfo=None)

    def contains_naive(self, value: datetime | None) -> bool:
        """Whether a naive UTC timestamp falls inside the interval; an empty timestamp is no hit."""
        if not self.active:
            return True
        if value is None:
            return False
        lower, upper = self.lower_naive(), self.upper_naive()
        return (lower is None or value >= lower) and (upper is None or value < upper)


EMPTY = DateRange()


def as_naive_utc(value: str | None) -> datetime | None:
    """Read a timestamp a route serialized as ISO 8601 into naive UTC, for in-memory filtering."""
    if not value:
        return None
    try:
        parsed = datetime.fromisoformat(value)
    except ValueError:
        return None
    return parsed.astimezone(UTC).replace(tzinfo=None) if parsed.tzinfo else parsed


def parse_bound(value: str | None, *, name: str) -> float | None:
    """Read one ISO 8601 bound as epoch seconds, keeping sub-second precision so an
    inclusive lower bound and an exclusive upper bound never round across their edge.
    A bare date is that day's 00:00 UTC."""
    if value is None or not value.strip():
        return None
    text = value.strip()
    if len(text) == 10:
        text += "T00:00:00+00:00"
    elif text.endswith("Z"):
        text = text[:-1] + "+00:00"
    try:
        parsed = datetime.fromisoformat(text)
    except ValueError:
        raise ValueError(f"{name} must be an ISO 8601 date or datetime") from None
    if parsed.tzinfo is None:
        parsed = parsed.replace(tzinfo=UTC)
    return parsed.timestamp()


def parse_date_range(after: str | None, before: str | None) -> DateRange:
    """Parse both bounds; a range whose lower bound is not below its upper bound is rejected."""
    lower = parse_bound(after, name="modified_after")
    upper = parse_bound(before, name="modified_before")
    if lower is not None and upper is not None and lower >= upper:
        raise ValueError("modified_after must be earlier than modified_before")
    return DateRange(after=lower, before=upper)
