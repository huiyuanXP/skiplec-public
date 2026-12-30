"""Token usage and cost for model and agent calls."""

from typing import Any

from pydantic import BaseModel

from app.llm.pricing import usage_cost


class Usage(BaseModel):
    input_tokens: int = 0
    output_tokens: int = 0
    cache_read_tokens: int = 0
    cache_write_tokens: int = 0
    cost_usd: float = 0.0

    @classmethod
    def from_provider(cls, model: str, usage: dict[str, Any]) -> "Usage":
        """Price one call's usage payload.

        Accepts the chat-completions shape (``prompt_tokens`` includes cached tokens,
        reported as ``prompt_tokens_details.cached_tokens`` or the streamed
        ``cached_tokens``, and writes as ``prompt_tokens_details.cache_write_tokens``)
        and the Anthropic shape (``input_tokens`` excludes
        ``cache_read_input_tokens`` / ``cache_creation_input_tokens``).
        """
        prompt_tokens = usage.get("prompt_tokens")
        if prompt_tokens is not None:
            details = usage.get("prompt_tokens_details") or {}
            cache_read = int(details.get("cached_tokens") or usage.get("cached_tokens") or 0)
            cache_write = int(details.get("cache_write_tokens") or details.get("cached_creation_tokens") or 0)
            input_tokens = int(prompt_tokens) - cache_read - cache_write
            output_tokens = int(usage.get("completion_tokens") or 0)
        else:
            cache_read = int(usage.get("cache_read_input_tokens") or 0)
            cache_write = int(usage.get("cache_creation_input_tokens") or 0)
            input_tokens = int(usage.get("input_tokens") or 0)
            output_tokens = int(usage.get("output_tokens") or 0)
        return cls(
            input_tokens=input_tokens,
            output_tokens=output_tokens,
            cache_read_tokens=cache_read,
            cache_write_tokens=cache_write,
            cost_usd=usage_cost(model, input_tokens, output_tokens, cache_read, cache_write),
        )

    @classmethod
    def from_agent(cls, model: str, raw: dict[str, Any]) -> "Usage":
        """Price the ``usage`` block returned by the Node agent CLI (``agents/runtime/node/cli.ts``)."""
        return cls.from_provider(
            model,
            {
                "input_tokens": raw.get("input_tokens", 0),
                "output_tokens": raw.get("output_tokens", 0),
                "cache_read_input_tokens": raw.get("cache_read_tokens", 0),
                "cache_creation_input_tokens": raw.get("cache_write_tokens", 0),
            },
        )

    @property
    def total_tokens(self) -> int:
        return self.input_tokens + self.output_tokens + self.cache_read_tokens + self.cache_write_tokens

    def __add__(self, other: "Usage") -> "Usage":
        return Usage(
            input_tokens=self.input_tokens + other.input_tokens,
            output_tokens=self.output_tokens + other.output_tokens,
            cache_read_tokens=self.cache_read_tokens + other.cache_read_tokens,
            cache_write_tokens=self.cache_write_tokens + other.cache_write_tokens,
            cost_usd=self.cost_usd + other.cost_usd,
        )
