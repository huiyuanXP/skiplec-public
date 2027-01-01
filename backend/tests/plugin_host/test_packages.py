"""Plugin package validation and directory scanning."""

from __future__ import annotations

from collections.abc import Callable
from pathlib import Path
from typing import Any

import pytest

from app.core.version import SKIPLEC_VERSION
from app.plugin_host.packages import PackageError, PluginPackage, load_package, scan

MakePlugin = Callable[..., Path]


def _drop_english_locale(root: Path, make_plugin: MakePlugin) -> Path:
    path = make_plugin(root, "demo-kit")
    (path / "locale" / "en.json").unlink()
    return path


def _symlink_module_outside(root: Path, make_plugin: MakePlugin) -> Path:
    path = make_plugin(root, "demo-kit")
    outside = root / "outside.py"
    outside.write_text("server = None\n")
    entry = path / "server" / "skiplec_plugin_demo_kit.py"
    entry.unlink()
    entry.symlink_to(outside)
    return path


@pytest.mark.parametrize(
    ("build", "expected"),
    [
        (
            lambda root, make: make(root, "demo-kit", package={"engines": {"skiplec": "^9"}}),
            ("^9", SKIPLEC_VERSION),
        ),
        (
            lambda root, make: make(root, "demo-kit", package={"skiplec": {"extra": 1}}),
            ("skiplec.extra", "Extra inputs are not permitted"),
        ),
        (
            lambda root, make: make(
                root, "demo-kit", package={"skiplec": {"server": {"command": "node server.js"}}}
            ),
            ("Only server.module is supported",),
        ),
        (_drop_english_locale, ("Missing locale/en.json",)),
        (
            lambda root, make: make(root, "demo-kit", package={"skiplec": {"server": {"module": "sample_server"}}}),
            ("skiplec_plugin_",),
        ),
        (_symlink_module_outside, ("points outside the plugin directory",)),
    ],
    ids=[
        "engines-mismatch",
        "extra-manifest-key",
        "server-command",
        "missing-en-locale",
        "module-prefix",
        "symlinked-module",
    ],
)
def test_unusable_package_explains_why(
    tmp_path: Path, make_plugin: MakePlugin, build: Callable[[Path, MakePlugin], Path], expected: tuple[str, ...]
) -> None:
    path = build(tmp_path, make_plugin)
    with pytest.raises(PackageError) as caught:
        load_package(path)
    reason = str(caught.value)
    for part in expected:
        assert part in reason


def test_scan_keeps_good_packages_beside_a_corrupt_manifest(tmp_path: Path, make_plugin: MakePlugin) -> None:
    make_plugin(tmp_path, "bad-kit", package="{not json")
    make_plugin(tmp_path, "good-kit")
    (tmp_path / "no-manifest").mkdir()
    (tmp_path / "stray-file").write_text("not a package\n")

    results: dict[str, Any] = dict(scan(tmp_path))

    assert sorted(results) == ["bad-kit", "good-kit"]
    assert isinstance(results["bad-kit"], PackageError)
    assert "package.json" in str(results["bad-kit"])
    assert isinstance(results["good-kit"], PluginPackage)
    assert results["good-kit"].id == "good-kit"


def test_scan_missing_directory_is_empty(tmp_path: Path) -> None:
    assert list(scan(tmp_path / "absent")) == []
