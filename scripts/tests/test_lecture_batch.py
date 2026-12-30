#!/usr/bin/env python3

import importlib.util
import io
import json
import os
import sys
import tempfile
import unittest
import urllib.error
from contextlib import redirect_stdout
from pathlib import Path
from unittest import mock
from urllib.parse import urlsplit

ROOT = Path(__file__).resolve().parents[2]
SPEC = importlib.util.spec_from_file_location("lecture_batch", ROOT / "scripts/lecture_batch.py")
MODULE = importlib.util.module_from_spec(SPEC)
sys.modules["lecture_batch"] = MODULE
SPEC.loader.exec_module(MODULE)


class FakeResponse:
    def __init__(self, payload):
        self.payload = payload

    def read(self):
        return json.dumps(self.payload).encode()

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        return False


class FakeServer:
    """Routes (method, path) to a payload, a list of payloads (consumed in order), or an (code, detail) error."""

    def __init__(self, routes):
        self.routes = routes
        self.calls = []

    def __call__(self, req, timeout=None):
        path = urlsplit(req.full_url).path
        body = req.data.decode("utf-8", "replace") if req.data else ""
        self.calls.append((req.get_method(), path, body, dict(req.header_items())))
        route = self.routes[(req.get_method(), path)]
        if isinstance(route, list):
            route = route.pop(0) if len(route) > 1 else route[0]
        if isinstance(route, tuple):
            code, detail = route
            raise urllib.error.HTTPError(req.full_url, code, "err", {}, io.BytesIO(json.dumps({"detail": detail}).encode()))
        return FakeResponse(route)

    def paths(self):
        return [(m, p) for m, p, _, _ in self.calls]


def task(status="completed", **extra):
    return {"status": status, "progress": 100, "current_step": "x", **extra}


class Base(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        self.out = self.root / "lectures"
        self.slides = self.root / "L2.pdf"
        self.slides.write_bytes(b"%PDF")
        for lid in ("L2", "L4"):
            (self.out / lid).mkdir(parents=True)
            (self.out / lid / "a.m4a").write_bytes(b"audio")
        (self.out / "L5").mkdir()
        self.manifest = self.root / "m.json"
        self.manifest.write_text(json.dumps({
            "output_dir": str(self.out),
            "lectures": [
                {"id": "L2", "title": "Two", "action": "generate", "skiplec_task": "", "slides_pdf": str(self.slides)},
                {"id": "L4", "title": "Four", "action": "enrich", "skiplec_task": "20-01-02-03-04-1234ab", "slides_pdf": ""},
                {"id": "L5", "title": "Five", "action": "enrich", "skiplec_task": "t5", "slides_pdf": ""},
                {"id": "L8", "title": "Eight", "action": "skip", "skiplec_task": "t8", "slides_pdf": ""},
            ],
        }))

    def tearDown(self):
        self.tmp.cleanup()

    def run_main(self, *args, server=None):
        buf = io.StringIO()
        with redirect_stdout(buf):
            code = MODULE.main([str(self.manifest), "--poll-interval", "0", *args], opener=server, sleep=lambda s: None)
        return code, buf.getvalue()

    def results(self):
        return json.loads(self.manifest.with_name("m.results.json").read_text())


class ManifestTests(Base):
    def test_load_expands_tilde_and_finds_audio(self):
        data = json.loads(self.manifest.read_text())
        data["output_dir"] = "~/x"
        self.manifest.write_text(json.dumps(data))
        out_dir, _ = MODULE.load_manifest(self.manifest)
        self.assertEqual(out_dir, Path("~/x").expanduser())

    def test_audio_discovery(self):
        _, lectures = MODULE.load_manifest(self.manifest)
        by = {lec.id: lec for lec in lectures}
        self.assertEqual(by["L4"].audio.name, "a.m4a")
        self.assertIn("no audio", by["L5"].audio_error)
        (self.out / "L4" / "b.mp3").write_bytes(b"x")
        with self.assertRaises(MODULE.LectureError):
            MODULE.find_audio(self.out / "L4")

    def test_task_folder_format(self):
        self.assertRegex(MODULE.new_task_folder(), r"^\d{2}-\d{2}-\d{2}-\d{2}-\d{2}-[0-9a-f]{6}$")

    def test_multipart_encoding(self):
        body, ctype = MODULE.encode_multipart({"a": "1"}, {"file": self.slides})
        boundary = ctype.split("boundary=")[1].encode()
        self.assertIn(b'name="a"\r\n\r\n1\r\n', body)
        self.assertIn(b'name="file"; filename="L2.pdf"', body)
        self.assertIn(b"application/pdf", body)
        self.assertTrue(body.endswith(b"--" + boundary + b"--\r\n"))


class CliTests(Base):
    def test_api_defaults_to_docker_web_port(self):
        with mock.patch.dict(os.environ, {}, clear=False):
            os.environ.pop(MODULE.API_ENV, None)
            code, out = self.run_main("--dry-run", "--only", "L2")
        self.assertEqual(code, 0)
        self.assertIn("POST http://localhost:8088/api/file_parser/slides", out)

    def test_api_reads_skiplec_api_and_accepts_suffix(self):
        with mock.patch.dict(os.environ, {MODULE.API_ENV: "http://localhost:8088/api"}):
            code, out = self.run_main("--dry-run", "--only", "L2")
        self.assertEqual(code, 0)
        self.assertIn("POST http://localhost:8088/api/file_parser/slides", out)
        with mock.patch.dict(os.environ, {MODULE.API_ENV: "http://env:9000"}):
            code, out = self.run_main("--dry-run", "--only", "L2", "--api", "http://flag:7000/api")
        self.assertEqual(code, 0)
        self.assertIn("POST http://flag:7000/api/file_parser/slides", out)

    def test_dry_run_prints_plans_and_makes_no_requests(self):
        server = FakeServer({})
        code, out = self.run_main("--dry-run", server=server)
        self.assertEqual(code, 0)
        self.assertEqual(server.calls, [])
        self.assertIn("/api/file_parser/slides", out)
        self.assertIn("/api/file_parser/notes/20-01-02-03-04-1234ab/enrich", out)
        self.assertIn("[L5] SKIP: no audio", out)
        self.assertIn("[L8] SKIP: action=skip", out)
        self.assertFalse(self.manifest.with_name("m.results.json").exists())

    def test_only_filter_and_unknown_id(self):
        _, out = self.run_main("--dry-run", "--only", "L4")
        self.assertIn("[L4]", out)
        self.assertNotIn("[L2]", out)
        code, _ = self.run_main("--dry-run", "--only", "nope")
        self.assertEqual(code, 2)

    def test_enrich_sequence(self):
        folder = "20-01-02-03-04-1234ab"
        server = FakeServer({
            ("POST", "/api/file_parser/recording"): {"task_id": "r1", "task_folder": folder, "status": "pending"},
            ("GET", "/api/file_parser/task/r1"): [task("processing"), task()],
            ("POST", f"/api/file_parser/notes/{folder}/enrich"): {"task_id": "e1", "status": "pending"},
            ("GET", "/api/file_parser/task/e1"): task(result={"backup_path": "/b/note.md", "enrich": {"chapters": [{"title": "Ch1", "status": "enriched"}]}}),
        })
        code, out = self.run_main("--only", "L4", "--force", "--language", "中文", "--token", "tok", server=server)
        self.assertEqual(code, 0)
        self.assertEqual(
            [p for _, p in server.paths()],
            ["/api/file_parser/recording", "/api/file_parser/task/r1", "/api/file_parser/task/r1",
             f"/api/file_parser/notes/{folder}/enrich", "/api/file_parser/task/e1"],
        )
        self.assertIn("force", server.calls[3][2])
        self.assertEqual(server.calls[0][3]["Authorization"], "Bearer tok")
        self.assertIn('name="task_folder"\r\n\r\n' + folder, server.calls[0][2])
        res = self.results()["L4"]
        self.assertEqual((res["status"], res["backup_path"]), ("done", "/b/note.md"))
        self.assertIn("Ch1: enriched", out)

    def test_enrich_already_enriched_is_skipped(self):
        folder = "20-01-02-03-04-1234ab"
        server = FakeServer({
            ("POST", "/api/file_parser/recording"): {"task_id": "r1"},
            ("GET", "/api/file_parser/task/r1"): task(),
            ("POST", f"/api/file_parser/notes/{folder}/enrich"): (409, "This note was already enriched with this recording. Enrich again with force=true."),
        })
        code, _ = self.run_main("--only", "L4", server=server)
        self.assertEqual(code, 0)
        self.assertEqual(self.results()["L4"]["status"], "skipped")

    def test_failure_exit_code_and_results_merge(self):
        self.manifest.with_name("m.results.json").write_text(json.dumps({"L9": {"status": "done"}}))
        server = FakeServer({
            ("POST", "/api/file_parser/recording"): {"task_id": "r1"},
            ("GET", "/api/file_parser/task/r1"): task("failed", error_message="boom"),
        })
        code, _ = self.run_main("--only", "L4", server=server)
        self.assertEqual(code, 1)
        res = self.results()
        self.assertEqual(res["L9"]["status"], "done")
        self.assertIn("boom", res["L4"]["message"])

    def test_generate_sequence(self):
        server = FakeServer({
            ("POST", "/api/file_parser/slides"): {"task_id": "s1"},
            ("POST", "/api/file_parser/recording"): {"task_id": "r1"},
            ("GET", "/api/file_parser/task/s1"): task(),
            ("GET", "/api/file_parser/task/r1"): [task("processing"), task()],
            ("POST", "/api/file_parser/generate-note"): {"task_id": "n1"},
            ("GET", "/api/file_parser/task/n1"): task(),
        })
        code, _ = self.run_main("--only", "L2", server=server)
        self.assertEqual(code, 0)
        posts = [(p, b) for m, p, b, _ in server.calls if m == "POST"]
        self.assertEqual([p for p, _ in posts], ["/api/file_parser/slides", "/api/file_parser/recording", "/api/file_parser/generate-note"])
        folder = self.results()["L2"]["task_folder"]
        self.assertRegex(folder, r"^\d{2}-\d{2}-\d{2}-\d{2}-\d{2}-[0-9a-f]{6}$")
        for _, body in posts:
            self.assertIn(folder, body)
            self.assertIn('name="provider"\r\n\r\n\r\n', body)
        self.assertIn('name="mode"\r\n\r\nchaptered', posts[2][1])
        self.assertIn('name="files"; filename="L2.pdf"', posts[0][1])
        self.assertEqual(self.results()["L2"]["task_ids"], {"slides": "s1", "recording": "r1", "note": "n1"})

    def test_parse_model_is_used_for_slides_and_recording_only(self):
        server = FakeServer({
            ("POST", "/api/file_parser/slides"): {"task_id": "s1"},
            ("POST", "/api/file_parser/recording"): {"task_id": "r1"},
            ("GET", "/api/file_parser/task/s1"): task(),
            ("GET", "/api/file_parser/task/r1"): task(),
            ("POST", "/api/file_parser/generate-note"): {"task_id": "n1"},
            ("GET", "/api/file_parser/task/n1"): task(),
        })
        code, _ = self.run_main("--only", "L2", "--parse-model", "qwen3.8:27b", server=server)
        self.assertEqual(code, 0)
        slides, recording, note = [b for m, _, b, _ in server.calls if m == "POST"]
        for body in (slides, recording):
            self.assertIn('name="model"\r\n\r\nqwen3.8:27b', body)
            self.assertIn('name="note_model"\r\n\r\nclaude-opus-5-5', body)
        self.assertIn('name="model"\r\n\r\nclaude-opus-5-5', note)

    def test_generate_without_slides_is_skipped(self):
        self.slides.unlink()
        code, _ = self.run_main("--only", "L2", server=FakeServer({}))
        self.assertEqual(code, 0)
        self.assertIn("slides_pdf missing", self.results()["L2"]["message"])

    def test_transient_poll_error_is_retried(self):
        api = MODULE.Api(MODULE.Options(), FakeServer({("GET", "/api/file_parser/task/x"): [(503, "busy"), task()]}), lambda s: None)
        self.assertEqual(api.poll("recording", "L4", "x")["status"], "completed")


if __name__ == "__main__":
    unittest.main()
