"""Registration of the built-in trash kinds with the kernel registry."""

from __future__ import annotations

from app.kernel.trash_registry import TrashKindSpec, register_trash_kind

BUILTIN_TRASH_KINDS: tuple[TrashKindSpec, ...] = (
    TrashKindSpec("note", "note_trash", "task_id"),
    TrashKindSpec("plugin_document", "plugin_documents", "id", "name"),
    TrashKindSpec("folder", "note_folders", "id", "name", kind_value="note"),
    TrashKindSpec("paper_folder", "note_folders", "id", "name", kind_value="paper"),
    TrashKindSpec("course", "courses", "id", "name"),
    TrashKindSpec("study_branch", "study_branch_trash", "id", "name"),
    TrashKindSpec("conversation", "chat_conversations", "id", "title"),
    TrashKindSpec("endpoint", "llm_provider_configs", "provider_id", "display_name"),
    TrashKindSpec(
        "knowledge_merge", "knowledge_changes", "id", "name", keeps_updated_at=True, kind_value="merge"
    ),
    # Purging a point cascades to its trashed relations, so count and purge each relation first.
    TrashKindSpec("knowledge_relation", "knowledge_relation_trash", "id", "name", keeps_updated_at=True),
    TrashKindSpec("knowledge_point", "knowledge_points", "id", "term", keeps_updated_at=True),
    TrashKindSpec(
        "cheatsheet", "artifact_trash", "item_id", "name", kind_value="cheatsheet", marker=True, artifact=True
    ),
    TrashKindSpec(
        "explanation", "artifact_trash", "item_id", "name", kind_value="explanation", marker=True, artifact=True
    ),
    TrashKindSpec(
        "translation", "artifact_trash", "item_id", "name", kind_value="translation", marker=True, artifact=True
    ),
    TrashKindSpec(
        "material", "artifact_trash", "item_id", "name", kind_value="material", marker=True, artifact=True
    ),
    TrashKindSpec("paper", "artifact_trash", "item_id", "name", kind_value="paper", marker=True, artifact=True),
)


def register_builtin_trash_kinds() -> None:
    for spec in BUILTIN_TRASH_KINDS:
        register_trash_kind(spec)
