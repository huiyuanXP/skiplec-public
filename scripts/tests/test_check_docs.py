#!/usr/bin/env python3

import contextlib
import importlib.util
import io
import os
import subprocess
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
SPEC = importlib.util.spec_from_file_location("check_docs", ROOT / "scripts/check_docs.py")
MODULE = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(MODULE)
EXPORT_SOURCE = ROOT / "scripts/public/export.py"

VALID_FILES = {
    "docs/README.md": (
        "# Index\n\nEnglish · [简体中文](README.zh-CN.md)\n\n"
        "[app](../backend/app/README.md)\n"
        "[app files](../backend/app/README.md#files)\n"
    ),
    "docs/README.zh-CN.md": (
        "# 索引\n\n[English](README.md) · 简体中文\n\n"
        "[app](../backend/app/README.zh-CN.md)\n"
        "[app files](../backend/app/README.zh-CN.md#文件)\n"
    ),
    "backend/app/README.md": (
        "# App\n\nEnglish · [简体中文](README.zh-CN.md)\n\n"
        "## Files\n\n| `main.py` | entry |\n\n"
        "[back](../../docs/README.md#index)\n"
    ),
    "backend/app/README.zh-CN.md": (
        "# App\n\n[English](README.md) · 简体中文\n\n"
        "## 文件\n\n| `main.py` | 入口 |\n\n"
        "[back](../../docs/README.zh-CN.md#索引)\n"
    ),
    "backend/app/main.py": "print('ok')\n",
}

GUIDE_EN = (
    "# Guide\n\nEnglish · [简体中文](guide.zh-CN.md)\n\n"
    "## Steps\n\n```bash\ndocker compose --help\ndocker compose --version\n```\n\n"
    "| Name | Value |\n| --- | --- |\n| `alpha` | one |\n\n"
    "- first\n- second\n\n"
    "See [the app](../backend/app/README.md) and "
    "[its files](../backend/app/README.md#files), and `alpha`.\n"
)

GUIDE_ZH = (
    "# 指南\n\n[English](guide.md) · 简体中文\n\n"
    "## 步骤\n\n```bash\ndocker compose --help  # 帮助\ndocker compose --version\n```\n\n"
    "| 名称 | 值 |\n| --- | --- |\n| `alpha` | 一 |\n\n"
    "- 第一\n- 第二\n\n"
    "见[应用](../backend/app/README.zh-CN.md)和"
    "[它的文件](../backend/app/README.zh-CN.md#文件)，以及 `alpha`。\n"
)


class CheckDocsTests(unittest.TestCase):
    def run_checker(self, files, env=None):
        saved = os.environ.pop("DOCS_LANGUAGE_MISMATCH", None)
        os.environ.update(env or {})
        try:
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
        finally:
            os.environ.pop("DOCS_LANGUAGE_MISMATCH", None)
            if saved is not None:
                os.environ["DOCS_LANGUAGE_MISMATCH"] = saved

    def test_consistent_docs_pass(self):
        code, output = self.run_checker(VALID_FILES)
        self.assertEqual(code, 0, output)
        self.assertIn("0 errors", output)

    def test_bilingual_pair_with_export_passes(self):
        files = {
            "scripts/public/export.py": EXPORT_SOURCE.read_text(encoding="utf-8"),
            "scripts/public/exclude.txt": "scripts/public/\nprivate/\n",
            "private/plan.md": "# Plan\n\n[notes](../docs/guide.zh-CN.md#internal-notes)\n",
            "docs/guide.md": (
                "# Guide\n\nEnglish · [简体中文](guide.zh-CN.md)\n\n"
                "See [the plan](../private/plan.md).\n\n"
                "## Install\n\nRun `docker compose version` and read [install](#install).\n\n"
                "```bash\ndocker compose --help\n```\n\n"
                "<!-- internal:start -->\n## Internal notes\n\nOnly in English: [plan](../private/plan.md)\n"
                "<!-- internal:end -->\n"
            ),
            "docs/guide.zh-CN.md": (
                "# 指南\n\n[English](guide.md) · 简体中文\n\n"
                "见 plan。\n\n"
                "## 安装\n\n运行 `docker compose version` 并阅读[安装](#安装)。\n\n"
                "```bash\ndocker compose --help  # 帮助\n```\n"
            ),
        }
        code, output = self.run_checker(files)
        self.assertEqual(code, 0, output)

    def test_missing_language_fails(self):
        cases = (
            ({"docs/only.md": "# Only\n"},
             "docs/only.md:1: missing Chinese version -> docs/only.zh-CN.md"),
            ({"docs/only.zh-CN.md": "# 仅\n"},
             "docs/only.zh-CN.md:1: missing English version -> docs/only.md"),
        )
        for extra, expected in cases:
            with self.subTest(extra=extra):
                files = dict(VALID_FILES)
                files.update(extra)
                code, output = self.run_checker(files)
                self.assertEqual(code, 1, output)
                self.assertIn(expected, output)

    def test_pair_mismatch_reports_file_and_line(self):
        base = dict(VALID_FILES)
        base["docs/guide.md"] = GUIDE_EN
        base["docs/guide.zh-CN.md"] = GUIDE_ZH
        cases = (
            ("heading level", "docs/guide.zh-CN.md", "## 步骤", "### 步骤", 5,
             "heading levels differ"),
            ("code line", "docs/guide.zh-CN.md", "docker compose --help  # 帮助",
             "docker compose up --help  # 帮助", 8, "code line differs"),
            ("dash before chinese comment", "docs/guide.zh-CN.md",
             "docker compose --help  # 帮助", "docker compose --other  # 帮助", 8,
             "code line differs"),
            ("dash not a comment", "docs/guide.zh-CN.md", "docker compose --version",
             "docker compose --other", 9, "code line differs"),
            ("table row", "docs/guide.zh-CN.md", "| `alpha` | 一 |\n", "", 5,
             "table row differs"),
            ("inline code", "docs/guide.zh-CN.md", "以及 `alpha`", "以及 `beta`", 19,
             "inline code differs"),
            ("link target", "docs/guide.zh-CN.md", "../backend/app/README.zh-CN.md",
             "../backend/app/main.py", 19, "link differs"),
            ("link anchor", "docs/guide.zh-CN.md", "../backend/app/README.zh-CN.md#文件",
             "../backend/app/README.zh-CN.md#app", 19, "link differs"),
            ("wrong language zh", "docs/guide.zh-CN.md", "../backend/app/README.zh-CN.md",
             "../backend/app/README.md", 19, "uses English path"),
            ("wrong language en", "docs/guide.md", "../backend/app/README.md",
             "../backend/app/README.zh-CN.md", 19, "uses Chinese path"),
            ("switch line", "docs/guide.zh-CN.md", "[English](guide.md) · 简体中文",
             "[English](guide.md) · 中文", 3, "switch line"),
        )
        for name, path, old, new, line, message in cases:
            with self.subTest(case=name):
                files = dict(base)
                files[path] = files[path].replace(old, new, 1)
                code, output = self.run_checker(files)
                self.assertEqual(code, 1, output)
                self.assertIn(f"{path}:{line}:", output)
                self.assertIn(message, output)
                if message in {
                    "heading levels differ",
                    "code line differs",
                    "table row differs",
                    "inline code differs",
                    "link differs",
                }:
                    self.assertIn("docs/guide.md:", output)
                    self.assertNotIn(f"update {path}", output)

    def test_first_content_line_must_be_h1(self):
        files = dict(VALID_FILES)
        files["backend/app/README.zh-CN.md"] = files["backend/app/README.zh-CN.md"].replace(
            "# App\n", "App\n", 1
        )
        code, output = self.run_checker(files)
        self.assertEqual(code, 1, output)
        self.assertIn(
            "backend/app/README.zh-CN.md:1: first content line must be an H1 heading",
            output,
        )

    def test_sql_dash_comment_marker(self):
        files = dict(VALID_FILES)
        files["docs/sql.md"] = (
            "# SQL\n\nEnglish · [简体中文](sql.zh-CN.md)\n\n"
            "```sql\nSELECT 1 -- one\n```\n"
        )
        files["docs/sql.zh-CN.md"] = (
            "# SQL\n\n[English](sql.md) · 简体中文\n\n"
            "```sql\nSELECT 1 -- 一\n```\n"
        )
        code, output = self.run_checker(files)
        self.assertEqual(code, 0, output)
        files["docs/sql.zh-CN.md"] = files["docs/sql.zh-CN.md"].replace("SELECT 1", "SELECT 2")
        code, output = self.run_checker(files)
        self.assertEqual(code, 1, output)
        self.assertIn("code line differs", output)

    def test_excluded_documents_stay_single_language(self):
        files = {
            "scripts/public/export.py": EXPORT_SOURCE.read_text(encoding="utf-8"),
            "scripts/public/exclude.txt": "scripts/public/\nprivate/\n",
            "private/only.md": "# Private\n",
            "THIRD_PARTY_NOTICES.md": "# Notices\n",
            "pkg/SOURCE.md": "# Source\n",
            "backend/tests/fixtures/data.md": "# Data\n[x](missing.md)\n",
            ".github/pull_request_template.md": "## Change · 改动\n",
        }
        code, output = self.run_checker(files)
        self.assertEqual(code, 0, output)

    def test_excluded_document_links_are_checked(self):
        files = {"THIRD_PARTY_NOTICES.md": "# Notices\n\n[gone](missing.md)\n"}
        code, output = self.run_checker(files)
        self.assertEqual(code, 1, output)
        self.assertIn("THIRD_PARTY_NOTICES.md:3: broken link -> missing.md", output)

    def test_warn_mode_annotates_language_mismatches(self):
        files = dict(VALID_FILES)
        files["docs/only.md"] = "# Only\n"
        code, output = self.run_checker(files, env={"DOCS_LANGUAGE_MISMATCH": "warn"})
        self.assertEqual(code, 0, output)
        self.assertIn("::warning file=docs/only.md,line=1::missing Chinese version", output)
        self.assertIn("language warnings", output)

    def test_new_one_language_document_with_switch_line(self):
        cases = (("docs/new.md", "# New\n\nEnglish · [简体中文](new.zh-CN.md)\n", "missing Chinese version"),
                 ("docs/new.zh-CN.md", "# 新\n\n[English](new.md) · 简体中文\n", "missing English version"))
        for path, text, message in cases:
            with self.subTest(path=path):
                files = {**VALID_FILES, path: text}
                code, output = self.run_checker(files, env={"DOCS_LANGUAGE_MISMATCH": "warn"})
                self.assertEqual(code, 0, output)
                self.assertIn(f"::warning file={path},line=1::{message}", output)
                code, output = self.run_checker(files)
                self.assertEqual(code, 1, output)
                self.assertIn(f"{path}:1: {message}", output)

    def test_warn_mode_single_version_broken_link_is_warning(self):
        files = dict(VALID_FILES)
        files["docs/README.zh-CN.md"] += "[gone](../backend/missing.zh-CN.md)\n"
        code, output = self.run_checker(files, env={"DOCS_LANGUAGE_MISMATCH": "warn"})
        self.assertEqual(code, 0, output)
        self.assertIn("::warning file=docs/README.zh-CN.md,line=7::broken link", output)

    def test_warn_mode_both_broken_links_fail(self):
        files = dict(VALID_FILES)
        files["docs/README.md"] += "[gone](../backend/missing.md)\n"
        files["docs/README.zh-CN.md"] += "[gone](../backend/missing.zh-CN.md)\n"
        code, output = self.run_checker(files, env={"DOCS_LANGUAGE_MISMATCH": "warn"})
        self.assertEqual(code, 1, output)
        self.assertIn("broken link -> ../backend/missing.md", output)

    def test_warn_mode_unpaired_doc_with_broken_link_fails(self):
        files = dict(VALID_FILES)
        files["docs/new.md"] = "# New\n\n[gone](../backend/missing.md)\n"
        code, output = self.run_checker(files, env={"DOCS_LANGUAGE_MISMATCH": "warn"})
        self.assertEqual(code, 1, output)
        self.assertIn("docs/new.md:3: broken link -> ../backend/missing.md", output)
        self.assertIn("::warning file=docs/new.md,line=1::missing Chinese version", output)

    def test_warn_mode_unindexed_module_readme_fails(self):
        files = dict(VALID_FILES)
        files["frontend/README.md"] = "# Frontend\n"
        code, output = self.run_checker(files, env={"DOCS_LANGUAGE_MISMATCH": "warn"})
        self.assertEqual(code, 1, output)
        self.assertIn("docs/README.md:1: module README not indexed -> frontend/README.md", output)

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
        files["backend/app/README.md"] += "`ghost.py` and `app/main.py`\n"
        files["backend/app/README.zh-CN.md"] += "`ghost.py` 与 `app/main.py`\n"
        code, output = self.run_checker(files)
        self.assertEqual(code, 1)
        self.assertIn("unknown file name -> ghost.py", output)
        self.assertNotIn("app/main.py", output.replace("ghost.py", ""))

    def test_links_inside_code_fences_are_ignored(self):
        files = dict(VALID_FILES)
        fence = "```\n[x](nowhere.md)\n```\n"
        files["docs/README.md"] += fence
        files["docs/README.zh-CN.md"] += fence
        code, output = self.run_checker(files)
        self.assertEqual(code, 0, output)

    def test_features_long_line_fails(self):
        files = dict(VALID_FILES)
        long_lines = "中" * 200 + "\n" + "文" * 201 + "\n"
        files["docs/features.md"] = "# Features\n\nEnglish · [简体中文](features.zh-CN.md)\n\n" + long_lines
        files["docs/features.zh-CN.md"] = "# 功能\n\n[English](features.md) · 简体中文\n\n" + long_lines
        code, output = self.run_checker(files)
        self.assertEqual(code, 1)
        self.assertIn(
            "docs/features.md:6: line has 201 characters, limit 200 -> split it into one fact per line",
            output,
        )
        self.assertNotIn("docs/features.md:5:", output)


if __name__ == "__main__":
    unittest.main()
