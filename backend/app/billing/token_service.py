"""
Token service for managing user token balances, usage events and transactions.

Provides:
- One idempotent write of a metered call: usage event, ledger row and balance
- Balance holds for gateway compatibility calls
- Token addition for subscription payments
- Balance queries, transaction history and grouped usage

Prices live in the gateway; this module records the amounts it is given.
"""

from dataclasses import asdict, dataclass
from datetime import datetime, timedelta, timezone
from decimal import Decimal
from typing import Any, Literal

from sqlalchemy import case, or_
from sqlalchemy.exc import IntegrityError
from sqlmodel import Session, col, func, select

from app.billing.usage_record import LedgerAccountMissing, Reservation, UsageRecord
from app.core.config import settings
from app.core.db import engine
from app.core.db_models import AuthUser, TokenTransaction, UsageEvent
from app.shared.logger import get_logger

logger = get_logger(__name__)


class TokenHistoryError(RuntimeError):
    """A user's ledger could not be read."""


@dataclass(frozen=True)
class LedgerEntry:
    """One ledger row, as both persistence backends expose it to the API."""

    id: str
    created_at: datetime
    amount: float
    transaction_type: str
    model: str | None
    total_tokens: int | None
    description: str | None

    @property
    def kind(self) -> Literal["charge", "credit"]:
        return "credit" if self.amount > 0 else "charge"


@dataclass(frozen=True)
class TransactionFilter:
    """Narrowing applied to a user's ledger before pagination."""

    kind: Literal["all", "charge", "credit"] = "all"
    transaction_type: str | None = None
    model: str | None = None


@dataclass(frozen=True)
class LedgerPage:
    """One page of a user's ledger plus the total matching row count."""

    entries: list[LedgerEntry]
    total: int
    page: int
    limit: int

    @property
    def has_more(self) -> bool:
        return self.page * self.limit < self.total


UsageDimension = Literal["day", "model", "purpose", "plugin", "provider", "capability"]
USAGE_DIMENSIONS: tuple[UsageDimension, ...] = ("day", "model", "purpose", "plugin", "provider", "capability")


@dataclass(frozen=True)
class UsageBucket:
    """Usage totals for one value of a grouping dimension."""

    key: str
    cost: float
    tokens: int | None
    count: int


@dataclass(frozen=True)
class UsageSummary:
    """A user's metered calls grouped by each usage dimension."""

    days: int
    total_cost: float
    total_tokens: int | None
    total_count: int
    by_day: list[UsageBucket]
    by_model: list[UsageBucket]
    by_purpose: list[UsageBucket]
    by_plugin: list[UsageBucket]
    by_provider: list[UsageBucket]
    by_capability: list[UsageBucket]


def _format_utc(value: datetime) -> datetime:
    """Return a naive-UTC timestamp so API responses carry an explicit offset."""
    if value.tzinfo is None:
        return value.replace(tzinfo=timezone.utc)
    return value.astimezone(timezone.utc)


def _total_tokens(prompt: int | None, completion: int | None) -> int | None:
    if prompt is None and completion is None:
        return None
    return int(prompt or 0) + int(completion or 0)


def _public_description(transaction_type: str, description: str | None) -> str | None:
    """Only top-up rows show their description to the user.

    Admin adjustments carry the operator's name and reason, and charges carry
    pricing details, so both stay server-side.
    """
    return description if transaction_type == "stripe_payment" else None


class TokenService:
    """Balances, usage events and transaction history on either persistence backend."""

    def _local_balance(self) -> float:
        return float(settings.LOCAL_USER_TOKEN_BALANCE)

    @staticmethod
    def _is_data_api_runtime() -> bool:
        return settings.PERSISTENCE_BACKEND.strip().lower() == "data_api"

    def _data_api_account(self, clerk_user_id: str):
        from app.auth import runtime as auth_runtime

        return auth_runtime.get_account_store().get(settings.CLERK_ISSUER, clerk_user_id)

    def _data_api_balance(self, clerk_user_id: str) -> float | None:
        account = self._data_api_account(clerk_user_id)
        return None if account is None else float(account.token_balance)

    def record_usage(
        self,
        record: UsageRecord,
        *,
        ledger_key: str,
        action_type: str,
        ledger_metadata: dict[str, Any] | None = None,
    ) -> Decimal:
        """Write one metered call atomically and once per `call_id`.

        The usage event, the ledger row under `ledger_key` and the balance change
        commit together. A zero amount writes the event only and releases any hold
        under `ledger_key`. Repeating a call returns the recorded amount; a call
        reclaimed earlier is raised once when the real amount is higher.

        Returns the amount the call is charged.

        Raises:
            LedgerAccountMissing: there is a charge and no account to debit.
        """
        metadata = {"call_id": record.call_id, **(ledger_metadata or {})}
        if record.model:
            metadata["model"] = record.model
        metadata["prompt_tokens"] = record.prompt_tokens
        metadata["completion_tokens"] = record.output_tokens

        if self._is_data_api_runtime():
            from app.persistence.token_ledger import record_usage as record_ledger_usage

            return record_ledger_usage(
                issuer=settings.CLERK_ISSUER,
                record=record,
                ledger_key=ledger_key,
                transaction_type=action_type,
                metadata=metadata,
            )

        with Session(engine) as session:
            # The account row lock serializes concurrent writes of one user's calls.
            user = session.exec(
                select(AuthUser).where(AuthUser.clerk_user_id == record.clerk_user_id).with_for_update()
            ).first()
            event = session.get(UsageEvent, record.call_id)
            if event is not None:
                recorded = Decimal(str(event.amount))
                if not record.supersedes(event.status, recorded):
                    return recorded
            row = session.exec(select(TokenTransaction).where(TokenTransaction.idempotency_key == ledger_key)).first()
            delta = record.amount - (-Decimal(str(row.amount)) if row is not None else Decimal(0))
            if delta:
                if user is None:
                    raise LedgerAccountMissing(f"No account to debit for call {record.call_id}")
                user.token_balance = float(Decimal(str(user.token_balance)) - delta)
                session.add(user)
            if not record.amount:
                if row is not None:
                    session.delete(row)
            else:
                if row is None:
                    row = TokenTransaction(
                        clerk_user_id=record.clerk_user_id,
                        amount=0,
                        transaction_type=action_type,
                        idempotency_key=ledger_key,
                    )
                row.amount = float(-record.amount)
                row.transaction_type = action_type
                row.model = record.model or None
                row.prompt_tokens = record.prompt_tokens
                row.completion_tokens = record.output_tokens
                row.extra_metadata = metadata
                session.add(row)
            values = asdict(record)
            values["quantity"] = float(record.quantity)
            values["amount"] = float(record.amount)
            if event is None:
                session.add(UsageEvent(**values))
            else:
                for name, value in values.items():
                    setattr(event, name, value)
                session.add(event)
            try:
                session.commit()
            except IntegrityError:
                # A concurrent writer of the same call id committed first.
                session.rollback()
                event = session.get(UsageEvent, record.call_id)
                if event is None:
                    raise
                return Decimal(str(event.amount))
        return record.amount

    def reserve(
        self,
        clerk_user_id: str,
        amount: Decimal,
        *,
        ledger_key: str,
        action_type: str,
        metadata: dict[str, Any],
    ) -> bool:
        """Hold `amount` from the balance before an upstream call.

        False when the account is missing or cannot cover it. A repeated key
        holds once.
        """
        if self._is_data_api_runtime():
            from app.persistence.token_ledger import reserve_usage

            return reserve_usage(
                issuer=settings.CLERK_ISSUER,
                subject=clerk_user_id,
                amount=amount,
                transaction_type=action_type,
                metadata=metadata,
                idempotency_key=ledger_key,
            )

        with Session(engine) as session:
            user = session.exec(
                select(AuthUser).where(AuthUser.clerk_user_id == clerk_user_id).with_for_update()
            ).first()
            if not user:
                return False
            if session.exec(
                select(TokenTransaction).where(TokenTransaction.idempotency_key == ledger_key)
            ).first():
                return True
            if Decimal(str(user.token_balance)) < amount:
                return False
            if not amount:
                return True
            user.token_balance = float(Decimal(str(user.token_balance)) - amount)
            session.add(user)
            session.add(
                TokenTransaction(
                    clerk_user_id=clerk_user_id,
                    amount=float(-amount),
                    transaction_type=action_type,
                    model=metadata.get("model"),
                    idempotency_key=ledger_key,
                    extra_metadata=metadata,
                )
            )
            session.commit()
        return True

    def release(self, ledger_key: str) -> None:
        """Return a hold whose upstream request was never sent."""
        if self._is_data_api_runtime():
            from app.persistence.token_ledger import release_reservation

            release_reservation(issuer=settings.CLERK_ISSUER, idempotency_key=ledger_key)
            return
        with Session(engine) as session:
            row = session.exec(
                select(TokenTransaction).where(TokenTransaction.idempotency_key == ledger_key)
            ).first()
            if row is None:
                return
            user = session.exec(
                select(AuthUser).where(AuthUser.clerk_user_id == row.clerk_user_id).with_for_update()
            ).first()
            # Read again under the account lock: a release or a reclaim may have closed the hold.
            row = session.exec(
                select(TokenTransaction)
                .where(TokenTransaction.idempotency_key == ledger_key)
                .execution_options(populate_existing=True)
            ).first()
            if row is None or not row.transaction_type.endswith("_reserve"):
                return
            if user is not None:
                user.token_balance = float(Decimal(str(user.token_balance)) - Decimal(str(row.amount)))
                session.add(user)
            session.delete(row)
            session.commit()

    def list_expired_reservations(
        self,
        cutoff: datetime,
        *,
        reserve_action: str,
        limit: int = 500,
    ) -> list[Reservation]:
        """Unsettled holds older than `cutoff`, oldest first."""
        if self._is_data_api_runtime():
            from app.persistence.token_ledger import list_expired_reservations

            return list_expired_reservations(
                issuer=settings.CLERK_ISSUER,
                cutoff=cutoff,
                reserve_transaction_type=reserve_action,
                limit=limit,
            )

        with Session(engine) as session:
            rows = session.exec(
                select(TokenTransaction)
                .where(
                    TokenTransaction.transaction_type == reserve_action,
                    TokenTransaction.created_at < cutoff,
                )
                .order_by(col(TokenTransaction.created_at).asc())
                .limit(limit)
            ).all()
            return [
                Reservation(
                    clerk_user_id=row.clerk_user_id,
                    ledger_key=row.idempotency_key,
                    model=row.model or "",
                    metadata=row.extra_metadata if isinstance(row.extra_metadata, dict) else {},
                )
                for row in rows
                if row.idempotency_key
            ]

    def add_tokens(
        self,
        clerk_user_id: str,
        amount: int,
        stripe_payment_id: str | None = None,
        action_type: str = "stripe_payment",
        description: str | None = None,
    ) -> bool:
        """
        Add tokens to user's balance (e.g., from subscription payment).

        Args:
            clerk_user_id: The user's ID
            amount: Number of tokens to add (must be positive)
            stripe_payment_id: Optional Stripe payment ID for tracking

        Returns:
            True if addition successful, False if user not found
        """
        if amount <= 0:
            return False

        if self._is_data_api_runtime():

            from app.persistence.token_ledger import TokenLedgerError, credit_tokens

            try:
                balance = credit_tokens(
                    issuer=settings.CLERK_ISSUER,
                    subject=clerk_user_id,
                    amount=Decimal(str(amount)),
                    transaction_type=action_type,
                    provider_reference=stripe_payment_id,
                    metadata={"description": description or ""},
                )
            except TokenLedgerError:
                logger.error(
                    "Data API add tokens failed",
                    exc_info=True,
                    extra={
                        "event_domain": "billing",
                        "event_action": "tokens_add",
                        "event_outcome": "failure",
                        "fields": {"clerk_user_id": clerk_user_id, "amount": amount},
                    },
                )
                return False
            if balance is None:
                return False
            logger.info(
                "Tokens added",
                extra={
                    "event_domain": "billing",
                    "event_action": "tokens_add",
                    "event_outcome": "success",
                    "fields": {
                        "clerk_user_id": clerk_user_id,
                        "amount": amount,
                        "balance": float(balance),
                        "stripe_payment_id": stripe_payment_id,
                    },
                },
            )
            return True

        with Session(engine) as session:
            # Idempotency check: prevent duplicate token additions from webhook retries.
            # The DB unique constraint on stripe_payment_id is the ultimate guard,
            # but this SELECT avoids the overhead of a failed INSERT in the common case.
            if stripe_payment_id:
                existing = session.exec(
                    select(TokenTransaction).where(TokenTransaction.stripe_payment_id == stripe_payment_id)
                ).first()
                if existing:
                    if existing.amount > 0:
                        return True  # Already processed, idempotent success
                    # Zombie guard row left by old code (amount=0, no tokens were ever
                    # credited). Delete it so the credit can proceed normally.
                    logger.warning(
                        "Removing stale payment idempotency guard",
                        extra={
                            "event_domain": "billing",
                            "event_action": "payment_guard_remove",
                            "event_outcome": "success",
                            "fields": {"stripe_payment_id": stripe_payment_id},
                        },
                    )
                    session.delete(existing)
                    session.flush()

            user = session.exec(select(AuthUser).where(AuthUser.clerk_user_id == clerk_user_id)).first()

            if not user:
                return False

            # Add tokens
            user.token_balance = float(user.token_balance) + amount
            session.add(user)

            transaction = TokenTransaction(
                clerk_user_id=clerk_user_id,
                amount=amount,  # Positive for addition
                transaction_type=action_type,
                description=description,
                stripe_payment_id=stripe_payment_id,
            )
            session.add(transaction)

            try:
                session.commit()
            except IntegrityError as e:
                session.rollback()
                # Only treat uniqueness violations on stripe_payment_id as
                # idempotent duplicates. Let other integrity errors propagate.
                if "uq_token_transactions_stripe_payment_id" in str(e.orig):
                    logger.info(
                        "Duplicate payment ignored",
                        extra={
                            "event_domain": "billing",
                            "event_action": "payment_duplicate",
                            "event_outcome": "success",
                            "fields": {"stripe_payment_id": stripe_payment_id},
                        },
                    )
                    return True  # Idempotent success
                logger.error(
                    "Token credit integrity check failed",
                    exc_info=True,
                    extra={
                        "event_domain": "billing",
                        "event_action": "tokens_add",
                        "event_outcome": "failure",
                        "fields": {
                            "clerk_user_id": clerk_user_id,
                            "stripe_payment_id": stripe_payment_id,
                        },
                    },
                )
                raise
            except Exception:
                session.rollback()
                logger.error(
                    "Token credit database operation failed",
                    exc_info=True,
                    extra={
                        "event_domain": "billing",
                        "event_action": "tokens_add",
                        "event_outcome": "failure",
                        "fields": {
                            "clerk_user_id": clerk_user_id,
                            "stripe_payment_id": stripe_payment_id,
                        },
                    },
                )
                raise

            logger.info(
                "Tokens credited",
                extra={
                    "event_domain": "billing",
                    "event_action": "tokens_add",
                    "event_outcome": "success",
                    "fields": {
                        "clerk_user_id": clerk_user_id,
                        "amount": amount,
                        "balance": user.token_balance,
                    },
                },
            )

        return True

    def get_account_balance(self, clerk_user_id: str) -> float | None:
        """The stored balance, or None when the account does not exist."""
        if self._is_data_api_runtime():
            return self._data_api_balance(clerk_user_id)
        with Session(engine) as session:
            user = session.exec(select(AuthUser).where(AuthUser.clerk_user_id == clerk_user_id)).first()
            return None if user is None else float(user.token_balance)

    def get_balance(self, clerk_user_id: str) -> float:
        """
        Get user's current token balance.

        Args:
            clerk_user_id: The user's Clerk ID

        Returns:
            Current token balance (float), or 0.0 if user not found
        """
        if settings.is_local_mode:
            return self._local_balance()

        if self._is_data_api_runtime():
            balance = self._data_api_balance(clerk_user_id)
            return 0.0 if balance is None else balance

        with Session(engine) as session:
            user = session.exec(select(AuthUser).where(AuthUser.clerk_user_id == clerk_user_id)).first()

            if not user:
                return 0.0

            return float(user.token_balance)

    @staticmethod
    def _filtered_history(query: Any, filters: TransactionFilter) -> Any:
        """Apply the history filters to a SQLAlchemy select over one user's rows."""
        if filters.kind == "charge":
            query = query.where(TokenTransaction.amount < 0)
        elif filters.kind == "credit":
            query = query.where(TokenTransaction.amount > 0)
        if filters.transaction_type is not None:
            query = query.where(TokenTransaction.transaction_type == filters.transaction_type)
        if filters.model is not None:
            query = query.where(func.coalesce(TokenTransaction.model, "") == filters.model)
        return query

    @staticmethod
    def _entry_from_row(row: TokenTransaction) -> LedgerEntry:
        return LedgerEntry(
            id=str(row.id),
            created_at=_format_utc(row.created_at),
            amount=float(row.amount),
            transaction_type=row.transaction_type,
            model=row.model,
            total_tokens=_total_tokens(row.prompt_tokens, row.completion_tokens),
            description=_public_description(row.transaction_type, row.description),
        )

    def list_transactions(
        self,
        clerk_user_id: str,
        *,
        page: int = 1,
        limit: int = 20,
        filters: TransactionFilter | None = None,
    ) -> LedgerPage:
        """List one page of the caller's ledger, newest first.

        The subject comes from the authenticated request, so every row this
        method returns belongs to that user.

        Raises:
            TokenHistoryError: The ledger store could not be read.
        """
        filters = filters or TransactionFilter()
        offset = (page - 1) * limit

        if self._is_data_api_runtime():
            from app.persistence.token_ledger import TokenLedgerError
            from app.persistence.token_ledger import list_transactions as list_ledger_transactions

            try:
                records, total = list_ledger_transactions(
                    issuer=settings.CLERK_ISSUER,
                    subject=clerk_user_id,
                    limit=limit,
                    offset=offset,
                    kind=filters.kind,
                    transaction_type=filters.transaction_type,
                    model=filters.model,
                )
            except TokenLedgerError as exc:
                logger.error("Data API ledger listing failed", exc_info=True)
                raise TokenHistoryError("Listing token transactions failed") from exc
            entries = [
                LedgerEntry(
                    id=record.id,
                    created_at=_format_utc(record.created_at),
                    amount=record.amount,
                    transaction_type=record.transaction_type,
                    model=record.model,
                    total_tokens=_total_tokens(record.prompt_tokens, record.completion_tokens),
                    description=_public_description(record.transaction_type, record.description),
                )
                for record in records
            ]
            return LedgerPage(entries=entries, total=total, page=page, limit=limit)

        with Session(engine) as session:
            query = self._filtered_history(
                select(TokenTransaction).where(TokenTransaction.clerk_user_id == clerk_user_id),
                filters,
            )
            total = session.exec(select(func.count()).select_from(query.subquery())).one()
            rows = session.exec(
                query.order_by(col(TokenTransaction.created_at).desc(), col(TokenTransaction.id).desc())
                .offset(offset)
                .limit(limit)
            ).all()
            entries = [self._entry_from_row(row) for row in rows]

        return LedgerPage(entries=entries, total=int(total), page=page, limit=limit)

    @staticmethod
    def _grouped_usage(
        session: Session,
        clerk_user_id: str,
        since: datetime,
        dimension: UsageDimension,
    ) -> list[UsageBucket]:
        """Sum metered calls since ``since`` along one dimension.

        A group whose calls all report no token counts keeps tokens None; a
        reported zero stays zero.
        """
        bucket: Any = func.date(UsageEvent.created_at) if dimension == "day" else getattr(UsageEvent, dimension)
        known = or_(
            col(UsageEvent.input_tokens).is_not(None),
            col(UsageEvent.output_tokens).is_not(None),
            col(UsageEvent.cache_read_tokens).is_not(None),
            col(UsageEvent.cache_write_tokens).is_not(None),
        )
        row_tokens = (
            func.coalesce(UsageEvent.input_tokens, 0)
            + func.coalesce(UsageEvent.output_tokens, 0)
            + func.coalesce(UsageEvent.cache_read_tokens, 0)
            + func.coalesce(UsageEvent.cache_write_tokens, 0)
        )
        statement = (
            select(bucket, func.sum(UsageEvent.amount), func.sum(case((known, row_tokens))), func.count())
            .where(UsageEvent.clerk_user_id == clerk_user_id, UsageEvent.created_at >= since)
            .group_by(bucket)
        )
        rows = session.exec(statement).all()
        return [
            UsageBucket(
                key=str(key),
                cost=float(cost or 0),
                tokens=None if total is None else int(total),
                count=int(count),
            )
            for key, cost, total, count in rows
        ]

    def get_usage_summary(self, clerk_user_id: str, *, days: int = 30) -> UsageSummary:
        """Summarize the caller's metered calls over the last ``days`` UTC days.

        Raises:
            TokenHistoryError: The usage store could not be read.
        """
        today = datetime.now(timezone.utc).replace(hour=0, minute=0, second=0, microsecond=0)
        since = (today - timedelta(days=days - 1)).replace(tzinfo=None)

        if self._is_data_api_runtime():
            grouped = self._data_api_usage(clerk_user_id, since)
        else:
            with Session(engine) as session:
                grouped = {
                    dimension: self._grouped_usage(session, clerk_user_id, since, dimension)
                    for dimension in USAGE_DIMENSIONS
                }

        days_seen = {bucket.key: bucket for bucket in grouped["day"]}
        filled_days: list[UsageBucket] = []
        for index in range(days):
            key = (today - timedelta(days=days - 1 - index)).date().isoformat()
            filled_days.append(days_seen.get(key) or UsageBucket(key=key, cost=0.0, tokens=0, count=0))

        def ranked(dimension: UsageDimension) -> list[UsageBucket]:
            return sorted(grouped[dimension], key=lambda bucket: (-bucket.cost, -(bucket.tokens or 0), bucket.key))

        day_buckets = grouped["day"]
        known_day_tokens = [bucket.tokens for bucket in day_buckets if bucket.tokens is not None]
        total_tokens = sum(known_day_tokens) if known_day_tokens else (None if day_buckets else 0)

        return UsageSummary(
            days=days,
            total_cost=round(sum(bucket.cost for bucket in day_buckets), 6),
            total_tokens=total_tokens,
            total_count=sum(bucket.count for bucket in day_buckets),
            by_day=filled_days,
            by_model=ranked("model"),
            by_purpose=ranked("purpose"),
            by_plugin=ranked("plugin"),
            by_provider=ranked("provider"),
            by_capability=ranked("capability"),
        )

    def _data_api_usage(self, clerk_user_id: str, since: datetime) -> dict[str, list[UsageBucket]]:
        """Read every usage grouping from the Data API usage table."""
        from app.persistence.token_ledger import TokenLedgerError, aggregate_usage

        try:
            return {
                dimension: [
                    UsageBucket(key=record.key, cost=record.cost, tokens=record.tokens, count=record.count)
                    for record in aggregate_usage(subject=clerk_user_id, since=since, dimension=dimension)
                ]
                for dimension in USAGE_DIMENSIONS
            }
        except TokenLedgerError as exc:
            logger.error("Data API usage aggregation failed", exc_info=True)
            raise TokenHistoryError("Aggregating token usage failed") from exc
