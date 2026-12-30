"""
Presigned URL session tracking for S3 uploads.

Uses Redis to track presigned URLs issued by the backend, ensuring the
/confirm endpoint only accepts keys that were previously issued by /presign.
Redis is shared across all Gunicorn worker processes, solving the
multi-worker session visibility problem.

Falls back to in-memory storage only when Redis is unavailable (dev/test).
"""

import os
import threading
import time

import redis

from app.shared.logger import get_logger

logger = get_logger(__name__)

_REDIS_KEY_PREFIX = "presign_session:"


def _get_redis_url() -> str:
    return os.getenv("REDIS_URL", "redis://localhost:6379/0")


def _create_redis_client() -> redis.Redis | None:
    """Create a Redis client, returning None if connection fails."""
    try:
        url = _get_redis_url()
        client = redis.Redis.from_url(url, decode_responses=True)
        client.ping()
        return client
    except Exception as e:
        logger.warning("Redis unavailable for presign sessions, falling back to in-memory: %s", e)
        return None


class PresignSessionStore:
    """Redis-backed store for presign session metadata with TTL.

    Each entry maps an S3 key to the declared file size. Redis handles
    TTL expiration natively. The `pop()` method is one-time-use: once a
    session is consumed by /confirm, it cannot be confirmed again.

    Falls back to an in-memory dict when Redis is not available (dev/test).

    Usage:
        store = PresignSessionStore()

        # In /presign endpoint:
        store.set(s3_key, file_size, ttl_seconds=3600)

        # In /confirm endpoint:
        declared_size = store.pop(s3_key)  # Returns None if not found or expired
    """

    def __init__(self) -> None:
        self._redis: redis.Redis | None = None
        self._redis_checked = False
        # In-memory fallback
        self._store: dict[str, tuple[int, float]] = {}
        self._lock = threading.Lock()

    def _get_redis(self) -> redis.Redis | None:
        """Lazy-initialize Redis connection on first use."""
        if not self._redis_checked:
            self._redis = _create_redis_client()
            self._redis_checked = True
            if self._redis:
                logger.info("Presign session store using Redis")
            else:
                logger.info("Presign session store using in-memory fallback")
        return self._redis

    def set(self, s3_key: str, file_size: int, ttl_seconds: int) -> None:
        """Record a presign session with TTL."""
        r = self._get_redis()
        if r is not None:
            try:
                r.setex(f"{_REDIS_KEY_PREFIX}{s3_key}", ttl_seconds, str(file_size))
                return
            except redis.RedisError as e:
                logger.warning("Redis set failed, falling back to in-memory: %s", e)

        expires_at = time.monotonic() + ttl_seconds
        with self._lock:
            self._store[s3_key] = (file_size, expires_at)

    def pop(self, s3_key: str) -> int | None:
        """Retrieve and remove the declared file_size. Returns None if not found or expired."""
        r = self._get_redis()
        if r is not None:
            try:
                # GETDEL atomically gets and deletes — one-time-use guarantee
                value = r.getdel(f"{_REDIS_KEY_PREFIX}{s3_key}")
                if value is None:
                    return None
                return int(value)
            except redis.RedisError as e:
                logger.warning("Redis pop failed, falling back to in-memory: %s", e)

        now = time.monotonic()
        with self._lock:
            entry = self._store.pop(s3_key, None)
            if entry is None:
                return None
            file_size, expires_at = entry
            if now > expires_at:
                return None
            return file_size

    def exists(self, s3_key: str) -> bool:
        """Check if a session exists (without consuming it)."""
        r = self._get_redis()
        if r is not None:
            try:
                return bool(r.exists(f"{_REDIS_KEY_PREFIX}{s3_key}"))
            except redis.RedisError as e:
                logger.warning("Redis exists check failed, falling back to in-memory: %s", e)

        now = time.monotonic()
        with self._lock:
            entry = self._store.get(s3_key)
        if entry is None:
            return False
        _, expires_at = entry
        return now <= expires_at

    def cleanup_expired(self) -> None:
        """Remove expired entries from in-memory fallback.

        No-op when Redis is active (Redis handles TTL natively).
        """
        r = self._get_redis()
        if r is not None:
            return

        now = time.monotonic()
        with self._lock:
            expired_keys = [k for k, (_, exp) in self._store.items() if now > exp]
            for k in expired_keys:
                del self._store[k]
        if expired_keys:
            logger.debug("Cleaned up %d expired presign sessions", len(expired_keys))

    @property
    def size(self) -> int:
        """Current number of tracked sessions."""
        r = self._get_redis()
        if r is not None:
            try:
                cursor, count = 0, 0
                while True:
                    cursor, keys = r.scan(cursor, match=f"{_REDIS_KEY_PREFIX}*", count=100)
                    count += len(keys)
                    if cursor == 0:
                        break
                return count
            except redis.RedisError:
                pass

        with self._lock:
            return len(self._store)


# Module-level singleton instance for use across the application
presign_sessions = PresignSessionStore()
