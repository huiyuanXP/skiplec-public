import fs from 'node:fs/promises'
import path from 'node:path'
import { JSDOM } from 'jsdom'

/** The frontend libraries the CLI reuses expect a browser; jsdom provides the DOM they touch. */
export function installDomGlobals(): void {
  if (typeof window !== 'undefined') return
  const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' })
  const target = globalThis as Record<string, unknown>
  for (const name of ['window', 'document', 'DOMParser', 'location', 'localStorage', 'sessionStorage']) {
    if (name === 'window') target.window = dom.window
    else
      Object.defineProperty(target, name, {
        value: (dom.window as unknown as Record<string, unknown>)[name],
        configurable: true,
      })
  }
}

/** Folder/file-safe title: drops path and control characters, keeps CJK and spaces readable. */
export function safeName(value: string, fallback = 'skiplec-result'): string {
  const cleaned = value
    .replace(/[<>:"/\\|?*]/g, '')
    .replace(/[\s\S]/g, (char) => (char.charCodeAt(0) < 32 ? '' : char))
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^\.+/, '')
    .slice(0, 100)
    .trim()
  return cleaned || fallback
}

export function fileStem(filePath: string): string {
  return path.basename(filePath, path.extname(filePath))
}

export async function requireFile(filePath: string, label: string): Promise<void> {
  const stat = await fs.stat(filePath).catch(() => null)
  if (!stat?.isFile()) throw new Error(`${label} not found: ${filePath}`)
}

export class OutputDir {
  readonly files: string[] = []

  constructor(readonly dir: string) {}

  async write(relativePath: string, data: string | Uint8Array): Promise<string> {
    const target = path.join(this.dir, relativePath)
    await fs.mkdir(path.dirname(target), { recursive: true })
    await fs.writeFile(target, data)
    this.files.push(target)
    return target
  }
}

export interface RunSummary {
  task_id: string
  output_dir: string
  files: string[]
}

/** `<root>/<safe title>`, or `<title>-2`, `-3`... when that directory already holds files. */
export async function allocateOutputDir(root: string, title: string): Promise<OutputDir> {
  const base = path.join(root, safeName(title))
  for (let attempt = 1; ; attempt++) {
    const dir = attempt === 1 ? base : `${base}-${attempt}`
    const entries = await fs.readdir(dir).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return []
      throw error
    })
    if (entries.length === 0) return new OutputDir(dir)
  }
}
