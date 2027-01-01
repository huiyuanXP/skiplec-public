"""Reference plugin: suggest study questions for a note and let an Agent answer them.

Shows reading a note, calling a model, saving versioned linked documents and a
finished Agent turn saved by its ``on_finish`` handler.
"""

from __future__ import annotations

from uuid import uuid4

from mcp.server.mcpserver import Context, MCPServer
from mcp.server.mcpserver.exceptions import ToolError
from mcp.types import ToolAnnotations
from skiplec_sdk.contributions import Contributions, DocumentType, Purpose
from skiplec_sdk.plugin import client, contribute, operation_meta

# Generated notes use this file name; copied and imported notes have their own.
NOTE_FILE = "note.md"
TITLE_LIMIT = 256
# Largest page source.document_context returns.
NOTE_PAGE_CHARS = 19500
QUESTION_SCHEMA = {
    "type": "object",
    "properties": {"questions": {"type": "array", "items": {"type": "string"}}},
    "required": ["questions"],
}
READ = ToolAnnotations(read_only_hint=True, destructive_hint=False, idempotent_hint=True)
WRITE = ToolAnnotations(read_only_hint=False, destructive_hint=False)

server = MCPServer("example")


def _clip_title(text: str) -> str:
    """Fit text into the document title limit, ending with an ellipsis when clipped."""
    return text if len(text) <= TITLE_LIMIT else text[: TITLE_LIMIT - 1] + "…"


def _quote(text: str) -> str:
    """Render text as a Markdown blockquote, one line at a time."""
    return "\n".join(f"> {line}" for line in text.splitlines())


def _save(
    ctx: Context,
    collection: str,
    key: str | None,
    title: str,
    markdown: str,
    data: dict | None,
    links: list[str],
) -> dict:
    """Create the document or replace the version this plugin last read.

    With ``key`` None, the newest visible document linked to ``links[0]`` is
    updated, or a fresh key starts one, so a deleted document does not block saving.
    """
    api = client(ctx)
    where = {"link": links[0]} if key is None else {"key": key}
    documents = api.call("plugin_document.list", {"collection": collection, "limit": 1, **where})["documents"]
    base_version = documents[0]["version"] if documents else 0
    if key is None:
        key = documents[0]["key"] if documents else uuid4().hex
    return api.call(
        "plugin_document.put",
        {
            "collection": collection,
            "key": key,
            "title": _clip_title(title),
            "markdown": markdown,
            "data": data,
            "links": links,
            "base_version": base_version,
        },
    )


@server.tool(annotations=READ, meta=operation_meta("plugin_documents:read"))
def list_questions(ctx: Context, note_id: str) -> dict:
    """List this plugin's documents linked to the note, with question text included."""
    api = client(ctx)
    # The plugin token scopes the list to the calling plugin's own documents.
    listed = api.call("plugin_document.list", {"link": f"note:{note_id}"})
    for document in listed["documents"]:
        if document["collection"] == "questions":
            document["markdown"] = api.call("plugin_document.get", {"document_id": document["id"]})["markdown"]
    return listed


def _note_text(ctx: Context, note_id: str, note_file: str) -> str:
    """Read the note's Markdown body so a turn without a bound workspace can read it."""
    # The plugin reads the note itself because the Agent turn has no workspace bound:
    # source.document_context called by the Agent fails the workspace check. A missing
    # or foreign note raises the kernel's not_found error before a model is called.
    scope = {"kind": "html_note", "task_id": note_id, "file_name": note_file}
    api = client(ctx)
    chunks: list[str] = []
    offset = 0
    while True:
        page = api.call(
            "source.document_context",
            {"resource_scope": scope, "sources": ["markdown"], "max_chars": NOTE_PAGE_CHARS, "offset": offset},
        )
        chunks.append(page["content"])
        if not page.get("truncated"):
            break
        offset = page["next_offset"]
    text = "".join(chunks)
    if not text.strip():
        raise ToolError("This note has no text yet")
    return text


@server.tool(annotations=WRITE, meta=operation_meta("plugin_documents:write", "head"))
def suggest_questions(ctx: Context, note_id: str, note_title: str, note_file: str = NOTE_FILE) -> dict:
    """Generate questions from the note with the model and save them linked to the note."""
    note = _note_text(ctx, note_id, note_file)
    reply = client(ctx).call(
        "model.invoke",
        {
            "purpose": "example_questions",
            "messages": [
                {
                    "role": "system",
                    "content": "Write 3 to 5 short study questions that test understanding of the note.",
                },
                {"role": "user", "content": f"Note title: {note_title}\n\n{note}"},
            ],
            "output_schema": QUESTION_SCHEMA,
        },
    )
    questions = reply["data"]["questions"]
    markdown = "\n".join(f"{index}. {question}" for index, question in enumerate(questions, 1))
    return _save(ctx, "questions", None, note_title, markdown, {"questions": questions}, [f"note:{note_id}"])


@server.tool(annotations=WRITE, meta=operation_meta("agents:run"))
def ask(ctx: Context, note_id: str, note_title: str, question: str, note_file: str = NOTE_FILE) -> dict:
    """Start an Agent turn that answers a question about the note."""
    note = _note_text(ctx, note_id, note_file)
    prompt = f"Note: {note_title}\nNote ID: {note_id}\n\n{note}\n\nQuestion: {question}"
    return client(ctx).call(
        "agent.start",
        {
            "purpose": "example_answers",
            "messages": [{"role": "user", "content": prompt}],
            "context": {"note_id": note_id, "question": question},
        },
    )


@server.tool(annotations=WRITE, meta=operation_meta("plugin_documents:write", "head"))
def save_answer(
    ctx: Context,
    turn_id: str,
    session_id: str,
    content: str,
    context: dict,
    output_truncated: bool = False,
) -> dict:
    """Save a finished Agent answer as a document linked to the note."""
    question = context["question"]
    markdown = f"{_quote(question)}\n\n{content}" if len(question) > TITLE_LIMIT else content
    return _save(ctx, "answers", turn_id, question, markdown, None, [f"note:{context['note_id']}"])


contribute(
    server,
    Contributions(
        purposes=[
            Purpose(
                id="example_questions",
                usage_label={"en": "Example questions", "zh": "示例出题"},
                needs="chat",
                fallback_purpose="note_generation",
            ),
            Purpose(
                id="example_answers",
                usage_label={"en": "Example answers", "zh": "示例回答"},
                needs="tools",
                tools=["list_questions"],
                on_finish="save_answer",
                system_prompt=(
                    "Answer the student's question using the note text in the message. "
                    "When the question mentions saved questions, for example by number, call "
                    "list_questions with the note ID from the message."
                ),
                fallback_purpose="note_generation",
            ),
        ],
        documents=[
            DocumentType(collection="questions", data_schema=QUESTION_SCHEMA),
            DocumentType(collection="answers"),
        ],
    ),
)
