from logging.config import fileConfig

from sqlalchemy import engine_from_config, pool, text

# App imports (make sure tables are registered for autogenerate)
from sqlmodel import SQLModel

from alembic import context
from app.core import db_models  # noqa: F401  # ensure SQLModel tables are imported
from app.core.config import settings

# this is the Alembic Config object, which provides
# access to the values within the .ini file in use.
config = context.config

# Interpret the config file for Python logging.
# This line sets up loggers basically.
if config.config_file_name is not None:
    fileConfig(config.config_file_name)

# Use SQLModel metadata for autogenerate support
target_metadata = SQLModel.metadata


# Fixed key shared by every process migrating the same database, so concurrent
# upgrades serialize and a waiting process sees the completed version.
MIGRATION_ADVISORY_LOCK_KEY = 0x534B504C454D4947

# Alembic uses Python's configparser for .ini parsing, which treats '%' as
# interpolation syntax. If DATABASE_URL contains URL-encoded characters like
# '%3A', we must escape '%' -> '%%' before setting it as a main option.
def _alembic_safe_database_url(url: str) -> str:
    return url.replace("%", "%%")


# other values from the config, defined by the needs of env.py,
# can be acquired:
# my_important_option = config.get_main_option("my_important_option")
# ... etc.


def run_migrations_offline() -> None:
    """Run migrations in 'offline' mode.

    This configures the context with just a URL
    and not an Engine, though an Engine is acceptable
    here as well.  By skipping the Engine creation
    we don't even need a DBAPI to be available.

    Calls to context.execute() here emit the given string to the
    script output.

    """
    # Resolve URL from application settings (supports .env)
    config.set_main_option("sqlalchemy.url", _alembic_safe_database_url(settings.DATABASE_URL))
    url = config.get_main_option("sqlalchemy.url")
    context.configure(
        url=url,
        target_metadata=target_metadata,
        literal_binds=True,
        dialect_opts={"paramstyle": "named"},
        compare_type=True,
    )

    with context.begin_transaction():
        context.run_migrations()


def run_migrations_online() -> None:
    """Run migrations in 'online' mode.

    In this scenario we need to create an Engine
    and associate a connection with the context.

    """
    # Resolve URL from application settings (supports .env)
    config.set_main_option("sqlalchemy.url", _alembic_safe_database_url(settings.DATABASE_URL))

    connectable = engine_from_config(
        config.get_section(config.config_ini_section, {}),
        prefix="sqlalchemy.",
        poolclass=pool.NullPool,
    )

    with connectable.connect() as connection:
        if connection.dialect.name == "postgresql":
            # Session-level lock: it stays held across the migration transaction
            # and releases when this connection closes (poolclass is NullPool).
            connection.execute(
                text("SELECT pg_advisory_lock(:key)"),
                {"key": MIGRATION_ADVISORY_LOCK_KEY},
            )
            # SQLAlchemy 2 opens a transaction for the SELECT above; Alembic
            # only commits migrations when the connection starts outside one.
            connection.commit()
        context.configure(
            connection=connection,
            target_metadata=target_metadata,
            compare_type=True,
        )

        with context.begin_transaction():
            context.run_migrations()


if context.is_offline_mode():
    run_migrations_offline()
else:
    run_migrations_online()
