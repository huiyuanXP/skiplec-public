"""
Storage detection utilities.

Single source of truth for determining whether S3 object storage
should be used instead of local disk.
"""

import os


def use_object_storage() -> bool:
    """Check if S3 object storage should be used instead of local disk.

    Detection order:
    1. S3_ENDPOINT_URL configured (explicit S3-compatible endpoint)
    2. ENV starts with "prod" (production always uses S3)
    3. S3_BUCKET_NAME set to a real value (not the placeholder)
    4. AWS ECS environment variables present (running on AWS)
    """
    from app.core.config import settings

    if getattr(settings, "S3_ENDPOINT_URL", None):
        return True
    env = (getattr(settings, "ENV", "") or "").strip().lower()
    if env.startswith("prod"):
        return True
    bucket = (getattr(settings, "S3_BUCKET_NAME", "") or "").strip()
    if bucket and bucket != "my-app-storage":
        return True
    if (
        os.getenv("AWS_EXECUTION_ENV")
        or os.getenv("ECS_CONTAINER_METADATA_URI_V4")
        or os.getenv("ECS_CONTAINER_METADATA_URI")
    ):
        return True
    return False
