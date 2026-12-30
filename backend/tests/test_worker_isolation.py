import tempfile

from app.shared import path_helper
from tests import worker_isolation


def test_a_second_conftest_import_keeps_one_worker_suffix(monkeypatch, tmp_path):
    monkeypatch.setattr(worker_isolation, "WORKER", "gw9")
    monkeypatch.setattr(path_helper, "_DEV_DATA_DIR", str(tmp_path))
    worker_isolation.isolate_data_dir.cache_clear()

    worker_isolation.isolate_data_dir()
    worker_isolation.isolate_data_dir()

    assert path_helper._DEV_DATA_DIR == str(tmp_path / "gw9")


def test_a_second_conftest_import_clones_the_database_once(monkeypatch, tmp_path):
    clones: list[str] = []
    monkeypatch.setattr(worker_isolation, "WORKER", "gw9")
    monkeypatch.setattr(worker_isolation, "_clone_database", lambda url: clones.append(url) or f"{url}_gw9")
    monkeypatch.setenv("DATABASE_URL", "postgresql://db-test/app_test")
    monkeypatch.delenv("REDIS_URL", raising=False)
    monkeypatch.delenv("S3_ENDPOINT_URL", raising=False)
    monkeypatch.setenv("TMPDIR", str(tmp_path))
    monkeypatch.setattr(tempfile, "tempdir", str(tmp_path))
    worker_isolation.isolate_worker.cache_clear()

    worker_isolation.isolate_worker()
    worker_isolation.isolate_worker()

    assert clones == ["postgresql://db-test/app_test"]
