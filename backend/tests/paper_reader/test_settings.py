import json
import shutil
import uuid
from pathlib import Path

import pytest
from sqlmodel import Session, select

from app.auth.local_mode import ensure_local_user

pytestmark = pytest.mark.usefixtures("self_hosted_edition")


@pytest.fixture
def settings_dir(test_data_dir, monkeypatch):
    directory = test_data_dir / "settings"
    monkeypatch.setattr("app.shared.path_helper.use_object_storage", lambda: False)
    monkeypatch.setattr("app.paper_reader.settings_service.get_user_app_dir", lambda *args: str(directory))
    return directory


@pytest.fixture
def object_storage_settings_dir(monkeypatch):
    from app.core.config import settings as app_settings
    from app.shared.path_helper import get_app_dir

    suffix = f"settings-{uuid.uuid4().hex[:8]}"
    directory = Path(get_app_dir("")) / "users" / app_settings.LOCAL_USER_USERNAME / suffix
    monkeypatch.setattr("app.shared.path_helper.use_object_storage", lambda: True)
    monkeypatch.setattr("app.paper_reader.settings_service.get_user_app_dir", lambda *args: str(directory))
    yield directory
    try:
        from app.shared.s3_service import S3Service

        service = S3Service()
        prefix = f"users/{app_settings.LOCAL_USER_USERNAME}/{suffix}/"
        for item in service.list_files(prefix=prefix):
            service.delete_file(item["name"])
    except Exception:
        pass
    shutil.rmtree(directory, ignore_errors=True)


def _write_legacy_settings(settings_dir, *, provider, model, **options):
    settings_dir.mkdir(parents=True, exist_ok=True)
    payload = {
        "provider": provider,
        "model": model,
        "translate_tables": options.get("translate_tables", True),
        "translate_mineru_non_translatable_text": options.get("translate_mineru_non_translatable_text", True),
        "table_skip_word_threshold": options.get("table_skip_word_threshold", 3),
        "force_translate_table_header_edges": options.get("force_translate_table_header_edges", True),
    }
    (settings_dir / "paper_reader_translation_settings.json").write_text(
        json.dumps(payload), encoding="utf-8"
    )


def test_get_paper_reader_translation_options_returns_defaults(authenticated_client, settings_dir):
    response = authenticated_client.get("/api/paper_reader/settings/translation-options")

    assert response.status_code == 200
    assert response.json() == {
        "translate_tables": True,
        "translate_mineru_non_translatable_text": False,
        "table_skip_word_threshold": 3,
        "force_translate_table_header_edges": True,
    }


def test_save_paper_reader_translation_options_persists_for_user(authenticated_client, settings_dir):
    response = authenticated_client.put(
        "/api/paper_reader/settings/translation-options",
        json={
            "translate_tables": False,
            "translate_mineru_non_translatable_text": False,
            "table_skip_word_threshold": 5,
            "force_translate_table_header_edges": False,
        },
    )
    read_back = authenticated_client.get("/api/paper_reader/settings/translation-options")

    assert response.status_code == 200
    assert response.json() == {
        "translate_tables": False,
        "translate_mineru_non_translatable_text": False,
        "table_skip_word_threshold": 5,
        "force_translate_table_header_edges": False,
    }
    assert read_back.json() == response.json()
    stored = json.loads((settings_dir / "paper_reader_translation_settings.json").read_text(encoding="utf-8"))
    assert stored == {
        "translate_tables": False,
        "translate_mineru_non_translatable_text": False,
        "table_skip_word_threshold": 5,
        "force_translate_table_header_edges": False,
        "mineru_non_translatable_default_reset": True,
    }


def test_legacy_enabled_default_resets_once_and_user_can_reenable(authenticated_client, settings_dir):
    settings_dir.mkdir(parents=True, exist_ok=True)
    settings_file = settings_dir / "paper_reader_translation_settings.json"
    settings_file.write_text(
        json.dumps(
            {
                "translate_tables": False,
                "translate_mineru_non_translatable_text": True,
                "table_skip_word_threshold": 4,
                "force_translate_table_header_edges": False,
            }
        ),
        encoding="utf-8",
    )

    first = authenticated_client.get("/api/paper_reader/settings/translation-options")
    stored = json.loads(settings_file.read_text(encoding="utf-8"))

    assert first.status_code == 200
    assert first.json() == {
        "translate_tables": False,
        "translate_mineru_non_translatable_text": False,
        "table_skip_word_threshold": 4,
        "force_translate_table_header_edges": False,
    }
    assert stored == {
        "translate_tables": False,
        "translate_mineru_non_translatable_text": False,
        "table_skip_word_threshold": 4,
        "force_translate_table_header_edges": False,
        "mineru_non_translatable_default_reset": True,
    }

    updated = authenticated_client.put(
        "/api/paper_reader/settings/translation-options",
        json={
            "translate_tables": False,
            "translate_mineru_non_translatable_text": True,
            "table_skip_word_threshold": 4,
            "force_translate_table_header_edges": False,
        },
    )
    assert updated.status_code == 200
    assert authenticated_client.get("/api/paper_reader/settings/translation-options").json()[
        "translate_mineru_non_translatable_text"
    ] is True


def test_put_updates_only_submitted_fields_and_returns_complete_options(authenticated_client, settings_dir):
    full = {
        "translate_tables": True,
        "translate_mineru_non_translatable_text": True,
        "table_skip_word_threshold": 7,
        "force_translate_table_header_edges": False,
    }
    assert authenticated_client.put(
        "/api/paper_reader/settings/translation-options", json=full
    ).status_code == 200

    response = authenticated_client.put(
        "/api/paper_reader/settings/translation-options",
        json={"translate_tables": False},
    )
    read_back = authenticated_client.get("/api/paper_reader/settings/translation-options")

    expected = {**full, "translate_tables": False}
    assert response.status_code == 200
    assert response.json() == expected
    assert read_back.json() == expected


def test_two_puts_changing_different_fields_both_persist(authenticated_client, settings_dir):
    first = authenticated_client.put(
        "/api/paper_reader/settings/translation-options",
        json={"translate_tables": False},
    )
    second = authenticated_client.put(
        "/api/paper_reader/settings/translation-options",
        json={"table_skip_word_threshold": 9},
    )
    read_back = authenticated_client.get("/api/paper_reader/settings/translation-options")

    assert first.status_code == 200
    assert second.status_code == 200
    expected = {
        "translate_tables": False,
        "translate_mineru_non_translatable_text": False,
        "table_skip_word_threshold": 9,
        "force_translate_table_header_edges": True,
    }
    assert second.json() == expected
    assert read_back.json() == expected


def _translation_option_defaults() -> dict:
    return {
        "translate_tables": True,
        "translate_mineru_non_translatable_text": False,
        "table_skip_word_threshold": 3,
        "force_translate_table_header_edges": True,
    }


def test_first_translation_options_save_requires_object_storage_confirmation(
    authenticated_client, object_storage_settings_dir, failing_storage
):
    defaults = _translation_option_defaults()
    submitted = {"translate_tables": False, "table_skip_word_threshold": 6}
    expected = {**defaults, **submitted}

    with failing_storage("PutObject", "paper_reader_translation_settings.json"):
        failed = authenticated_client.put("/api/paper_reader/settings/translation-options", json=submitted)

    assert failed.status_code == 503
    assert failed.json()["detail"] == "Could not save paper translation settings; try again later"
    after_failure = authenticated_client.get("/api/paper_reader/settings/translation-options")
    assert after_failure.status_code == 200
    assert after_failure.json() == defaults

    retried = authenticated_client.put("/api/paper_reader/settings/translation-options", json=submitted)
    assert retried.status_code == 200
    assert retried.json() == expected
    assert authenticated_client.get("/api/paper_reader/settings/translation-options").json() == expected


def test_translation_options_update_failure_keeps_previous_stored_value(
    authenticated_client, object_storage_settings_dir, failing_storage
):
    stored = {"translate_tables": False, "table_skip_word_threshold": 5}
    initial = authenticated_client.put("/api/paper_reader/settings/translation-options", json=stored)
    assert initial.status_code == 200
    old = initial.json()

    update = {"translate_tables": True, "table_skip_word_threshold": 9}
    with failing_storage("PutObject", "paper_reader_translation_settings.json"):
        failed = authenticated_client.put("/api/paper_reader/settings/translation-options", json=update)

    assert failed.status_code == 503
    assert failed.json()["detail"] == "Could not save paper translation settings; try again later"
    assert authenticated_client.get("/api/paper_reader/settings/translation-options").json() == old

    retried = authenticated_client.put("/api/paper_reader/settings/translation-options", json=update)
    assert retried.status_code == 200
    assert retried.json() == {**old, **update}
    assert authenticated_client.get("/api/paper_reader/settings/translation-options").json() == retried.json()


def test_translation_options_migration_write_failure_still_returns_read_settings(
    authenticated_client, object_storage_settings_dir, failing_storage
):
    from app.core.config import settings as app_settings
    from app.paper_reader import settings_service
    from app.shared.path_helper import UniversalFileHandler

    path = settings_service.get_translation_settings_path(app_settings.LOCAL_USER_USERNAME)
    legacy = {
        "translate_tables": False,
        "translate_mineru_non_translatable_text": True,
        "table_skip_word_threshold": 4,
        "force_translate_table_header_edges": False,
    }
    assert UniversalFileHandler.write_file(path, json.dumps(legacy), require_s3_sync=True, sync_search_index=False)

    with failing_storage("PutObject", "paper_reader_translation_settings.json"):
        response = authenticated_client.get("/api/paper_reader/settings/translation-options")

    assert response.status_code == 200
    assert response.json() == {**legacy, "translate_mineru_non_translatable_text": False}


def test_unreadable_settings_fail_get_and_put_without_writing(authenticated_client, settings_dir, monkeypatch):
    from app.paper_reader import settings_service

    assert authenticated_client.get("/api/paper_reader/settings/translation-options").status_code == 200
    settings_dir.mkdir(parents=True, exist_ok=True)
    settings_file = settings_dir / "paper_reader_translation_settings.json"
    stored = {
        "translate_tables": False,
        "translate_mineru_non_translatable_text": False,
        "table_skip_word_threshold": 8,
        "force_translate_table_header_edges": False,
        "mineru_non_translatable_default_reset": True,
    }
    original = json.dumps(stored)
    settings_file.write_text(original, encoding="utf-8")

    def unavailable(path, encoding="utf-8", *, strict=False):
        raise OSError("storage unavailable")

    monkeypatch.setattr(settings_service.UniversalFileHandler, "read_file", unavailable)

    get_response = authenticated_client.get("/api/paper_reader/settings/translation-options")
    put_response = authenticated_client.put(
        "/api/paper_reader/settings/translation-options",
        json={"table_skip_word_threshold": 12},
    )

    assert get_response.status_code == 503
    assert put_response.status_code == 503
    assert settings_file.read_text(encoding="utf-8") == original


def test_partial_put_resets_legacy_enabled_default_and_records_marker(authenticated_client, settings_dir):
    settings_dir.mkdir(parents=True, exist_ok=True)
    settings_file = settings_dir / "paper_reader_translation_settings.json"
    settings_file.write_text(
        json.dumps(
            {
                "translate_tables": False,
                "translate_mineru_non_translatable_text": True,
                "table_skip_word_threshold": 4,
                "force_translate_table_header_edges": False,
            }
        ),
        encoding="utf-8",
    )

    response = authenticated_client.put(
        "/api/paper_reader/settings/translation-options",
        json={"table_skip_word_threshold": 9},
    )

    expected = {
        "translate_tables": False,
        "translate_mineru_non_translatable_text": False,
        "table_skip_word_threshold": 9,
        "force_translate_table_header_edges": False,
    }
    assert response.status_code == 200
    assert response.json() == expected
    assert json.loads(settings_file.read_text(encoding="utf-8")) == {
        **expected,
        "mineru_non_translatable_default_reset": True,
    }


def test_legacy_translation_model_migrates_once_and_survives_option_saves(authenticated_client, settings_dir, store_endpoint):
    from app.core.config import settings as app_settings
    from app.core.db import engine as db_engine
    from app.core.db_models import AgentProfileRow, PurposeDefaultRow

    # Earlier tests in the session may already have recorded the local account's
    # one-time legacy lookup; start this migration scenario from a clean slate.
    with Session(db_engine) as session:
        for row in session.exec(
            select(PurposeDefaultRow).where(PurposeDefaultRow.clerk_user_id == app_settings.LOCAL_USER_CLERK_ID)
        ):
            session.delete(row)
        for row in session.exec(
            select(AgentProfileRow).where(AgentProfileRow.clerk_user_id == app_settings.LOCAL_USER_CLERK_ID)
        ):
            session.delete(row)
        session.commit()

    legacy_model = "stored-model"
    store_endpoint(ensure_local_user().clerk_user_id, "translator", model_ids=[legacy_model])
    _write_legacy_settings(settings_dir, provider="translator", model=legacy_model, table_skip_word_threshold=7)

    options = authenticated_client.get("/api/paper_reader/settings/translation-options")
    first = authenticated_client.get("/api/settings/model-defaults")
    # A different legacy pair appearing later must not overwrite the saved default.
    _write_legacy_settings(settings_dir, provider="other", model="different", table_skip_word_threshold=7)
    second = authenticated_client.get("/api/settings/model-defaults")
    saved_options = authenticated_client.put(
        "/api/paper_reader/settings/translation-options",
        json={
            "translate_tables": False,
            "translate_mineru_non_translatable_text": True,
            "table_skip_word_threshold": 7,
            "force_translate_table_header_edges": True,
        },
    )
    after_save = authenticated_client.get("/api/settings/model-defaults")

    assert options.status_code == 200
    assert options.json()["table_skip_word_threshold"] == 7
    assert first.status_code == 200
    translation = first.json()["defaults"]["translation"]
    assert translation["profile_id"]
    assert (translation["endpoint_id"], translation["model"], translation["source"]) == (
        "translator",
        legacy_model,
        "saved",
    )
    assert second.json()["defaults"]["translation"]["endpoint_id"] == "translator"
    assert saved_options.status_code == 200
    assert after_save.json()["defaults"]["translation"]["model"] == legacy_model
    assert "provider" not in json.loads(
        (settings_dir / "paper_reader_translation_settings.json").read_text(encoding="utf-8")
    )


def test_legacy_lookup_retries_storage_failure(monkeypatch):
    from app.llm import model_defaults_service as service
    from app.llm import profile_store
    from app.llm.profile_store import Profile
    from app.paper_reader import settings_service as options
    from app.shared.path_helper import StorageReadError

    saved = {}
    ensured = []
    monkeypatch.setattr(profile_store, "list_purpose_defaults", lambda uid: dict(saved))
    monkeypatch.setattr(
        profile_store,
        "seed_purpose_default",
        lambda uid, purpose, profile_id: saved.setdefault(purpose, profile_id),
    )

    def ensure(clerk_user_id, endpoint_id, model):
        ensured.append((clerk_user_id, endpoint_id, model))
        return Profile(profile_id="p1", name=model, provider_id="pi", endpoint_id=endpoint_id, model=model)

    monkeypatch.setattr(service, "ensure_pi_profile", ensure)
    monkeypatch.setattr(options, "get_translation_settings_path", lambda name: "legacy.json")

    def unavailable(path, *, strict=False):
        if strict:
            raise OSError("storage unavailable")
        return None

    monkeypatch.setattr(options.UniversalFileHandler, "read_file", unavailable)
    with pytest.raises(StorageReadError, match="Could not read legacy.json; try again later"):
        service.migrate_legacy_translation_default("u", "name")
    assert not saved and not ensured
    monkeypatch.setattr(options.UniversalFileHandler, "read_file", lambda *a, **kw: '{"provider":"mine","model":"m"}')
    service.migrate_legacy_translation_default("u", "name")
    assert ensured == [("u", "mine", "m")]
    assert saved["translation"] == "p1"


def test_mineru_settings_store_local_token_without_returning_it(authenticated_client, settings_dir, monkeypatch):
    from app.core.config import settings as app_settings

    monkeypatch.setattr(app_settings, "MINERU_API_TOKEN", "")
    monkeypatch.setattr("app.paper_reader.mineru_settings.get_user_app_dir", lambda *args: str(settings_dir))
    token = "local-mineru-token-test"

    initial = authenticated_client.get("/api/paper_reader/settings/mineru")
    assert initial.status_code == 200
    assert initial.json() == {"api_token_configured": False, "editable": True}

    saved = authenticated_client.put("/api/paper_reader/settings/mineru", json={"api_token": f"  {token}  "})
    assert saved.status_code == 200
    assert saved.json() == {"api_token_configured": True, "editable": True}
    assert token not in saved.text
    stored = json.loads((settings_dir / "paper_reader_mineru_settings.json").read_text(encoding="utf-8"))
    assert stored == {"api_token": token}

    read_back = authenticated_client.get("/api/paper_reader/settings/mineru")
    assert read_back.json() == {"api_token_configured": True, "editable": True}
    assert token not in read_back.text

    cleared = authenticated_client.put("/api/paper_reader/settings/mineru", json={"api_token": "   "})
    assert cleared.status_code == 200
    assert cleared.json() == {"api_token_configured": False, "editable": True}
    assert json.loads((settings_dir / "paper_reader_mineru_settings.json").read_text(encoding="utf-8")) == {}


def test_mineru_settings_require_storage_sync_before_reporting_saved(
    authenticated_client, settings_dir, monkeypatch
):
    from app.core.config import settings as app_settings
    from app.shared.path_helper import UniversalFileHandler

    monkeypatch.setattr(app_settings, "MINERU_API_TOKEN", "")
    monkeypatch.setattr("app.paper_reader.mineru_settings.get_user_app_dir", lambda *args: str(settings_dir))
    calls = {}

    def fail_write(path, content, **kwargs):
        calls.update(kwargs)
        return False

    monkeypatch.setattr(UniversalFileHandler, "write_file", fail_write)

    saved = authenticated_client.put("/api/paper_reader/settings/mineru", json={"api_token": "token-1"})

    assert saved.status_code == 500
    assert calls["require_s3_sync"] is True
    assert not (settings_dir / "paper_reader_mineru_settings.json").exists()
    status_response = authenticated_client.get("/api/paper_reader/settings/mineru")
    assert status_response.json()["api_token_configured"] is False


def test_mineru_token_read_propagates_storage_failure(monkeypatch):
    from app.core.config import settings as app_settings
    from app.paper_reader import mineru_settings
    from app.paper_reader.mineru_client import resolve_mineru_token

    monkeypatch.setattr(app_settings, "MINERU_API_TOKEN", "env-token")
    monkeypatch.setattr(
        mineru_settings.UniversalFileHandler,
        "read_file",
        lambda *args, **kwargs: (_ for _ in ()).throw(OSError("storage unavailable")),
    )

    with pytest.raises(OSError, match="storage unavailable"):
        resolve_mineru_token("some-user")


def test_mineru_settings_are_read_only_in_hosted_edition(authenticated_client, monkeypatch):
    from app.core.config import settings as app_settings

    monkeypatch.setattr(app_settings, "APP_MODE", "clerk")
    monkeypatch.setattr(app_settings, "MINERU_API_TOKEN", "hosted-placeholder")

    status_response = authenticated_client.get("/api/paper_reader/settings/mineru")
    save_response = authenticated_client.put("/api/paper_reader/settings/mineru", json={"api_token": "new-token"})

    assert status_response.status_code == 200
    assert status_response.json() == {"api_token_configured": True, "editable": False}
    assert "hosted-placeholder" not in status_response.text
    assert save_response.status_code == 403
