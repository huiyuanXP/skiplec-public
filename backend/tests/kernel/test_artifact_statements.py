"""Count RDS Data API round trips for registering a 30-page deck and a recording."""

from __future__ import annotations

import hashlib
import json
from datetime import datetime
from decimal import Decimal

import pytest
from sqlalchemy import text

from app.core.config import settings
from app.core.db import engine
from app.document_parsing import transcript_pipeline, upload_routes
from app.document_parsing.sidenote_handler import record_recording_page_analysis, record_slide_page_analysis
from app.kernel.artifact_legacy import record_frame_files, record_frame_lists, record_slide_pages
from app.kernel.artifacts import get_artifact_store, workspace_for_task_folder
from app.persistence import artifacts as data_api_artifacts
from app.persistence.data_api import DataApiDatabase

pytestmark = pytest.mark.skipif(engine.dialect.name != "postgresql", reason="statement count test uses Postgres")


class CountingDataApiClient:
    """DBAPI-backed RDS Data API fake that counts API calls and SQL statements."""

    def __init__(self, connection):
        self.connection = connection
        self.api_calls = 0
        self.statements = 0

    def begin_transaction(self, **kwargs):
        self.api_calls += 1
        return {"transactionId": "counting-transaction"}

    def commit_transaction(self, transactionId=None, **kwargs):
        self.api_calls += 1
        self.connection.commit()

    def rollback_transaction(self, transactionId=None, **kwargs):
        self.api_calls += 1
        self.connection.rollback()

    @staticmethod
    def _parameters(parameters):
        converted = {}
        for parameter in parameters or []:
            value = parameter["value"]
            if "isNull" in value:
                converted[parameter["name"]] = None
            else:
                converted[parameter["name"]] = next(iter(value.values()))
        return converted

    def execute_statement(self, sql, parameters=None, transactionId=None, includeResultMetadata=False, **kwargs):
        self.api_calls += 1
        self.statements += 1
        values = self._parameters(parameters)
        rendered = sql
        for name in sorted(values, key=len, reverse=True):
            rendered = rendered.replace(f":{name}", f"%({name})s")
        cursor = self.connection.cursor()
        try:
            cursor.execute(rendered, values)
            if cursor.description is None:
                result = {"numberOfRecordsUpdated": cursor.rowcount}
            else:
                names = [column[0] for column in cursor.description]
                records = []
                for row in cursor.fetchall():
                    fields = []
                    for value in row:
                        if value is None:
                            fields.append({"isNull": True})
                        elif isinstance(value, bool):
                            fields.append({"booleanValue": value})
                        elif isinstance(value, int):
                            fields.append({"longValue": value})
                        elif isinstance(value, (dict, list)):
                            fields.append({"stringValue": json.dumps(value)})
                        elif isinstance(value, datetime):
                            fields.append({"stringValue": value.isoformat()})
                        elif isinstance(value, Decimal):
                            fields.append({"stringValue": str(value)})
                        else:
                            fields.append({"stringValue": str(value)})
                    records.append(fields)
                result = {
                    "columnMetadata": [{"name": name} for name in names],
                    "records": records,
                }
        finally:
            cursor.close()
        if transactionId is None:
            self.connection.commit()
        return result


def _data_api_database(client: CountingDataApiClient) -> DataApiDatabase:
    return DataApiDatabase(client, resource_arn="arn:test", secret_arn="arn:test", database="test")


def test_data_api_statement_counts_for_deck_and_recording(tmp_path, monkeypatch):
    task_dir = tmp_path / "users" / "alice" / "tasks" / "count-task"
    slides_dir = task_dir / "slides_img"
    frames_dir = task_dir / "frames"
    slides_dir.mkdir(parents=True)
    frames_dir.mkdir(parents=True)
    for index in range(1, 31):
        (slides_dir / f"page_{index:03d}.png").write_bytes(f"page-{index}".encode())
    frame_names = ["frame_00_00.jpg", "frame_00_30.jpg", "frame_01_00.jpg"]
    for name in frame_names:
        (frames_dir / name).write_bytes(f"frame-{name}".encode())
    (task_dir / "deck.pdf").write_bytes(b"%PDF-1.4 slides")
    (task_dir / "lecture.mp4").write_bytes(b"video")
    (task_dir / "lecture.vtt").write_text("WEBVTT\n\n00:00.000 --> 00:01.000\nhello\n", encoding="utf-8")
    workspace = workspace_for_task_folder(str(task_dir))

    connection = engine.raw_connection()
    client = CountingDataApiClient(connection)
    database = _data_api_database(client)
    monkeypatch.setattr(settings, "PERSISTENCE_BACKEND", "data_api")
    monkeypatch.setattr(data_api_artifacts, "_database", lambda: database)
    monkeypatch.setattr(upload_routes, "resolve_user_task_folder", lambda *_: str(task_dir))

    phases: dict[str, tuple[int, int]] = {}

    def measure(name, action):
        before = (client.statements, client.api_calls)
        result = action()
        phases[name] = (client.statements - before[0], client.api_calls - before[1])
        return result

    try:
        measure(
            "source_upload_batch",
            lambda: upload_routes._register_uploaded_sources(
                "alice",
                "count-task",
                [
                    {
                        "kind": "source.slides",
                        "s3_key": "users/alice/tasks/count-task/deck.pdf",
                        "file_path": str(task_dir / "deck.pdf"),
                        "filename": "deck.pdf",
                    },
                    {
                        "kind": "source.recording",
                        "s3_key": "users/alice/tasks/count-task/lecture.mp4",
                        "file_path": str(task_dir / "lecture.mp4"),
                        "filename": "lecture.mp4",
                    },
                    {
                        "kind": "source.subtitle",
                        "s3_key": "users/alice/tasks/count-task/lecture.vtt",
                        "file_path": str(task_dir / "lecture.vtt"),
                        "filename": "lecture.vtt",
                    },
                ],
            ),
        )
        pages = measure("slide_pages_30_batch", lambda: record_slide_pages(str(task_dir)))
        assert len(pages) == 30
        assert all(page.content_ref["type"] == "blob" for page in pages)
        payload = {f"page_{index:03d}": {"detailed_markdown": f"page {index}"} for index in range(1, 31)}
        measure("slide_page_analysis", lambda: record_slide_page_analysis(str(task_dir), payload))
        measure("frame_lists_batch", lambda: record_frame_lists(str(task_dir), frame_names, frame_names[:2]))
        frames = measure(
            "frame_files_3_batch",
            lambda: record_frame_files(str(task_dir), [str(frames_dir / name) for name in frame_names]),
        )
        assert len(frames) == 3
        measure(
            "recording_page_analysis",
            lambda: record_recording_page_analysis(
                str(task_dir), {name[:-4]: {"detailed_markdown": name} for name in frame_names}
            ),
        )
        measure("transcript", lambda: transcript_pipeline._record_transcript(str(task_dir), str(task_dir / "lecture.vtt")))

        artifact = get_artifact_store().head(workspace, "source.slides", "deck.pdf")
        assert artifact is not None
        assert artifact.content_ref["type"] == "reference"
        assert artifact.content_ref["path"] == "deck.pdf"
        assert artifact.content_ref["sha256"] == hashlib.sha256(b"%PDF-1.4 slides").hexdigest()
        assert artifact.content_ref["size"] == len(b"%PDF-1.4 slides")
        assert not (task_dir / ".artifacts" / "blobs" / "deck.pdf").exists()

        print("DATA_API_STATEMENT_COUNTS", json.dumps(phases, sort_keys=True), flush=True)
        assert phases["source_upload_batch"] == (6, 8)
        assert phases["slide_pages_30_batch"][0] <= 10
        assert phases["frame_files_3_batch"][0] <= 10
        assert sum(statements for statements, _api in phases.values()) <= 72
    finally:
        connection.close()
        with engine.begin() as cleanup:
            cleanup.execute(
                text("DELETE FROM op_records WHERE workspace = :workspace"),
                {"workspace": workspace},
            )
            cleanup.execute(
                text(
                    "DELETE FROM artifact_heads WHERE workspace = :workspace"
                ),
                {"workspace": workspace},
            )
            cleanup.execute(
                text("DELETE FROM artifacts WHERE workspace = :workspace"),
                {"workspace": workspace},
            )
