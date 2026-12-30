"""Celery broker settings that decide whether a long task can be delivered twice."""

from app.core.celery_app import celery_app
from app.core.config import settings


def test_redis_visibility_timeout_outlasts_the_longest_task():
    options = celery_app.conf.broker_transport_options

    assert options["visibility_timeout"] == settings.CELERY_VISIBILITY_TIMEOUT_SECONDS
    # Late-acked tasks are redelivered after this window; recordings run for hours.
    assert options["visibility_timeout"] >= 6 * 3600


def test_expired_trash_is_purged_hourly_through_the_default_queue():
    entry = celery_app.conf.beat_schedule["purge-expired-trash"]

    assert entry["task"] == "purge_expired_trash"
    assert entry["schedule"] == 3600.0
    assert "app.notes.trash_tasks" in celery_app.conf.include
    assert celery_app.conf.task_routes["purge_expired_trash"] == {"queue": "default_queue"}


def test_late_ack_settings_stay_paired_with_the_visibility_timeout():
    assert celery_app.conf.task_acks_late is True
    assert celery_app.conf.task_reject_on_worker_lost is True


def test_account_export_and_purge_tasks_are_registered_on_the_default_queue():
    assert "app.auth.account_tasks" in celery_app.conf.include
    assert celery_app.conf.task_routes["export_account_data"] == {"queue": "default_queue"}
    assert celery_app.conf.task_routes["purge_expired_accounts"] == {"queue": "default_queue"}
    assert celery_app.conf.task_routes["purge_expired_account_exports"] == {"queue": "default_queue"}
    entry = celery_app.conf.beat_schedule["purge-expired-accounts"]
    assert entry["task"] == "purge_expired_accounts"
    assert entry["schedule"] == 3600.0
    export_entry = celery_app.conf.beat_schedule["purge-expired-account-exports"]
    assert export_entry["task"] == "purge_expired_account_exports"
    assert export_entry["schedule"] == 3600.0


def test_gateway_reservation_reclaim_runs_every_fifteen_minutes_on_the_default_queue():
    assert "app.gateway.tasks" in celery_app.conf.include
    assert celery_app.conf.task_routes["reclaim_gateway_reservations"] == {"queue": "default_queue"}
    entry = celery_app.conf.beat_schedule["reclaim-gateway-reservations"]
    assert entry["task"] == "reclaim_gateway_reservations"
    assert entry["schedule"] == 900.0
