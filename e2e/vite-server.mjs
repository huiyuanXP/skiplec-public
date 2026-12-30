/** Shared Vite dev server for the browser smokes; see e2e/README.md. */
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { createServer as createNetServer } from 'node:net'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { build, createServer, optimizeDeps, preview, resolveConfig } from 'vite'

/**
 * The note page pulls the whole app in one request, and Vite transforms each module on demand;
 * warming the entries before the server is handed out lets the first page of a run render without
 * waiting on that cascade.
 * `e2e/pdf-viewer-smoke.tsx` is loaded by its matching page in `e2e/`, which
 * tooltip-smoke opens for its viewer hint.
 */
const ENTRY_FILES = [
  'frontend/index.tsx',
  'frontend/pages/HtmlNotes/index.ts',
  'frontend/pages/Review/index.ts',
  'frontend/pages/Knowledge/index.ts',
  'e2e/pdf-viewer-smoke.tsx',
]

/** Start the dev server on `port` (0 picks a free one), with the browser smoke's auth and entries warm. */
export async function startViteServer({ root, port = 0, define = {}, plugins = [], warmup = ENTRY_FILES }) {
  const config = {
    root,
    envFile: false,
    envPrefix: 'WORKBENCH_SMOKE_VITE_',
    logLevel: 'error',
    define: { 'import.meta.env.VITE_AUTH_MODE': JSON.stringify('local'), ...define },
    plugins: [
      ...plugins,
      {
        name: 'smoke-no-watch',
        configResolved(config) {
          // Vite skips null overrides when merging server options, so disable watching after the merge.
          config.server.watch = null
        },
      },
    ],
    // Scan the lazy routes up front too: a dependency first seen while the page loads makes Vite
    // re-optimize and answer the page's module requests with 504.
    optimizeDeps: {
      entries: [
        'index.html',
        'frontend/pages/HtmlNotes/index.ts',
        'frontend/pages/Review/index.ts',
        'frontend/pages/Knowledge/index.ts',
        'e2e/chat-model-selector-smoke.html',
        'e2e/note-download-smoke.html',
        'e2e/pdf-viewer-smoke.html',
      ],
    },
    server: {
      host: '127.0.0.1',
      port,
      strictPort: port !== 0,
      hmr: false,
      warmup: { clientFiles: warmup },
    },
  }
  // Bundle the dependencies before the server exists. A smoke that runs two servers shares one
  // cache directory between them, and a server that bundles for itself replaces the files the
  // other one is already serving.
  await optimizeDeps(await resolveConfig(config, 'serve'))
  const server = await createServer(config)
  await server.listen()
  // `listen()` returns while the entries are still compiling; the first scenario would spend its own time limit on that.
  await server.waitForRequestsIdle()
  const address = server.httpServer?.address()
  if (!address || typeof address === 'string') {
    await server.close()
    throw new Error('Vite server did not bind a TCP port')
  }
  return { server, baseURL: 'http://127.0.0.1:' + address.port }
}

/** The reading server sets this global to 'false' so the app disables note editing. */
const NOTE_EDIT_FLAG = 'globalThis.__WORKBENCH_SMOKE_NOTE_EDIT__'

/** Scenarios hold back or abort a page's script by its source path, so a lazy chunk keeps that path in its URL. */
function sourceChunkName(root, { facadeModuleId }) {
  const source = facadeModuleId && path.relative(root, facadeModuleId)
  return source && /^frontend\/[\w./-]+$/.test(source) ? `assets/${source}-[hash].js` : 'assets/[name]-[hash].js'
}

async function freePort() {
  const probe = createNetServer()
  await new Promise((resolve, reject) => {
    probe.once('error', reject)
    probe.listen(0, '127.0.0.1', resolve)
  })
  const { port } = probe.address()
  await new Promise((resolve) => probe.close(resolve))
  return port
}

/**
 * Build the app once into a temporary directory and serve it from two `vite preview` servers:
 * `editBaseURL` runs the app as built, and `readBaseURL` injects the note-edit switch before the
 * entry script. Call `close()` to shut both servers down and remove the build directory.
 */
export async function startBuiltServers({ root }) {
  const outDir = await mkdtemp(path.join(tmpdir(), 'workbench-smoke-build-'))
  const servers = []
  const close = async () => {
    for (const server of servers) await server.close()
    await rm(outDir, { recursive: true, force: true })
  }
  try {
    await build({
      root,
      envFile: false,
      envPrefix: 'WORKBENCH_SMOKE_VITE_',
      logLevel: 'error',
      define: {
        'import.meta.env.VITE_AUTH_MODE': JSON.stringify('local'),
        'import.meta.env.VITE_ENABLE_NOTE_EDIT': NOTE_EDIT_FLAG,
      },
      build: {
        outDir,
        emptyOutDir: true,
        minify: false,
        reportCompressedSize: false,
        rollupOptions: {
          output: {
            entryFileNames: 'assets/frontend/index.tsx-[hash].js',
            chunkFileNames: (chunk) => sourceChunkName(root, chunk),
          },
        },
      },
    })
    const html = await readFile(path.join(outDir, 'index.html'), 'utf8')
    const readingHtml = html.replace(
      /<script type="module"/,
      `<script>${NOTE_EDIT_FLAG}='false'</script>\n    <script type="module"`,
    )
    if (readingHtml === html) throw new Error('Built index.html has no module entry script')

    const start = async (transformHtml) => {
      const server = await preview({
        root,
        configFile: false,
        logLevel: 'error',
        build: { outDir },
        preview: { host: '127.0.0.1', port: await freePort(), strictPort: true },
        plugins: transformHtml
          ? [
              {
                name: 'smoke-reading-html',
                configurePreviewServer(previewServer) {
                  // Navigations receive the reading variant; assets keep coming from the static server.
                  previewServer.middlewares.use((req, res, next) => {
                    if (req.method === 'GET' && req.headers.accept?.includes('text/html')) {
                      res.setHeader('Content-Type', 'text/html; charset=utf-8')
                      res.end(transformHtml)
                      return
                    }
                    next()
                  })
                },
              },
            ]
          : [],
      })
      servers.push(server)
      const address = server.httpServer.address()
      if (!address || typeof address === 'string') throw new Error('Vite preview did not bind a TCP port')
      return 'http://127.0.0.1:' + address.port
    }
    return { editBaseURL: await start(), readBaseURL: await start(readingHtml), close }
  } catch (error) {
    await close()
    throw error
  }
}
