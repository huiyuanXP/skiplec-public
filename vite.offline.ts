import fs from 'node:fs/promises'
import path from 'node:path'
import license from 'rollup-plugin-license'
import { build, type Plugin, type Rollup } from 'vite'

const templateModule = 'virtual:offline-note-template'
const templatePath = '/__offline-note-template.html'

const licenseFile = 'THIRD_PARTY_LICENSES.txt'
const pdfAssets = [
  'pdfjs-dist/cmaps/LICENSE',
  'pdfjs-dist/standard_fonts/LICENSE_FOXIT',
  'pdfjs-dist/standard_fonts/LICENSE_LIBERATION',
]

type PackageNotice = Pick<
  license.Dependency,
  'name' | 'version' | 'license' | 'licenseText' | 'noticeText' | 'homepage'
>

export function formatLicenses(packages: PackageNotice[]) {
  const groups = new Map<string, string[]>()
  for (const pkg of [...packages].sort((a, b) =>
    `${a.name}@${a.version}`.localeCompare(`${b.name}@${b.version}`, 'en'),
  )) {
    // khroma 2.1.0 declares MIT in its license file only.
    const id = pkg.license || (pkg.name === 'khroma' ? 'MIT' : 'See package license')
    const source = pkg.licenseText ? '' : ` — ${pkg.homepage || `https://www.npmjs.com/package/${pkg.name}`}`
    const text = [pkg.licenseText, pkg.noticeText].filter(Boolean).join('\n\n').trim()
    const names = groups.get(text) ?? []
    names.push(`- ${pkg.name}@${pkg.version} (${id})${source}`)
    groups.set(text, names)
  }
  return Array.from(groups, ([text, names]) => [...names, text].join('\n').trim()).join('\n\n')
}

export function licensePlugins(root: string): Plugin[] {
  let packages: PackageNotice[] = []
  return [
    license({
      cwd: root,
      sourcemap: false,
      thirdParty: {
        multipleVersions: true,
        output: (deps) => {
          packages = deps
        },
      },
    }),
    {
      name: 'third-party-licenses',
      apply: 'build',
      async generateBundle() {
        const panzoom = packages.find((pkg) => pkg.name === '@panzoom/panzoom')
        if (panzoom) {
          const licenseText = await fs.readFile(
            path.join(root, 'node_modules/@panzoom/panzoom/MIT-License.txt'),
            'utf8',
          )
          packages = packages.map((pkg) => (pkg === panzoom ? { ...pkg, licenseText } : pkg))
        }
        // pako keeps the zlib port's license separately from its top-level MIT license.
        const files = packages.some((pkg) => pkg.name === 'pako') ? [...pdfAssets, 'pako/lib/zlib/README'] : pdfAssets
        const assets = await Promise.all(
          files.map(async (file) => `${file}\n${await fs.readFile(path.join(root, 'node_modules', file), 'utf8')}`),
        )
        const notices = await fs.readFile(path.join(root, 'THIRD_PARTY_NOTICES.md'), 'utf8')
        const source = ['Bundled packages', formatLicenses(packages), ...assets, notices].join('\n\n')
        this.emitFile({ type: 'asset', fileName: licenseFile, source })
      },
    },
  ]
}

async function readEmbeddedFiles(directory: string, suffix: string) {
  const names = (await fs.readdir(directory)).filter((name) => name.endsWith(suffix))
  return Object.fromEntries(
    await Promise.all(
      names.map(async (name) => [
        suffix === '.bcmap' ? name.slice(0, -suffix.length) : name,
        (await fs.readFile(path.join(directory, name))).toString('base64'),
      ]),
    ),
  )
}

export async function buildOfflineNoteTemplate(root: string): Promise<string> {
  const offlinePath = (name: string) => path.join(root, 'frontend/offline', name)
  const result = await build({
    configFile: false,
    root,
    publicDir: false,
    esbuild: { jsx: 'automatic', jsxDev: false, sourcemap: false },
    logLevel: 'error',
    define: { 'process.env.NODE_ENV': JSON.stringify('production') },
    resolve: {
      alias: [
        { find: /^pdfjs-dist$/, replacement: offlinePath('pdfjs.ts') },
        { find: /^(?:(?:\.\.\/)+|@\/)lib\/pdfWorker$/, replacement: offlinePath('pdfWorker.ts') },
        { find: /^(?:(?:\.\.\/)+|@\/)services\/api$/, replacement: offlinePath('localServices.ts') },
        { find: /^(?:(?:\.\.\/)+|@\/)lib\/errors$/, replacement: offlinePath('localServices.ts') },
        { find: /^@\//, replacement: `${path.join(root, 'frontend')}/` },
      ],
    },
    plugins: [
      ...licensePlugins(root),
      {
        name: 'embedded-pdf-resources',
        resolveId(id) {
          if (id === 'virtual:offline-pdf-resources') return `\0${id}`
        },
        async load(id) {
          if (id !== '\0virtual:offline-pdf-resources') return
          const base = path.join(root, 'node_modules/pdfjs-dist')
          const [cmaps, ttf, pfb] = await Promise.all([
            readEmbeddedFiles(path.join(base, 'cmaps'), '.bcmap'),
            readEmbeddedFiles(path.join(base, 'standard_fonts'), '.ttf'),
            readEmbeddedFiles(path.join(base, 'standard_fonts'), '.pfb'),
          ])
          return `export const cmaps=${JSON.stringify(cmaps)}; export const fonts=${JSON.stringify({ ...ttf, ...pfb })};`
        },
      },
    ],
    build: {
      write: false,
      commonjsOptions: { sourceMap: false },
      target: 'es2022',
      assetsInlineLimit: Number.MAX_SAFE_INTEGER,
      lib: { entry: offlinePath('entry.tsx'), name: 'SkiplecOffline', formats: ['iife'] },
      rollupOptions: { output: { inlineDynamicImports: true } },
      minify: true,
    },
  })
  const outputs = (Array.isArray(result) ? result : [result]) as Rollup.RollupOutput[]
  const assets = outputs.flatMap((output) => output.output)
  const script = assets
    .filter((item) => item.type === 'chunk')
    .map((item) => item.code)
    .join('\n')
  const css = assets
    .filter((item): item is Rollup.OutputAsset => item.type === 'asset' && item.fileName.endsWith('.css'))
    .map((item) => item.source)
    .join('\n')
  const notices = assets.find((item) => item.fileName === licenseFile)
  if (notices?.type !== 'asset') throw new Error(`Missing ${licenseFile} in the offline build`)
  const licenses = notices.source.toString().replace(/-->/g, '--&gt;')
  return `<!doctype html><html lang="zh-CN"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline' blob:; worker-src blob:; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; connect-src 'self' blob: data:; base-uri 'none'; form-action 'none'"><title>Skiplec Notes</title><style>${css.replace(/<\/style/gi, '<\\/style')}</style></head><body><!-- Embedded asset licenses:\n${licenses}\n--><div id="root"></div><script id="offline-note-data" type="application/json">__SKIPLEC_OFFLINE_DATA__</script><script>${script.replace(/<\/script/gi, '<\\/script')}</script></body></html>`
}

export function offlineNotePlugin(): Plugin {
  let root = process.cwd()
  let serving = false
  let buildsApp = false
  let template: Promise<string> | undefined
  const getTemplate = () => (template ??= buildOfflineNoteTemplate(root))
  return {
    name: 'offline-note-template',
    configResolved(config) {
      root = config.root
      serving = config.command === 'serve'
      // Builds that name their own entry, such as the PDF smoke page, load the template on demand.
      buildsApp = !serving && !config.build.rollupOptions.input
    },
    // The template is a whole nested build. Building it before the app's module graph exists
    // keeps the two graphs from occupying the heap together.
    async buildStart() {
      if (buildsApp) await getTemplate()
    },
    resolveId(id) {
      if (id === templateModule) return `\0${id}`
    },
    async load(id) {
      if (id !== `\0${templateModule}`) return
      if (serving) return `export default ${JSON.stringify(templatePath)}`
      const reference = this.emitFile({
        type: 'asset',
        name: 'offline-note-template.html',
        source: await getTemplate(),
      })
      return `export default import.meta.ROLLUP_FILE_URL_${reference}`
    },
    configureServer(server) {
      server.watcher.on('change', (file) => {
        if (file.includes('/frontend/')) template = undefined
      })
      server.middlewares.use(templatePath, async (_request, response, next) => {
        try {
          response.setHeader('Content-Type', 'text/html; charset=utf-8')
          response.end(await getTemplate())
        } catch (error) {
          template = undefined
          next(error)
        }
      })
    },
  }
}
