#!/usr/bin/env node

import assert from 'node:assert/strict'
import path from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'
import { build } from 'vite'

const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const outDir = process.env.PDF_SMOKE_OUT_DIR

assert(outDir, 'PDF_SMOKE_OUT_DIR is required')

await build({
  root: PROJECT_ROOT,
  base: '/__pdf-smoke__/',
  logLevel: 'error',
  build: {
    emptyOutDir: true,
    outDir,
    rollupOptions: {
      input: path.join(PROJECT_ROOT, 'e2e', 'pdf-viewer-smoke.html'),
    },
  },
})
