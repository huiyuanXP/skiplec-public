import importlib.util
from collections import Counter
from pathlib import Path
from types import SimpleNamespace

SCRIPT_PATH = Path(__file__).parents[2] / "scripts" / "check_mypy_baseline.py"
SPEC = importlib.util.spec_from_file_location("check_mypy_baseline", SCRIPT_PATH)
assert SPEC and SPEC.loader
MODULE = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(MODULE)


def test_fingerprints_ignore_locations_and_non_errors() -> None:
    lines = [
        '{"file":"app/a.py","line":10,"message":"bad type","code":"arg-type","severity":"error"}',
        '{"file":"app/a.py","line":25,"message":"bad type","code":"arg-type","severity":"error"}',
        '{"file":"app/a.py","line":1,"message":"hint","code":"annotation-unchecked","severity":"note"}',
    ]

    assert MODULE.fingerprints_from_lines(lines) == Counter({"app/a.py|arg-type|bad type": 2})


def test_find_regressions_allows_resolved_errors_but_rejects_new_ones() -> None:
    baseline = Counter({"app/a.py|arg-type|bad type": 2, "app/b.py|assignment|wrong": 1})
    current = Counter({"app/a.py|arg-type|bad type": 1, "app/c.py|union-attr|missing": 1})

    new_errors, resolved_errors = MODULE.find_regressions(current, baseline)

    assert new_errors == Counter({"app/c.py|union-attr|missing": 1})
    assert resolved_errors == Counter({"app/a.py|arg-type|bad type": 1, "app/b.py|assignment|wrong": 1})


def test_run_mypy_uses_a_temporary_cache(monkeypatch) -> None:
    captured: dict[str, object] = {}

    def fake_run(command, **kwargs):
        captured["command"] = command
        captured["kwargs"] = kwargs
        return SimpleNamespace(returncode=0, stdout="", stderr="")

    monkeypatch.setattr(MODULE.subprocess, "run", fake_run)

    MODULE.run_mypy(["app"])

    assert "--cache-dir=/tmp/mypy-cache" in captured["command"]
