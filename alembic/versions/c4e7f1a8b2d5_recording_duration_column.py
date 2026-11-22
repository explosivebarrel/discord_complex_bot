"""recording duration column

Revision ID: c4e7f1a8b2d5
Revises: f8b3d2c6a9e1
Create Date: 2026-11-23 12:00:00.000000

"""
from __future__ import annotations

from typing import Sequence, Union

from alembic import op
import sqlalchemy as sa


revision: str = 'c4e7f1a8b2d5'
down_revision: Union[str, None] = 'f8b3d2c6a9e1'
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def _has_column(insp, table: str, column: str) -> bool:
    return any(c["name"] == column for c in insp.get_columns(table))


def upgrade() -> None:
    insp = sa.inspect(op.get_bind())
    if not _has_column(insp, "voice_recordings", "duration_s"):
        op.add_column(
            'voice_recordings',
            sa.Column('duration_s', sa.Float(), nullable=False, server_default='0'),
        )


def downgrade() -> None:
    insp = sa.inspect(op.get_bind())
    if _has_column(insp, "voice_recordings", "duration_s"):
        op.drop_column('voice_recordings', 'duration_s')
