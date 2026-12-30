"""Artifact kind schemas, validation and legacy-format migration.

Basic artifact kinds carry a schema version. New writes are normalized to the
current schema; reads of older versions migrate their payload and persist a new
version on the same kind/key. Legacy task files that never had an artifact row
are registered with schema_version 0 so the first read migrates them.

The persisted JSON shapes intentionally keep the fields existing readers
already understand (for example ``slides.page_analysis`` stays a map of page
key to entry) so old task directories keep opening while a new version is
recorded.
"""

from __future__ import annotations

import json
import re
from typing import Any

SCHEMA_VERSIONS: dict[str, int] = {
    "slides.page_analysis": 1,
    "slides.page_text": 1,
    "recording.page_analysis": 1,
    "recording.frames": 1,
    "recording.transcript": 1,
    "recording.audio": 1,
    "paper.layout": 1,
    "paper.translation": 1,
    "note.source_index": 1,
    "note.outline": 1,
    "note.outline.skeleton": 1,
    "note.chapter.skeleton": 1,
    "note.merged": 1,
    "note.chapter": 1,
    "note.chapter.draft": 1,
    "note.repair": 1,
    "note.final": 1,
    "slides.pages": 1,
    "recording.frame": 1,
    "source.slides": 1,
    "source.recording": 1,
    "source.subtitle": 1,
    "source.paper": 1,
    "source.paper_json": 1,
}

DEFAULT_SCHEMA_VERSION = 1
BINARY_KINDS = frozenset({"slides.pages", "recording.frame"})
_NOTE_JSON_KINDS = frozenset({"note.source_index", "note.outline", "note.outline.skeleton", "note.chapter.skeleton"})
STRUCTURED_JSON_KINDS = frozenset(
    {
        "slides.page_analysis",
        "slides.page_text",
        "recording.page_analysis",
        "recording.frames",
        "recording.transcript",
        "paper.layout",
        "paper.translation",
        *_NOTE_JSON_KINDS,
    }
)


class ArtifactSchemaError(ValueError):
    """An artifact payload does not match its kind's schema."""


def current_schema_version(kind: str) -> int:
    if kind.startswith("source."):
        return SCHEMA_VERSIONS.get(kind, DEFAULT_SCHEMA_VERSION)
    return SCHEMA_VERSIONS.get(kind, DEFAULT_SCHEMA_VERSION)


def _page_analysis(payload: Any) -> dict[str, Any]:
    if payload is None:
        return {}
    if isinstance(payload, str):
        payload = json.loads(payload)
    if not isinstance(payload, dict):
        raise ArtifactSchemaError("page_analysis must be an object keyed by page")
    if set(payload) <= {"pages", "schema_version"} and isinstance(payload.get("pages"), dict):
        payload = payload["pages"]
    normalized: dict[str, Any] = {}
    for key, value in payload.items():
        if isinstance(value, str):
            normalized[str(key)] = {"detailed_markdown": value}
        elif isinstance(value, dict):
            entry = dict(value)
            markdown = entry.get("detailed_markdown")
            if markdown is None:
                for alias in ("markdown", "text", "description"):
                    if isinstance(entry.get(alias), str):
                        entry["detailed_markdown"] = entry[alias]
                        break
            normalized[str(key)] = entry
        else:
            normalized[str(key)] = {"detailed_markdown": str(value or "")}
    return normalized


def _frames(payload: Any) -> dict[str, list[str]]:
    if isinstance(payload, str):
        payload = json.loads(payload)
    if isinstance(payload, list):
        return {"frames": [str(item) for item in payload]}
    if isinstance(payload, dict):
        frames = payload.get("frames")
        if frames is None:
            for alias in ("keep", "selected", "all"):
                if alias in payload:
                    frames = payload[alias]
                    break
        if isinstance(frames, list):
            return {"frames": [str(item) for item in frames]}
    raise ArtifactSchemaError("recording.frames must carry a frames list")


_VTT_HEADER = re.compile(r"^\s*WEBVTT\b", re.IGNORECASE)


def _transcript_format(content: str) -> str:
    stripped = content.lstrip()
    if _VTT_HEADER.match(stripped):
        return "vtt"
    if "-->" in content:
        return "srt"
    if stripped.startswith("{") or stripped.startswith("["):
        try:
            parsed = json.loads(content)
        except json.JSONDecodeError:
            return "txt"
        if isinstance(parsed, (dict, list)):
            return "json"
    return "txt"


def _transcript(payload: Any) -> dict[str, Any]:
    if isinstance(payload, str):
        return {"format": _transcript_format(payload), "content": payload}
    if isinstance(payload, list):
        return {"format": "json", "content": json.dumps(payload, ensure_ascii=False)}
    if isinstance(payload, dict):
        content = payload.get("content")
        if isinstance(content, str):
            fmt = payload.get("format")
            if fmt not in {"vtt", "srt", "txt", "json"}:
                fmt = _transcript_format(content)
            return {"format": fmt, "content": content}
        if isinstance(content, list):
            segments = content
            return {"format": "json", "content": json.dumps(segments, ensure_ascii=False)}
        if "segments" in payload and isinstance(payload["segments"], list):
            return {"format": "json", "content": json.dumps(payload, ensure_ascii=False)}
        if "text" in payload and isinstance(payload["text"], str):
            return {"format": "txt", "content": payload["text"]}
    raise ArtifactSchemaError("recording.transcript must carry text content")


def _layout(payload: Any) -> dict[str, Any]:
    if isinstance(payload, str):
        payload = json.loads(payload)
    if not isinstance(payload, dict):
        raise ArtifactSchemaError("paper.layout must be an object")
    if "pdf_info" in payload and "pages" not in payload:
        try:
            from app.notes.export_routes import _extract_mineru_layout

            extracted = _extract_mineru_layout(payload)
        except Exception as exc:  # pragma: no cover - defensive against cyclic imports
            raise ArtifactSchemaError("paper.layout cannot read MinerU payload") from exc
        return {"pages": extracted.get("pages", [])}
    pages = payload.get("pages")
    if not isinstance(pages, list):
        raise ArtifactSchemaError("paper.layout must contain a pages list")
    normalized_pages: list[dict[str, Any]] = []
    for fallback_index, page in enumerate(pages):
        if not isinstance(page, dict):
            continue
        raw_index = page.get("pageIndex", page.get("page_idx", fallback_index))
        raw_width = page.get("width")
        raw_height = page.get("height")
        if (
            isinstance(raw_index, bool)
            or not isinstance(raw_index, (int, str))
            or isinstance(raw_width, bool)
            or not isinstance(raw_width, (int, float, str))
            or isinstance(raw_height, bool)
            or not isinstance(raw_height, (int, float, str))
        ):
            raise ArtifactSchemaError("paper.layout page has invalid geometry")
        try:
            page_index = int(raw_index)
            width = float(raw_width)
            height = float(raw_height)
        except (TypeError, ValueError) as exc:
            raise ArtifactSchemaError("paper.layout page has invalid geometry") from exc
        blocks = page.get("blocks")
        if not isinstance(blocks, list):
            blocks = []
        entry = dict(page)
        entry["pageIndex"] = page_index
        entry["width"] = width
        entry["height"] = height
        entry["blocks"] = blocks
        normalized_pages.append(entry)
    result = dict(payload)
    result["pages"] = normalized_pages
    return result


def _translation(payload: Any) -> dict[str, Any]:
    if isinstance(payload, str):
        payload = json.loads(payload)
    if not isinstance(payload, dict):
        raise ArtifactSchemaError("paper.translation must be an object")
    if "translations" in payload and "blocks" not in payload and isinstance(payload["translations"], dict):
        blocks = {
            str(block_id): {"translated_text": text}
            for block_id, text in payload["translations"].items()
            if isinstance(text, str)
        }
        payload = {
            "version": 1,
            "file_name": payload.get("file_name", ""),
            "target_language": payload.get("target_language", "zh-CN"),
            "blocks": blocks,
        }
    blocks = payload.get("blocks")
    if not isinstance(blocks, dict):
        raise ArtifactSchemaError("paper.translation blocks must be an object")
    result = dict(payload)
    result.setdefault("version", 1)
    result.setdefault("file_name", "")
    result.setdefault("target_language", "zh-CN")
    result["blocks"] = {
        str(block_id): dict(block) if isinstance(block, dict) else {"translated_text": str(block)}
        for block_id, block in blocks.items()
    }
    return result


def migrate_payload(kind: str, payload: Any) -> Any:
    """Validate ``payload`` for ``kind`` and upgrade legacy shapes to the current schema."""
    if kind == "slides.page_text":
        if not isinstance(payload, dict) or not all(
            isinstance(key, str) and re.fullmatch(r"[0-9a-f]{8}_\d{3,}", key) and isinstance(text, str)
            for key, text in payload.items()
        ):
            raise ArtifactSchemaError("slides.page_text must map slide page keys to text")
        return payload
    if kind in {"slides.page_analysis", "recording.page_analysis"}:
        return _page_analysis(payload)
    if kind == "recording.frames":
        return _frames(payload)
    if kind == "recording.transcript":
        return _transcript(payload)
    if kind == "paper.layout":
        return _layout(payload)
    if kind == "paper.translation":
        return _translation(payload)
    if kind in _NOTE_JSON_KINDS:
        if isinstance(payload, str):
            try:
                payload = json.loads(payload)
            except json.JSONDecodeError as exc:
                raise ArtifactSchemaError(f"{kind} must be valid JSON") from exc
        if not isinstance(payload, (dict, list)):
            raise ArtifactSchemaError(f"{kind} must be a JSON object or array")
        return payload
    return payload
