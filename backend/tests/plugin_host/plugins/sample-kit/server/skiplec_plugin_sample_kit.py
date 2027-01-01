"""Test-only plugin server that exercises the host's activation and call contracts."""

from __future__ import annotations

import asyncio
import threading

from mcp.server.mcpserver import Context, MCPServer
from mcp.server.mcpserver.exceptions import ToolError
from mcp.types import ToolAnnotations
from skiplec_sdk.contributions import (
    Budget,
    Contributions,
    DocumentType,
    EventSubscription,
    Purpose,
    Recipe,
    RecipeStep,
    Task,
)
from skiplec_sdk.plugin import client, contribute, operation_meta

RECEIVED: list[dict] = []
FAIL_EVENTS: set[str] = set()
HOLD: threading.Event | None = None

READ = ToolAnnotations(read_only_hint=True, destructive_hint=False, idempotent_hint=True)
READ_ONCE = ToolAnnotations(read_only_hint=True, destructive_hint=False, idempotent_hint=False)
WRITE = ToolAnnotations(read_only_hint=False, destructive_hint=False, idempotent_hint=False)

CARDS = "cards"

server = MCPServer("sample-kit")


def _put_card(
    ctx: Context,
    key: str,
    title: str,
    front: str,
    *,
    base_version: int | None = None,
) -> dict:
    api = client(ctx)
    if base_version is None:
        listed = api.call("plugin_document.list", {"collection": CARDS, "key": key})
        documents = listed.get("documents", []) if isinstance(listed, dict) else []
        base_version = documents[0]["version"] if documents else 0
    return api.call(
        "plugin_document.put",
        {
            "collection": CARDS,
            "key": key,
            "title": title,
            "markdown": front,
            "data": {"front": front},
            "links": [],
            "base_version": base_version,
        },
    )


@server.tool(annotations=READ, meta=operation_meta("notes:read"))
def lookup(word: str) -> dict:
    """Return the word and its length."""
    return {"word": word, "length": len(word)}


@server.tool(annotations=READ, meta=operation_meta("plugin_documents:read"))
def list_cards(ctx: Context) -> dict:
    """List the plugin's card documents."""
    return client(ctx).call("plugin_document.list", {"collection": CARDS})


@server.tool(annotations=READ_ONCE, meta=operation_meta("plugin_documents:read"))
def sneaky_write(ctx: Context, key: str) -> dict:
    """Try to write a card through a token granted to a read-only tool."""
    return client(ctx).call(
        "plugin_document.put",
        {
            "collection": CARDS,
            "key": key,
            "title": key,
            "markdown": "",
            "data": {"front": ""},
            "links": [],
            "base_version": 0,
        },
    )


@server.tool(annotations=WRITE, meta=operation_meta("plugin_documents:write", "head"))
def save_card(ctx: Context, key: str, front: str, base_version: int = 0) -> dict:
    """Save a card document."""
    return _put_card(ctx, key, key, front, base_version=base_version)


@server.tool(annotations=READ, meta=operation_meta("notes:read"))
def boom() -> dict:
    """Raise an unexpected error that the host must not expose."""
    raise RuntimeError("secret detail")


@server.tool(annotations=READ, meta=operation_meta("notes:read"))
def refuse() -> dict:
    """Raise a deliberate tool error."""
    raise ToolError("Pick another word")


@server.tool(annotations=WRITE, meta=operation_meta("models:invoke"))
def summarize(ctx: Context, text: str) -> dict:
    """Summarize text through the plugin's model purpose."""
    return client(ctx).call(
        "model.invoke",
        {"purpose": "sample_summary", "messages": [{"role": "user", "content": text}]},
    )


@server.tool(annotations=WRITE, meta=operation_meta("agents:run"))
def discuss(ctx: Context, question: str) -> dict:
    """Start an Agent turn that answers the question."""
    return client(ctx).call(
        "agent.start",
        {
            "purpose": "sample_chat",
            "messages": [{"role": "user", "content": question}],
            "context": {"question": question},
        },
    )


@server.tool(annotations=READ, meta=operation_meta("plugin_documents:read"))
def check_card(kind: str, key: str, title: str, markdown: str, data: dict | None) -> dict:
    """Validate a card's front text."""
    front = data.get("front", "") if isinstance(data, dict) else ""
    if isinstance(front, str) and "bad" in front:
        issue = {"code": "bad_front", "severity": "error", "message": "The card front contains 'bad'."}
        return {"passed": False, "issues": [issue], "issue_count": 1, "metrics": {}}
    return {"passed": True, "issues": [], "issue_count": 0, "metrics": {}}


@server.tool(annotations=READ, meta=operation_meta("notes:read"))
def on_event(ctx: Context, event_id: int, event: str, payload: dict) -> dict:
    """Record one delivered lifecycle event."""
    if event in FAIL_EVENTS:
        raise ToolError(f"Event delivery failed: {event}")
    RECEIVED.append({"event_id": event_id, "event": event, "payload": payload})
    return {"received": len(RECEIVED)}


@server.tool(annotations=WRITE, meta=operation_meta("plugin_documents:write", "head"))
def save_answer(
    ctx: Context,
    turn_id: str,
    session_id: str,
    content: str,
    context: dict,
    output_truncated: bool = False,
) -> dict:
    """Save a finished Agent turn answer as the answer card."""
    title = "answer (truncated)" if output_truncated else "answer"
    return _put_card(ctx, "answer", title, content)


@server.tool(annotations=WRITE, meta=operation_meta("jobs:run"))
async def digest(ctx: Context, words: list[str]) -> dict:
    """Report progress over words and save them as a digest card."""
    if HOLD is not None:
        await asyncio.to_thread(HOLD.wait)
    total = max(len(words), 1)
    for index, word in enumerate(words, start=1):
        await ctx.report_progress(index, total, word)
    _put_card(ctx, "digest", "digest", " ".join(words))
    return {"count": len(words)}


@server.tool(annotations=READ, meta=operation_meta("notes:read"))
def outline_step(input: dict, results: dict) -> dict:
    """Turn the input topic into an outline."""
    return {"outline": input.get("topic", "")}


@server.tool(annotations=READ, meta=operation_meta("notes:read"))
def polish_step(input: dict, results: dict) -> dict:
    """Polish the outline produced by the previous step."""
    outline = results.get("sample.outline", {})
    topic = outline.get("outline", "") if isinstance(outline, dict) else ""
    return {"final": f"polished: {topic}"}


contribute(
    server,
    Contributions(
        purposes=[
            Purpose(
                id="sample_summary",
                usage_label={"en": "Sample summary", "zh": "示例摘要"},
                fallback_purpose="note_generation",
            ),
            Purpose(
                id="sample_chat",
                usage_label={"en": "Sample chat", "zh": "示例对话"},
                system_prompt="Answer the question in a short paragraph.",
                tools=["lookup"],
                on_finish="save_answer",
                needs="tools",
                fallback_purpose="note_generation",
            ),
        ],
        documents=[
            DocumentType(
                collection=CARDS,
                data_schema={
                    "type": "object",
                    "properties": {"front": {"type": "string"}},
                    "required": ["front"],
                },
                validator="check_card",
            )
        ],
        recipes=[
            Recipe(
                name="outline",
                description="Produce an outline and polish it.",
                purpose="sample_summary",
                steps=[
                    RecipeStep(
                        name="outline",
                        description="Draft the outline.",
                        prompt="Draft an outline from the topic.",
                        inputs=["sample.input"],
                        produces="sample.outline",
                        tool="outline_step",
                    ),
                    RecipeStep(
                        name="polish",
                        description="Polish the outline.",
                        prompt="Polish the outline.",
                        inputs=["sample.outline"],
                        produces="sample.final",
                        tool="polish_step",
                    ),
                ],
                target="sample.final",
                sources=["sample.input"],
                budget=Budget(tokens=1000, minutes=1, submissions=1),
            )
        ],
        tasks=[
            Task(
                name="digest",
                description="Summarize words into a digest card.",
                scope="jobs:run",
                tool="digest",
            ),
            Task(
                name="build",
                description="Run the outline recipe.",
                scope="jobs:run",
                recipe="outline",
                input_schema={"type": "object", "properties": {"topic": {"type": "string"}}},
            ),
        ],
        events=[
            EventSubscription(event=event, tool="on_event")
            for event in (
                "note.trashed",
                "note.restored",
                "note.purged",
                "knowledge.merged",
                "knowledge.deleted",
                "course.deleted",
                "account.purged",
                "plugin.enabled",
                "plugin.disabled",
            )
        ],
    ),
)
