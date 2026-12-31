#!/usr/bin/env python3
"""Regenerate ``backend/app/llm/model_efforts.json`` from OpenRouter's model list.

Usage:
    uv run --with 'httpx[http2]' python scripts/update_model_efforts.py
    uv run --with 'httpx[http2]' python scripts/update_model_efforts.py --source models.json

Each entry lists the thinking efforts its model accepts, weakest first. Variants
(ids with ``:``) and ``~`` aliases are skipped. A dated model id such as
``deepseek-v4.1-flash-1214`` also registers its undated base name; when several
dated ids share a base name, the newest ``created`` wins.
"""

from __future__ import annotations

import argparse
import json
import re
import sys
from pathlib import Path
from typing import Any

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "backend"))

from app.llm.model_efforts import EFFORT_ORDER, normalize_model  # noqa: E402

SOURCE_URL = "https://openrouter.ai/api/v1/models"
OUTPUT = ROOT / "backend" / "app" / "llm" / "model_efforts.json"
DATE_SUFFIX = re.compile(r"-(?:[0-9]{8}|[0-9]{4})$")


def _registered_names(model_id: str) -> tuple[str, ...]:
    name = normalize_model(model_id)
    base = DATE_SUFFIX.sub("", name)
    if base != name:
        return (name, base)
    return (name,)


def convert(entries: list[dict[str, Any]]) -> dict[str, list[str]]:
    chosen: dict[str, tuple[float, list[str]]] = {}
    for entry in entries:
        model_id = entry.get("id")
        if not isinstance(model_id, str) or not model_id or ":" in model_id or model_id.startswith("~"):
            continue
        reasoning = entry.get("reasoning")
        efforts = reasoning.get("supported_efforts") if isinstance(reasoning, dict) else None
        if not isinstance(efforts, list) or not efforts:
            continue
        ordered = [effort for effort in EFFORT_ORDER if effort in efforts]
        if not ordered:
            continue
        created = entry.get("created")
        created = created if isinstance(created, (int, float)) else 0
        for name in _registered_names(model_id):
            current = chosen.get(name)
            if current is None or created > current[0]:
                chosen[name] = (created, ordered)
    return {name: chosen[name][1] for name in sorted(chosen)}


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--source", help="read a downloaded OpenRouter models JSON file instead of fetching it")
    args = parser.parse_args()
    if args.source:
        payload = json.loads(Path(args.source).read_text(encoding="utf-8"))
    else:
        import httpx

        with httpx.Client(http2=True, timeout=60.0) as client:
            response = client.get(SOURCE_URL)
            response.raise_for_status()
            payload = response.json()
    models = convert(payload["data"])
    lines = ",\n".join(f"  {json.dumps(name)}: {json.dumps(efforts)}" for name, efforts in models.items())
    OUTPUT.write_text(
        f'{{\n"source": {json.dumps(SOURCE_URL)},\n"models": {{\n{lines}\n}}\n}}\n',
        encoding="utf-8",
    )
    print(f"wrote {len(models)} models to {OUTPUT}")


if __name__ == "__main__":
    main()
