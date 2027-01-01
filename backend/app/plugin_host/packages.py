"""Inspect first-party plugin metadata without importing plugin code."""

from collections.abc import Iterator
from dataclasses import dataclass
from pathlib import Path
from typing import Annotated, Self, TypeVar

from pydantic import BaseModel, ConfigDict, Field, ValidationError, model_validator
from semantic_version import NpmSpec, Version

from app.core.version import SKIPLEC_VERSION
from app.kernel.plugin_registry import valid_id


class PackageError(ValueError):
    """A package problem that can be shown in plugin settings."""


@dataclass(frozen=True)
class PluginPackage:
    id: str
    root: Path
    version: str
    permissions: frozenset[str]
    default_enabled: bool
    text: dict[str, dict[str, str]]
    module: str | None


class _Fields(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)


class _Client(_Fields):
    entry: str = Field(pattern=r"\S")


class _Server(_Fields):
    module: str

    @model_validator(mode="before")
    @classmethod
    def check_transport(cls, value: object) -> object:
        if isinstance(value, dict) and ("command" in value or "url" in value):
            raise ValueError("Only server.module is supported in this version of Skiplec")
        return value


class _Network(_Fields):
    allowed_domains: list[str] = Field(alias="allowedDomains")


class _Manifest(_Fields):
    manifest_version: int = Field(alias="manifestVersion", ge=1, le=1)
    client: _Client | None = None
    server: _Server | None = None
    permissions: list[Annotated[str, Field(pattern=r"^[a-z_]+:[a-z]+$")]] = Field(default_factory=list)
    network: _Network | None = None
    default_enabled: bool = Field(True, alias="defaultEnabled")

    @model_validator(mode="after")
    def check_entries(self) -> Self:
        for key in ("client", "server", "network"):
            if key in self.model_fields_set and getattr(self, key) is None:
                raise ValueError(f"{key} must be an object")
        if self.client is None and self.server is None:
            raise ValueError("Specify at least one of client or server")
        return self


class _Engines(BaseModel):
    skiplec: str


class _Package(BaseModel):
    name: str = Field(pattern=r"\S")
    version: str
    engines: _Engines
    skiplec: _Manifest


class _Locale(_Fields):
    title: str
    description: str = ""
    details: str = ""


def _check_versions(package: _Package) -> None:
    try:
        version = Version(package.version)
    except ValueError as exc:
        raise PackageError(f"Invalid SemVer version {package.version!r}") from exc
    if str(version) != package.version:
        raise PackageError(f"Invalid SemVer version {package.version!r}")

    required = package.engines.skiplec
    try:
        compatible = Version(SKIPLEC_VERSION) in NpmSpec(required)
    except (ValueError, AttributeError) as exc:
        # NpmSpec raises AttributeError for malformed hyphen ranges.
        raise PackageError(f"Invalid engines.skiplec range {required!r} (running {SKIPLEC_VERSION})") from exc
    if not compatible:
        raise PackageError(f"engines.skiplec requires {required!r}, running {SKIPLEC_VERSION}")


def _inside(root: Path, path: Path) -> Path:
    if not path.resolve().is_relative_to(root):
        raise PackageError(f"{path.relative_to(root)} points outside the plugin directory")
    return path


_Model = TypeVar("_Model", bound=BaseModel)


def _read(root: Path, path: Path, model: type[_Model]) -> _Model:
    try:
        return model.model_validate_json(_inside(root, path).read_bytes())
    except ValidationError as exc:
        error = exc.errors(include_input=False)[0]
        field = ".".join(map(str, error["loc"]))
        location = f"{path.relative_to(root)} {field}".rstrip()
        raise PackageError(f"{location}: {error['msg']}") from exc


def _locales(root: Path) -> dict[str, dict[str, str]]:
    directory = _inside(root, root / "locale")
    if not directory.is_dir():
        raise PackageError("Missing locale/en.json")
    text = {
        path.stem: _read(root, path, _Locale).model_dump(exclude_unset=True)
        for path in sorted(directory.iterdir())
        if path.suffix == ".json"
    }
    if "en" not in text:
        raise PackageError("Missing locale/en.json")
    return text


def _check_module(root: Path, module: str) -> None:
    if not module.startswith("skiplec_plugin_") or not module.isidentifier():
        raise PackageError("server.module must be a single Python identifier starting with skiplec_plugin_")
    server = root / "server"
    source = _inside(root, server / f"{module}.py")
    initializer = _inside(root, server / module / "__init__.py")
    if not (source.is_file() or initializer.is_file()):
        raise PackageError(f"Missing server/{module}.py or server/{module}/__init__.py")


def load_package(root: Path) -> PluginPackage:
    if not valid_id(root.name):
        raise PackageError(f"Invalid plugin id {root.name!r} (use lowercase kebab-case, up to 64 characters)")
    try:
        if root.is_symlink():
            raise PackageError("The plugin directory must not be a symbolic link")
        root = root.resolve()
        package = _read(root, root / "package.json", _Package)
        _check_versions(package)
        manifest = package.skiplec
        module = manifest.server.module if manifest.server else None
        if module is not None:
            _check_module(root, module)
        return PluginPackage(
            id=root.name,
            root=root,
            version=package.version,
            permissions=frozenset(manifest.permissions),
            default_enabled=manifest.default_enabled,
            text=_locales(root),
            module=module,
        )
    except (OSError, RuntimeError) as exc:
        raise PackageError(f"Cannot read plugin {root.name}: {exc}") from exc


def scan(directory: Path) -> Iterator[tuple[str, PluginPackage | PackageError]]:
    if not directory.is_dir():
        return
    for root in sorted(directory.iterdir()):
        try:
            # A broken manifest symlink still identifies a package that needs repair.
            (root / "package.json").lstat()
        except (FileNotFoundError, NotADirectoryError):
            continue
        except OSError as exc:
            yield root.name, PackageError(f"Cannot inspect plugin {root.name}: {exc}")
            continue
        try:
            yield root.name, load_package(root)
        except PackageError as exc:
            yield root.name, exc
