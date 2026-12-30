import path from 'node:path'
import { normalizePath, type Plugin, type Rollup } from 'vite'

const downloader = normalizePath(path.resolve(__dirname, 'frontend/platform/chunkDownloads.ts'))

export function chunkDownloadPlugin(): Plugin {
  let bundle: Rollup.OutputBundle
  return {
    name: 'chunk-downloads',
    apply: 'build',
    enforce: 'pre',
    config() {
      return {
        build: {
          modulePreload: {
            resolveDependencies(filename, deps, { hostType }) {
              // Vite omits standalone entries and removes JS stubs for CSS-only imports.
              if (hostType === 'js' && filename in bundle && !deps.includes(filename)) {
                return [filename, ...deps]
              }
              return deps
            },
          },
        },
      }
    },
    generateBundle(_, output) {
      bundle = output
    },
    transform(code, id) {
      if (id !== '\0vite/preload-helper.js') return
      const signature = 'export const __vitePreload = function preload(baseModule, deps, importerUrl)'
      if (!code.includes(signature) || !code.includes('const assetsURL =')) {
        this.error('Unexpected Vite preload helper. Check the chunk download wrapper against this Vite version.')
      }
      return `
        import { downloadChunks } from ${JSON.stringify(downloader)}
        ${code.replace('export const __vitePreload', 'const vitePreload')}
        export async function __vitePreload(baseModule, deps, importerUrl) {
          if (deps && deps.length) await downloadChunks(deps.map(dep => assetsURL(dep, importerUrl)))
          return vitePreload(baseModule, deps, importerUrl)
        }
      `
    },
  }
}
