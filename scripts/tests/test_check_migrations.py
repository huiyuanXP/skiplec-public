#!/usr/bin/env python3

import contextlib
import importlib.util
import io
import os
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
CHECKER = ROOT / "scripts/check_migrations.py"
SPEC = importlib.util.spec_from_file_location("check_migrations", CHECKER)
MODULE = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(MODULE)

OLD_PY = "backend/alembic/versions/0001_initial.py"
OLD_SQL = "backend/app/persistence/sql/001_initial.sql"
SQL_README = "backend/app/persistence/sql/README.md"
NEW_PY = "backend/alembic/versions/0002_followup.py"
NEW_SQL = "backend/app/persistence/sql/002_followup.sql"


def clean_env(**extra):
    env = {k: v for k, v in os.environ.items() if not k.startswith("GIT_") and k != "MIGRATION_BASE"}
    env.update(extra)
    return env


def git(cwd, *args, env=None, check=True):
    return subprocess.run(
        [
            "git",
            "-c", "user.name=t",
            "-c", "user.email=t@example.com",
            "-c", "commit.gpgsign=false",
            *args,
        ],
        cwd=cwd, env=env or clean_env(), check=check, capture_output=True, text=True,
    )


def write(root, rel, text):
    path = Path(root) / rel
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(text, encoding="utf-8")


def commit(root, message):
    git(root, "add", "-A")
    git(root, "commit", "-q", "-m", message)


def make_repo(root, start="dev"):
    git(root, "init", "-q", "-b", start)
    write(root, OLD_PY, "revision = '0001'\n")
    write(root, OLD_SQL, "select 1;\n")
    write(root, SQL_README, "sql migrations\n")
    commit(root, "base")


def run_check(root, base=None):
    target = Path(root) / "scripts/check_migrations.py"
    target.parent.mkdir(parents=True, exist_ok=True)
    shutil.copyfile(CHECKER, target)
    env = clean_env()
    if base is not None:
        env["MIGRATION_BASE"] = base
    return subprocess.run(
        [sys.executable, "-B", str(target)], check=False, cwd=root, env=env, capture_output=True, text=True
    )


class CheckMigrationsTests(unittest.TestCase):
    def test_modify_and_delete_merged_migrations_fail(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            make_repo(root)
            git(root, "switch", "-q", "-c", "task")
            write(root, OLD_PY, "revision = '0001'\n# edited\n")
            (root / OLD_SQL).unlink()
            commit(root, "edit old migrations")
            result = run_check(root)
            self.assertEqual(result.returncode, 1, result.stderr)
            self.assertIn(f"modified: {OLD_PY}", result.stdout)
            self.assertIn(f"deleted: {OLD_SQL}", result.stdout)
            self.assertIn("new Alembic revision", result.stdout)

    def test_rename_merged_migration_fails(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            make_repo(root)
            git(root, "switch", "-q", "-c", "task")
            git(root, "mv", OLD_PY, NEW_PY)
            commit(root, "rename old migration")
            result = run_check(root)
            self.assertEqual(result.returncode, 1, result.stderr)
            self.assertIn(f"deleted: {OLD_PY}", result.stdout)
            self.assertIn("next-numbered SQL file", result.stdout)

    def test_uncommitted_modification_fails(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            make_repo(root)
            git(root, "switch", "-q", "-c", "task")
            write(root, OLD_SQL, "select 1;\n-- uncommitted edit\n")
            result = run_check(root)
            self.assertEqual(result.returncode, 1, result.stderr)
            self.assertIn(f"modified: {OLD_SQL}", result.stdout)

    def test_new_and_unmerged_migrations_pass(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            make_repo(root)
            git(root, "switch", "-q", "-c", "task")
            write(root, NEW_PY, "revision = '0002'\n")
            write(root, NEW_SQL, "select 2;\n")
            commit(root, "add new migrations")
            write(root, NEW_PY, "revision = '0002'\n# follow-up edit\n")
            result = run_check(root)
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertIn("ok (base ", result.stdout)

    def test_dev_ahead_with_new_migration_passes(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            make_repo(root)
            git(root, "switch", "-q", "-c", "task")
            write(root, "backend/alembic/versions/0003_task.py", "revision = '0003'\n")
            commit(root, "task migration")
            git(root, "switch", "-q", "dev")
            write(root, NEW_PY, "revision = '0002'\n")
            commit(root, "dev migration")
            git(root, "switch", "-q", "task")
            result = run_check(root)
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertIn("ok (base ", result.stdout)

    def test_merge_queue_merge_commit_passes(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            make_repo(root)
            git(root, "switch", "-q", "-c", "first")
            write(root, NEW_PY, "revision = '0002'\n")
            commit(root, "first branch migration")
            git(root, "switch", "-q", "dev")
            git(root, "switch", "-q", "-c", "second")
            write(root, NEW_SQL, "select 2;\n")
            commit(root, "second branch migration")
            git(root, "switch", "-q", "-c", "queue", "dev")
            git(root, "merge", "-q", "--no-ff", "first", "-m", "merge first")
            git(root, "merge", "-q", "--no-ff", "second", "-m", "merge second")
            result = run_check(root)
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertIn("ok (base ", result.stdout)

    def test_merge_queue_old_migration_edit_fails(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            make_repo(root)
            git(root, "switch", "-q", "-c", "good")
            write(root, NEW_PY, "revision = '0002'\n")
            commit(root, "good branch migration")
            git(root, "switch", "-q", "dev")
            git(root, "switch", "-q", "-c", "bad")
            write(root, OLD_SQL, "select 1;\n-- edited\n")
            commit(root, "bad branch edit")
            git(root, "switch", "-q", "-c", "queue", "dev")
            git(root, "merge", "-q", "--no-ff", "good", "-m", "merge good")
            git(root, "merge", "-q", "--no-ff", "bad", "-m", "merge bad")
            result = run_check(root)
            self.assertEqual(result.returncode, 1, result.stderr)
            self.assertIn(f"modified: {OLD_SQL}", result.stdout)

    def test_non_numbered_files_ignored(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            make_repo(root)
            git(root, "switch", "-q", "-c", "task")
            write(root, SQL_README, "updated docs\n")
            write(root, "backend/app/persistence/sql/notes.sql", "select 0;\n")
            commit(root, "edit non-migration files")
            result = run_check(root)
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertIn("ok (base ", result.stdout)

    def test_public_main_protects_merged_migrations(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            make_repo(root, start="main")
            git(root, "switch", "-q", "-c", "task")
            self.assertEqual(run_check(root).returncode, 0)
            write(root, OLD_SQL, "select 2;\n")
            commit(root, "edit old migration")
            self.assertEqual(run_check(root).returncode, 1)

    def test_missing_dev_branch_exits_2(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            make_repo(root, start="main")
            write(root, "scripts/ci-internal.sh", "")
            result = run_check(root)
            self.assertEqual(result.returncode, 2)
            self.assertIn("refs/heads/dev", result.stderr)
            self.assertIn("MIGRATION_BASE", result.stderr)

    def test_missing_commit_base_exits_2(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            make_repo(root)
            missing = "0123456789abcdef0123456789abcdef01234567"
            result = run_check(root, base=missing)
            self.assertEqual(result.returncode, 2)
            self.assertIn(missing, result.stderr)
            self.assertIn("MIGRATION_BASE", result.stderr)

    def test_shallow_clone_with_migration_base(self):
        for mutates_old in (False, True):
            with self.subTest(mutates_old=mutates_old), tempfile.TemporaryDirectory() as tmp:
                origin = Path(tmp) / "origin"
                clone = Path(tmp) / "clone"
                origin.mkdir()
                make_repo(origin)
                git(origin, "config", "uploadpack.allowAnySHA1InWant", "true")
                base = git(origin, "rev-parse", "HEAD").stdout.strip()
                git(origin, "switch", "-q", "-c", "task")
                if mutates_old:
                    write(origin, OLD_PY, "revision = '0001'\n# edited\n")
                else:
                    write(origin, NEW_PY, "revision = '0002'\n")
                commit(origin, "task change")
                git(tmp, "clone", "-q", "--depth=1", "--branch", "task", f"file://{origin}", str(clone))
                self.assertNotEqual(git(clone, "branch", "--list", "dev").stdout.strip(), "dev")

                no_dev = run_check(clone)
                self.assertEqual(no_dev.returncode, 2, no_dev.stderr)
                self.assertIn("refs/heads/main", no_dev.stderr)

                unfetched = run_check(clone, base=base)
                self.assertEqual(unfetched.returncode, 2, unfetched.stderr)
                self.assertIn(base, unfetched.stderr)

                git(clone, "fetch", "-q", "--depth=1", "origin", base)
                fetched = run_check(clone, base=base)
                if mutates_old:
                    self.assertEqual(fetched.returncode, 1, fetched.stderr)
                    self.assertIn(f"modified: {OLD_PY}", fetched.stdout)
                else:
                    self.assertEqual(fetched.returncode, 0, fetched.stderr)
                    self.assertIn("ok (base ", fetched.stdout)

    def test_check_function_uses_given_root_and_base(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            make_repo(root)
            git(root, "switch", "-q", "-c", "task")
            write(root, OLD_PY, "revision = '0001'\n# edit\n")
            base = git(root, "rev-parse", "refs/heads/dev").stdout.strip()
            output = io.StringIO()
            with contextlib.redirect_stdout(output):
                code = MODULE.check(root, base)
            self.assertEqual(code, 1)
            self.assertIn(f"modified: {OLD_PY}", output.getvalue())


if __name__ == "__main__":
    unittest.main()
