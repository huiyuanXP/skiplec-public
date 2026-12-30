from app.core.config import Settings


def test_production_defaults_secure_cookie(monkeypatch):
    monkeypatch.setenv("ENV", "production")
    monkeypatch.setenv("SECRET_KEY", "test_secret_key_that_is_long_enough_for_production")
    monkeypatch.delenv("AUTH_COOKIE_SECURE", raising=False)
    monkeypatch.delenv("AUTH_COOKIE_SAMESITE", raising=False)

    settings = Settings()

    assert settings.AUTH_COOKIE_SECURE is True
    assert settings.AUTH_COOKIE_SAMESITE == "lax"


def test_production_respects_explicit_cookie_env(monkeypatch):
    monkeypatch.setenv("ENV", "production")
    monkeypatch.setenv("SECRET_KEY", "test_secret_key_that_is_long_enough_for_production")
    monkeypatch.setenv("AUTH_COOKIE_SECURE", "false")
    monkeypatch.setenv("AUTH_COOKIE_SAMESITE", "lax")

    settings = Settings()

    assert settings.AUTH_COOKIE_SECURE is False
    assert settings.AUTH_COOKIE_SAMESITE == "lax"


def test_non_production_keeps_default_cookie_settings(monkeypatch):
    monkeypatch.setenv("ENV", "development")
    monkeypatch.delenv("AUTH_COOKIE_SECURE", raising=False)
    monkeypatch.delenv("AUTH_COOKIE_SAMESITE", raising=False)

    settings = Settings()

    assert settings.AUTH_COOKIE_SECURE is False
    assert settings.AUTH_COOKIE_SAMESITE == "lax"
