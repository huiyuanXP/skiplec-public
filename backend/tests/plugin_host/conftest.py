"""Fixtures for starting the plugin host against the test-only sample plugin."""

from __future__ import annotations

import importlib
import json
import sys
from pathlib import Path
from types import ModuleType
from typing import Any

import pytest

from app.core.config import settings
from app.kernel import plugin_registry
from app.plugin_host import host

SAMPLE_DIR = Path(__file__).resolve().parent / "plugins"


def _prepend_server_path(server_dir: Path) -> None:
    value = str(server_dir.resolve())
    if value in sys.path:
        sys.path.remove(value)
    sys.path.insert(0, value)


def _reset(module: ModuleType) -> None:
    if module.HOLD is not None:
        module.HOLD.set()
    module.HOLD = None
    module.RECEIVED.clear()
    module.FAIL_EVENTS.clear()


@pytest.fixture
def sample() -> ModuleType:
    _prepend_server_path(SAMPLE_DIR / "sample-kit" / "server")
    module = importlib.import_module("skiplec_plugin_sample_kit")
    _reset(module)
    yield module
    _reset(module)


@pytest.fixture
def plugin_host(monkeypatch: pytest.MonkeyPatch, sample: ModuleType) -> Any:
    monkeypatch.setattr(settings, "PLUGINS_DIR", str(SAMPLE_DIR))
    host.start(monitor=False)
    try:
        info = plugin_registry.get_plugin("sample-kit")
        assert info is not None and info.status == "ready", info
        yield host
    finally:
        host.stop()


def _merge(base: dict[str, Any], overrides: dict[str, Any]) -> dict[str, Any]:
    merged = {key: value for key, value in base.items()}
    for key, value in overrides.items():
        current = merged.get(key)
        merged[key] = _merge(current, value) if isinstance(current, dict) and isinstance(value, dict) else value
    return merged


def make_plugin(
    root: Path,
    plugin_id: str,
    *,
    package: dict[str, Any] | str | None = None,
    server: str | None = None,
) -> Path:
    """Write a minimal plugin package under root/<plugin_id> and return its directory."""
    path = root / plugin_id
    (path / "server").mkdir(parents=True)
    (path / "locale").mkdir()
    module = "skiplec_plugin_" + plugin_id.replace("-", "_")
    manifest: dict[str, Any] = {
        "name": f"@skiplec/plugin-{plugin_id}",
        "version": "1.0.0",
        "engines": {"skiplec": "^0.1"},
        "skiplec": {
            "manifestVersion": 1,
            "client": {"entry": "./client"},
            "server": {"module": module},
            "permissions": ["notes:read"],
        },
    }
    if isinstance(package, dict):
        manifest = _merge(manifest, package)
        declared = manifest.get("skiplec")
        server_config = declared.get("server") if isinstance(declared, dict) else None
        declared_module = server_config.get("module") if isinstance(server_config, dict) else None
        if isinstance(declared_module, str) and declared_module.isidentifier():
            module = declared_module
        package_text = json.dumps(manifest, indent=2)
    else:
        package_text = package or json.dumps(manifest, indent=2)
    (path / "package.json").write_text(package_text)
    (path / "locale" / "en.json").write_text(
        json.dumps({"title": plugin_id, "description": "Test plugin"}, ensure_ascii=False)
    )
    source = server or f'from mcp.server.mcpserver import MCPServer\n\nserver = MCPServer("{plugin_id}")\n'
    (path / "server" / f"{module}.py").write_text(source)
    sys.modules.pop(module, None)
    _prepend_server_path(path / "server")
    return path


@pytest.fixture(name="make_plugin")
def make_plugin_fixture():
    return make_plugin
