#!/usr/bin/env python3
# /// script
# requires-python = ">=3.12"
# dependencies = []
# ///
"""Batch driver: enrich existing Skiplec notes with lecture audio, or generate new notes from audio + slides.

Usage: uv run scripts/lecture_batch.py MANIFEST [--only ID ...] [--dry-run] [--api URL] ...
"""

from __future__ import annotations

import argparse
import json
import mimetypes
import os
import secrets
import sys
import time
import urllib.error
import urllib.request
import uuid
from collections.abc import Callable
from dataclasses import dataclass, field
from datetime import datetime
from pathlib import Path
from typing import Any

AUDIO_SUFFIXES = (".m4a", ".mp3", ".wav", ".mp4")
TERMINAL_FAILURES = {"failed", "cancelled", "timed_out"}
TRANSIENT_CODES = {502, 503, 504}
DEFAULT_API = "http://localhost:8088"
API_ENV = "SKIPLEC_API"
Opener = Callable[..., Any]


def normalize_api(value: str) -> str:
    root = value.strip().rstrip("/")
    return root[:-4].rstrip("/") if root.endswith("/api") else root


class LectureError(Exception):
    """A lecture-level failure; the batch continues with the next lecture."""


class AlreadyEnriched(LectureError):
    pass


@dataclass
class Lecture:
    id: str
    title: str
    action: str
    skiplec_task: str
    slides_pdf: Path | None
    audio: Path | None = None
    audio_error: str = ""


@dataclass
class Options:
    api: str = DEFAULT_API
    token: str = ""
    model: str = "claude-opus-5-5"
    parse_model: str = ""  # slide/recording parse model; empty means `model`
    provider: str = ""
    language: str = ""
    force: bool = False
    poll_interval: float = 10
    timeout_min: float = 120

    def __post_init__(self) -> None:
        self.api = normalize_api(self.api)


@dataclass
class Outcome:
    action: str
    status: str = "failed"
    task_folder: str = ""
    task_ids: dict[str, str] = field(default_factory=dict)
    backup_path: str = ""
    message: str = ""

    def to_json(self) -> dict[str, Any]:
        data: dict[str, Any] = {
            "action": self.action,
            "status": self.status,
            "task_folder": self.task_folder,
            "task_ids": self.task_ids,
            "message": self.message,
        }
        if self.backup_path:
            data["backup_path"] = self.backup_path
        return data


# ---------- manifest ----------


def find_audio(directory: Path) -> Path:
    files = sorted(p for p in directory.glob("*") if p.is_file() and p.suffix.lower() in AUDIO_SUFFIXES)
    if not directory.is_dir() or not files:
        raise LectureError(f"no audio file ({'/'.join(AUDIO_SUFFIXES)}) in {directory}")
    if len(files) > 1:
        raise LectureError(f"several audio files in {directory}: {', '.join(p.name for p in files)}")
    return files[0]


def load_manifest(path: Path) -> tuple[Path, list[Lecture]]:
    data = json.loads(path.read_text(encoding="utf-8"))
    output_dir = Path(data["output_dir"]).expanduser()
    lectures = []
    for item in data["lectures"]:
        slides = item.get("slides_pdf") or ""
        lecture = Lecture(
            id=item["id"],
            title=item.get("title", ""),
            action=item.get("action", "skip"),
            skiplec_task=item.get("skiplec_task", ""),
            slides_pdf=Path(slides).expanduser() if slides else None,
        )
        try:
            lecture.audio = find_audio(output_dir / lecture.id)
        except LectureError as exc:
            lecture.audio_error = str(exc)
        lectures.append(lecture)
    return output_dir, lectures


def new_task_folder(now: datetime | None = None) -> str:
    now = now or datetime.now()
    return f"{now:%y-%m-%d-%H-%M}-{secrets.token_hex(3)}"


# ---------- multipart / http ----------


def encode_multipart(
    fields: dict[str, str], files: dict[str, Path] | None = None
) -> tuple[bytes, str]:
    boundary = uuid.uuid4().hex
    parts: list[bytes] = []
    for name, value in fields.items():
        parts.append(
            f'--{boundary}\r\nContent-Disposition: form-data; name="{name}"\r\n\r\n{value}\r\n'.encode()
        )
    for name, path in (files or {}).items():
        ctype = mimetypes.guess_type(path.name)[0] or "application/octet-stream"
        parts.append(
            (
                f'--{boundary}\r\nContent-Disposition: form-data; name="{name}"; '
                f'filename="{path.name}"\r\nContent-Type: {ctype}\r\n\r\n'
            ).encode()
        )
        parts.append(path.read_bytes())
        parts.append(b"\r\n")
    parts.append(f"--{boundary}--\r\n".encode())
    return b"".join(parts), f"multipart/form-data; boundary={boundary}"


class HttpStatusError(Exception):
    def __init__(self, code: int, detail: str):
        super().__init__(f"HTTP {code}: {detail}")
        self.code = code
        self.detail = detail


class Api:
    def __init__(self, opts: Options, opener: Opener | None = None, sleep: Callable[[float], None] = time.sleep):
        self.opts = opts
        self.opener = opener or urllib.request.urlopen
        self.sleep = sleep

    def call(
        self,
        method: str,
        path: str,
        fields: dict[str, str] | None = None,
        files: dict[str, Path] | None = None,
        retries: int = 0,
    ) -> dict[str, Any]:
        headers: dict[str, str] = {}
        body = None
        if method == "POST":
            body, headers["Content-Type"] = encode_multipart(fields or {}, files)
        if self.opts.token:
            headers["Authorization"] = f"Bearer {self.opts.token}"
        url = self.opts.api.rstrip("/") + path
        for attempt in range(retries + 1):
            req = urllib.request.Request(url, data=body, headers=headers, method=method)
            try:
                with self.opener(req, timeout=600) as resp:
                    return json.loads(resp.read().decode() or "{}")
            except urllib.error.HTTPError as exc:
                if exc.code in TRANSIENT_CODES and attempt < retries:
                    self.sleep(2 * (attempt + 1))
                    continue
                raise HttpStatusError(exc.code, _detail(exc)) from exc
            except (urllib.error.URLError, ConnectionError, TimeoutError) as exc:
                if attempt < retries:
                    self.sleep(2 * (attempt + 1))
                    continue
                raise LectureError(f"cannot reach {url}: {exc}") from exc
        raise LectureError(f"cannot reach {url}")

    def poll(self, label: str, lid: str, task_id: str) -> dict[str, Any]:
        deadline = time.monotonic() + self.opts.timeout_min * 60
        last: tuple[Any, ...] = ()
        while True:
            task = self.call("GET", f"/api/file_parser/task/{task_id}", retries=5)
            state = (task.get("status"), task.get("progress"), task.get("current_step"))
            if state != last:
                last = state
                print(f"[{lid}] {label} {task.get('progress', 0)}% {task.get('current_step') or task.get('status')}", flush=True)
            status = task.get("status")
            if status == "completed":
                return task
            if status in TERMINAL_FAILURES:
                raise LectureError(f"{label} {status}: {task.get('error_message') or 'no error message'}")
            if time.monotonic() > deadline:
                raise LectureError(f"{label} still {status} after {self.opts.timeout_min} min")
            self.sleep(self.opts.poll_interval)


def _detail(exc: urllib.error.HTTPError) -> str:
    try:
        raw = exc.read().decode()
        detail = json.loads(raw).get("detail", raw)
        return detail if isinstance(detail, str) else json.dumps(detail, ensure_ascii=False)
    except Exception:
        return str(exc.reason)


# ---------- plans ----------


def recording_fields(lecture: Lecture, opts: Options, task_folder: str, generate: bool) -> dict[str, str]:
    fields = {
        "model": opts.parse_model or opts.model,
        "provider": opts.provider,
        "task_folder": task_folder,
        "selected_sources": "transcript",
        "similarity_threshold": "5",
    }
    if generate:
        fields["note_model"] = opts.model
        fields["task_name"] = lecture.title
    return fields


def slides_fields(lecture: Lecture, opts: Options, task_folder: str) -> dict[str, str]:
    return {
        "model": opts.parse_model or opts.model,
        "provider": opts.provider,
        "task_folder": task_folder,
        "note_model": opts.model,
        "similarity_threshold": "5",
        "task_name": lecture.title,
    }


def enrich_fields(opts: Options, recording_task_id: str) -> dict[str, str]:
    fields = {"model": opts.model, "provider": opts.provider, "recording_task_id": recording_task_id}
    if opts.language:
        fields["language"] = opts.language
    if opts.force:
        fields["force"] = "true"
    return fields


def check_runnable(lecture: Lecture) -> str:
    """Return a skip reason, or '' when the lecture can run."""
    if lecture.action == "skip":
        return "action=skip"
    if lecture.action not in ("enrich", "generate"):
        return f"unknown action {lecture.action!r}"
    if lecture.audio is None:
        return lecture.audio_error
    if lecture.action == "enrich" and not lecture.skiplec_task:
        return "action=enrich but skiplec_task is empty"
    if lecture.action == "generate" and not (lecture.slides_pdf and lecture.slides_pdf.is_file()):
        return f"slides_pdf missing: {lecture.slides_pdf or '(empty)'}"
    return ""


def dry_run_plan(lecture: Lecture, opts: Options) -> list[str]:
    lines = [f"[{lecture.id}] {lecture.action}: {lecture.title}", f"  audio:  {lecture.audio}"]
    if lecture.action == "enrich":
        lines += [
            f"  task:   {lecture.skiplec_task}",
            f"  POST {opts.api}/api/file_parser/recording file=<audio> {recording_fields(lecture, opts, lecture.skiplec_task, False)}",
            "  GET  /api/file_parser/task/{recording_task_id}  until completed",
            f"  POST /api/file_parser/notes/{lecture.skiplec_task}/enrich {enrich_fields(opts, '{recording_task_id}')}",
            "  GET  /api/file_parser/task/{enrich_task_id}  until completed",
        ]
    else:
        folder = "<new YY-MM-DD-HH-MM-xxxxxx>"
        lines += [
            f"  slides: {lecture.slides_pdf}",
            f"  task:   {folder}",
            f"  POST {opts.api}/api/file_parser/slides files=<slides_pdf> {slides_fields(lecture, opts, folder)}",
            f"  POST {opts.api}/api/file_parser/recording file=<audio> {recording_fields(lecture, opts, folder, True)}",
            "  GET  /api/file_parser/task/{slides_task_id}, /task/{recording_task_id}  until completed",
            f"  POST {opts.api}/api/file_parser/generate-note task_folder, model={opts.model}, provider={opts.provider}, mode=chaptered",
            "  GET  /api/file_parser/task/{note_task_id}  until completed",
        ]
    return lines


# ---------- execution ----------


def run_enrich(api: Api, lecture: Lecture, opts: Options) -> Outcome:
    out = Outcome("enrich", task_folder=lecture.skiplec_task)
    assert lecture.audio
    rec = api.call(
        "POST", "/api/file_parser/recording",
        recording_fields(lecture, opts, lecture.skiplec_task, False), {"file": lecture.audio},
    )
    out.task_ids["recording"] = rec["task_id"]
    api.poll("recording", lecture.id, rec["task_id"])
    try:
        enr = api.call(
            "POST", f"/api/file_parser/notes/{lecture.skiplec_task}/enrich",
            enrich_fields(opts, rec["task_id"]),
        )
    except HttpStatusError as exc:
        if exc.code == 409 and "already enriched" in exc.detail:
            out.status, out.message = "skipped", "already enriched"
            return out
        raise LectureError(str(exc)) from exc
    out.task_ids["enrich"] = enr["task_id"]
    task = api.poll("enrich", lecture.id, enr["task_id"])
    result = task.get("result") or {}
    out.backup_path = result.get("backup_path") or ""
    chapters = (result.get("enrich") or {}).get("chapters") or []
    summary = []
    for ch in chapters:
        label = ch.get("title") or ch.get("chapter_id") or ch.get("id") or "?"
        summary.append(f"{label}: {ch.get('status')}")
    print(f"[{lecture.id}] backup: {out.backup_path or '-'}", flush=True)
    for line in summary:
        print(f"[{lecture.id}]   {line}", flush=True)
    out.status, out.message = "done", "; ".join(summary)
    return out


def run_generate(api: Api, lecture: Lecture, opts: Options) -> Outcome:
    assert lecture.audio and lecture.slides_pdf
    folder = new_task_folder()
    out = Outcome("generate", task_folder=folder)
    slides = api.call(
        "POST", "/api/file_parser/slides", slides_fields(lecture, opts, folder), {"files": lecture.slides_pdf}
    )
    out.task_ids["slides"] = slides["task_id"]
    rec = api.call(
        "POST", "/api/file_parser/recording",
        recording_fields(lecture, opts, folder, True), {"file": lecture.audio},
    )
    out.task_ids["recording"] = rec["task_id"]
    pending = {"slides": slides["task_id"], "recording": rec["task_id"]}
    # Poll round-robin so a failure in either task surfaces promptly.
    done: set[str] = set()
    while len(done) < len(pending):
        for label, tid in pending.items():
            if label in done:
                continue
            task = api.call("GET", f"/api/file_parser/task/{tid}", retries=5)
            status = task.get("status")
            print(f"[{lecture.id}] {label} {task.get('progress', 0)}% {task.get('current_step') or status}", flush=True)
            if status == "completed":
                done.add(label)
            elif status in TERMINAL_FAILURES:
                raise LectureError(f"{label} {status}: {task.get('error_message') or 'no error message'}")
        if len(done) < len(pending):
            api.sleep(opts.poll_interval)
    note = api.call(
        "POST", "/api/file_parser/generate-note",
        {"task_folder": folder, "model": opts.model, "provider": opts.provider, "mode": "chaptered"},
    )
    out.task_ids["note"] = note["task_id"]
    api.poll("note", lecture.id, note["task_id"])
    out.status, out.message = "done", f"new note {folder}"
    print(f"[{lecture.id}] new task folder: {folder}", flush=True)
    return out


def process(api: Api, lecture: Lecture, opts: Options) -> Outcome:
    reason = check_runnable(lecture)
    if reason:
        return Outcome(lecture.action, "skipped", lecture.skiplec_task, message=reason)
    try:
        return (run_enrich if lecture.action == "enrich" else run_generate)(api, lecture, opts)
    except HttpStatusError as exc:
        return Outcome(lecture.action, "failed", lecture.skiplec_task, message=str(exc))
    except LectureError as exc:
        return Outcome(lecture.action, "failed", lecture.skiplec_task, message=str(exc))


def write_results(path: Path, new: dict[str, Outcome]) -> None:
    merged: dict[str, Any] = {}
    if path.exists():
        merged = json.loads(path.read_text(encoding="utf-8"))
    for lid, outcome in new.items():
        if outcome.status == "skipped" and merged.get(lid, {}).get("status") == "done":
            continue
        merged[lid] = outcome.to_json()
    path.write_text(json.dumps(merged, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")


def parse_args(argv: list[str] | None) -> argparse.Namespace:
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("manifest", type=Path)
    p.add_argument("--only", nargs="+", default=[], metavar="ID")
    p.add_argument("--dry-run", action="store_true")
    p.add_argument("--api", default=None, help=f"Skiplec API root (default: ${API_ENV} or {DEFAULT_API})")
    p.add_argument("--token", default="")
    p.add_argument("--model", default="claude-opus-5-5", help="note generation / enrichment model")
    p.add_argument("--parse-model", default="", help="slide and recording parse model (default: --model)")
    p.add_argument("--language", default="")
    p.add_argument("--force", action="store_true")
    p.add_argument("--poll-interval", type=float, default=10)
    p.add_argument("--timeout-min", type=float, default=120)
    return p.parse_args(argv)


def main(argv: list[str] | None = None, opener: Opener | None = None, sleep: Callable[[float], None] = time.sleep) -> int:
    args = parse_args(argv)
    manifest = args.manifest.expanduser()
    _, lectures = load_manifest(manifest)
    if args.only:
        unknown = set(args.only) - {lec.id for lec in lectures}
        if unknown:
            print(f"unknown lecture id(s): {', '.join(sorted(unknown))}", file=sys.stderr)
            return 2
        lectures = [lec for lec in lectures if lec.id in args.only]
    api_url = args.api if args.api is not None else (os.environ.get(API_ENV, "").strip() or DEFAULT_API)
    opts = Options(
        api=api_url, token=args.token, model=args.model, parse_model=args.parse_model, language=args.language, force=args.force,
        poll_interval=args.poll_interval, timeout_min=args.timeout_min,
    )
    api = Api(opts, opener, sleep)
    results: dict[str, Outcome] = {}
    for lecture in lectures:
        reason = check_runnable(lecture)
        if reason:
            print(f"[{lecture.id}] SKIP: {reason}")
            results[lecture.id] = Outcome(lecture.action, "skipped", lecture.skiplec_task, message=reason)
            continue
        if args.dry_run:
            print("\n".join(dry_run_plan(lecture, opts)))
            continue
        outcome = process(api, lecture, opts)
        print(f"[{lecture.id}] {outcome.status.upper()}: {outcome.message}")
        results[lecture.id] = outcome
    if args.dry_run:
        return 0
    write_results(manifest.with_name(f"{manifest.stem}.results.json"), results)
    return 1 if any(o.status == "failed" for o in results.values()) else 0


if __name__ == "__main__":
    sys.exit(main())
