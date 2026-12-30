"""Celery scheduling entry point for expired gateway reservation reclaim."""
import pytest


def test_celery_task_calls_the_reclaimer(monkeypatch):
    from app.gateway import tasks

    monkeypatch.setattr(tasks, "reclaim_expired_compat_reservations", lambda: 3)

    assert tasks.reclaim_gateway_reservations_task() == 3


def test_reclaim_errors_propagate_from_the_task(monkeypatch):
    from app.gateway import tasks

    def failing_reclaim() -> int:
        raise RuntimeError("ledger unavailable")

    monkeypatch.setattr(tasks, "reclaim_expired_compat_reservations", failing_reclaim)

    with pytest.raises(RuntimeError, match="ledger unavailable"):
        tasks.reclaim_gateway_reservations_task()
