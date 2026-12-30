"""
Shared test fixtures and configuration for pytest.

IMPORTANT: All tests should use the unified test credentials from test_credentials.py
This ensures consistent test user management across unit tests, integration tests, and e2e tests.

Docker Testing (Recommended):
    scripts/backend-test.sh -v tests/

Unified Test User:
    Username: testuser
    Password: TestPassword123!
    Cookie: swllm_access_token

See tests/test_credentials.py for all credential constants and helper functions.
"""

import copy
import json
import os
import shutil
import sys
import tempfile
import uuid
from contextlib import contextmanager
from datetime import datetime
from pathlib import Path
from unittest.mock import MagicMock, NonCallableMock, patch
from urllib.parse import urlparse

import poml
import pytest
from fastapi.testclient import TestClient

from tests.worker_isolation import isolate_data_dir, isolate_worker

# Set test environment before importing app modules
os.environ["ENV"] = "test"
os.environ["SECRET_KEY"] = os.environ.get("SECRET_KEY", "test-secret-key-for-testing")
os.environ["CLERK_ISSUER"] = os.environ.get("CLERK_ISSUER", "https://clerk.test")
# Disable Sentry in test runs — prevents test errors from polluting the dashboard
os.environ["SENTRY_DSN"] = ""
# Refuse obvious non-test databases to protect local dev/prod data from teardown cleanup.
database_url = os.environ.get("DATABASE_URL")
if not database_url:
    os.environ["DATABASE_URL"] = "sqlite:///./test.db"
else:
    normalized_database_url = database_url.lower()
    if not normalized_database_url.startswith("sqlite"):
        parsed_database_url = urlparse(database_url)
        database_name = parsed_database_url.path.rsplit("/", 1)[-1].lower()
        hostname = (parsed_database_url.hostname or "").lower()
        is_test_database = database_name.startswith("test") or database_name.endswith("test") or "_test" in database_name
        if hostname != "db-test" and not is_test_database:
            raise RuntimeError(
                "Refusing to run backend tests against a non-test DATABASE_URL. "
                "Use the Docker `backend-test` service or point DATABASE_URL at a dedicated test database."
            )

# Prefer a test-only bucket if object storage is enabled.
s3_bucket_name = os.environ.get("S3_BUCKET_NAME")
if not s3_bucket_name or "test" not in s3_bucket_name.lower():
    os.environ["S3_BUCKET_NAME"] = os.environ.get("S3_TEST_BUCKET_NAME", "my-app-storage-test")
# After the guards above: with `pytest -n`, each worker moves to its own copy of these services.
isolate_worker()
os.environ["ALLOW_USER_REGISTRATION"] = "true"
os.environ["ALLOW_GUEST_LOGIN"] = "true"

from sqlmodel import Session, SQLModel, select

from app.auth.service import create_access_token
from app.core.config import settings
from app.core.db import engine, init_db
from app.core.db_models import AuthUser
from app.main import app

isolate_data_dir()

# =============================================================================
# Unified Test Credentials (import from test_credentials.py)
# =============================================================================
# These are duplicated here for backward compatibility with existing tests
# New tests should import directly from test_credentials.py
UNIFIED_TEST_USER = "testuser"
UNIFIED_TEST_USER_CLERK_ID = "clerk_testuser"
UNIFIED_TEST_PASSWORD = "TestPassword123!"

def user_exists(username: str) -> bool:
    with Session(engine) as session:
        return session.exec(select(AuthUser).where(AuthUser.username == username)).first() is not None

def create_user(username: str, password: str = "") -> str:
    clerk_id = f"clerk_{username}"
    with Session(engine) as session:
        if not session.exec(select(AuthUser).where(AuthUser.username == username)).first():
            new_user = AuthUser(clerk_user_id=clerk_id, username=username, role="user", token_balance=1000.0)
            session.add(new_user)
            session.commit()
    return clerk_id

def delete_user(username: str):
    with Session(engine) as session:
        user = session.exec(select(AuthUser).where(AuthUser.username == username)).first()
        if user:
            session.delete(user)
            session.commit()


def store_endpoint(clerk_user_id: str, endpoint_id: str, **fields):
    """Write one endpoint row directly for tests that need a pre-existing configuration."""
    from app.core.db_models import LLMProviderConfig

    values = {
        "display_name": endpoint_id,
        "driver": "openai_chat",
        "base_url": "https://api.example.com/v1",
        "models_url": "",
        "api_key": "test-endpoint-key",
        "default_model": "",
        "model_ids": [],
        "is_active": False,
        "enabled": True,
    }
    values.update(fields)
    with Session(engine) as session:
        row = LLMProviderConfig(clerk_user_id=clerk_user_id, provider_id=endpoint_id, **values)
        session.add(row)
        session.commit()
        session.refresh(row)
        return row


@pytest.fixture(name="store_endpoint")
def store_endpoint_fixture():
    return store_endpoint


_render_poml = poml.poml
_rendered_poml: dict[str, object] = {}


def _cached_poml(markup, context=None, stylesheet=None, **options):
    key = json.dumps([str(markup), context, stylesheet, options], sort_keys=True, default=str)
    if key not in _rendered_poml:
        _rendered_poml[key] = _render_poml(markup, context, stylesheet, **options)
    return copy.deepcopy(_rendered_poml[key])


@pytest.fixture(scope="session", autouse=True)
def cached_poml():
    """Each POML render starts a Node process (about 0.3 s), so equal inputs render once per test process."""
    with pytest.MonkeyPatch.context() as patcher:
        patcher.setattr(poml, "poml", _cached_poml)
        yield


@pytest.fixture(scope="session", autouse=True)
def setup_test_environment():
    """Set up test environment before any tests run."""
    # Create test data directory
    test_data_dir = os.path.join(tempfile.gettempdir(), "skiplec-test-data")
    os.makedirs(test_data_dir, exist_ok=True)

    # Initialize database tables
    init_db()

    yield

    # Cleanup after all tests
    if os.path.exists(test_data_dir):
        shutil.rmtree(test_data_dir, ignore_errors=True)

    # Drop all tables after tests
    SQLModel.metadata.drop_all(engine)


@pytest.fixture(scope="module", autouse=True)
def empty_test_state(setup_test_environment):
    """Every test file starts with an empty database holding only the unified test user.

    Files run in any order and on any `pytest -n` worker, so none may see another's rows.
    """
    with Session(engine) as session:
        for table in reversed(SQLModel.metadata.sorted_tables):
            session.execute(table.delete())
        session.commit()
    create_user(UNIFIED_TEST_USER, UNIFIED_TEST_PASSWORD)

    # The local edition serves every request as the fixed local account, so its
    # object-storage namespace must start empty or tests hit stale task files.
    try:
        from app.shared.s3_service import S3Service

        for obj in S3Service().list_files(prefix=f"users/{settings.LOCAL_USER_USERNAME}/"):
            S3Service().delete_file(obj["name"])
    except Exception:
        pass


def _test_doubles_in_app() -> set[str]:
    """Name every attribute of an `app` module or of `settings` that a test replaced."""
    owners = [(name, module) for name, module in sys.modules.items() if name.split(".")[0] == "app" and module]
    return {
        f"{owner}.{attribute}"
        for owner, holder in [*owners, ("settings", settings)]
        for attribute, value in list(vars(holder).items())
        if isinstance(value, NonCallableMock) or str(getattr(value, "__module__", "")).startswith("tests.")
    }


@pytest.fixture(scope="module", autouse=True)
def app_left_unpatched():
    """A test file that leaves a mock behind breaks whichever file its worker runs next; fail it here instead."""
    before = _test_doubles_in_app()
    yield
    assert sorted(_test_doubles_in_app() - before) == []


class _FakeClerkIdentityDeleter:
    def __init__(self) -> None:
        self.deleted: list[str] = []
        self.failure: Exception | None = None

    def delete_user(self, subject: str) -> None:
        if self.failure is not None:
            raise self.failure
        self.deleted.append(subject)


class _FakeClerkIdentityDeleterFactory:
    def __init__(self, deleter: _FakeClerkIdentityDeleter) -> None:
        self._deleter = deleter

    def __call__(self) -> _FakeClerkIdentityDeleter:
        return self._deleter

    def cache_clear(self) -> None:
        return None


@pytest.fixture(autouse=True)
def fake_clerk_identity_deleter():
    """Tests never call the real Clerk Backend API; auth tests inspect this recorder.

    The fixture patches with its own MonkeyPatch context so it does not lengthen the
    lifetime of the shared ``monkeypatch`` fixture used by test modules' own fixtures.
    """
    from app.auth import runtime as auth_runtime

    deleter = _FakeClerkIdentityDeleter()
    with pytest.MonkeyPatch.context() as patch:
        patch.setattr(
            auth_runtime,
            "get_clerk_identity_deleter",
            _FakeClerkIdentityDeleterFactory(deleter),
        )
        yield deleter


@pytest.fixture(autouse=True)
def reset_document_ownership_cache():
    """Each test starts and ends with an empty remote paper-id cache."""
    from app.shared.document_ownership import clear_paper_document_ids_cache

    clear_paper_document_ids_cache()
    yield
    clear_paper_document_ids_cache()


@pytest.fixture
def self_hosted_edition(monkeypatch):
    """Run a test against the self-hosted edition: users bring their own providers,
    environment credentials serve the platform endpoints, and calls stay free.
    Tests describing product behavior under the self-hosted runtime opt in per module."""
    monkeypatch.setattr(settings, "APP_MODE", "local")


@pytest.fixture
def configured_platform_provider(monkeypatch):
    """Opt-in hosted-edition fixture: an administrator has completed built-in provider
    setup with test credentials. The default test state stays the real unconfigured
    hosted edition; tests needing configured provider calls request this fixture."""
    from app.core.db_models import PlatformProviderConfig

    model_ids = ["gpt-4o-mini", "claude-opus-5-5", "gpt-6-luna"]
    base_url = "https://platform.example/v1"
    api_key = "hosted-test-key"
    with Session(engine) as session:
        row = session.get(PlatformProviderConfig, 1)
        if row is None:
            row = PlatformProviderConfig(id=1)
            session.add(row)
        row.driver = "openai_chat"
        row.base_url = base_url
        row.models_url = ""
        row.api_key = api_key
        row.default_model = ""
        row.model_ids = model_ids
        row.updated_at = datetime.utcnow()
        session.commit()
    yield {"base_url": base_url, "api_key": api_key, "model_ids": model_ids}
    with Session(engine) as session:
        row = session.get(PlatformProviderConfig, 1)
        if row is not None:
            session.delete(row)
            session.commit()


@pytest.fixture
def client():
    """
    Fixture that provides a FastAPI TestClient for making requests to the app.
    """
    return TestClient(app)


@pytest.fixture
def test_user_credentials():
    """
    Fixture that provides test user credentials.
    """
    return {"username": f"testuser_{uuid.uuid4().hex[:12]}", "password": "testpassword123"}


@pytest.fixture
def test_guest_credentials():
    """
    Fixture that provides test guest user credentials.
    """
    return {"username": f"guest_test_{int(datetime.now().timestamp())}"}


@pytest.fixture
def created_test_user(test_user_credentials):
    """
    Fixture that creates a test user and cleans up after the test.
    Returns the username.
    """
    username = test_user_credentials["username"]
    password = test_user_credentials["password"]

    try:
        create_user(username, password)
    except ValueError:
        # User might already exist
        pass

    yield username

    # Cleanup
    try:
        delete_user(username)
    except Exception:
        pass


@pytest.fixture
def mock_user_token(created_test_user):
    """
    Fixture that provides a real JWT token for the test user.
    """
    return create_access_token(clerk_user_id=f"clerk_{created_test_user}", username=created_test_user)


@pytest.fixture
def authenticated_client(client, mock_user_token):
    """
    Fixture that provides a TestClient with authentication cookie set.
    """
    client.cookies.set(settings.AUTH_COOKIE_NAME, mock_user_token)
    return client


@pytest.fixture
def authenticated_client_with_user(client, created_test_user):
    """
    Fixture that provides a TestClient with a real authenticated user.
    Returns tuple of (client, username).
    """
    token = create_access_token(clerk_user_id=f"clerk_{created_test_user}", username=created_test_user)
    client.cookies.set(settings.AUTH_COOKIE_NAME, token)
    return client, created_test_user


# =============================================================================
# Unified Test User Fixtures (for Docker testing)
# =============================================================================


@pytest.fixture
def unified_test_user():
    """
    Fixture that provides the unified test user credentials.
    This user is created once at session start and persists across tests.

    Usage:
        def test_something(unified_test_user):
            username, password = unified_test_user
            # Use credentials...
    """
    return (UNIFIED_TEST_USER, UNIFIED_TEST_PASSWORD)


@pytest.fixture
def unified_authenticated_client(client):
    """
    Fixture that provides a TestClient authenticated as the unified test user.
    This is the RECOMMENDED fixture for Docker testing.

    Usage:
        def test_api_endpoint(unified_authenticated_client):
            response = unified_authenticated_client.get("/api/some-endpoint")
            assert response.status_code == 200
    """
    token = create_access_token(clerk_user_id=UNIFIED_TEST_USER_CLERK_ID, username=UNIFIED_TEST_USER)
    client.cookies.set(settings.AUTH_COOKIE_NAME, token)
    return client


@pytest.fixture(scope="function")
def test_data_dir(tmp_path):
    """
    Fixture that provides a temporary directory for test data.
    """
    return tmp_path


@pytest.fixture
def mock_openai_client():
    """
    Fixture that provides a mock OpenAI client.
    """
    mock_client = MagicMock()
    mock_client.chat.completions.create.return_value = MagicMock(
        choices=[MagicMock(message=MagicMock(content="Test response"))]
    )
    mock_client.models.list.return_value = MagicMock(
        data=[
            MagicMock(id="gpt-4"),
            MagicMock(id="gpt-3.5-turbo"),
        ]
    )
    return mock_client


@pytest.fixture
def unreadable_object():
    """Fail object-storage reads of the given data files with a 503 while the context is open."""

    @contextmanager
    def fail(*paths, when=lambda: True):
        from botocore.client import BaseClient
        from botocore.exceptions import ClientError

        from app.shared.path_helper import UniversalFileHandler

        keys = {UniversalFileHandler._get_s3_key_from_path(str(path)) for path in paths}
        assert None not in keys
        original = BaseClient._make_api_call

        def call(client, operation, params):
            if operation in ("GetObject", "HeadObject") and params.get("Key") in keys and when():
                error = {"Error": {"Code": "SlowDown"}, "ResponseMetadata": {"HTTPStatusCode": 503}}
                raise ClientError(error, operation)
            return original(client, operation, params)

        with patch.object(BaseClient, "_make_api_call", call):
            yield

    return fail


@pytest.fixture
def data_tmp_path():
    """A unique directory under the app data root, so its files map to object-storage keys."""
    from app.shared.user_paths import get_user_app_dir

    root = Path(get_user_app_dir(f"tmp-{uuid.uuid4().hex[:12]}", "tasks"))
    yield root
    shutil.rmtree(root.parent, ignore_errors=True)


@pytest.fixture
def failing_storage():
    """Answer 503 to one object-storage operation on keys ending in `suffix`, after `skip` good calls."""

    @contextmanager
    def fail(operation, suffix, *, skip=0):
        from botocore.client import BaseClient
        from botocore.exceptions import ClientError

        original = BaseClient._make_api_call
        matched = []

        def call(client, name, params):
            target = params.get("Prefix") or params.get("Key") or ""
            if name == operation and target.endswith(suffix):
                matched.append(target)
                if len(matched) > skip:
                    error = {"Error": {"Code": "SlowDown"}, "ResponseMetadata": {"HTTPStatusCode": 503}}
                    raise ClientError(error, name)
            return original(client, name, params)

        with patch.object(BaseClient, "_make_api_call", call):
            yield
        assert len(matched) > skip, f"no {operation} on *{suffix} reached the injected failure"

    return fail


@pytest.fixture
def mock_s3_client():
    """
    Fixture that provides a mock S3 client.
    """
    mock_client = MagicMock()
    mock_client.list_objects_v2.return_value = {
        "Contents": [
            {"Key": "test/file1.txt", "Size": 100, "LastModified": datetime.now()},
            {"Key": "test/file2.txt", "Size": 200, "LastModified": datetime.now()},
        ]
    }
    mock_client.upload_file.return_value = None
    mock_client.download_file.return_value = None
    mock_client.delete_object.return_value = None
    return mock_client


@pytest.fixture
def sample_pdf_file(test_data_dir):
    """
    Fixture that creates a sample PDF file for testing.
    """
    # Create a minimal PDF file
    pdf_content = b"""%PDF-1.4
1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj
2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj
3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] >> endobj
xref
0 4
0000000000 65535 f
0000000009 00000 n
0000000058 00000 n
0000000115 00000 n
trailer << /Size 4 /Root 1 0 R >>
startxref
196
%%EOF"""
    pdf_path = test_data_dir / "test.pdf"
    pdf_path.write_bytes(pdf_content)
    return pdf_path


@pytest.fixture
def sample_text_file(test_data_dir):
    """
    Fixture that creates a sample text file for testing.
    """
    text_path = test_data_dir / "test.txt"
    text_path.write_text("This is a test file content.", encoding="utf-8")
    return text_path


@pytest.fixture
def sample_srt_file(test_data_dir):
    """
    Fixture that creates a sample SRT subtitle file for testing.
    """
    srt_content = """1
00:00:00,000 --> 00:00:05,000
Hello, this is a test subtitle.

2
00:00:05,000 --> 00:00:10,000
This is the second line.
"""
    srt_path = test_data_dir / "test.srt"
    srt_path.write_text(srt_content, encoding="utf-8")
    return srt_path


@pytest.fixture
def sample_html_note(test_data_dir):
    """
    Fixture that creates a sample HTML note file for testing.
    """
    html_content = """<!DOCTYPE html>
<html>
<head><title>Test Note</title></head>
<body><h1>Test Note Content</h1></body>
</html>"""
    html_path = test_data_dir / "note.html"
    html_path.write_text(html_content, encoding="utf-8")
    return html_path


@pytest.fixture
def mock_celery_app():
    """
    Fixture that provides a mock Celery app.
    """
    mock_app = MagicMock()
    mock_app.send_task.return_value = MagicMock(id="mock-task-id")
    mock_app.control.revoke.return_value = None
    return mock_app


@pytest.fixture
def mock_task_manager():
    """
    Fixture that provides a mock TaskManager.
    """
    from app.document_parsing.task_service import TaskStatus, TaskType

    mock_manager = MagicMock()
    mock_task = MagicMock(
        id="test-task-id",
        type=TaskType.SLIDES,
        status=TaskStatus.COMPLETED,
        progress=100,
        created_at=datetime.now(),
        updated_at=datetime.now(),
        model="gpt-4",
        original_filename="test.pdf",
        short_id="test123",
        result={"message": "Success"},
        error_message=None,
        user="testuser",
    )
    mock_manager.get_task.return_value = mock_task
    mock_manager.get_all_tasks.return_value = {"test-task-id": mock_task}
    mock_manager.create_task.return_value = mock_task
    return mock_manager


# Cleanup fixtures for user management
@pytest.fixture(autouse=True)
def cleanup_test_users():
    """
    Automatically clean up test users after each test.
    """
    yield
    # Additional cleanup if needed


@pytest.fixture
def provider_admin(monkeypatch):
    # The local edition serves every request as the fixed local account, so the
    # administrator grant must cover it alongside the hosted test identity.
    monkeypatch.setattr(
        settings,
        "ADMIN_CLERK_USER_IDS",
        f"{UNIFIED_TEST_USER_CLERK_ID},{settings.LOCAL_USER_CLERK_ID}",
    )
