"""Share token redaction in backend Sentry events and transactions."""

import json
import secrets
from pathlib import Path

from app.shared.sentry_filtering import sentry_before_send

TOKEN = "AbC" * 14 + "d"


def test_sentry_preserves_source_paths_and_route_templates():
    source_path = "/app/shared/very_long_module_name.py"
    event = {
        "type": "transaction",
        "transaction": "/api/html_notes/shared/{share_id}",
        "request": {"url": "https://example.org/api/html_notes/shared/{share_id}"},
        "exception": {"values": [{
            "stacktrace": {"frames": [{
                "abs_path": source_path,
                "filename": "app/shared/very_long_module_name.py",
                "module": "app.shared.very_long_module_name",
                "vars": {"token": TOKEN},
            }]},
        }]},
    }

    clean = sentry_before_send(event, {})
    frame = clean["exception"]["values"][0]["stacktrace"]["frames"][0]

    assert frame["abs_path"] == source_path
    assert frame["filename"] == "app/shared/very_long_module_name.py"
    assert frame["module"] == "app.shared.very_long_module_name"
    assert "vars" not in frame
    assert clean["transaction"] == "/api/html_notes/shared/{share_id}"
    assert clean["request"]["url"] == "https://example.org/api/html_notes/shared/{share_id}"


def test_sentry_redacts_python_repr_share_credentials():
    event = {
        "message": (
            f"NoteShare(token='{TOKEN}') "
            f"NoteShareRecord(token='{TOKEN}') "
            f"ShareUpsertRequest(share_id='{TOKEN}', duration_days=7) "
            f"SharedNoteResponse(share_id='{TOKEN}')"
        ),
        "exception": {"values": [{
            "value": f"NoteShare(token='{TOKEN}')",
        }]},
    }

    clean = sentry_before_send(event, {})
    rendered = str(clean)

    assert TOKEN not in rendered
    assert "NoteShare(token='[token]')" in rendered
    assert "NoteShareRecord(token='[token]')" in rendered
    assert "ShareUpsertRequest(share_id='[token]', duration_days=7)" in rendered
    assert "SharedNoteResponse(share_id='[token]')" in rendered


def test_sentry_strips_all_frame_locals_and_keeps_stack_context():
    event = {
        "exception": {"values": [{
            "stacktrace": {"frames": [{
                "abs_path": "/app/app/persistence/data_api.py",
                "filename": "app/persistence/data_api.py",
                "module": "app.persistence.data_api",
                "function": "_call",
                "lineno": 170,
                "vars": {
                    "arbitrary_name": TOKEN,
                    "kwargs": {"parameters": [{"name": "'token'", "value": {"stringValue": f"'{TOKEN}'"}}]},
                },
            }]},
        }]},
        "threads": {"values": [{
            "stacktrace": {"frames": [{"module": "app.notes.share_helpers", "vars": {"local_value": TOKEN}}]},
        }]},
    }

    clean = sentry_before_send(event, {})
    rendered = json.dumps(clean)

    assert TOKEN not in rendered
    exception_frame = clean["exception"]["values"][0]["stacktrace"]["frames"][0]
    assert "vars" not in exception_frame
    assert exception_frame["function"] == "_call"
    assert exception_frame["lineno"] == 170
    assert "vars" not in clean["threads"]["values"][0]["stacktrace"]["frames"][0]


def test_sentry_init_disables_frame_locals_and_real_sdk_memory_transport_omits_them(monkeypatch):
    import runpy

    import sentry_sdk

    from app.core.config import settings

    captured_options: list[dict[str, object]] = []
    real_init = sentry_sdk.init
    monkeypatch.setattr(settings, "SENTRY_DSN", "https://example.invalid/1")
    monkeypatch.setattr(sentry_sdk, "init", lambda **kwargs: captured_options.append(kwargs))

    main_path = Path(__file__).resolve().parents[2] / "app" / "main.py"
    runpy.run_path(str(main_path))

    assert captured_options
    options = captured_options[0]
    assert options["include_local_variables"] is False

    monkeypatch.setattr(sentry_sdk, "init", real_init)

    from botocore.exceptions import ClientError

    from app.persistence import note_shares
    from app.persistence.data_api import DataApiDatabase

    events: list[str] = []

    class MemoryTransport(sentry_sdk.transport.Transport):
        def capture_envelope(self, envelope):
            events.extend(item.payload.json for item in envelope.items if item.type == "event")

    class FakeRds:
        def begin_transaction(self, **kwargs):
            return {"transactionId": "test"}

        def rollback_transaction(self, **kwargs):
            return {}

        def execute_statement(self, **kwargs):
            raise ClientError(
                {"Error": {"Code": "StatementTimeout", "Message": "timeout"}},
                "ExecuteStatement",
            )

    database = DataApiDatabase(FakeRds(), resource_arn="test", secret_arn="test", database="test")
    monkeypatch.setattr(note_shares, "_database", lambda: database)
    token = secrets.token_urlsafe(32)
    try:
        real_init(
            **{
                **options,
                "dsn": "https://example@example.test/1",
                "integrations": [],
                "default_integrations": False,
                "auto_enabling_integrations": False,
                "traces_sample_rate": 0.0,
                "transport": MemoryTransport({}),
            }
        )
        try:
            note_shares.by_token(token)
        except note_shares.NoteShareError as error:
            sentry_sdk.capture_exception(error)
        sentry_sdk.flush(timeout=1)
    finally:
        real_init(
            dsn=None,
            integrations=[],
            default_integrations=False,
            auto_enabling_integrations=False,
        )

    assert events
    serialized = json.dumps(events)
    assert token not in serialized
    frames = [
        frame
        for error in events[0]["exception"]["values"]
        for frame in error.get("stacktrace", {}).get("frames", [])
    ]
    assert frames
    assert all("vars" not in frame for frame in frames)
    assert any(frame.get("function") == "_call" for frame in frames)
    assert any(frame.get("function") == "by_token" for frame in frames)


def test_sentry_redacts_encoded_share_links_and_share_id_queries():
    encoded_path = f"%2Fshared%2F{TOKEN}%3Fimport%3D1"
    double_encoded_path = f"%252Fshared%252F{TOKEN}"
    event = {
        "message": f"Redirect /login?redirect={encoded_path}",
        "request": {
            "url": f"https://example.org/login?redirect={encoded_path}",
            "headers": {"Referer": f"https://example.org/login?redirect={encoded_path}"},
            "query_string": f"share_id={TOKEN}",
        },
        "breadcrumbs": {
            "values": [
                {"data": {"to": f"https://example.org/login?redirect={encoded_path}"}},
                {"message": f"GET /api/html_notes/task/task-1/share?share_id={TOKEN}"},
                {"message": f"/login?redirect={double_encoded_path}"},
            ],
        },
    }

    clean = sentry_before_send(event, {})
    rendered = str(clean)

    assert TOKEN not in rendered
    assert clean["request"]["url"] == (
        "https://example.org/login?redirect=%2Fshared%2F[token]%3Fimport%3D1"
    )
    assert clean["request"]["headers"]["Referer"] == (
        "https://example.org/login?redirect=%2Fshared%2F[token]%3Fimport%3D1"
    )
    assert clean["request"]["query_string"] == "share_id=[token]"
    assert "%252Fshared%252F[token]" in rendered
    assert "?share_id=[token]" in rendered


def test_sentry_keeps_short_source_path_segments_under_shared():
    source_path = "/app/shared/very_long_module_name.py"
    clean = sentry_before_send(
        {"message": f"Import failed in {source_path}"},
        {},
    )

    assert clean["message"] == f"Import failed in {source_path}"


def test_sentry_redacts_legacy_hex_share_tokens():
    legacy_token = "a1b2c3d4" * 8
    clean = sentry_before_send(
        {"message": f"GET /shared/{legacy_token}"},
        {},
    )

    assert legacy_token not in str(clean)
    assert "/shared/[token]" in str(clean)


def test_main_wires_sentry_transaction_filter(monkeypatch):
    import runpy

    import sentry_sdk

    from app.core.config import settings

    calls: list[dict[str, object]] = []
    monkeypatch.setattr(settings, "SENTRY_DSN", "https://example.invalid/1")
    monkeypatch.setattr(sentry_sdk, "init", lambda **kwargs: calls.append(kwargs))

    main_path = Path(__file__).resolve().parents[2] / "app" / "main.py"
    runpy.run_path(str(main_path))

    assert calls
    assert calls[0]["before_send"] is sentry_before_send
    assert calls[0]["before_send_transaction"] is sentry_before_send
    assert calls[0]["include_local_variables"] is False


def test_celery_wires_sentry_local_variable_opt_out(monkeypatch):
    import sentry_sdk

    from app.core import celery_app

    calls: list[dict[str, object]] = []
    monkeypatch.setenv("SENTRY_DSN", "https://example.invalid/1")
    monkeypatch.setattr(sentry_sdk, "init", lambda **kwargs: calls.append(kwargs))

    celery_app.init_sentry()

    assert calls
    assert calls[0]["send_default_pii"] is False
    assert calls[0]["include_local_variables"] is False
    assert calls[0]["before_send"] is sentry_before_send
