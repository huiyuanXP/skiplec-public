# Billing

English · [简体中文](README.zh-CN.md)

[Gateway](../gateway/README.md) records usage for local calls with a cost of 0. This module writes `usage_events` and summarizes call counts and tokens per current account. The payment and ledger code serves the shared service interface.

## Files

| File | Responsibility |
| --- | --- |
| `token_routes.py` | `/api/tokens` routes; reads your own transactions and usage summary |
| `token_service.py` | `TokenService`: facade for recording, reserving, releasing, crediting, balances, transactions and usage grouping; the Data API runtime uses `app.persistence.token_ledger` |
| `usage_record.py` | `UsageRecord`, `Reservation` and `LedgerAccountMissing`, shared by both persistence backends |

## Integration

Routes:

- `/api/tokens`: `GET /balance`, `GET /transactions`, `GET /usage-summary` (depend on `get_current_user_id`).
- `GET /usage-summary?days=30` (1–365): reads `usage_events` and returns `total_cost` (credits), `total_tokens`, `total_count` and six groups of `{key, cost, tokens, count}`. `by_day` zero-fills UTC dates up to `days` days in ascending order. `by_model`, `by_purpose`, `by_plugin`, `by_provider` and `by_capability` sort by cost and tokens descending. Core features use the plugin key `""`; external clients and backfilled records use the provider key `""`. The token columns of `usage_events` are nullable: a group sums reported values as long as one record reported tokens, and when no record did, the group's `tokens` and the total are `null`, shown as `—` on the page. Calls with 0 tokens and 0 cost are still counted. External agent calls set `provider` to the agent id and `endpoint` to `agent:<provider_id>`.

Calling conventions:

- `TokenService.record_usage(record, ledger_key, action_type)` writes `usage_events` idempotently by `call_id`. Local credits are 0, so it only writes usage events. Tokens an external agent does not report are stored as NULL.
- `token_ledger.record_usage`, `reserve_usage`, `release_reservation`, `credit_tokens`, `list_transactions`, `list_expired_reservations` and `aggregate_usage` are the Data API implementations of the same semantics. Credits and gateway calls stay idempotent through a unique ledger key. The `token_transactions` metadata is synchronized across the SQLAlchemy model, Alembic `e0a1b2c3d4e5` and Data API `0040_gateway_billing_caps.sql`, and `gateway_compat_reserve` rows have a partial index on `created_at`.
- Reading your own transactions goes through `TokenService.list_transactions` (pagination plus filters, returning `LedgerPage`) and `TokenService.get_usage_summary` (returning `UsageSummary`). Both map SQLAlchemy rows and `TokenTransactionRecord` to the same set of `LedgerEntry` / `UsageBucket`, and a data-plane read failure raises `TokenHistoryError`, which the route turns into 503. Tenant scope comes only from the identity passed by the route (`get_current_user_id`): SQLAlchemy queries filter by `clerk_user_id`, and Data API queries join on `users.clerk_issuer` + `clerk_subject`.
- The Data API statistics SQL explicitly uses `AT TIME ZONE 'UTC'`, so the session time zone does not affect date buckets or the window start. Filter parameters use `CAST(:name AS text)`, so values shaped like UUIDs are not encoded as the UUID type. `tests/persistence/test_token_ledger_postgres.py` runs these SQL statements for real against temporary tables with the same structure as the Data API in the test Postgres (the temporary tables hold two accounts at once to verify tenant filtering), and compares the results item by item with the SQLAlchemy path of `TokenService`.
- Each model call of a personalized cheat sheet is recorded through the gateway with purpose `cheatsheet_generation`, plugin `cheatsheet`, and the task id (see [cheatsheet](../cheatsheet/README.md)).
- Generation and regeneration of detailed knowledge point explanations are recorded through the gateway as `knowledge_explanation`, carrying the note's task id when a note is specified. Expanding a saved explanation, switching back to a previous version, and resending to hit an existing result reuse the stored content (see [learning](../learning/README.md#integration)).
- Each model call for knowledge point relation extraction is recorded through the gateway with purpose `relation_extraction` and the task id (see [knowledge_map](../knowledge_map/README.md)).
- Extracting knowledge-point suggestions from a note and checking entries are recorded through the gateway with purpose `knowledge_suggestion` and the task id (see [learning](../learning/README.md#knowledge-suggestions)).
- New model or compute calls are recorded as soon as they are connected through the gateway; balance responses are filtered by the current user's identity.

## Verification

Run inside the `backend-test` container; the command prefix is in the [test map](../../../docs/testing.md):

```bash
pytest tests/billing tests/gateway/test_metering.py tests/persistence/test_token_ledger.py tests/persistence/test_token_ledger_postgres.py tests/persistence/test_usage_events_migration.py
```

`tests/billing/test_token_history_api.py` covers your own transactions being visible and other users' not, pagination boundaries, filters (including an empty model), an empty ledger, 422 parameters, descriptions returned only on top-up rows, six usage groupings, unknown tokens summarized as NULL with the `—` page semantics, reads through the same route in the Data API runtime, and 503 when the ledger is unavailable. `tests/billing/test_token_service.py` covers crediting, balances, 0 credits writing only events, and a missing account; `tests/gateway/test_metering.py` and `test_gateway_billing.py` cover idempotency, failed billing, reservation settlement and reclaiming; `tests/gateway/test_agent_usage.py` covers unknown tokens, 0 amounts and no ledger for external agents, and `tests/persistence/test_unknown_usage_tokens_migration.py` and `test_agent_sources_migration.py` cover new migrations; `tests/persistence/test_token_ledger_postgres.py` and `test_usage_events_migration.py` need Postgres, run the Data API SQL and backfill for real, and skip automatically under SQLite.
