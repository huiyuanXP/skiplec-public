"""Folder recovery survives terminal jobs, missing history, and refreshes."""
from contextlib import nullcontext
from datetime import UTC, datetime, timedelta
from unittest.mock import patch

import pytest

from app.document_parsing.task_service import Task, TaskStatus, TaskType
from app.shared import document_ownership, path_helper


def test_recover_unfinished_folders(unified_authenticated_client, tmp_path):
    for folder, filename in [("parsed", "slides.pdf"), ("orphan", "raw.pdf"),
                             ("done", "note.md"), ("cancelled", "raw.pdf"),
                             ("paper", "paper_reader_metadata.json")]:
        (tmp_path / folder).mkdir()
        (tmp_path / folder / filename).write_text("content")
    old = datetime.now() - timedelta(days=5)
    tasks = {name: Task(id=name, short_id=name, clerk_user_id="clerk_testuser",
                       type=TaskType.SLIDES, status=status, created_at=old,
                       updated_at=old, model="gpt-4o", original_filename="Lecture.pdf")
             for name, status in [("parsed", TaskStatus.COMPLETED),
                                  ("cancelled", TaskStatus.CANCELLED),
                                  ("deleted", TaskStatus.FAILED)]}
    with patch("app.document_parsing.unfinished_folders.get_user_app_path", return_value=str(tmp_path)), \
         patch("app.document_parsing.unfinished_folders._use_object_storage", return_value=False), \
         patch("app.document_parsing.task_routes.task_manager.get_all_tasks", return_value=tasks):
        response = unified_authenticated_client.get("/api/file_parser/tasks/unfinished-folders")
    assert response.status_code == 200
    folders = {item["task_folder"]: item for item in response.json()["folders"]}
    assert set(folders) == {"parsed", "orphan", "cancelled"}
    assert folders["parsed"]["can_generate"] is True
    assert folders["parsed"]["title"] == "Lecture.pdf"
    assert folders["orphan"]["tasks"] == []
    assert folders["orphan"]["can_generate"] is False


def test_unfinished_folders_requires_authentication(client):
    assert client.get("/api/file_parser/tasks/unfinished-folders").status_code == 401


def test_delete_orphan_folder_stays_absent(unified_authenticated_client, tmp_path):
    from sqlmodel import Session

    from app.core.db import engine
    from app.core.db_models import NoteTrash

    folder = tmp_path / "orphan"
    folder.mkdir()
    (folder / "raw.pdf").write_text("content")
    try:
        with patch("app.document_parsing.unfinished_folders.get_user_app_path", return_value=str(tmp_path)), \
             patch("app.document_parsing.unfinished_folders._use_object_storage", return_value=False), \
             patch("app.notes.crud_routes.task_manager") as tasks:
            tasks.tasks_exist_for_folder.return_value = False
            response = unified_authenticated_client.delete("/api/html_notes/task/orphan")
            assert response.status_code == 200
            with patch("app.document_parsing.task_routes.task_manager.get_all_tasks", return_value={}):
                recovered = unified_authenticated_client.get("/api/file_parser/tasks/unfinished-folders")
            assert recovered.json()["folders"] == []
    finally:
        with Session(engine) as session:
            row = session.get(NoteTrash, ("clerk_testuser", "orphan"))
            if row:
                session.delete(row)
                session.commit()


def test_object_storage_inventory_is_owner_scoped(unified_authenticated_client):
    from sqlmodel import Session, select

    from app.core.db import engine
    from app.core.db_models import NoteTrash

    objects = ["users/testuser/tasks/orphan/slides_img/page.json",
               "users/testuser/tasks/done/note.html",
               "users/testuser/tasks/done/slides.pdf",
               "users/somebody_else/tasks/private/raw.pdf",
               "users/testuser/paper_reader/paper/raw.pdf",
               "users/testuser/tasks/trashed/raw.pdf",
               "users/testuser/tasks/claimed/note.md"]
    with Session(engine) as session:
        session.add(NoteTrash(clerk_user_id="clerk_testuser", task_id="trashed"))
        session.add(NoteTrash(clerk_user_id="clerk_testuser", task_id="claimed"))
        session.commit()
    try:
        with patch("app.document_parsing.unfinished_folders._use_object_storage", return_value=True), \
             patch("app.shared.s3_service.S3Service") as storage, \
             patch("app.document_parsing.task_routes.task_manager.get_all_tasks", return_value={}) as tasks:
            storage.return_value.list_files_strict.side_effect = lambda prefix: [
                {"name": key} for key in objects if key.startswith(prefix)]
            response = unified_authenticated_client.get("/api/file_parser/tasks/unfinished-folders")
    finally:
        with Session(engine) as session:
            for row in session.exec(
                select(NoteTrash).where(
                    NoteTrash.clerk_user_id == "clerk_testuser",
                    NoteTrash.task_id.in_(("trashed", "claimed")),
                )
            ).all():
                session.delete(row)
            session.commit()
    assert response.status_code == 200
    assert [item["task_folder"] for item in response.json()["folders"]] == ["orphan"]
    tasks.assert_called_once_with(clerk_user_id="clerk_testuser")


def test_inflight_generation_is_not_ready_for_duplicate_generation(unified_authenticated_client, tmp_path):
    (tmp_path / "working").mkdir()
    old = datetime.now() - timedelta(days=3)
    tasks = {kind.value: Task(id=kind.value, short_id="working", clerk_user_id="clerk_testuser",
                            type=kind, status=status, created_at=old, updated_at=old,
                            model="gpt-4o", original_filename="Lecture.pdf")
             for kind, status in [(TaskType.SLIDES, TaskStatus.COMPLETED),
                                  (TaskType.NOTE_GENERATION, TaskStatus.PROCESSING)]}
    tasks[TaskType.NOTE_GENERATION.value].original_filename = "working"
    with patch("app.document_parsing.unfinished_folders.get_user_app_path", return_value=str(tmp_path)), \
         patch("app.document_parsing.unfinished_folders._use_object_storage", return_value=False), \
         patch("app.document_parsing.task_routes.task_manager.get_all_tasks", return_value=tasks):
        response = unified_authenticated_client.get("/api/file_parser/tasks/unfinished-folders")
    assert response.status_code == 200
    folder = response.json()["folders"][0]
    assert folder["can_generate"] is False
    assert folder["title"] == "Lecture.pdf"
    assert len(folder["tasks"]) == 2


def test_claimed_folder_with_late_files_or_note_is_hidden_from_unfinished_and_note_lists(
    unified_authenticated_client, tmp_path
):
    from sqlmodel import Session, select

    from app.core.db import engine
    from app.core.db_models import NoteTrash
    from app.kernel.retention import RETENTION_DAYS

    for name, file_name in (
        ("claimed-late", "raw.pdf"),
        ("claimed-note", "note.md"),
        ("live", "raw.pdf"),
        ("live-note", "note.md"),
    ):
        (tmp_path / name).mkdir()
        (tmp_path / name / file_name).write_text("content")
    claimed_at = datetime.now(UTC) - timedelta(days=RETENTION_DAYS + 1)
    with Session(engine) as session:
        session.add(NoteTrash(clerk_user_id="clerk_testuser", task_id="claimed-late", deleted_at=claimed_at))
        session.add(NoteTrash(clerk_user_id="clerk_testuser", task_id="claimed-note", deleted_at=claimed_at))
        session.commit()
    try:
        with patch("app.document_parsing.unfinished_folders.get_user_app_path", return_value=str(tmp_path)), \
             patch("app.document_parsing.unfinished_folders._use_object_storage", return_value=False), \
             patch("app.notes.routes.get_user_tasks_dir", return_value=str(tmp_path)), \
             patch("app.notes.routes._use_object_storage", return_value=False), \
             patch("app.notes.note_helpers.resolve_user_task_folder", side_effect=lambda _, task_id: str(tmp_path / task_id)), \
             patch("app.document_parsing.task_routes.task_manager.get_all_tasks", return_value={}):
            folders_response = unified_authenticated_client.get("/api/file_parser/tasks/unfinished-folders")
            notes_response = unified_authenticated_client.get("/api/html_notes/list")
    finally:
        with Session(engine) as session:
            for row in session.exec(
                select(NoteTrash).where(
                    NoteTrash.clerk_user_id == "clerk_testuser",
                    NoteTrash.task_id.in_(("claimed-late", "claimed-note")),
                )
            ).all():
                session.delete(row)
            session.commit()
    assert folders_response.status_code == 200
    assert [item["task_folder"] for item in folders_response.json()["folders"]] == ["live"]
    assert notes_response.status_code == 200
    assert [note["task_id"] for note in notes_response.json()] == ["live-note"]


def test_paper_reader_sidecars_only_are_not_unfinished_note_work(unified_authenticated_client, tmp_path):
    for name in ("translation-only", "lens-only", "translation-and-lens", "with-pdf", "with-parsing"):
        folder = tmp_path / name
        folder.mkdir()
        if name != "lens-only":
            (folder / "paper_reader_translations.json").write_text("{}")
        if name in ("lens-only", "translation-and-lens"):
            (folder / "paper_reader_lens_workspace.json").write_text("{}")
    (tmp_path / "with-pdf" / "slides.pdf").write_text("pdf")
    (tmp_path / "with-parsing" / "slides_img").mkdir()
    (tmp_path / "with-parsing" / "slides_img" / "all_pages.json").write_text("{}")
    with patch("app.document_parsing.unfinished_folders.get_user_app_path", return_value=str(tmp_path)), \
         patch("app.document_parsing.unfinished_folders._use_object_storage", return_value=False), \
         patch("app.document_parsing.task_routes.task_manager.get_all_tasks", return_value={}):
        response = unified_authenticated_client.get("/api/file_parser/tasks/unfinished-folders")
    assert response.status_code == 200
    assert {item["task_folder"] for item in response.json()["folders"]} == {"with-pdf", "with-parsing"}


def test_storage_outage_does_not_report_empty_inventory(unified_authenticated_client):
    with patch("app.document_parsing.unfinished_folders._use_object_storage", return_value=True), \
         patch("app.shared.s3_service.S3Service") as storage, \
         patch("app.document_parsing.task_routes.task_manager.get_all_tasks", return_value={}):
        storage.return_value.list_files.return_value = []
        storage.return_value.list_files_strict.side_effect = RuntimeError("Storage unavailable")
        response = unified_authenticated_client.get("/api/file_parser/tasks/unfinished-folders")
    assert response.status_code == 500


def test_note_with_images_sidecar_only_folder_counts_as_a_finished_note(unified_authenticated_client, tmp_path):
    from app.document_parsing.unfinished_folders import has_finished_note

    folder = tmp_path / "sidecar-only"
    folder.mkdir()
    (folder / "note_with_images.md").write_text("# generated with image references")

    assert has_finished_note({"note_with_images.md"}) is True
    with patch("app.document_parsing.unfinished_folders.get_user_app_path", return_value=str(tmp_path)), \
         patch("app.document_parsing.unfinished_folders._use_object_storage", return_value=False), \
         patch("app.document_parsing.task_routes.task_manager.get_all_tasks", return_value={}):
        response = unified_authenticated_client.get("/api/file_parser/tasks/unfinished-folders")
    assert response.status_code == 200
    assert response.json()["folders"] == []


def test_inventory_follows_a_linked_data_root_and_stops_at_links_inside_it(tmp_path, monkeypatch):
    from app.document_parsing import unfinished_folders

    data = tmp_path / "disk"
    (data / "users/alice/tasks/week").mkdir(parents=True)
    (data / "users/alice/tasks/week/note.md").write_text("content")
    (data / "users/mallory").mkdir()
    (data / "users/mallory/tasks").symlink_to(data / "users/alice/tasks")
    linked = tmp_path / "data"
    linked.symlink_to(data)
    monkeypatch.setattr(unfinished_folders, "_use_object_storage", lambda: False)
    monkeypatch.setattr(unfinished_folders, "get_app_path", lambda subdir="": str(linked / subdir))
    monkeypatch.setattr(
        unfinished_folders, "get_user_app_path", lambda username, subdir: str(linked / "users" / username / subdir)
    )

    assert unfinished_folders.task_folder_inventory("alice") == {"week": {"note.md"}}
    assert unfinished_folders.task_folder_inventory("mallory") == {}


TRANSLATIONS = "paper_reader_translations.json"
LENS = "paper_reader_lens_workspace.json"
VERSION = ".artifacts/structured/paper.translation/translations/v-1.json"
FAILED_SLIDES = [(TaskType.SLIDES, TaskStatus.FAILED)]


@pytest.fixture(params=["local", "objects"])
def unfinished_listing(request, unified_authenticated_client, tmp_path):
    """Lay out testuser's task folders and paper library on one storage backend, then read the endpoint."""
    use_objects = request.param == "objects"

    def read(folders: dict[str, list[str]], records=(), papers=(), library_error=None):
        keys = [f"users/testuser/tasks/{folder}/{name}" for folder, names in folders.items() for name in names]
        keys += [f"users/testuser/PaperReader/{paper}/paper_reader_metadata.json" for paper in papers]
        if not use_objects:
            for folder in folders:
                (tmp_path / "users/testuser/tasks" / folder).mkdir(parents=True)
            for key in keys:
                (tmp_path / key).parent.mkdir(parents=True, exist_ok=True)
                (tmp_path / key).write_text("content")
        stored_before = sorted(tmp_path.rglob("*"))
        old = datetime.now() - timedelta(days=3)
        tasks = {
            f"{folder}-{kind.value}": Task(
                id=f"{folder}-{kind.value}", short_id=folder, clerk_user_id="clerk_testuser", type=kind,
                status=status, created_at=old, updated_at=old, model="gpt-4o", original_filename="Lecture.pdf")
            for folder, kind, status in records
        }
        library_outage = (
            patch.object(document_ownership, "paper_reader_root_dir", side_effect=library_error)
            if library_error
            else nullcontext()
        )
        with patch.object(path_helper, "_DEV_DATA_DIR", str(tmp_path)), \
             patch("app.document_parsing.unfinished_folders._use_object_storage", return_value=use_objects), \
             patch("app.shared.document_ownership.use_object_storage", return_value=use_objects), \
             library_outage, \
             patch("app.shared.s3_service.S3Service") as storage, \
             patch("app.shared.document_ownership._s3_service", new=lambda: storage.return_value), \
             patch("app.document_parsing.task_routes.task_manager.get_all_tasks", return_value=tasks):

            def list_objects(prefix):
                if library_error and prefix.endswith("/PaperReader/"):
                    raise library_error
                return [{"name": key} for key in keys if key.startswith(prefix)]

            storage.return_value.list_files_strict.side_effect = list_objects
            response = unified_authenticated_client.get("/api/file_parser/tasks/unfinished-folders")
        assert sorted(tmp_path.rglob("*")) == stored_before
        assert {call[0] for call in storage.return_value.method_calls} <= {"list_files_strict"}
        return response

    return read


@pytest.mark.parametrize(
    ("files", "records", "in_library"),
    [
        pytest.param([TRANSLATIONS, VERSION], [], True, id="translated"),
        pytest.param([TRANSLATIONS, LENS, VERSION], [], True, id="translated-with-lens"),
        pytest.param([LENS], FAILED_SLIDES, True, id="lens-and-failed-slides"),
        pytest.param([LENS, VERSION], FAILED_SLIDES, True, id="lens-history-and-failed-slides"),
        pytest.param([VERSION], FAILED_SLIDES, True, id="library-paper-history-and-failed-slides"),
        pytest.param([VERSION], [], False, id="deleted-paper-history"),
        pytest.param([VERSION], [(TaskType.PAPER_PARSE, TaskStatus.FAILED)], False, id="paper-parse-history"),
    ],
)
def test_paper_workspaces_are_not_unfinished_note_work(unfinished_listing, files, records, in_library):
    response = unfinished_listing(
        {"doc": files},
        records=[("doc", kind, status) for kind, status in records],
        papers=["doc"] if in_library else [],
    )
    assert response.status_code == 200
    assert response.json()["folders"] == []


@pytest.mark.parametrize(
    ("files", "records", "can_generate"),
    [
        pytest.param(["slides.pdf", VERSION], [(TaskType.SLIDES, TaskStatus.PROCESSING)], False, id="parsing"),
        pytest.param(["slides.pdf", VERSION], FAILED_SLIDES, False, id="parsing-failed"),
        pytest.param(["slides.pdf", VERSION], [(TaskType.SLIDES, TaskStatus.COMPLETED)], True, id="ready"),
        pytest.param(
            ["slides.pdf", VERSION],
            [(TaskType.SLIDES, TaskStatus.COMPLETED), (TaskType.NOTE_GENERATION, TaskStatus.FAILED)],
            True,
            id="generation-failed",
        ),
        pytest.param(["slides.pdf", VERSION], [], False, id="sources-without-records"),
        pytest.param([VERSION], FAILED_SLIDES, False, id="history-of-a-failed-note"),
    ],
)
def test_unfinished_note_work_stays_recoverable(unfinished_listing, files, records, can_generate):
    response = unfinished_listing({"doc": files}, records=[("doc", kind, status) for kind, status in records])
    assert response.status_code == 200
    [folder] = response.json()["folders"]
    assert folder["task_folder"] == "doc"
    assert folder["can_generate"] is can_generate
    assert sorted(task["type"] for task in folder["tasks"]) == sorted(kind.value for kind, _ in records)


def test_a_new_account_has_no_unfinished_folders_and_nothing_is_created(unfinished_listing):
    response = unfinished_listing({})
    assert response.status_code == 200
    assert response.json()["folders"] == []


@pytest.mark.parametrize(
    ("files", "library_error", "status", "queries"),
    [
        pytest.param(["slides.pdf"], None, 200, 0, id="sources-need-no-library"),
        pytest.param([VERSION], None, 200, 1, id="history-folders-share-one-query"),
        pytest.param([VERSION], OSError("Storage unavailable"), 500, 1, id="outage-stops-at-the-first-query"),
    ],
)
def test_the_paper_library_is_queried_at_most_once(unfinished_listing, files, library_error, status, queries):
    folders = ("first", "second", "third")
    with patch("app.document_parsing.unfinished_folders.paper_document_ids",
               side_effect=document_ownership.paper_document_ids) as library:
        response = unfinished_listing(
            {folder: files for folder in folders},
            records=[(folder, TaskType.SLIDES, TaskStatus.FAILED) for folder in folders],
            papers=["second"],
            library_error=library_error,
        )
    assert response.status_code == status
    assert library.call_count == queries
    if status == 200:
        listed = {folder["task_folder"] for folder in response.json()["folders"]}
        assert listed == ({"first", "third"} if queries else set(folders))


@pytest.mark.parametrize("files", [["book.pdf"], [VERSION]], ids=["source-file", "history-only"])
def test_retired_records_hide_a_folder_without_the_paper_library(unfinished_listing, files):
    response = unfinished_listing(
        {"book": files},
        records=[("book", TaskType.RETIRED, TaskStatus.COMPLETED)],
        library_error=OSError("Storage unavailable"),
    )
    assert response.status_code == 200
    assert response.json()["folders"] == []


def test_paper_library_outage_does_not_report_a_partial_inventory(unfinished_listing):
    response = unfinished_listing(
        {"doc": [VERSION]},
        records=[("doc", TaskType.SLIDES, TaskStatus.FAILED)],
        library_error=OSError("Storage unavailable"),
    )
    assert response.status_code == 500


@pytest.mark.parametrize(("records", "listed"), [([], []), (FAILED_SLIDES, ["doc"])], ids=["abandoned", "failed-note"])
def test_empty_local_folder_is_note_work_only_with_a_note_record(
    unified_authenticated_client, tmp_path, records, listed
):
    (tmp_path / "doc").mkdir()
    old = datetime.now() - timedelta(days=3)
    tasks = {
        kind.value: Task(id=kind.value, short_id="doc", clerk_user_id="clerk_testuser", type=kind, status=status,
                         created_at=old, updated_at=old, model="gpt-4o", original_filename="Lecture.pdf")
        for kind, status in records
    }
    with patch("app.document_parsing.unfinished_folders.get_user_app_path", return_value=str(tmp_path)), \
         patch("app.document_parsing.unfinished_folders._use_object_storage", return_value=False), \
         patch("app.document_parsing.task_routes.task_manager.get_all_tasks", return_value=tasks):
        response = unified_authenticated_client.get("/api/file_parser/tasks/unfinished-folders")
    assert response.status_code == 200
    assert [item["task_folder"] for item in response.json()["folders"]] == listed


def _listed_note_folder(tasks):
    from app.document_parsing import unfinished_folders

    with patch.object(unfinished_folders, "task_folder_inventory", return_value={"doc": {"slides.pdf"}}):
        [folder] = unfinished_folders.unfinished_folders(
            "testuser", {task.id: task for task in tasks}, trashed_ids=set()
        )
    return folder


def _folder_task(task_id, kind, status, *, model="gpt-4o", result=None, minutes_ago=0, display_name=None):
    created = datetime.now() - timedelta(minutes=minutes_ago)
    return Task(
        id=task_id,
        short_id="doc",
        clerk_user_id="clerk_testuser",
        type=kind,
        status=status,
        created_at=created,
        updated_at=created,
        model=model,
        original_filename="lecture.pdf",
        display_name=display_name,
        result=result,
    )


def test_unfinished_folder_reports_parsing_and_note_providers_separately():
    folder = _listed_note_folder([
        _folder_task(
            "slides",
            TaskType.SLIDES,
            TaskStatus.COMPLETED,
            model="parse-model",
            result={
                "workflow": {
                    "task_folder": "doc",
                    "provider": "parse-endpoint",
                    "note_model": "note-model",
                    "note_provider": "note-endpoint",
                }
            },
        )
    ])
    assert (folder["model"], folder["provider"]) == ("parse-model", "parse-endpoint")
    assert (folder["note_model"], folder["note_provider"]) == ("note-model", "note-endpoint")
    assert (folder["note_mode"], folder["chapter_model"], folder["chapter_provider"]) == ("", "", "")


def test_unfinished_folder_reports_the_saved_mode_and_external_chapter_source():
    folder = _listed_note_folder([
        _folder_task(
            "slides",
            TaskType.SLIDES,
            TaskStatus.COMPLETED,
            model="parse-model",
            result={
                "workflow": {
                    "task_folder": "doc",
                    "provider": "parse-endpoint",
                    "note_model": "agent-model",
                    "note_provider": "agent:codex",
                    "mode": "single",
                }
            },
            minutes_ago=5,
        ),
        _folder_task(
            "note",
            TaskType.NOTE_GENERATION,
            TaskStatus.FAILED,
            model="agent-model",
            result={
                "note_selection": {
                    "model": "agent-model",
                    "provider": "agent:codex",
                    "mode": "chaptered",
                },
                "chapter_selection": {
                    "model": "chapter-model",
                    "provider": "chapter-endpoint",
                },
            },
            minutes_ago=1,
        ),
    ])
    assert (folder["note_model"], folder["note_provider"]) == ("agent-model", "agent:codex")
    assert folder["note_mode"] == "chaptered"
    assert (folder["chapter_model"], folder["chapter_provider"]) == (
        "chapter-model",
        "chapter-endpoint",
    )


def test_unfinished_folder_reports_the_workflow_mode_and_chapter_source():
    folder = _listed_note_folder([
        _folder_task(
            "slides",
            TaskType.SLIDES,
            TaskStatus.COMPLETED,
            model="parse-model",
            result={
                "workflow": {
                    "task_folder": "doc",
                    "provider": "parse-endpoint",
                    "note_model": "agent-model",
                    "note_provider": "agent:codex",
                    "mode": "chaptered",
                    "chapter_model": "chapter-model",
                    "chapter_provider": "chapter-endpoint",
                }
            },
        )
    ])
    assert folder["note_mode"] == "chaptered"
    assert (folder["chapter_model"], folder["chapter_provider"]) == (
        "chapter-model",
        "chapter-endpoint",
    )


def test_unfinished_folder_keeps_the_failed_note_selection():
    folder = _listed_note_folder([
        _folder_task(
            "slides",
            TaskType.SLIDES,
            TaskStatus.COMPLETED,
            model="parse-model",
            result={
                "workflow": {
                    "task_folder": "doc",
                    "provider": "parse-endpoint",
                    "note_model": "old-model",
                    "note_provider": "old-endpoint",
                }
            },
            minutes_ago=5,
        ),
        _folder_task(
            "note",
            TaskType.NOTE_GENERATION,
            TaskStatus.FAILED,
            model="chosen-model",
            result={"note_selection": {"model": "chosen-model", "provider": "chosen-endpoint"}},
            minutes_ago=1,
        ),
    ])
    assert (folder["model"], folder["provider"]) == ("parse-model", "parse-endpoint")
    assert (folder["note_model"], folder["note_provider"]) == ("chosen-model", "chosen-endpoint")


@pytest.mark.parametrize(
    ("source", "same_model", "expected_provider"),
    [
        ("workflow", True, "parse-endpoint"),
        ("workflow", False, ""),
        ("note_task", True, "parse-endpoint"),
        ("note_task", False, ""),
    ],
)
def test_legacy_records_without_note_provider_fall_back_only_for_the_parsing_model(
    source, same_model, expected_provider
):
    note_model = "parse-model" if same_model else "legacy-model"
    workflow = {"task_folder": "doc", "provider": "parse-endpoint"}
    tasks = [
        _folder_task(
            "slides",
            TaskType.SLIDES,
            TaskStatus.COMPLETED,
            model="parse-model",
            result={"workflow": workflow},
            minutes_ago=5,
        )
    ]
    if source == "workflow":
        workflow["note_model"] = note_model
    else:
        tasks.append(
            _folder_task(
                "note",
                TaskType.NOTE_GENERATION,
                TaskStatus.FAILED,
                model=note_model,
                result={},
                minutes_ago=1,
            )
        )
    folder = _listed_note_folder(tasks)
    assert folder["note_model"] == note_model
    assert folder["note_provider"] == expected_provider


@pytest.mark.parametrize(
    ("note_work", "listed"),
    [
        pytest.param([("enrich", TaskType.NOTE_ENRICHMENT, TaskStatus.FAILED, 1)], True, id="failed-enrichment"),
        pytest.param([("enrich", TaskType.NOTE_ENRICHMENT, TaskStatus.TIMED_OUT, 1)], True, id="timed-out-enrichment"),
        pytest.param(
            [
                ("enrich", TaskType.NOTE_ENRICHMENT, TaskStatus.FAILED, 5),
                ("retry", TaskType.NOTE_ENRICHMENT, TaskStatus.COMPLETED, 1),
            ],
            False,
            id="retry-completed",
        ),
        pytest.param(
            [
                ("enrich", TaskType.NOTE_ENRICHMENT, TaskStatus.FAILED, 5),
                ("generate", TaskType.NOTE_GENERATION, TaskStatus.COMPLETED, 1),
            ],
            False,
            id="generation-completed",
        ),
        pytest.param([("enrich", TaskType.NOTE_ENRICHMENT, TaskStatus.CANCELLED, 1)], False, id="cancelled-enrichment"),
        pytest.param(
            [
                ("enrich", TaskType.NOTE_ENRICHMENT, TaskStatus.FAILED, 5),
                ("retry", TaskType.NOTE_ENRICHMENT, TaskStatus.CANCELLED, 1),
            ],
            False,
            id="cancelled-retry",
        ),
    ],
)
def test_failed_enrichment_with_a_note_stays_recoverable(note_work, listed):
    from app.document_parsing import unfinished_folders

    tasks = [
        _folder_task(
            task_id,
            kind,
            status,
            minutes_ago=minutes_ago,
            display_name="Enriched note",
            result={"workflow": {"task_folder": "doc", "provider": "note-endpoint"}},
        )
        for task_id, kind, status, minutes_ago in note_work
    ]
    with patch.object(unfinished_folders, "task_folder_inventory", return_value={"doc": {"note.md", "slides.pdf"}}):
        folders = unfinished_folders.unfinished_folders(
            "testuser", {task.id: task for task in tasks}, trashed_ids=set()
        )
    assert [folder["task_folder"] for folder in folders] == (["doc"] if listed else [])
    if listed:
        assert folders[0]["can_generate"] is False
        assert folders[0]["pending_enrichment"] is None
        assert folders[0]["title"] == "Enriched note"


@pytest.mark.parametrize(
    ("note_work", "expected_task"),
    [
        pytest.param([("rec", TaskType.RECORDING, TaskStatus.PROCESSING, 1, True)], "rec", id="transcribing"),
        pytest.param([("rec", TaskType.RECORDING, TaskStatus.COMPLETED, 1, True)], "rec", id="transcribed"),
        pytest.param([("rec", TaskType.RECORDING, TaskStatus.FAILED, 1, True)], "rec", id="transcription-failed"),
        pytest.param([("rec", TaskType.RECORDING, TaskStatus.CANCELLED, 1, True)], None, id="cancelled-recording"),
        pytest.param(
            [
                ("rec", TaskType.RECORDING, TaskStatus.COMPLETED, 5, True),
                ("enrich", TaskType.NOTE_ENRICHMENT, TaskStatus.COMPLETED, 1, False),
            ],
            None,
            id="enrichment-completed-after",
        ),
        pytest.param(
            [
                ("rec", TaskType.RECORDING, TaskStatus.COMPLETED, 5, True),
                ("generate", TaskType.NOTE_GENERATION, TaskStatus.COMPLETED, 1, False),
            ],
            None,
            id="generation-completed-after",
        ),
        pytest.param(
            [
                ("slides", TaskType.SLIDES, TaskStatus.COMPLETED, 5, False),
                ("rec", TaskType.RECORDING, TaskStatus.COMPLETED, 1, False),
            ],
            None,
            id="ordinary-recording",
        ),
        pytest.param(
            [
                ("enrich", TaskType.NOTE_ENRICHMENT, TaskStatus.FAILED, 5, False),
                ("rec", TaskType.RECORDING, TaskStatus.PROCESSING, 1, True),
            ],
            "rec",
            id="new-recording-after-failed-enrichment",
        ),
        pytest.param(
            [
                ("rec-a", TaskType.RECORDING, TaskStatus.COMPLETED, 10, True, None),
                ("rec-b", TaskType.RECORDING, TaskStatus.COMPLETED, 5, True, None),
                ("enrich-a", TaskType.NOTE_ENRICHMENT, TaskStatus.PROCESSING, 1, False, "rec-a"),
            ],
            "rec-b",
            id="new-recording-before-enrichment-of-another-recording",
        ),
        pytest.param(
            [
                ("rec", TaskType.RECORDING, TaskStatus.COMPLETED, 5, True, None),
                ("enrich", TaskType.NOTE_ENRICHMENT, TaskStatus.PROCESSING, 1, False, "rec"),
            ],
            None,
            id="enrichment-of-this-recording",
        ),
    ],
)
def test_added_recording_waits_for_enrichment_on_a_note(note_work, expected_task):
    from app.document_parsing import unfinished_folders

    tasks = [
        _folder_task(
            task_id,
            kind,
            status,
            minutes_ago=minutes_ago,
            model=f"{task_id}-model",
            result={
                "workflow": {
                    "task_folder": "doc",
                    "provider": "transcribe-endpoint",
                    **({"enriches_note": True} if enriches else {}),
                    **({"recording_task_id": item[5]} if len(item) > 5 else {}),
                }
            },
        )
        for item in note_work
        for task_id, kind, status, minutes_ago, enriches in [item[:5]]
    ]
    with patch.object(unfinished_folders, "task_folder_inventory", return_value={"doc": {"note.md", "slides.pdf"}}):
        folders = unfinished_folders.unfinished_folders(
            "testuser", {task.id: task for task in tasks}, trashed_ids=set()
        )
    if expected_task is None:
        assert folders == []
        return
    assert [folder["task_folder"] for folder in folders] == ["doc"]
    assert folders[0]["can_generate"] is False
    assert folders[0]["pending_enrichment"] == {
        "recording_task_id": expected_task,
        "model": f"{expected_task}-model",
        "provider": "transcribe-endpoint",
    }
