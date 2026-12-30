from fastapi.testclient import TestClient
from sqlmodel import Session, select

from app.core.config import settings
from app.core.db import engine
from app.core.db_models import AuthUser
from app.main import app


def test_local_mode_auth_endpoints_without_token(monkeypatch):
    monkeypatch.setattr(settings, "APP_MODE", "local", raising=False)
    monkeypatch.setattr(settings, "LOCAL_USER_CLERK_ID", "local_user", raising=False)
    monkeypatch.setattr(settings, "LOCAL_USER_USERNAME", "local_user", raising=False)
    monkeypatch.setattr(settings, "LOCAL_USER_DISPLAY_NAME", "Local User", raising=False)
    monkeypatch.setattr(settings, "LOCAL_USER_ROLE", "admin", raising=False)

    client = TestClient(app)

    options_response = client.get("/api/auth/options")
    assert options_response.status_code == 200
    assert options_response.json()["auth_provider"] == "local"

    me_response = client.get("/api/auth/me")
    assert me_response.status_code == 200
    assert me_response.json() == {
        "username": "local_user",
        "role": "admin",
        "email": None,
        "display_name": "Local User",
        "deletion_purge_after": None,
    }

    with Session(engine) as session:
        user = session.exec(select(AuthUser).where(AuthUser.clerk_user_id == "local_user")).first()
        assert user is not None
        assert user.username == "local_user"


def test_local_mode_token_balance_without_token(monkeypatch):
    monkeypatch.setattr(settings, "APP_MODE", "local", raising=False)
    monkeypatch.setattr(settings, "LOCAL_USER_CLERK_ID", "local_user", raising=False)
    monkeypatch.setattr(settings, "LOCAL_USER_USERNAME", "local_user", raising=False)
    monkeypatch.setattr(settings, "LOCAL_USER_TOKEN_BALANCE", 1_000_000_000, raising=False)

    client = TestClient(app)

    response = client.get("/api/tokens/balance")

    assert response.status_code == 200
    assert response.json() == {"balance": 1_000_000_000.0}


def test_local_mode_keeps_a_display_name_the_user_saved(monkeypatch):
    monkeypatch.setattr(settings, "APP_MODE", "local", raising=False)
    monkeypatch.setattr(settings, "LOCAL_USER_CLERK_ID", "local_user", raising=False)
    monkeypatch.setattr(settings, "LOCAL_USER_USERNAME", "local_user", raising=False)
    monkeypatch.setattr(settings, "LOCAL_USER_DISPLAY_NAME", "Local User", raising=False)
    client = TestClient(app)

    saved = client.put("/api/auth/display-name", json={"display_name": "  Alex Lee  "})
    me = client.get("/api/auth/me")

    assert saved.status_code == 200
    assert me.json()["display_name"] == "Alex Lee"

    with Session(engine) as session:
        user = session.exec(select(AuthUser).where(AuthUser.clerk_user_id == "local_user")).one()
        user.display_name = None
        session.add(user)
        session.commit()
    assert client.get("/api/auth/me").json()["display_name"] == "Local User"


def test_local_mode_rejects_an_invalid_display_name(monkeypatch):
    monkeypatch.setattr(settings, "APP_MODE", "local", raising=False)
    monkeypatch.setattr(settings, "LOCAL_USER_CLERK_ID", "local_user", raising=False)
    monkeypatch.setattr(settings, "LOCAL_USER_USERNAME", "local_user", raising=False)
    client = TestClient(app)

    blank = client.put("/api/auth/display-name", json={"display_name": "   "})
    too_long = client.put("/api/auth/display-name", json={"display_name": "x" * 65})

    assert blank.status_code == 400
    assert blank.json() == {"detail": "Display name must be 1-64 characters"}
    assert too_long.status_code == 422
