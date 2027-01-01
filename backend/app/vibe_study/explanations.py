"""Save completed explanation turns and retain the last usable version."""

from datetime import UTC, datetime

from fastapi import HTTPException

from app.kernel.artifacts import FileArtifactError
from app.notes.trash import ensure_live_note
from app.vibe_study.artifacts import VibeArtifacts, locked_explanation
from app.vibe_study.branches import note_text
from app.vibe_study.schemas import ExplanationBody, snapshot_explanation


def store_explanation(username: str, clerk_user_id: str, task_id: str, body: ExplanationBody) -> None:
    artifacts = VibeArtifacts(username)
    with locked_explanation(username, task_id):
        ensure_live_note(clerk_user_id, task_id)
        note_text(username, task_id)
        try:
            current = artifacts.read_explanation(task_id)
            previous = current.get("previous") if current else None
            if body.generation_id is not None and any(
                isinstance(version, dict) and version.get("generation_id") == body.generation_id
                for version in (current, previous)
            ):
                return

            document = body.model_dump()
            for key in ("note_sha256", "generation_id"):
                if document[key] is None:
                    del document[key]
            document["created_at"] = datetime.now(UTC).isoformat()
            # Repeated truncations keep the last complete explanation available to restore.
            kept = previous if current and current.get("output_truncated") is True else current
            if isinstance(kept, dict) and (snapshot := snapshot_explanation(kept)) is not None:
                document["previous"] = snapshot
            artifacts.write_explanation(task_id, document)
        except FileArtifactError as exc:
            raise HTTPException(status_code=503, detail=str(exc)) from exc
