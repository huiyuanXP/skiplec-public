/// <reference types="vitest" />
import { existsSync, readFileSync } from 'node:fs'
import { defineConfig, type Plugin } from 'vite'
import react from '@vitejs/plugin-react'
import path from 'path'
import { chunkDownloadPlugin } from './vite.chunks'
import { licensePlugins, offlineNotePlugin } from './vite.offline'

export function hostedHtmlPlugin(): Plugin {
  const hosted = path.resolve(__dirname, 'frontend/platform/hosted')
  let enabled = false
  return {
    name: 'hosted-html',
    configResolved({ define, env }) {
      const mode = define?.['import.meta.env.VITE_AUTH_MODE'] ?? JSON.stringify(env.VITE_AUTH_MODE)
      enabled = mode !== '"local"' && existsSync(hosted)
    },
    transformIndexHtml: {
      order: 'pre',
      handler(html) {
        if (!enabled) return html
        const metadata = readFileSync(path.join(hosted, 'seo.html'), 'utf8').trimEnd()
        const analytics = readFileSync(path.join(hosted, 'analytics.js'), 'utf8').trimEnd()
        const branch = `else if ('%VITE_AUTH_MODE%' !== 'local') {\n${analytics.replace(/^/gm, '          ')}\n        }`
        return html
          .replace('    <!-- hosted-metadata -->', () => metadata)
          .replace('/* hosted-analytics */', () => branch)
      },
    },
  }
}

const proxyTarget = process.env.VITE_PROXY_TARGET || 'http://localhost:80'

// https://vitejs.dev/config/
export default defineConfig(({ command, mode }) => ({
  plugins: [
    react(),
    hostedHtmlPlugin(),
    chunkDownloadPlugin(),
    offlineNotePlugin(),
    ...(command === 'build' ? licensePlugins(__dirname) : []),
  ],
  define: mode === 'test' ? { 'process.env.NODE_ENV': JSON.stringify('test') } : {},
  resolve: {
    alias: [
      { find: '@', replacement: path.resolve(__dirname, './frontend') },
      {
        find: /^@skiplec\/client$/,
        replacement: path.resolve(__dirname, './sdk/ts/client/src/index.ts'),
      },
      {
        find: /^@skiplec\/plugin$/,
        replacement: path.resolve(__dirname, './sdk/ts/plugin/src/index.ts'),
      },
      {
        find: /^@skiplec\/plugin\/components$/,
        replacement: path.resolve(__dirname, './sdk/ts/plugin/src/components.ts'),
      },
      {
        find: /^@deepseek-ai\/dsh-client-ui-slots\/client$/,
        replacement: path.resolve(__dirname, './sdk/ts/ui-slots/src/client/index.ts'),
      },
      {
        find: /^@deepseek-ai\/dsh-client-ui-renderer$/,
        replacement: path.resolve(__dirname, './sdk/ts/ui-renderer/src/client/index.ts'),
      },
      {
        find: /^@deepseek-ai\/dsh-client-ui-renderer\/client$/,
        replacement: path.resolve(__dirname, './sdk/ts/ui-renderer/src/client/index.ts'),
      },
      { find: /^pdfjs-dist$/, replacement: path.resolve(__dirname, './frontend/lib/pdfjsCompat.ts') },
    ],
  },
  build: {
    // Inlined font slices would ship with the main stylesheet whether or not a page uses them.
    assetsInlineLimit: (file) => (file.endsWith('.woff2') ? false : undefined),
  },
  // Serve static assets from frontend/public (includes i18n locales under frontend/public/locales)
  publicDir: 'frontend/public',
  // The bundle ships without sourcemaps. Skipping them in transforms too saves parsing 57M
  // characters of maps, about 170 MB of peak heap. Dev and vitest keep theirs.
  ...(command === 'build' && {
    esbuild: { sourcemap: false },
    build: { commonjsOptions: { sourceMap: false } },
  }),
  server: {
    proxy: {
      // Preserve the browser's Host so Nginx can compare it with Origin.
      '/api': { target: proxyTarget },
      '/my-app-storage': { target: proxyTarget },
    },
  },
  test: {
    globals: true,
    environment: 'jsdom',
    setupFiles: './frontend/test/setup.ts',
    include: ['frontend/**/*.test.{ts,tsx}', 'agents/**/*.test.ts', 'scripts/**/*.test.ts', 'e2e/**/*.test.mjs'],
    exclude: ['**/node_modules/**', '**/dist/**'],
    // A hang detector: page-level jsdom cases take up to 3 s alone and several
    // times that with coverage beside the backend and build stages.
    testTimeout: 15_000,
    coverage: {
      include: ['frontend/**/*.{ts,tsx}', 'agents/**/*.ts'],
      exclude: ['frontend/**/*.test.{ts,tsx}', 'agents/**/*.test.ts', 'frontend/test/**', 'frontend/**/*.d.ts'],
      reporter: ['text-summary', 'json', 'html'],
    },
  },
}))
