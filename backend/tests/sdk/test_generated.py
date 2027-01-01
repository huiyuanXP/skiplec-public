import json
import re
from dataclasses import replace
from pathlib import Path

from skiplec_sdk import operations_gen

from app.kernel import operations
from scripts.export_sdk import build_contract, generate_python, render_contract

SDK = Path(__file__).resolve().parents[3] / "sdk"
DRIFT = "Operation registry changed; run: pnpm sdk:generate"


def assert_current():
    contract = build_contract()
    assert (SDK / "operations.json").read_bytes() == render_contract(contract).encode(), DRIFT
    assert (SDK / "python/skiplec_sdk/operations_gen.py").read_bytes() == generate_python(contract).encode(), DRIFT


def test_generated_files_are_current():
    assert_current()


def test_contract_preserves_catalog_and_resolves_names():
    contract = build_contract()
    expected = [
        {k: v for k, v in op.items() if k not in ("output_schema", "plugin")}
        for op in operations.describe_operations()
    ]
    assert contract["operations"] == expected
    types = contract["types"]
    assert types["required"] == list(types["properties"]) == [op["name"] for op in expected]
    assert operations_gen.JOB_OPERATIONS == {op["name"] for op in expected if op["mode"] == "job"}
    defs = types["$defs"]
    assert {
        "KnowledgeOperationsPointResponse",
        "ProgressRoutesPointResponse",
        "SchemasSourceItem",
        "ModelsSourceItem",
    } <= defs.keys()
    for name, model in defs.items():
        assert re.fullmatch(r"[A-Za-z][A-Za-z0-9]*", name)
        assert model["title"] == name
        assert all("title" not in field for field in model.get("properties", {}).values())
    for name in re.findall(r'"\$ref": "#/\$defs/([^"]+)"', json.dumps(types)):
        assert name in defs


class SharedModel(operations.OperationInput):
    value: int = 1


def test_shared_model_has_distinct_wire_types(monkeypatch):
    extra = replace(operations._registry["job.get"], name="test.shared", input=SharedModel, output=SharedModel)
    monkeypatch.setitem(operations._registry, extra.name, extra)
    types = build_contract()["types"]
    assert types["properties"][extra.name]["properties"] == {
        "input": {"$ref": "#/$defs/SharedModelInput"},
        "output": {"$ref": "#/$defs/SharedModelOutput"},
    }
    assert not types["$defs"]["SharedModelInput"].get("required")
    assert types["$defs"]["SharedModelOutput"]["required"] == ["value"]
