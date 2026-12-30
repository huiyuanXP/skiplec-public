"""Render the current message branch of a conversation as a Markdown note."""

from __future__ import annotations

from dataclasses import dataclass
from datetime import datetime

from app.notes.note_helpers import _sanitize_note_filename


class BranchExportError(ValueError):
    """The requested branch leaf cannot be exported."""


@dataclass(frozen=True)
class BranchExport:
    """A rendered branch and the title it becomes as a file or a note."""

    title: str
    file_name: str
    content: str


def _clean_title(value: str | None) -> str:
    title = (value or "").replace("\r", " ").replace("\n", " ").strip()
    return title or "New Chat"


def _message_order(message) -> tuple[datetime, str]:
    return (message.created_at, message.id)


def branch_path(messages, leaf_id: str | None):
    """The root-to-leaf path of `leaf_id`; without a leaf, the newest leaf of the tree."""
    if not messages:
        raise BranchExportError("Conversation has no messages")
    by_id = {message.id: message for message in messages}
    if leaf_id is not None:
        leaf = by_id.get(leaf_id)
        if leaf is None:
            raise BranchExportError("Branch leaf is not in this conversation")
    else:
        parents = {message.parent_id for message in messages if message.parent_id}
        leaves = [message for message in messages if message.id not in parents]
        leaf = max(leaves or messages, key=_message_order)

    path = []
    seen: set[str] = set()
    current = leaf
    while current is not None:
        if current.id in seen:
            raise BranchExportError("Message branch has a cycle")
        seen.add(current.id)
        path.append(current)
        if not current.parent_id:
            break
        current = by_id.get(current.parent_id)
    path.reverse()
    return path


def _quote(text: str) -> str:
    lines = text.splitlines() or [""]
    return "\n".join(f"> {line}" if line else ">" for line in lines)


def render_branch_markdown(conversation, messages, leaf_id: str | None = None) -> BranchExport:
    """Render only the messages on `leaf_id`'s branch; sibling branches stay out."""
    title = _clean_title(getattr(conversation, "title", None))
    path = branch_path(messages, leaf_id)
    lines = [f"# {title}", ""]
    sections = [message for message in path if (message.content or "").strip()]
    for index, message in enumerate(sections):
        if index:
            lines.extend(["", "---", ""])
        lines.append("## User" if message.role == "user" else "## Assistant")
        lines.append("")
        quoted = getattr(message, "quoted_text", None) if message.role == "user" else None
        if quoted:
            lines.append(_quote(quoted))
            lines.append("")
        lines.append(message.content.strip())
        lines.append("")
    content = "\n".join(lines).rstrip() + "\n"
    return BranchExport(title=title, file_name=_sanitize_note_filename(title), content=content)
