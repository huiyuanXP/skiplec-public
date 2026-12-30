"""The values one metered gateway call writes, shared by both persistence backends."""

from __future__ import annotations

from dataclasses import dataclass
from decimal import Decimal

# A reservation reclaimed before the real usage arrived; one later settlement may raise it.
STATUS_RECLAIMED = "reclaimed"


class LedgerAccountMissing(RuntimeError):
    """A charge has no account to debit."""


@dataclass(frozen=True)
class UsageRecord:
    call_id: str
    clerk_user_id: str
    purpose: str
    plugin: str
    provider: str  # agent harness
    endpoint: str  # model API connection the gateway routed to
    capability: str
    model: str
    task_id: str | None
    status: str
    unit: str = "tokens"
    quantity: Decimal = Decimal(0)
    input_tokens: int | None = None
    output_tokens: int | None = None
    cache_read_tokens: int | None = None
    cache_write_tokens: int | None = None
    amount: Decimal = Decimal(0)
    estimated: bool = False

    @property
    def prompt_tokens(self) -> int | None:
        known = [
            value
            for value in (self.input_tokens, self.cache_read_tokens, self.cache_write_tokens)
            if value is not None
        ]
        return sum(known) if known else None

    def supersedes(self, status: str, amount: Decimal) -> bool:
        """Whether this write replaces an already recorded call with `status` and `amount`."""
        return status == STATUS_RECLAIMED and self.status != STATUS_RECLAIMED and self.amount > amount


@dataclass(frozen=True)
class Reservation:
    """One unsettled balance hold, with what the reserving call stored about itself."""

    clerk_user_id: str
    ledger_key: str
    model: str
    metadata: dict
