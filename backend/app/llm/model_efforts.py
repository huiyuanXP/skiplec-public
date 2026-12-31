"""Thinking effort levels each model accepts, generated from OpenRouter's model list.

``model_efforts.json`` is written by ``scripts/update_model_efforts.py``. A model
absent from the table has no declared efforts: callers offer only the default and
send no effort parameter.
"""

import json
import re
from functools import cache
from pathlib import Path

EFFORT_ORDER = ("none", "minimal", "low", "medium", "high", "xhigh", "max")

_EFFORTS_FILE = Path(__file__).with_name("model_efforts.json")
_DATE_SUFFIX = re.compile(r"-[0-9]{8}$")


def normalize_model(model: str) -> str:
    """Lookup key for ``model``: bare lowercase name with dots and colons as hyphens."""
    name = model.strip().lower().rsplit("/", 1)[-1]
    return name.replace(".", "-").replace(":", "-")


@cache
def _table() -> dict[str, list[str]]:
    return json.loads(_EFFORTS_FILE.read_text(encoding="utf-8"))["models"]


def supported_efforts(model: str) -> tuple[str, ...]:
    """Effort levels ``model`` supports, weakest first; empty when the model is unknown."""
    table = _table()
    name = normalize_model(model)
    efforts = table.get(name)
    if efforts is None:
        efforts = table.get(_DATE_SUFFIX.sub("", name))
    if efforts is None:
        return ()
    return tuple(efforts)
