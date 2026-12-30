#!/usr/bin/env python3
"""Regenerate ``backend/app/llm/model_prices.json`` from LiteLLM's price table.

Usage:
    uv run --with 'httpx[http2]' python scripts/update_model_prices.py
    uv run --with 'httpx[http2]' python scripts/update_model_prices.py --source prices.json

Only chat/responses models with a bare name and positive input and output prices
are kept: a zero price in LiteLLM is a placeholder, and the gateway treats a model
without a price as unavailable on the platform Endpoint.
"""

from __future__ import annotations

import argparse
import json
from pathlib import Path
from typing import Any

SOURCE_URL = "https://raw.githubusercontent.com/BerriAI/litellm/main/model_prices_and_context_window.json"
OUTPUT = Path(__file__).resolve().parents[1] / "backend" / "app" / "llm" / "model_prices.json"
# Long-context thresholds LiteLLM publishes as ``*_above_<N>k_tokens`` fields.
TIER_THRESHOLDS_K = (100, 200, 272)
FIELDS = {
    "input": "input_cost_per_token",
    "output": "output_cost_per_token",
    "cache_read": "cache_read_input_token_cost",
    "cache_write": "cache_creation_input_token_cost",
}


def _per_million(value: Any) -> float | None:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return None
    return round(float(value) * 1_000_000, 8)


def _rates(entry: dict[str, Any], suffix: str = "") -> dict[str, float]:
    rates = {}
    for key, field in FIELDS.items():
        rate = _per_million(entry.get(field + suffix))
        if rate is not None:
            rates[key] = rate
    return rates


def convert(table: dict[str, Any]) -> dict[str, dict[str, Any]]:
    models: dict[str, dict[str, Any]] = {}
    for name, entry in table.items():
        if name == "sample_spec" or "/" in name or not isinstance(entry, dict):
            continue
        if entry.get("mode") not in ("chat", "responses"):
            continue
        price: dict[str, Any] = _rates(entry)
        if price.get("input", 0) <= 0 or price.get("output", 0) <= 0:
            continue
        tiers = []
        for threshold in TIER_THRESHOLDS_K:
            rates = _rates(entry, f"_above_{threshold}k_tokens")
            if rates:
                tiers.append({"above": threshold * 1000, **rates})
        if tiers:
            price["tiers"] = tiers
        models[name] = price
    return dict(sorted(models.items()))


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--source", help="read a downloaded LiteLLM JSON file instead of fetching it")
    args = parser.parse_args()
    if args.source:
        table = json.loads(Path(args.source).read_text(encoding="utf-8"))
    else:
        import httpx

        with httpx.Client(http2=True, timeout=60.0) as client:
            response = client.get(SOURCE_URL)
            response.raise_for_status()
            table = response.json()
    models = convert(table)
    lines = ",\n".join(f"  {json.dumps(name)}: {json.dumps(price)}" for name, price in models.items())
    OUTPUT.write_text(
        f'{{\n"source": {json.dumps(SOURCE_URL)},\n"unit": "USD per 1M tokens",\n"models": {{\n{lines}\n}}\n}}\n',
        encoding="utf-8",
    )
    print(f"wrote {len(models)} models to {OUTPUT}")


if __name__ == "__main__":
    main()
