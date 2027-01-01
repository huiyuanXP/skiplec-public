"""Single definition of what a user's account data contains.

The export builder, account deletion and the user documentation read this registry. Every section
names the database tables, export queries, storage paths and deletion statements it covers, where
the export archive stores it, and which fields are redacted before they leave the service. The
backend-specific account/ledger deletion statements used after those rows are defined below.
"""

from __future__ import annotations

import os
from dataclasses import dataclass

# Bumped whenever the archive layout or manifest shape changes.
ACCOUNT_EXPORT_MANIFEST_VERSION = 3

# Object-storage prefixes map to logical export paths; legacy prefixes live per-owner without
# the canonical `users/` root.
OBJECT_STORAGE_MAPPINGS: tuple[tuple[str, str], ...] = (
    ("users/{username}/tasks/", "tasks/"),
    ("users/{username}/task/", "tasks/"),
    ("users/{username}/", ""),
    ("{username}/tasks/", "tasks/"),
    ("{username}/task/", "tasks/"),
)
LOCAL_STORAGE_ROOTS: tuple[tuple[str, bool], ...] = (
    ("users/{username}", False),
    ("{username}", True),
)

# Account identity and ledger rows live in schema-specific tables; the store adapters execute
# these last after the subject-owned rows from the registry.
SQLALCHEMY_ACCOUNT_DELETION_STATEMENTS: tuple[str, ...] = (
    "DELETE FROM token_transactions WHERE clerk_user_id = :subject",
    "DELETE FROM auth_users WHERE clerk_user_id = :subject",
)
DATA_API_ACCOUNT_DELETION_STATEMENTS: tuple[str, ...] = (
    "DELETE FROM runtime_tasks WHERE user_id = :user_id",
    "DELETE FROM token_transactions WHERE user_id = :user_id",
    "DELETE FROM users WHERE id = :user_id",
)


@dataclass(frozen=True, slots=True)
class ScopeQuery:
    """One account-scoped database query and where its rows appear in the export archive."""

    table: str
    document: str
    field: str
    count_key: str
    order_by: str
    where: str = "clerk_user_id = :subject"
    json_fields: tuple[str, ...] = ()
    data_api_sql: str = ""
    data_api_order_by: str = ""


@dataclass(frozen=True, slots=True)
class DataScopeSection:
    """One category of user data with its database and storage locations."""

    key: str
    label: str
    description: str
    export_format: str
    archive_paths: tuple[str, ...]
    export_queries: tuple[ScopeQuery, ...] = ()
    lifecycle_tables: tuple[str, ...] = ()
    storage_prefixes: tuple[str, ...] = ()
    redacted_fields: tuple[str, ...] = ()
    # "hard_delete" removes the data at once; "read_only" marks records the user cannot edit.
    lifecycle: str = "hard_delete"
    deletion_statements: tuple[str, ...] = ()

    @property
    def db_tables(self) -> tuple[str, ...]:
        tables = [query.table for query in self.export_queries]
        tables.extend(self.lifecycle_tables)
        return tuple(dict.fromkeys(tables))


ACCOUNT_DATA_SCOPE: tuple[DataScopeSection, ...] = (
    DataScopeSection(
        key="account",
        label="账户资料",
        description="账户身份、显示名、角色与 token 余额；account_exports 是本功能生成的导出生命周期记录，不打包进归档。",
        export_format="json",
        archive_paths=("account.json",),
        lifecycle_tables=("auth_users", "users", "account_exports"),
        deletion_statements=(
            "DELETE FROM account_exports WHERE clerk_user_id = :subject AND issuer = :issuer",
        ),
    ),
    DataScopeSection(
        key="notes",
        label="笔记",
        description="笔记 Markdown/HTML 正文、高亮标注、任务记录与废纸篓状态。",
        export_format="markdown+json",
        archive_paths=("notes/<task_id>/<note file>", "data/notes.json"),
        export_queries=(
            ScopeQuery(
                table="task_jobs",
                document="data/notes.json",
                field="tasks",
                count_key="tasks",
                order_by="created_at, id",
                where="clerk_user_id = :subject AND type <> 'account_export'",
                json_fields=("result",),
            ),
            ScopeQuery(
                table="note_trash",
                document="data/notes.json",
                field="trash",
                count_key="note_trash",
                order_by="deleted_at, task_id",
            ),
        ),
        storage_prefixes=("tasks/<task_id>/",),
        deletion_statements=(
            "DELETE FROM note_trash WHERE clerk_user_id = :subject",
            "DELETE FROM task_jobs WHERE clerk_user_id = :subject",
        ),
    ),
    DataScopeSection(
        key="artifacts",
        label="产物索引",
        description=(
            "任务与论文目录的不可变产物版本索引（版本、状态、内容引用、schema 版本、血缘与参数哈希）；"
            "派生的 .artifacts 内容目录不打包进导出，索引行在账户删除时清理。"
        ),
        export_format="json",
        archive_paths=("data/artifacts.json",),
        export_queries=(
            ScopeQuery(
                table="artifacts",
                document="data/artifacts.json",
                field="artifacts",
                count_key="artifacts",
                order_by="workspace, kind, key, version",
                where=(
                    "workspace = :user_workspace"
                    " OR substr(workspace, 1, length(:user_workspace) + 1) = :user_workspace || '/'"
                    " OR workspace = :legacy_workspace"
                    " OR substr(workspace, 1, length(:legacy_workspace) + 1) = :legacy_workspace || '/'"
                ),
                json_fields=("content_ref", "validation_report", "input_lineage"),
            ),
        ),
        lifecycle_tables=("artifact_heads", "op_records", "workspace_migrations"),
        deletion_statements=(
            "DELETE FROM workspace_migrations WHERE workspace = :user_workspace"
            " OR substr(workspace, 1, length(:user_workspace) + 1) = :user_workspace || '/'"
            " OR workspace = :legacy_workspace"
            " OR substr(workspace, 1, length(:legacy_workspace) + 1) = :legacy_workspace || '/'",
            "DELETE FROM op_records WHERE workspace = :user_workspace"
            " OR substr(workspace, 1, length(:user_workspace) + 1) = :user_workspace || '/'"
            " OR workspace = :legacy_workspace"
            " OR substr(workspace, 1, length(:legacy_workspace) + 1) = :legacy_workspace || '/'",
            "DELETE FROM artifact_heads WHERE workspace = :user_workspace"
            " OR substr(workspace, 1, length(:user_workspace) + 1) = :user_workspace || '/'"
            " OR workspace = :legacy_workspace"
            " OR substr(workspace, 1, length(:legacy_workspace) + 1) = :legacy_workspace || '/'",
            "DELETE FROM artifacts WHERE workspace = :user_workspace"
            " OR substr(workspace, 1, length(:user_workspace) + 1) = :user_workspace || '/'"
            " OR workspace = :legacy_workspace"
            " OR substr(workspace, 1, length(:legacy_workspace) + 1) = :legacy_workspace || '/'",
        ),
    ),
    DataScopeSection(
        key="plugin_documents",
        label="插件文档",
        description="插件文档的 Markdown 正文、结构化数据及其与笔记、知识点和课程的链接。",
        export_format="markdown+json",
        archive_paths=(
            "data/plugin_documents.json",
            "plugin_documents/<plugin>/<collection>/<key>.md",
            "plugin_documents/<plugin>/<collection>/<key>.json",
        ),
        export_queries=(
            ScopeQuery(
                table="plugin_documents",
                document="data/plugin_documents.json",
                field="documents",
                count_key="plugin_documents",
                order_by="kind, key",
            ),
            ScopeQuery(
                table="plugin_document_links",
                document="data/plugin_documents.json",
                field="links",
                count_key="plugin_document_links",
                order_by="document_id, target_type, target_id",
                where="document_id IN (SELECT id FROM plugin_documents WHERE clerk_user_id = :subject)",
            ),
        ),
        deletion_statements=(
            "DELETE FROM plugin_document_links WHERE document_id IN "
            "(SELECT id FROM plugin_documents WHERE clerk_user_id = :subject)",
            "DELETE FROM plugin_documents WHERE clerk_user_id = :subject",
        ),
    ),
    DataScopeSection(
        key="plugin_settings",
        label="插件设置",
        description="用户保存的插件启用状态。",
        export_format="json",
        archive_paths=("data/plugin_settings.json",),
        export_queries=(
            ScopeQuery(
                table="plugin_settings",
                document="data/plugin_settings.json",
                field="",
                count_key="plugin_settings",
                order_by="plugin_id",
            ),
        ),
        lifecycle_tables=("plugin_events",),
        deletion_statements=(
            "DELETE FROM plugin_events WHERE clerk_user_id = :subject AND event <> 'account.purged'",
            "DELETE FROM plugin_settings WHERE clerk_user_id = :subject",
        ),
    ),
    DataScopeSection(
        key="files",
        label="原始文件与附件",
        description="上传的幻灯片、录音、论文、图片附件、速查表、Vibe Study 文件与设置。",
        export_format="zip-files+json",
        archive_paths=("files/", "data/files.json"),
        export_queries=(
            ScopeQuery(
                table="artifact_trash",
                document="data/files.json",
                field="artifact_trash",
                count_key="artifact_trash",
                order_by="kind, item_id",
            ),
        ),
        storage_prefixes=tuple(
            template.replace("{username}", "<username>") for template, _ in OBJECT_STORAGE_MAPPINGS
        ),
        deletion_statements=("DELETE FROM artifact_trash WHERE clerk_user_id = :subject",),
    ),
    DataScopeSection(
        key="folders",
        label="文件夹",
        description="笔记与论文文件夹及其排序。",
        export_format="json",
        archive_paths=("data/folders.json",),
        export_queries=(
            ScopeQuery(
                table="note_folders",
                document="data/folders.json",
                field="",
                count_key="folders",
                order_by="sort_order, created_at, id",
            ),
        ),
        deletion_statements=("DELETE FROM note_folders WHERE clerk_user_id = :subject",),
    ),
    DataScopeSection(
        key="courses",
        label="课程",
        description="课程、课程先修关系与废纸篓状态。",
        export_format="json",
        archive_paths=("data/courses.json",),
        export_queries=(
            ScopeQuery(
                table="courses",
                document="data/courses.json",
                field="courses",
                count_key="courses",
                order_by="sort_order, created_at, id",
            ),
            ScopeQuery(
                table="course_prerequisites",
                document="data/courses.json",
                field="prerequisites",
                count_key="course_prerequisites",
                order_by="course_id, prerequisite_id",
                where=(
                    "course_id IN (SELECT id FROM courses WHERE clerk_user_id = :subject)"
                    " AND prerequisite_id IN (SELECT id FROM courses WHERE clerk_user_id = :subject)"
                ),
            ),
        ),
        deletion_statements=(
            "DELETE FROM course_prerequisites WHERE course_id IN "
            "(SELECT id FROM courses WHERE clerk_user_id = :subject) "
            "OR prerequisite_id IN (SELECT id FROM courses WHERE clerk_user_id = :subject)",
            "DELETE FROM courses WHERE clerk_user_id = :subject",
        ),
    ),
    DataScopeSection(
        key="knowledge",
        label="知识点与复习记录",
        description="知识点、知识点建议、笔记扫描记录、作答记录、章末小测、导入记录、改动记录、知识点关系、掌握度、阅读进度、章节进度，以及关系与学习分支的废纸篓。",
        export_format="json",
        archive_paths=("data/knowledge.json",),
        export_queries=(
            ScopeQuery(
                table="knowledge_points",
                document="data/knowledge.json",
                field="points",
                count_key="knowledge_points",
                order_by="created_at, id",
                json_fields=("aliases",),
            ),
            ScopeQuery(
                table="knowledge_suggestions",
                document="data/knowledge.json",
                field="suggestions",
                count_key="knowledge_suggestions",
                order_by="created_at, id",
                json_fields=("aliases",),
            ),
            ScopeQuery(
                table="knowledge_note_scans",
                document="data/knowledge.json",
                field="note_scans",
                count_key="knowledge_note_scans",
                order_by="task_id",
                json_fields=("seen", "meanings", "pending"),
            ),
            ScopeQuery(
                table="knowledge_answers",
                document="data/knowledge.json",
                field="answers",
                count_key="knowledge_answers",
                order_by="answered_at, id",
            ),
            ScopeQuery(
                table="knowledge_reviews",
                document="data/knowledge.json",
                field="reviews",
                count_key="knowledge_reviews",
                order_by="reviewed_at, id",
            ),
            ScopeQuery(
                table="knowledge_imports",
                document="data/knowledge.json",
                field="imports",
                count_key="knowledge_imports",
                order_by="created_at, import_id",
                json_fields=("result",),
            ),
            ScopeQuery(
                table="knowledge_changes",
                document="data/knowledge.json",
                field="changes",
                count_key="knowledge_changes",
                order_by="deleted_at, id",
                json_fields=("payload",),
            ),
            ScopeQuery(
                table="knowledge_relations",
                document="data/knowledge.json",
                field="relations",
                count_key="knowledge_relations",
                order_by="from_id, to_id, kind",
                where=(
                    "from_id IN (SELECT id FROM knowledge_points WHERE clerk_user_id = :subject)"
                    " AND to_id IN (SELECT id FROM knowledge_points WHERE clerk_user_id = :subject)"
                ),
            ),
            ScopeQuery(
                table="knowledge_relation_trash",
                document="data/knowledge.json",
                field="relation_trash",
                count_key="relation_trash",
                order_by="deleted_at, id",
            ),
            ScopeQuery(
                table="note_reading_progress",
                document="data/knowledge.json",
                field="reading_progress",
                count_key="reading_progress",
                order_by="task_id",
            ),
            ScopeQuery(
                table="note_chapter_progress",
                document="data/knowledge.json",
                field="chapter_progress",
                count_key="chapter_progress",
                order_by="task_id, chapter_index",
            ),
            ScopeQuery(
                table="note_chapter_reads",
                document="data/knowledge.json",
                field="chapter_reads",
                count_key="chapter_reads",
                order_by="task_id, read_no",
                json_fields=("outline",),
            ),
            ScopeQuery(
                table="quiz_sets",
                document="data/knowledge.json",
                field="quiz_sets",
                count_key="quiz_sets",
                order_by="created_at, id",
                json_fields=("example",),
            ),
            ScopeQuery(
                table="quiz_questions",
                document="data/knowledge.json",
                field="quiz_questions",
                count_key="quiz_questions",
                order_by="set_id, position, id",
                json_fields=("options", "key_points"),
            ),
            ScopeQuery(
                table="study_branch_trash",
                document="data/knowledge.json",
                field="branch_trash",
                count_key="branch_trash",
                order_by="id",
            ),
        ),
        deletion_statements=(
            "DELETE FROM study_branch_trash WHERE clerk_user_id = :subject",
            "DELETE FROM knowledge_relation_trash WHERE clerk_user_id = :subject",
            "DELETE FROM knowledge_relations WHERE from_id IN "
            "(SELECT id FROM knowledge_points WHERE clerk_user_id = :subject) "
            "OR to_id IN (SELECT id FROM knowledge_points WHERE clerk_user_id = :subject)",
            "DELETE FROM quiz_questions WHERE clerk_user_id = :subject",
            "DELETE FROM quiz_sets WHERE clerk_user_id = :subject",
            "DELETE FROM knowledge_answers WHERE clerk_user_id = :subject",
            "DELETE FROM knowledge_reviews WHERE clerk_user_id = :subject",
            "DELETE FROM knowledge_imports WHERE clerk_user_id = :subject",
            "DELETE FROM knowledge_changes WHERE clerk_user_id = :subject",
            "DELETE FROM knowledge_suggestions WHERE clerk_user_id = :subject",
            "DELETE FROM knowledge_note_scans WHERE clerk_user_id = :subject",
            "DELETE FROM knowledge_points WHERE clerk_user_id = :subject",
            "DELETE FROM note_chapter_reads WHERE clerk_user_id = :subject",
            "DELETE FROM note_chapter_progress WHERE clerk_user_id = :subject",
            "DELETE FROM note_reading_progress WHERE clerk_user_id = :subject",
        ),
    ),
    DataScopeSection(
        key="chat",
        label="Chat 会话",
        description=(
            "会话元数据（含来源范围与会话指令）、消息与分支反馈、用户级聊天指令，"
            "以及附件文件与 meta.json。"
        ),
        export_format="json+files",
        archive_paths=("data/chat.json", "chat/attachments/<attachment_id>/"),
        export_queries=(
            ScopeQuery(
                table="chat_conversations",
                document="data/chat.json",
                field="conversations",
                count_key="conversations",
                order_by="created_at, id",
                json_fields=("resource_scope",),
            ),
            ScopeQuery(
                table="chat_messages",
                document="data/chat.json",
                field="messages",
                count_key="chat_messages",
                order_by="created_at, id",
                json_fields=("extra_metadata",),
            ),
            ScopeQuery(
                table="chat_user_instructions",
                document="data/chat.json",
                field="user_instructions",
                count_key="chat_user_instructions",
                order_by="updated_at, clerk_user_id",
            ),
        ),
        lifecycle_tables=("chat_note_conflicts", "agent_turn_events", "agent_turns"),
        storage_prefixes=("users/<username>/chat_attachments/",),
        deletion_statements=(
            "DELETE FROM agent_turn_events WHERE turn_id IN (SELECT id FROM agent_turns WHERE clerk_user_id = :subject)",
            "DELETE FROM agent_turns WHERE clerk_user_id = :subject",
            "DELETE FROM chat_messages WHERE clerk_user_id = :subject",
            "DELETE FROM chat_user_instructions WHERE clerk_user_id = :subject",
            "DELETE FROM chat_conversations WHERE clerk_user_id = :subject",
            "DELETE FROM chat_note_conflicts WHERE clerk_user_id = :subject",
        ),
    ),
    DataScopeSection(
        key="providers",
        label="Provider 配置",
        description=(
            "用户保存的 Endpoint 连接配置、Agent Profile、外部 Agent Provider 设置、按用途选择的默认"
            " Profile、录音转写设置与 MCP 访问令牌信息；API key 和令牌哈希在导出时脱敏。"
        ),
        export_format="json",
        archive_paths=("data/providers.json",),
        export_queries=(
            ScopeQuery(
                table="llm_provider_configs",
                document="data/providers.json",
                field="providers",
                count_key="providers",
                order_by="created_at, id",
                json_fields=("model_ids",),
            ),
            ScopeQuery(
                table="agent_profiles",
                document="data/providers.json",
                field="profiles",
                count_key="profiles",
                order_by="name, profile_id",
            ),
            ScopeQuery(
                table="agent_provider_settings",
                document="data/providers.json",
                field="provider_settings",
                count_key="provider_settings",
                order_by="provider_id",
                json_fields=("hidden_models", "additional_models"),
            ),
            ScopeQuery(
                table="purpose_defaults",
                document="data/providers.json",
                field="defaults",
                count_key="purpose_defaults",
                order_by="purpose",
            ),
            ScopeQuery(
                table="transcription_settings",
                document="data/providers.json",
                field="transcription_settings",
                count_key="transcription_settings",
                order_by="updated_at, clerk_user_id",
            ),
            ScopeQuery(
                table="access_tokens",
                document="data/providers.json",
                field="access_tokens",
                count_key="access_tokens",
                order_by="created_at, id",
                json_fields=("scopes",),
            ),
        ),
        redacted_fields=("api_key", "token_hash"),
        deletion_statements=(
            "DELETE FROM access_tokens WHERE clerk_user_id = :subject",
            "DELETE FROM transcription_settings WHERE clerk_user_id = :subject",
            "DELETE FROM purpose_defaults WHERE clerk_user_id = :subject",
            "DELETE FROM agent_profiles WHERE clerk_user_id = :subject",
            "DELETE FROM agent_provider_settings WHERE clerk_user_id = :subject",
            "DELETE FROM llm_provider_configs WHERE clerk_user_id = :subject",
        ),
    ),
    DataScopeSection(
        key="shares",
        label="分享链接",
        description="公开笔记分享记录、访问次数与有效期。",
        export_format="json",
        archive_paths=("data/shares.json",),
        export_queries=(
            ScopeQuery(
                table="note_shares",
                document="data/shares.json",
                field="",
                count_key="shares",
                order_by="created_at, source_task_id",
                where="owner_clerk_user_id = :subject",
            ),
        ),
        deletion_statements=("DELETE FROM note_shares WHERE owner_clerk_user_id = :subject",),
    ),
    DataScopeSection(
        key="billing",
        label="账单记录",
        description="token 流水与用量记录（只读副本）。",
        export_format="json",
        archive_paths=("data/billing.json", "data/usage.json"),
        export_queries=(
            ScopeQuery(
                table="token_transactions",
                document="data/billing.json",
                field="",
                count_key="billing",
                order_by="created_at, id",
                data_api_sql=(
                    "SELECT t.* FROM token_transactions t "
                    "JOIN users u ON u.id = t.user_id "
                    "WHERE u.clerk_subject = :subject AND u.clerk_issuer = :issuer"
                ),
                data_api_order_by="t.created_at, t.id",
            ),
            ScopeQuery(
                table="usage_events",
                document="data/usage.json",
                field="",
                count_key="usage_events",
                order_by="created_at, call_id",
            ),
        ),
        lifecycle="read_only",
        deletion_statements=("DELETE FROM usage_events WHERE clerk_user_id = :subject",),
    ),
)


def sections_for_manifest() -> list[dict[str, object]]:
    """The registry entry shape written into `manifest.json`."""
    return [
        {
            "key": section.key,
            "label": section.label,
            "description": section.description,
            "export_format": section.export_format,
            "archive_paths": list(section.archive_paths),
            "db_tables": list(section.db_tables),
            "storage_prefixes": list(section.storage_prefixes),
            "redacted_fields": list(section.redacted_fields),
            "lifecycle": section.lifecycle,
        }
        for section in ACCOUNT_DATA_SCOPE
    ]


def deletion_statements() -> tuple[str, ...]:
    """Subject-owned row deletions shared by self-service and admin purge; adapters append their account/ledger rows."""
    return tuple(
        statement
        for section in ACCOUNT_DATA_SCOPE
        for statement in section.deletion_statements
    )


def redacted_fields_for(section_key: str) -> tuple[str, ...]:
    """The fields the registry marks for redaction in one section."""
    for section in ACCOUNT_DATA_SCOPE:
        if section.key == section_key:
            return section.redacted_fields
    return ()


def object_storage_mappings(username: str) -> tuple[tuple[str, str], ...]:
    """The user's object-storage prefixes with their logical export prefix."""
    return tuple(
        (template.format(username=username), logical)
        for template, logical in OBJECT_STORAGE_MAPPINGS
    )


def object_storage_prefixes(username: str) -> tuple[str, ...]:
    """Every object-storage prefix that belongs to one user's namespace."""
    return tuple(prefix for prefix, _ in object_storage_mappings(username))


def local_storage_roots(data_root: str, username: str) -> tuple[tuple[str, bool], ...]:
    """The user's local roots as `(path, legacy)` pairs."""
    return tuple(
        (os.path.join(data_root, template.format(username=username)), legacy)
        for template, legacy in LOCAL_STORAGE_ROOTS
    )
