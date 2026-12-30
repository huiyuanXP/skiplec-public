#!/usr/bin/env python3

import contextlib
import importlib.util
import io
import tempfile
import unittest
from pathlib import Path


ROOT = Path(__file__).resolve().parents[2]
SPEC = importlib.util.spec_from_file_location(
    "check_frontend_docker_context",
    ROOT / "scripts/check_frontend_docker_context.py",
)
MODULE = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(MODULE)

VALID_FILES = {
    "package.json": "{}\n",
    "vite.config.ts": """\
import path from 'path'
import { offlineNotePlugin } from './vite.offline'

export default {
  plugins: [offlineNotePlugin()],
  resolve: {
    alias: [
      { find: '@', replacement: path.resolve(__dirname, './frontend') },
      { find: 'renderer', replacement: path.resolve(__dirname, './sdk/ts/ui-renderer/src/client/index.ts') },
      { find: 'pi-ai', replacement: path.resolve(__dirname, './agents/runtime/browser/piAiBrowserRuntime.ts') },
    ],
  },
  publicDir: 'frontend/public',
}
""",
    "vite.offline.ts": "export function offlineNotePlugin() { return {} }\n",
    "tsconfig.json": """{
  "compilerOptions": {
    /* Path aliases */
    "baseUrl": ".",
    "paths": {
      "@/*": ["./frontend/*"],
      "renderer": ["./sdk/ts/ui-renderer/src/client/index.ts"]
    }
  },
  "include": ["frontend", "agents", "scripts/**/*.ts", "sdk/ts/**/*.d.ts"]
}
""",
    "tsconfig.node.json": """{
  "include": ["vite.config.ts", "vite.offline.ts"]
}
""",
    "frontend/platform/boot.tsx": """\
const optionalPluginLoaders = import.meta.glob('../../plugins/*/client.tsx')
export default optionalPluginLoaders
""",
    "plugins/vibe-study/client.tsx": "export const apply = () => {}\n",
    "deploy/Dockerfile.frontend.dockerignore": """\
**

!package.json
!index.html
!vite.config.ts
!vite.offline.ts
!tsconfig.json
!tsconfig.node.json

!frontend/
!frontend/**
!agents/
!agents/**
!sdk/
!sdk/**
!plugins/
!plugins/**
frontend/**/node_modules/
frontend/**/coverage/
agents/**/node_modules/
agents/**/coverage/
sdk/**/node_modules/
sdk/**/coverage/
plugins/**/node_modules/
plugins/**/coverage/

**/.env
**/.env.*
""",
}


class CheckFrontendDockerContextTests(unittest.TestCase):
    def run_checker(self, overrides=None, additions=None):
        files = dict(VALID_FILES)
        files.update(overrides or {})
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            for rel, text in files.items():
                path = root / rel
                path.parent.mkdir(parents=True, exist_ok=True)
                path.write_text(text, encoding="utf-8")
            for rel in additions or []:
                path = root / rel
                if path.suffix:
                    path.parent.mkdir(parents=True, exist_ok=True)
                    path.write_text("", encoding="utf-8")
                else:
                    path.mkdir(parents=True, exist_ok=True)
            output = io.StringIO()
            with contextlib.redirect_stdout(output):
                code = MODULE.main(root)
            return code, output.getvalue()

    def test_complete_whitelist_passes(self):
        code, output = self.run_checker()
        self.assertEqual(code, 0, output)
        self.assertIn("4 source roots", output)
        self.assertIn("0 errors", output)

    def test_chunk_plugin_inputs_must_be_included(self):
        code, output = self.run_checker({
            "vite.chunks.ts": "const downloader = path.resolve(__dirname, 'chunks/download.ts')",
        })
        self.assertEqual(code, 1)
        self.assertIn("missing frontend build input: !chunks/", output)

    def test_vite_reads_notices_from_context_and_packages_from_npm(self):
        code, output = self.run_checker({
            "vite.offline.ts": """
                path.join(__dirname, 'node_modules', 'pdfjs-dist')
                path.join(root, 'THIRD_PARTY_NOTICES.md')
            """,
        })
        self.assertEqual(code, 1)
        self.assertIn("missing frontend build input: !THIRD_PARTY_NOTICES.md\n", output)
        self.assertIn("1 errors", output)

    def test_missing_sdk_include_fails(self):
        ignore = VALID_FILES["deploy/Dockerfile.frontend.dockerignore"].replace("!sdk/\n", "")
        code, output = self.run_checker({"deploy/Dockerfile.frontend.dockerignore": ignore})
        self.assertEqual(code, 1)
        self.assertIn("missing frontend build input: !sdk/", output)

    def test_missing_plugin_glob_root_fails(self):
        ignore = VALID_FILES["deploy/Dockerfile.frontend.dockerignore"].replace("!plugins/**\n", "")
        code, output = self.run_checker({"deploy/Dockerfile.frontend.dockerignore": ignore})
        self.assertEqual(code, 1)
        self.assertIn("missing frontend build input: !plugins/**", output)

    def test_missing_node_modules_exclusion_fails(self):
        ignore = VALID_FILES["deploy/Dockerfile.frontend.dockerignore"].replace(
            "sdk/**/node_modules/\n", ""
        )
        code, output = self.run_checker({"deploy/Dockerfile.frontend.dockerignore": ignore})
        self.assertEqual(code, 1)
        self.assertIn("missing frontend build exclusion: sdk/**/node_modules/", output)

    def test_exclusion_before_include_fails(self):
        ignore = VALID_FILES["deploy/Dockerfile.frontend.dockerignore"].replace(
            "plugins/**/node_modules/\n", ""
        ).replace("!plugins/\n", "plugins/**/node_modules/\n!plugins/\n")
        code, output = self.run_checker({"deploy/Dockerfile.frontend.dockerignore": ignore})
        self.assertEqual(code, 1)
        self.assertIn("exclusion must follow includes: plugins/**/node_modules/", output)

    def test_new_tsconfig_include_root_must_be_included(self):
        tsconfig = VALID_FILES["tsconfig.json"].replace(
            '"sdk/ts/**/*.d.ts"]', '"sdk/ts/**/*.d.ts", "shared/**/*.ts"]'
        )
        code, output = self.run_checker({"tsconfig.json": tsconfig})
        self.assertEqual(code, 1)
        self.assertIn("missing frontend build input: !shared/", output)

    def test_package_workspace_must_be_included(self):
        code, output = self.run_checker(
            {"package.json": '{"workspaces": ["packages/*"]}\n'},
            additions=["packages/example/package.json"],
        )
        self.assertEqual(code, 1)
        self.assertIn("missing frontend build input: !packages/", output)

    def test_missing_default_deny_fails(self):
        ignore = VALID_FILES["deploy/Dockerfile.frontend.dockerignore"].replace("**\n\n", "")
        code, output = self.run_checker({"deploy/Dockerfile.frontend.dockerignore": ignore})
        self.assertEqual(code, 1)
        self.assertIn("expected the first rule to deny all files: **", output)


if __name__ == "__main__":
    unittest.main()
