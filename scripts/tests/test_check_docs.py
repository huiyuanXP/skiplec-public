#!/usr/bin/env python3

import contextlib
import importlib.util
import io
import subprocess
import tempfile
import unittest
from pathlib import Path


ROOT = Path(__file__).resolve().parents[2]
SPEC = importlib.util.spec_from_file_location("check_docs", ROOT / "scripts/check_docs.py")
MODULE = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(MODULE)

VALID_FILES = {
    "docs/README.md": "# Index\n\n[app](../backend/app/README.md)\n[app files](../backend/app/README.md#文件)\n",
    "backend/app/README.md": "# App\n\n## 文件\n\n| `main.py` | entry |\n\n[back](../../docs/README.md#index)\n",
    "backend/app/main.py": "print('ok')\n",
}


class CheckDocsTests(unittest.TestCase):
    def run_checker(self, files):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            subprocess.run(["git", "init", "-q"], cwd=root, check=True)
            for rel, text in files.items():
                path = root / rel
                path.parent.mkdir(parents=True, exist_ok=True)
                path.write_text(text, encoding="utf-8")
            output = io.StringIO()
            with contextlib.redirect_stdout(output):
                code = MODULE.main(root)
            return code, output.getvalue()

    def test_consistent_docs_pass(self):
        code, output = self.run_checker(VALID_FILES)
        self.assertEqual(code, 0, output)
        self.assertIn("0 errors", output)

    def test_broken_link_fails(self):
        files = dict(VALID_FILES)
        files["docs/README.md"] += "[gone](../backend/missing.md)\n"
        code, output = self.run_checker(files)
        self.assertEqual(code, 1)
        self.assertIn("broken link -> ../backend/missing.md", output)

    def test_missing_anchor_fails(self):
        files = dict(VALID_FILES)
        files["docs/README.md"] += "[bad](../backend/app/README.md#接入)\n[self](#nope)\n"
        code, output = self.run_checker(files)
        self.assertEqual(code, 1)
        self.assertIn("missing anchor -> ../backend/app/README.md#接入", output)
        self.assertIn("missing anchor -> #nope", output)

    def test_unindexed_module_readme_fails(self):
        files = dict(VALID_FILES)
        files["frontend/README.md"] = "# Frontend\n"
        code, output = self.run_checker(files)
        self.assertEqual(code, 1)
        self.assertIn("module README not indexed -> frontend/README.md", output)

    def test_unknown_backticked_file_fails(self):
        files = dict(VALID_FILES)
        files["backend/app/README.md"] += "`ghost.py` 与 `app/main.py`\n"
        code, output = self.run_checker(files)
        self.assertEqual(code, 1)
        self.assertIn("unknown file name -> ghost.py", output)
        self.assertNotIn("app/main.py", output.replace("ghost.py", ""))

    def test_links_inside_code_fences_are_ignored(self):
        files = dict(VALID_FILES)
        files["docs/README.md"] += "```\n[x](nowhere.md)\n```\n"
        code, output = self.run_checker(files)
        self.assertEqual(code, 0, output)

    def test_features_long_line_fails(self):
        files = dict(VALID_FILES)
        files["docs/features.md"] = "中" * 200 + "\n" + "文" * 201 + "\n"
        code, output = self.run_checker(files)
        self.assertEqual(code, 1)
        self.assertIn(
            "docs/features.md:2: line has 201 characters, limit 200 -> split it into one fact per line",
            output,
        )
        self.assertNotIn("docs/features.md:1:", output)


if __name__ == "__main__":
    unittest.main()
