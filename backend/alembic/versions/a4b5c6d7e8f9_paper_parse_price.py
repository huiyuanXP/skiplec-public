"""Add the administrator-managed paper parse price to the platform row.

Revision ID: a4b5c6d7e8f9
Revises: f1a2b3c4d5e6

The hosted edition reads the paper parse per-page price from
`platform_provider_config.paper_parse_price_per_page`; NULL keeps using the
`PAPER_PARSE_PRICE_PER_PAGE` seed. The Data API twin is
`persistence/sql/0038_paper_parse_price.sql`.
"""

import sqlalchemy as sa

from alembic import op

revision = "a4b5c6d7e8f9"
down_revision = "f1a2b3c4d5e6"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.add_column(
        "platform_provider_config",
        sa.Column("paper_parse_price_per_page", sa.Float(), nullable=True),
    )


def downgrade() -> None:
    op.drop_column("platform_provider_config", "paper_parse_price_per_page")
