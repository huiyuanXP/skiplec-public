import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { PDFDocument } from 'pdf-lib'
import type { NoteOptions } from './args'
import { SkiplecClient, anySignal, displayUrl, type FetchLike } from './client'
import { allocateOutputDir, fileStem, requireFile, type RunSummary } from './output'
import type { OfflineNoteData } from '../../frontend/offline/types'

type PdfManifest = Record<string, { original_name?: string; hash_name: string; pages?: number }>

export interface NoteDeps {
  /** Builds the offline reader template (contains the __SKIPLEC_OFFLINE_DATA__ placeholder). */
  buildTemplate: () => Promise<string>
  /** Renders a self-contained HTML document to PDF bytes. */
  renderPdf: (html: string) => Promise<Uint8Array>
  now?: () => Date
  randomHex?: () => string
  /** Fetches external Markdown images; defaults to the global fetch. */
  fetchExternal?: FetchLike
}

const EXTERNAL_IMAGE_TIMEOUT_MS = 15_000
export const EXTERNAL_IMAGE_MAX_BYTES = 20 * 1024 * 1024

interface FetchedImage {
  bytes: Uint8Array
  mime: string
}

const IMAGE_MIME: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
}

export function newTaskFolder(now = new Date(), hex = randomHex6()): string {
  const pad = (value: number) => String(value).padStart(2, '0')
  return `${pad(now.getFullYear() % 100)}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}-${pad(now.getHours())}-${pad(now.getMinutes())}-${hex}`
}

function randomHex6(): string {
  return Math.floor(Math.random() * 0x1000000)
    .toString(16)
    .padStart(6, '0')
}

function encodeTaskPath(relativePath: string): string {
  const parts = relativePath.replace(/^\.?\//, '').split('/')
  if (parts.some((part) => !part || part === '.' || part === '..'))
    throw new Error(`Invalid note resource path: ${relativePath}`)
  return parts.map(encodeURIComponent).join('/')
}

/** Image references in note Markdown (`![](x)` and `<img src="x">`), local and external. */
export function extractImageRefs(markdown: string): string[] {
  const refs = new Set<string>()
  for (const match of markdown.matchAll(/!\[[^\]]*\]\(\s*<?([^\s)>]+)>?[^)]*\)/g)) refs.add(match[1])
  for (const match of markdown.matchAll(/<img\b[^>]*\bsrc\s*=\s*["']([^"']+)["']/gi)) refs.add(match[1])
  return [...refs].filter((ref) => !ref.startsWith('data:'))
}

const isExternal = (ref: string) => /^(?:https?:)?\/\//i.test(ref)

function imageMime(ref: string, contentType: string | null): string {
  const byExtension = IMAGE_MIME[path.extname(ref.split(/[?#]/)[0]).toLowerCase()]
  if (byExtension) return byExtension
  const header = contentType?.split(';')[0].trim()
  return header?.startsWith('image/') ? header : 'image/png'
}

/** Reads a response body up to `limit` bytes. */
async function readLimited(response: Response, limit: number): Promise<Uint8Array> {
  const declared = Number(response.headers.get('content-length'))
  if (declared > limit) throw new Error(`larger than ${limit} bytes`)
  const reader = response.body?.getReader()
  if (!reader) return new Uint8Array()
  const chunks: Uint8Array[] = []
  let total = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    total += value.length
    if (total > limit) {
      await reader.cancel()
      throw new Error(`larger than ${limit} bytes`)
    }
    chunks.push(value)
  }
  return Buffer.concat(chunks)
}

async function fetchExternalImage(
  ref: string,
  fetchExternal: FetchLike,
  interrupt?: AbortSignal,
): Promise<FetchedImage> {
  const url = new URL(ref.startsWith('//') ? `https:${ref}` : ref)
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error(`unsupported protocol ${url.protocol}`)
  const response = await fetchExternal(url.href, {
    credentials: 'omit',
    referrerPolicy: 'no-referrer',
    signal: interrupt
      ? anySignal([AbortSignal.timeout(EXTERNAL_IMAGE_TIMEOUT_MS), interrupt])
      : AbortSignal.timeout(EXTERNAL_IMAGE_TIMEOUT_MS),
  })
  if (!response.ok) throw new Error(`HTTP ${response.status}`)
  const bytes = await readLimited(response, EXTERNAL_IMAGE_MAX_BYTES)
  return { bytes, mime: imageMime(ref, response.headers.get('content-type')) }
}

async function fetchImages(
  client: SkiplecClient,
  folder: string,
  markdown: string,
  fetchExternal: FetchLike,
): Promise<Map<string, FetchedImage>> {
  const images = new Map<string, FetchedImage>()
  for (const ref of extractImageRefs(markdown)) {
    try {
      if (isExternal(ref)) {
        images.set(ref, await fetchExternalImage(ref, fetchExternal, client.signal))
      } else {
        const bytes = await client.getBytes(
          `/html_notes/task/${encodeURIComponent(folder)}/file/${encodeTaskPath(decodeURIComponent(ref))}`,
        )
        images.set(ref, { bytes, mime: imageMime(ref, null) })
      }
    } catch (error) {
      client.throwIfInterrupted()
      client.log(`warning: skipped image ${displayUrl(ref)}: ${(error as Error).message}`)
    }
  }
  return images
}

function dataUrl(image: FetchedImage): string {
  return `data:${image.mime};base64,${Buffer.from(image.bytes).toString('base64')}`
}

/** JSON that is safe inside an HTML <script> element. */
export function safeJson(data: unknown): string {
  return JSON.stringify(data).replace(
    /[<>&\u2028\u2029]/g,
    (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`,
  )
}

export function fillOfflineTemplate(template: string, data: OfflineNoteData): string {
  if (!template.includes('__SKIPLEC_OFFLINE_DATA__')) throw new Error('Invalid offline reader template')
  return template.replace('__SKIPLEC_OFFLINE_DATA__', () => safeJson(data))
}

async function loadPdfs(client: SkiplecClient, folder: string): Promise<OfflineNoteData['pdfs']> {
  const manifest = await client.getJson<PdfManifest>(`/html_notes/task/${encodeURIComponent(folder)}/pdf-manifest`)
  const pdfs: OfflineNoteData['pdfs'] = []
  for (const [hash, info] of Object.entries(manifest)) {
    const bytes = await client.getBytes(
      `/html_notes/task/${encodeURIComponent(folder)}/file/${encodeTaskPath(info.hash_name)}`,
    )
    let pages = Number(info.pages) || 0
    if (pages <= 0) pages = (await PDFDocument.load(bytes, { ignoreEncryption: true })).getPageCount()
    pdfs.push({ hash, name: info.original_name || info.hash_name, pages, data: Buffer.from(bytes).toString('base64') })
  }
  return pdfs
}

export async function runNote(
  options: NoteOptions,
  client: SkiplecClient,
  providerId: string,
  deps: NoteDeps,
): Promise<RunSummary> {
  const log = client.log
  await requireFile(options.audio, 'Audio file')
  if (options.subtitle) await requireFile(options.subtitle, 'Subtitle file')
  if (options.slides) await requireFile(options.slides, 'Slides file')

  const title = options.title ?? fileStem(options.audio)
  const folder = newTaskFolder(deps.now?.(), deps.randomHex?.())
  const common = { provider: providerId, task_folder: folder, similarity_threshold: '5' }
  log(`task folder ${folder}`)

  const taskIds: string[] = []
  const remember = (id: string) => {
    taskIds.push(id)
    return id
  }
  try {
    const tasks: Record<string, string> = {}
    if (options.slides) {
      log('uploading slides')
      const slides = await client.postForm<{ task_id: string }>(
        '/file_parser/slides',
        { ...common, model: options.parseModel, note_model: options.model, task_name: title },
        { files: { path: options.slides } },
      )
      tasks.slides = remember(slides.task_id)
    }
    log(options.subtitle ? 'uploading recording with subtitle' : 'uploading recording (speech-to-text on the backend)')
    const recording = await client.postForm<{ task_id: string }>(
      '/file_parser/recording',
      {
        ...common,
        model: options.parseModel,
        selected_sources: 'transcript',
        note_model: options.model,
        task_name: title,
      },
      {
        file: { path: options.audio },
        ...(options.subtitle ? { subtitle_file: { path: options.subtitle } } : {}),
      },
    )
    tasks.recording = remember(recording.task_id)
    await client.pollTasks(tasks, options.pollInterval, options.timeoutMin)

    log('generating chaptered note')
    const note = await client.postForm<{ task_id: string }>('/file_parser/generate-note', {
      task_folder: folder,
      model: options.model,
      provider: providerId,
      mode: 'chaptered',
    })
    remember(note.task_id)
    await client.pollTasks({ note: note.task_id }, options.pollInterval, options.timeoutMin)

    client.throwIfInterrupted()
    const output = await allocateOutputDir(options.output, title)
    const markdown = (await client.getJson<{ content: string }>(`/html_notes/task/${encodeURIComponent(folder)}/content`))
      .content
    const wantsImages = options.formats.some((format) => format === 'md' || format === 'html' || format === 'pdf')
    const images = wantsImages
      ? await fetchImages(client, folder, markdown, deps.fetchExternal ?? ((url, init) => fetch(url, init)))
      : new Map<string, FetchedImage>()

    if (options.formats.includes('md')) {
      await output.write('note.md', markdown)
      for (const [ref, image] of images) {
        if (!isExternal(ref)) await output.write(decodeURIComponent(ref).replace(/^\.?\//, ''), image.bytes)
      }
    }

    const imageData = Object.fromEntries([...images].map(([ref, image]) => [ref, dataUrl(image)]))
    client.throwIfInterrupted()
    if (options.formats.includes('html') || options.formats.includes('pdf')) {
      const template = await deps.buildTemplate()
      if (options.formats.includes('html')) {
        log('building self-contained HTML')
        const pdfs = await loadPdfs(client, folder)
        await output.write(
          'note.html',
          fillOfflineTemplate(template, { title, content: markdown, pdfs, images: imageData }),
        )
      }
      if (options.formats.includes('pdf')) {
        client.throwIfInterrupted()
        log('rendering PDF')
        const printable = fillOfflineTemplate(template, { title, content: markdown, pdfs: [], images: imageData })
        await output.write('note.pdf', await deps.renderPdf(printable))
      }
    }

    if (options.formats.includes('pages')) {
      for (const dir of ['slides_img', 'frames']) {
        const pages = await client.getJson<Record<string, unknown>>(
          `/html_notes/task/${encodeURIComponent(folder)}/file/${dir}/all_pages.json`,
        )
        if (Object.keys(pages).length) await output.write(`pages/${dir}_all_pages.json`, JSON.stringify(pages, null, 2))
        else log(`no ${dir}/all_pages.json produced`)
      }
    }

    return { task_id: folder, output_dir: output.dir, files: output.files }
  } catch (error) {
    if (client.interrupted && taskIds.length) await client.cancelTasks(taskIds)
    throw error
  }
}

export async function defaultBuildTemplate(): Promise<string> {
  // vite.offline.ts belongs to the tsconfig.node.json project; a runtime specifier keeps it out of this program.
  const specifier = '../../vite.offline' as string
  const { buildOfflineNoteTemplate } = (await import(/* @vite-ignore */ specifier)) as {
    buildOfflineNoteTemplate: (root: string) => Promise<string>
  }
  return buildOfflineNoteTemplate(fileURLToPath(new URL('../../', import.meta.url)))
}
