"""USD price table per 1M tokens, the only source of model prices.

``model_prices.json`` is generated from LiteLLM by ``scripts/update_model_prices.py``.
A model absent from the table has no price: the gateway refuses it on the platform
Endpoint, and cost manifests record it as 0.
"""

import json
from functools import cache
from pathlib import Path
from typing import Any, NamedTuple

_PRICE_FILE = Path(__file__).with_name("model_prices.json")


class ModelPrice(NamedTuple):
    input: float
    output: float
    cache_read: float
    cache_write: float


# Endpoints this project operates itself; LiteLLM does not list them.
_SELF_OPERATED_PRICES: dict[str, ModelPrice] = {
    "qwen3.8:27b": ModelPrice(0.0, 0.0, 0.0, 0.0),
    "whisper-large-v3": ModelPrice(0.0, 0.0, 0.0, 0.0),
}


@cache
def _table() -> dict[str, dict[str, Any]]:
    return json.loads(_PRICE_FILE.read_text(encoding="utf-8"))["models"]


def model_price(model: str, prompt_tokens: int = 0) -> ModelPrice | None:
    """Price of one call to ``model``, or None when the model has no price.

    ``prompt_tokens`` is the whole prompt including cached tokens; it selects the
    long-context tier. Missing cache rates fall back to the input rate.
    """
    own = _SELF_OPERATED_PRICES.get(model)
    if own is not None:
        return own
    entry = _table().get(model)
    if entry is None:
        return None
    rates = dict(entry)
    for tier in entry.get("tiers", ()):
        if prompt_tokens > tier["above"]:
            rates.update(tier)
    return ModelPrice(
        input=rates["input"],
        output=rates["output"],
        cache_read=rates.get("cache_read", rates["input"]),
        cache_write=rates.get("cache_write", rates["input"]),
    )


def usage_cost(
    model: str,
    input_tokens: int = 0,
    output_tokens: int = 0,
    cache_read_tokens: int = 0,
    cache_write_tokens: int = 0,
) -> float:
    """Cost in USD; input_tokens excludes cached tokens. Unpriced models cost 0."""
    price = model_price(model, input_tokens + cache_read_tokens + cache_write_tokens)
    if price is None:
        return 0.0
    return (
        input_tokens * price.input
        + output_tokens * price.output
        + cache_read_tokens * price.cache_read
        + cache_write_tokens * price.cache_write
    ) / 1_000_000
