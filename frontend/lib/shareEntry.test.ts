import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'

async function transformHtml(target: 'dev' | 'build', authMode?: string): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'share-entry-'))
  try {
    // esbuild expects Uint8Array and TextEncoder to come from the same realm under jsdom.
    vi.stubGlobal('Uint8Array', new TextEncoder().encode().constructor)
    const { build, createServer } = await import('vite')
    const { hostedHtmlPlugin } = await import('../../vite.config')
    const html = await readFile(join(process.cwd(), 'index.html'), 'utf8')
    // With envFile disabled Vite also skips process.env, so supply the mode to its HTML transform.
    const config = {
      root,
      configFile: false,
      plugins: [hostedHtmlPlugin()],
      envFile: false,
      logLevel: 'silent',
      define: authMode ? { 'import.meta.env.VITE_AUTH_MODE': JSON.stringify(authMode) } : {},
    } as const

    if (target === 'dev') {
      const server = await createServer({
        ...config,
        appType: 'custom',
        server: { middlewareMode: true, watch: null, hmr: false },
      })
      try {
        return await server.transformIndexHtml('/', html)
      } finally {
        await server.close()
      }
    }

    await writeFile(join(root, 'index.html'), html)
    await mkdir(join(root, 'frontend'))
    await writeFile(join(root, 'frontend/index.tsx'), '')
    const result = await build({ ...config, build: { write: false } })
    if (!('output' in result)) throw new Error('Expected a single Vite build output')
    const index = result.output.find((file) => file.fileName === 'index.html')
    if (index?.type !== 'asset') throw new Error('Missing built index.html')
    return index.source.toString()
  } finally {
    vi.unstubAllGlobals()
    await rm(root, { recursive: true, force: true })
  }
}

const hasHostedPages = existsSync(join(process.cwd(), 'frontend/platform/hosted'))
const analyticsSelector = 'script[src*="googletagmanager"]'

describe.each(['dev', 'build'] as const)('index.html %s', (target) => {
  describe.each(['local', 'clerk', undefined])('VITE_AUTH_MODE=%s', (authMode) => {
    let bootstrap: () => void

    beforeAll(async () => {
      const html = await transformHtml(target, authMode)
      const hosted = hasHostedPages && authMode !== 'local'
      expect(html.includes('rel="canonical"')).toBe(hosted)
      expect(html.includes('googletagmanager')).toBe(hosted)
      const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((match) => match[1])
      const script = scripts.find((candidate) => candidate.includes('data-share-entry'))
      if (!script) throw new Error('index.html is missing its share entry bootstrap script')
      bootstrap = new Function(script) as () => void
    })

    afterEach(() => {
      document.documentElement.removeAttribute('data-share-entry')
      document.querySelectorAll('meta[name="referrer"]').forEach((element) => element.remove())
      document.querySelectorAll(analyticsSelector).forEach((element) => element.remove())
      Reflect.deleteProperty(window, 'dataLayer')
      window.history.replaceState({}, '', '/')
    })

    it.each([
      '/shared/AbC',
      '/SHARED/AbC',
      '/login?redirect=%2Fshared%2Fimport',
      '/login?redirect=%2FSHARED%2Fimport',
    ])('marks %s as a share entry without analytics scripts', (path) => {
      window.history.replaceState({}, '', path)
      bootstrap()

      expect(document.documentElement.hasAttribute('data-share-entry')).toBe(true)
      expect(document.head.querySelector('meta[name="referrer"]')).toHaveAttribute('content', 'no-referrer')
      expect(document.head.querySelector(analyticsSelector)).toBeNull()
      expect(window).not.toHaveProperty('dataLayer')
    })

    it('loads analytics on ordinary routes only outside local mode', () => {
      window.history.replaceState({}, '', '/html-notes')
      bootstrap()

      expect(document.documentElement.hasAttribute('data-share-entry')).toBe(false)
      expect(document.head.querySelector('meta[name="referrer"]')).toBeNull()
      if (!hasHostedPages || authMode === 'local') {
        expect(document.head.querySelector(analyticsSelector)).toBeNull()
        expect(window).not.toHaveProperty('dataLayer')
      } else {
        expect(document.head.querySelector(analyticsSelector)).not.toBeNull()
      }
    })
  })
})
