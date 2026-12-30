"""One-time presign sessions: Redis-backed, with an in-memory fallback."""

import threading
import time
from unittest.mock import MagicMock, patch

import redis

from app.shared.s3_service.presign import PresignSessionStore


def _make_memory_store() -> PresignSessionStore:
    """Create a store that uses in-memory fallback (Redis disabled)."""
    store = PresignSessionStore()
    store._redis_checked = True
    store._redis = None
    return store


class TestPresignSessionStoreSetAndPop:
    def test_set_and_pop_returns_correct_size(self):
        """Set a key, pop returns the declared file_size."""
        store = _make_memory_store()
        store.set("users/alice/tasks/folder/video.mp4", 12345, ttl_seconds=60)

        result = store.pop("users/alice/tasks/folder/video.mp4")

        assert result == 12345

    def test_pop_missing_key_returns_none(self):
        """Pop on a key that was never set returns None."""
        store = _make_memory_store()

        result = store.pop("users/alice/tasks/folder/nonexistent.mp4")

        assert result is None

    def test_pop_consumes_entry(self):
        """After pop, a second pop on the same key returns None."""
        store = _make_memory_store()
        store.set("users/alice/tasks/folder/video.mp4", 5000, ttl_seconds=60)

        first_pop = store.pop("users/alice/tasks/folder/video.mp4")
        second_pop = store.pop("users/alice/tasks/folder/video.mp4")

        assert first_pop == 5000
        assert second_pop is None

    def test_pop_multiple_keys_independent(self):
        """Multiple keys are independent; popping one does not affect others."""
        store = _make_memory_store()
        store.set("key-a", 100, ttl_seconds=60)
        store.set("key-b", 200, ttl_seconds=60)

        result_a = store.pop("key-a")
        result_b = store.pop("key-b")

        assert result_a == 100
        assert result_b == 200

    def test_set_overwrites_existing_key(self):
        """Setting the same key twice overwrites the previous value."""
        store = _make_memory_store()
        store.set("key", 100, ttl_seconds=60)
        store.set("key", 999, ttl_seconds=60)

        result = store.pop("key")

        assert result == 999


class TestPresignSessionStoreTTL:
    def test_pop_returns_none_after_ttl_expires(self):
        """Set with a tiny TTL, wait for expiry, pop returns None."""
        store = _make_memory_store()
        store.set("key", 42, ttl_seconds=0)

        # TTL of 0 means it expires immediately at time.monotonic() + 0
        time.sleep(0.01)

        result = store.pop("key")

        assert result is None

    def test_pop_returns_value_before_ttl_expires(self):
        """Pop within the TTL window returns the correct value."""
        store = _make_memory_store()
        store.set("key", 42, ttl_seconds=300)

        result = store.pop("key")

        assert result == 42


class TestPresignSessionStoreExists:
    def test_exists_returns_true_for_set_key(self):
        """exists() returns True for a key that was set and has not expired."""
        store = _make_memory_store()
        store.set("key", 100, ttl_seconds=60)

        assert store.exists("key") is True

    def test_exists_returns_false_for_missing_key(self):
        """exists() returns False for a key that was never set."""
        store = _make_memory_store()

        assert store.exists("nonexistent") is False

    def test_exists_returns_false_for_expired_key(self):
        """exists() returns False for a key whose TTL has expired."""
        store = _make_memory_store()
        store.set("key", 100, ttl_seconds=0)

        time.sleep(0.01)

        assert store.exists("key") is False

    def test_exists_does_not_consume_entry(self):
        """exists() does not remove the entry; pop still works after exists()."""
        store = _make_memory_store()
        store.set("key", 100, ttl_seconds=60)

        store.exists("key")
        result = store.pop("key")

        assert result == 100


class TestPresignSessionStoreCleanup:
    def test_cleanup_expired_removes_expired_entries(self):
        """cleanup_expired() removes entries whose TTL has passed."""
        store = _make_memory_store()
        store.set("expired-key", 100, ttl_seconds=0)
        store.set("valid-key", 200, ttl_seconds=300)

        time.sleep(0.01)
        store.cleanup_expired()

        assert store.size == 1
        assert store.pop("expired-key") is None
        assert store.pop("valid-key") == 200

    def test_cleanup_expired_no_expired_entries(self):
        """cleanup_expired() does nothing when there are no expired entries."""
        store = _make_memory_store()
        store.set("key-a", 100, ttl_seconds=300)
        store.set("key-b", 200, ttl_seconds=300)

        store.cleanup_expired()

        assert store.size == 2

    def test_cleanup_expired_all_expired(self):
        """cleanup_expired() removes all entries when all have expired."""
        store = _make_memory_store()
        store.set("key-a", 100, ttl_seconds=0)
        store.set("key-b", 200, ttl_seconds=0)

        time.sleep(0.01)
        store.cleanup_expired()

        assert store.size == 0

    def test_size_reflects_current_count(self):
        """size property returns the number of tracked sessions."""
        store = _make_memory_store()

        assert store.size == 0

        store.set("key-1", 100, ttl_seconds=60)
        assert store.size == 1

        store.set("key-2", 200, ttl_seconds=60)
        assert store.size == 2

        store.pop("key-1")
        assert store.size == 1

    def test_size_includes_expired_entries(self):
        """size includes expired entries (until cleanup is called)."""
        store = _make_memory_store()
        store.set("key", 100, ttl_seconds=0)

        time.sleep(0.01)

        # Expired but not yet cleaned up
        assert store.size == 1

        store.cleanup_expired()
        assert store.size == 0


class TestPresignSessionStoreThreadSafety:
    def test_concurrent_set_and_pop(self):
        """Multiple threads can set and pop without data corruption."""
        store = _make_memory_store()
        num_threads = 20
        results = {}
        errors = []

        def worker(thread_id):
            try:
                key = f"key-{thread_id}"
                store.set(key, thread_id, ttl_seconds=60)
                result = store.pop(key)
                results[thread_id] = result
            except Exception as e:
                errors.append(e)

        threads = [threading.Thread(target=worker, args=(i,)) for i in range(num_threads)]
        for t in threads:
            t.start()
        for t in threads:
            t.join()

        assert len(errors) == 0
        assert len(results) == num_threads
        for thread_id in range(num_threads):
            assert results[thread_id] == thread_id

    def test_concurrent_pop_same_key_only_one_wins(self):
        """When multiple threads pop the same key, exactly one gets the value."""
        store = _make_memory_store()
        store.set("shared-key", 42, ttl_seconds=60)

        num_threads = 10
        pop_results = []
        lock = threading.Lock()

        def popper():
            result = store.pop("shared-key")
            with lock:
                pop_results.append(result)

        threads = [threading.Thread(target=popper) for _ in range(num_threads)]
        for t in threads:
            t.start()
        for t in threads:
            t.join()

        # Exactly one thread should get the value; the rest get None
        non_none = [r for r in pop_results if r is not None]
        assert len(non_none) == 1
        assert non_none[0] == 42


class TestPresignSessionStoreRedis:
    def test_set_and_pop_via_redis(self):
        """When Redis is available, set uses SETEX and pop uses GETDEL."""
        store = PresignSessionStore()
        mock_redis = MagicMock()
        mock_redis.getdel.return_value = "12345"
        store._redis = mock_redis
        store._redis_checked = True

        store.set("key", 12345, ttl_seconds=3600)
        result = store.pop("key")

        mock_redis.setex.assert_called_once_with("presign_session:key", 3600, "12345")
        mock_redis.getdel.assert_called_once_with("presign_session:key")
        assert result == 12345

    def test_pop_returns_none_when_redis_key_missing(self):
        """Redis GETDEL returns None for missing keys."""
        store = PresignSessionStore()
        mock_redis = MagicMock()
        mock_redis.getdel.return_value = None
        store._redis = mock_redis
        store._redis_checked = True

        result = store.pop("nonexistent")

        assert result is None

    def test_exists_via_redis(self):
        """exists() uses Redis EXISTS command."""
        store = PresignSessionStore()
        mock_redis = MagicMock()
        mock_redis.exists.return_value = 1
        store._redis = mock_redis
        store._redis_checked = True

        assert store.exists("key") is True
        mock_redis.exists.assert_called_once_with("presign_session:key")

    def test_cleanup_is_noop_with_redis(self):
        """cleanup_expired() does nothing when Redis is active (TTL is native)."""
        store = PresignSessionStore()
        mock_redis = MagicMock()
        store._redis = mock_redis
        store._redis_checked = True

        store.cleanup_expired()

        # Redis should not have any cleanup calls
        mock_redis.delete.assert_not_called()

    def test_redis_error_falls_back_to_memory(self):
        """When Redis raises an error, operations fall back to in-memory store."""
        import redis as redis_lib

        store = PresignSessionStore()
        mock_redis = MagicMock()
        mock_redis.setex.side_effect = redis_lib.RedisError("connection lost")
        mock_redis.getdel.side_effect = redis_lib.RedisError("connection lost")
        store._redis = mock_redis
        store._redis_checked = True

        # set falls back to memory
        store.set("key", 999, ttl_seconds=60)
        assert len(store._store) == 1

        # pop falls back to memory
        result = store.pop("key")
        assert result == 999

    def test_lazy_init_only_once(self):
        """Redis connection is only attempted once (lazy init)."""
        store = PresignSessionStore()
        assert store._redis_checked is False

        with patch(
            "app.shared.s3_service.presign._create_redis_client", return_value=None
        ) as mock_create:
            store._get_redis()
            store._get_redis()
            store._get_redis()

        assert mock_create.call_count == 1
        assert store._redis_checked is True


def _store(client: MagicMock | None) -> PresignSessionStore:
    store = PresignSessionStore()
    store._redis_checked = True
    store._redis = client
    return store


def test_a_session_is_consumed_once():
    store = _store(None)
    store.set("users/alice/tasks/folder/video.mp4", 12345, ttl_seconds=60)

    assert store.pop("users/alice/tasks/folder/video.mp4") == 12345
    assert store.pop("users/alice/tasks/folder/video.mp4") is None


def test_an_expired_session_is_refused():
    store = _store(None)
    store.set("key", 42, ttl_seconds=-1)

    assert store.pop("key") is None


def test_redis_sets_a_ttl_and_consumes_atomically():
    client = MagicMock()
    client.getdel.return_value = "12345"
    store = _store(client)

    store.set("key", 12345, ttl_seconds=3600)

    assert store.pop("key") == 12345
    client.setex.assert_called_once_with("presign_session:key", 3600, "12345")
    client.getdel.assert_called_once_with("presign_session:key")


def test_a_redis_error_falls_back_to_memory():
    client = MagicMock()
    client.setex.side_effect = redis.RedisError("connection lost")
    client.getdel.side_effect = redis.RedisError("connection lost")
    store = _store(client)

    store.set("key", 999, ttl_seconds=60)

    assert store.pop("key") == 999
