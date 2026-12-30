// @vitest-environment node
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { runInNewContext } from 'node:vm'
import { build, type Rollup } from 'vite'
import { expect, it, onTestFinished, vi } from 'vitest'
import { chunkDownloadPlugin } from '../vite.chunks'

it('downloads only emitted files before Vite can preload or import a chunk', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'vite-chunks-'))
  onTestFinished(() => rm(root, { recursive: true, force: true }))
  const files = {
    'main.js': `globalThis.load = {
      solo: () => import('./solo.js'),
      panel: () => import('./panel.js'),
      other: () => import('./other.js'),
      styles: () => import('./styles.css'),
    }`,
    'solo.js': 'export default 1',
    'panel.js': "import value from './shared.js'; export default value + 1",
    'other.js': "import value from './shared.js'; export default value + 2",
    'shared.js': 'export default Math.random()',
    'styles.css': '.panel { color: red }',
  }
  await Promise.all(Object.entries(files).map(([name, code]) => writeFile(path.join(root, name), code)))
  const { output } = (await build({
    root,
    configFile: false,
    plugins: [chunkDownloadPlugin()],
    logLevel: 'error',
    build: { write: false, rollupOptions: { input: path.join(root, 'main.js') } },
  })) as Rollup.RollupOutput
  const entry = output.find((file) => file.type === 'chunk' && file.isEntry)
  const panel = output.find((file) => file.name === 'panel')
  const solo = output.find((file) => file.name === 'solo')
  const css = output.find((file) => file.fileName.endsWith('.css'))
  assert(entry?.type === 'chunk' && panel?.type === 'chunk' && solo && css)
  expect(panel.imports).toHaveLength(1)

  const fetch = vi.fn().mockResolvedValue(new Response(null, { status: 503 }))
  const document = { baseURI: 'https://example.org/', querySelectorAll: () => [] }
  const context = { document, fetch, URL, load: {} as Record<string, () => Promise<unknown>> }
  runInNewContext(entry.code, context)
  for (const [name, expected] of Object.entries({
    solo: [solo.fileName],
    panel: [panel.fileName, ...panel.imports],
    styles: [css.fileName],
  })) {
    fetch.mockClear()
    await expect(context.load[name]()).rejects.toThrow('503')
    expect(fetch.mock.calls.map(([url]) => url)).toEqual(expected.map((file) => '/' + file))
  }
})
