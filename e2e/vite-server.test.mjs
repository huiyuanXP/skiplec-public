import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'

it('disables file watching when the project defines Vite server options', async () => {
  const root = await mkdtemp(join(tmpdir(), 'smoke-vite-'))
  let server
  try {
    // esbuild expects Uint8Array and TextEncoder to come from the same realm under jsdom.
    vi.stubGlobal('Uint8Array', new TextEncoder().encode().constructor)
    const { startViteServer } = await import('./vite-server.mjs')
    await writeFile(join(root, 'vite.config.mjs'), 'export default { server: { cors: false } }')
    await writeFile(join(root, 'index.html'), '<title>Smoke</title>')
    const started = await startViteServer({ root })
    server = started.server
    expect(server.config.server.watch).toBeNull()
    expect(server.watcher.getWatched()).toEqual({})
  } finally {
    await server?.close()
    vi.unstubAllGlobals()
    await rm(root, { recursive: true, force: true })
  }
})

it('builds the app once and serves editing and reading pages from the same assets', async () => {
  const root = await mkdtemp(join(tmpdir(), 'smoke-built-'))
  let built
  try {
    vi.stubGlobal('Uint8Array', new TextEncoder().encode().constructor)
    const { startBuiltServers } = await import('./vite-server.mjs')
    await writeFile(
      join(root, 'index.html'),
      '<meta name="auth" content="%VITE_AUTH_MODE%" />\n<script type="module" src="/main.js"></script>',
    )
    await writeFile(
      join(root, 'main.js'),
      "document.title = String(import.meta.env.VITE_ENABLE_NOTE_EDIT !== 'false')\n" +
        'document.body.dataset.auth = import.meta.env.VITE_AUTH_MODE\n',
    )
    built = await startBuiltServers({ root })
    const accept = { headers: { accept: 'text/html' } }
    const editHtml = await (await fetch(built.editBaseURL + '/html-notes', accept)).text()
    const readingHtml = await (await fetch(built.readBaseURL + '/html-notes', accept)).text()
    const entry = editHtml.match(/src="(\/assets\/frontend\/index\.tsx-[\w-]+\.js)"/)
    expect(entry).not.toBeNull()
    expect(editHtml).toContain('content="local"')
    expect(readingHtml).toContain(entry[1])
    const flag = `<script>globalThis.__WORKBENCH_SMOKE_NOTE_EDIT__='false'</script>`
    expect(editHtml).not.toContain(flag)
    expect(readingHtml).toContain(flag)
    expect(readingHtml.indexOf(flag)).toBeLessThan(readingHtml.indexOf('type="module"'))
    const script = await (await fetch(built.editBaseURL + entry[1])).text()
    expect(script).toContain('globalThis.__WORKBENCH_SMOKE_NOTE_EDIT__')
    expect(script).toContain('"local"')
  } finally {
    await built?.close()
    vi.unstubAllGlobals()
    await rm(root, { recursive: true, force: true })
  }
})
