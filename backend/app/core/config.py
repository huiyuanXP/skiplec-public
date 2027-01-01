import json
import os
from pathlib import Path

from pydantic import AliasChoices, Field
from pydantic_settings import BaseSettings

from app.core import runtime_config


class Settings(BaseSettings):
    """
    Application settings loaded from environment variables.

    All environment variables are passed by Docker via docker-compose env_file.
    The .env file is managed centrally in the deploy/ folder.
    """

    # Environment
    ENV: str = "development"
    APP_MODE: str = "clerk"  # "clerk" | "local"
    PERSISTENCE_BACKEND: str = "sqlalchemy"  # "sqlalchemy" | "data_api"
    NOTE_EDIT_COALESCE_SECONDS: int = 300
    PORT: int = 8000  # Railway sets this automatically
    PLUGINS_DIR: str = str(Path(__file__).resolve().parents[3] / "plugins")
    AGENT_TURN_BACKEND: str = "inprocess"
    AGENT_MAX_PROCESSES: int = Field(default=6, ge=1)
    AGENT_RUNNER_NAME: str = Field(default="api", pattern=r"^[A-Za-z0-9_.-]+$")
    AGENT_MCP_URL: str = "http://127.0.0.1:8000/api/mcp"

    # Auth Settings (local-only auth, no cloud DB)
    SECRET_KEY: str = "dev-secret-change-me"
    AUTH_ALGORITHM: str = "HS256"
    ACCESS_TOKEN_EXPIRE_MINUTES: int = 60 * 24 * 30  # 30 days
    AUTH_COOKIE_NAME: str = "swllm_access_token"
    AUTH_COOKIE_MAX_AGE_SECONDS: int = 60 * 60 * 24 * 30  # 30 days
    AUTH_COOKIE_SECURE: bool = False
    AUTH_COOKIE_SAMESITE: str = "lax"  # "lax" | "strict" | "none"

    # Feature flags (env-configurable)
    ALLOW_USER_REGISTRATION: bool = True
    ALLOW_GUEST_LOGIN: bool = True  # frontend will hide if registration is disabled

    # Token system
    INITIAL_TOKEN_BALANCE: int = 1000  # tokens granted to every new user on registration
    ADMIN_API_KEY: str | None = None
    # Compatibility stream budget: strictly below the response-streaming Lambda timeout.
    # The API stack sets this to the Lambda timeout minus the 60-second settlement margin.
    GATEWAY_COMPAT_STREAM_MAX_DURATION_SECONDS: float = 840.0
    # Multiplier on the USD price table for hosted gateway charges.
    GATEWAY_PRICE_MARKUP: float = 1.0

    # Guest accounts
    GUEST_USERNAME_PREFIX: str = "guest_"

    # CORS Settings - stored as string to avoid pydantic-settings JSON parsing issues
    # Will be converted to list via property
    # Accepts both ALLOWED_ORIGINS and ALLOWED_ORIGINS_RAW env vars for compatibility
    ALLOWED_ORIGINS_RAW: str = Field(
        default="http://localhost:3000,http://localhost:5173,http://127.0.0.1:3000,http://127.0.0.1:5173,http://localhost:80,http://localhost",
        validation_alias=AliasChoices("ALLOWED_ORIGINS", "ALLOWED_ORIGINS_RAW"),
    )

    @property
    def ALLOWED_ORIGINS(self) -> list[str]:
        """Parse ALLOWED_ORIGINS from comma-separated string or JSON array."""
        v = self.ALLOWED_ORIGINS_RAW
        if isinstance(v, list):
            return v
        if isinstance(v, str):
            # Try JSON first (e.g. '["http://a.com", "http://b.com"]')
            if v.startswith("["):
                try:
                    return json.loads(v)
                except json.JSONDecodeError:
                    pass
            # Fall back to comma-separated (e.g. 'http://a.com,http://b.com')
            return [origin.strip() for origin in v.split(",") if origin.strip()]
        return [v] if v else []

    # OpenRouter attribution
    OPENROUTER_APP_URL: str | None = None
    OPENROUTER_APP_TITLE: str | None = None

    # Note generation mode when a request does not choose one: "single" (one writer) or "chaptered".
    NOTE_GENERATION_MODE: str = "single"
    # reasoning_effort sent with claude-* chat completions when set (e.g. "medium").
    CLAUDE_REASONING_EFFORT: str | None = None
    # Comma-separated hosts whose models use a smaller thinking budget for minimal reasoning requests.
    LOW_EFFORT_HOSTS: str = ""

    # Database Settings
    DATABASE_URL: str = "sqlite:///./chat.db"

    # S3-compatible object storage settings
    S3_ENDPOINT_URL: str | None = None
    # Browser-facing signing endpoint, defaulting to S3_ENDPOINT_URL.
    # "/" returns root-relative URLs signed for S3_ENDPOINT_URL. The same-origin
    # proxy must forward the signed path and query with the internal Host header.
    S3_PRESIGN_ENDPOINT_URL: str | None = None
    AWS_ACCESS_KEY_ID: str | None = None
    AWS_SECRET_ACCESS_KEY: str | None = None
    S3_BUCKET_NAME: str = "my-app-storage"
    S3_LEGACY_BUCKET_NAME: str = ""
    S3_LEGACY_REGION: str = "us-east-2"
    AWS_REGION: str = "us-east-1"
    PARSE_EXECUTION_BACKEND: str = "celery"
    NOTE_EXECUTION_BACKEND: str = ""
    PARSE_ONEOFF_CLUSTER: str = ""
    PARSE_ONEOFF_SUBNETS: str = ""
    PARSE_ONEOFF_SECURITY_GROUPS: str = ""
    PARSE_ONEOFF_ASSIGN_PUBLIC_IP: str = "ENABLED"
    PARSE_ONEOFF_DATABASE_URL: str = ""
    PARSE_ONEOFF_DEFAULT_TASK_DEFINITION: str = ""
    PARSE_ONEOFF_VIDEO_TASK_DEFINITION: str = ""
    PARSE_ONEOFF_DEFAULT_CONTAINER_NAME: str = "worker-default"
    PARSE_ONEOFF_VIDEO_CONTAINER_NAME: str = "worker-video"
    PARSE_LAMBDA_PDF_FUNCTION_NAME: str = ""
    PARSE_LAMBDA_VIDEO_FUNCTION_NAME: str = ""
    # Two-stage Lambda pipeline (preferred): CPU-only lambda handles ffmpeg/PDFium work
    # and then asynchronously invokes the I/O lambda for LLM/STT/billing. This keeps Lambda
    # billed time tight because the expensive I/O-wait portion runs in a lightweight lambda.
    PARSE_LAMBDA_CPU_FUNCTION_NAME: str = ""
    PARSE_LAMBDA_IO_FUNCTION_NAME: str = ""

    # API Base URL (production value set dynamically)
    API_BASE_URL: str = "http://127.0.0.1:8000"

    # Static Files Settings
    IMAGE_BASE_URL: str = "/static/screenshots"
    DATA_DIR: str = "data"

    # Mistral STT Configuration (hosted online edition only; self-hosted uses the user's Endpoint)
    MISTRAL_API_KEY: str = ""
    MISTRAL_BASE_URL: str = "https://api.mistral.ai/v1"
    MISTRAL_STT_MODEL: str = "voxtral-mini-latest"
    MISTRAL_STT_FALLBACK_MODEL: str = "voxtral-mini-latest"
    # Redis redelivers an unacknowledged (late-acked) task after this many seconds, so it
    # must exceed the longest task: a multi-hour recording would otherwise run twice.
    CELERY_VISIBILITY_TIMEOUT_SECONDS: int = 6 * 3600

    PICTURE_AGENT_MAX_CONCURRENCY: int = 15  # page/frame analysis threads per task; 0 = every page at once

    PICTURE_AGENT_MAX_RETRIES: int = 6  # resends of one image after its first call (exponential backoff)

    # User Model Lists (JSON strings from environment)
    USER_NOTE_GENERATION_MODELS: str | None = None
    USER_PARSING_MODELS: str | None = None
    USER_SLIDE_PARSING_MODELS: str | None = None
    USER_LECTURE_PARSING_MODELS: str | None = None

    # MinerU Settings
    MINERU_API_TOKEN: str = ""
    MINERU_API_BASE_URL: str = "https://mineru.net/api/v4"
    MINERU_REQUEST_TIMEOUT_SECONDS: float = 60.0
    # Total deadline for the MinerU upload, result polling and archive download flow.
    # Ordering enforced by paper_reader.parse_job.validate_paper_parse_timeout_order:
    # MINERU_POLL_TIMEOUT_SECONDS < ONEOFF_TASK_TIMEOUT_SECONDS < STALE_PAPER_PARSE_TIMEOUT_SECONDS.
    # The parse flow must return control to the worker first, the one-off kill must stop the worker
    # before stale reconciliation takes over, and only then may the parse lock mark it timed_out.
    MINERU_POLL_TIMEOUT_SECONDS: float = 480.0
    # One-off container hard timeout; must match the ONEOFF_TASK_TIMEOUT_SECONDS env of the runner.
    ONEOFF_TASK_TIMEOUT_SECONDS: int = 600
    MINERU_POLL_INITIAL_INTERVAL_SECONDS: float = 2.0
    MINERU_POLL_MAX_INTERVAL_SECONDS: float = 10.0

    # Clerk Authentication
    CLERK_JWKS_URL: str = ""
    CLERK_ISSUER: str = ""
    CLERK_SECRET_KEY: str = ""

    # Local single-user mode. Intended for personal Docker/local runs only.
    LOCAL_USER_CLERK_ID: str = "local_user"
    LOCAL_USER_USERNAME: str = "local_user"
    LOCAL_USER_DISPLAY_NAME: str = "Local User"
    LOCAL_USER_ROLE: str = "admin"
    LOCAL_USER_TOKEN_BALANCE: float = 1_000_000_000.0

    # Community QR image
    COMMUNITY_QR_BUCKET: str = ""
    COMMUNITY_QR_REGION: str = ""
    COMMUNITY_QR_KEY: str = ""

    # Stripe Settings
    STRIPE_SECRET_KEY: str = ""
    STRIPE_WEBHOOK_SECRET: str = ""

    # Sentry (DSN from env; different key per environment for separate projects)
    SENTRY_DSN: str = ""
    SENTRY_RELEASE: str = ""  # Optional: e.g. backend@1.0.0 or git sha, for grouping issues

    # Announcement banner (shown to users when errors occur)
    ANNOUNCEMENT_BANNER_EN: str = ""
    ANNOUNCEMENT_BANNER_ZH: str = ""

    # Admin access — comma-separated Clerk user IDs allowed to access /admin endpoints.
    # When set, replaces the legacy role-based check. Leave empty to fall back to role="admin".
    ADMIN_CLERK_USER_IDS: str = ""

    @classmethod
    def settings_customise_sources(
        cls,
        settings_cls,
        init_settings,
        env_settings,
        dotenv_settings,
        file_secret_settings,
    ):
        return (
            init_settings,
            env_settings,
            runtime_config.runtime_config_settings_source,
            dotenv_settings,
            file_secret_settings,
        )

    @property
    def is_local_mode(self) -> bool:
        return (self.APP_MODE or "").strip().lower() == "local"

    @property
    def is_hosted_mode(self) -> bool:
        """The hosted online edition: administrators manage the single built-in provider and usage is billed."""
        return not self.is_local_mode

    def __init__(self, **kwargs):
        super().__init__(**kwargs)
        self._configure_production_settings()

    def _configure_production_settings(self) -> None:
        """Configure API URL for production environment.
        ALLOWED_ORIGINS is handled via ALLOWED_ORIGINS_RAW env var.
        """
        env_value = (self.ENV or "").strip().lower()
        if not env_value.startswith("prod"):
            return
        if os.getenv("AUTH_COOKIE_SECURE") is None:
            self.AUTH_COOKIE_SECURE = True
        if os.getenv("AUTH_COOKIE_SAMESITE") is None:
            self.AUTH_COOKIE_SAMESITE = "lax"
        if self.SECRET_KEY in ("dev-secret-change-me", "dev-secret-change-me-in-production"):
            raise ValueError(
                "SECRET_KEY must be changed from default in production. "
                "Generate one with: python -c 'import secrets; print(secrets.token_urlsafe(64))'"
            )
        # ALLOWED_ORIGINS_RAW can be set via environment variable
        # PORT is loaded automatically from environment variable

    class Config:
        # All settings come from environment variables (passed by Docker)
        # No .env file loading - centralized in deploy/.env
        case_sensitive = True
        extra = "ignore"


settings = Settings()
