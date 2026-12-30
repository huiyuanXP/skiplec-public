"""
S3 Service package — unified interface for S3-compatible object storage.

Submodules:
- client: Core S3Service class (CRUD, signed URLs)
- presign: Presigned URL session tracking (PresignSessionStore)

All existing imports (`from app.shared.s3_service import S3Service`) continue
to work via this __init__.py re-export.
"""

from app.shared.s3_service.client import S3Service
from app.shared.s3_service.presign import PresignSessionStore, presign_sessions

__all__ = ["S3Service", "PresignSessionStore", "presign_sessions"]
