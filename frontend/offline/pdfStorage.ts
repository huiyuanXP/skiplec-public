import { getDocument } from './pdfjs'

interface OfflinePdfDirectory {
  getFileHandle(
    name: string,
    options?: { create?: boolean },
  ): Promise<{
    getFile(): Promise<File>
    createWritable(): Promise<{ write(blob: Blob): Promise<void>; close(): Promise<void>; abort?(): Promise<void> }>
  }>
  queryPermission?(options: { mode: 'readwrite' }): Promise<string>
  requestPermission?(options: { mode: 'readwrite' }): Promise<string>
}
export type OfflinePdfImportTarget = { mode: 'disk'; directory: OfflinePdfDirectory } | { mode: 'session' }

const imports = new Map<string, Promise<OfflinePdfImportTarget>>()
const directories = new Map<string, OfflinePdfDirectory>()
const privateSession = crypto.randomUUID()

function sessionId(): string {
  try {
    const key = 'skiplec-offline-import-session'
    const saved = sessionStorage.getItem(key)
    if (saved) return saved
    const value = crypto.randomUUID()
    sessionStorage.setItem(key, value)
    return value
  } catch {
    return privateSession
  }
}

function sessionKey(bundleId: string, file: string): string {
  return `session:${sessionId()}:${bundleId}/${file}`
}

function openPdfStorage(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open('skiplec-offline-pdfs', 2)
    request.onupgradeneeded = () => {
      for (const name of ['pdfs', 'directories']) {
        if (!request.result.objectStoreNames.contains(name)) request.result.createObjectStore(name)
      }
    }
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error ?? new Error('PDF storage is unavailable'))
    request.onblocked = () => reject(new Error('请关闭其他离线页面后重试 / Close other offline pages and retry'))
  })
}

async function readValue<T>(store: string, key: string): Promise<T | undefined> {
  const db = await openPdfStorage()
  try {
    return await new Promise<T | undefined>((resolve, reject) => {
      const request = db.transaction(store, 'readonly').objectStore(store).get(key)
      request.onsuccess = () => resolve(request.result)
      request.onerror = () => reject(request.error)
    })
  } finally {
    db.close()
  }
}

async function writeValue(store: string, key: string, value: unknown): Promise<void> {
  const db = await openPdfStorage()
  try {
    await new Promise<void>((resolve, reject) => {
      const transaction = db.transaction(store, 'readwrite')
      transaction.objectStore(store).put(value, key)
      transaction.oncomplete = () => resolve()
      transaction.onerror = () => reject(transaction.error)
      transaction.onabort = () => reject(transaction.error ?? new Error('PDF save was interrupted'))
    })
  } finally {
    db.close()
  }
}

async function readDirectory(bundleId: string): Promise<OfflinePdfDirectory | undefined> {
  return (
    directories.get(bundleId) ?? (await readValue<OfflinePdfDirectory>('directories', bundleId).catch(() => undefined))
  )
}

export function beginOfflinePdfImport(bundleId: string): Promise<OfflinePdfImportTarget> {
  const key = `${sessionId()}:${bundleId}`
  const current = imports.get(key)
  if (current) return current
  const target = (async (): Promise<OfflinePdfImportTarget> => {
    const temporaryChoice = `skiplec-offline-temporary:${bundleId}`
    try {
      if (sessionStorage.getItem(temporaryChoice) === sessionId()) return { mode: 'session' }
    } catch {
      /* Private browser sessions keep the decision in memory. */
    }
    const useSession = (): OfflinePdfImportTarget => {
      try {
        sessionStorage.setItem(temporaryChoice, sessionId())
      } catch {
        /* The current page still supports temporary PDF preview. */
      }
      return { mode: 'session' }
    }
    const saved = await readDirectory(bundleId)
    if (saved) {
      const permission = await saved.queryPermission?.({ mode: 'readwrite' })
      if (
        !permission ||
        permission === 'granted' ||
        (await saved.requestPermission?.({ mode: 'readwrite' })) === 'granted'
      ) {
        directories.set(bundleId, saved)
        return { mode: 'disk', directory: saved }
      }
      return useSession()
    }
    const picker = (
      window as Window & {
        showDirectoryPicker?: (options: { mode: string; id: string; startIn: string }) => Promise<OfflinePdfDirectory>
      }
    ).showDirectoryPicker
    if (!picker) return useSession()
    let directory: OfflinePdfDirectory
    try {
      directory = await picker({ mode: 'readwrite', id: 'skiplec-offline', startIn: 'downloads' })
    } catch (error) {
      if (error instanceof DOMException && ['AbortError', 'NotAllowedError', 'SecurityError'].includes(error.name)) {
        return useSession()
      }
      throw error
    }
    const index = await (await directory.getFileHandle('index.html')).getFile()
    const html = new TextDecoder().decode(await offlinePdfBytes(index))
    const payload = html.match(/<script\b[^>]*\bid=["']offline-note-data["'][^>]*>([\s\S]*?)<\/script>/i)?.[1]
    if (!payload || JSON.parse(payload).bundleId !== bundleId) {
      throw new Error('请选择本次导出的笔记文件夹 / Choose this export’s folder')
    }
    directories.set(bundleId, directory)
    await writeValue('directories', bundleId, directory).catch(() => undefined)
    return { mode: 'disk', directory }
  })()
  imports.set(key, target)
  void target.catch(() => imports.delete(key))
  return target
}

export async function saveOfflinePdf(
  bundleId: string,
  file: string,
  blob: Blob,
  target: Promise<OfflinePdfImportTarget>,
): Promise<'disk' | 'session'> {
  if (!file || /[/\\]/.test(file) || file === '.' || file === '..' || !file.toLowerCase().endsWith('.pdf')) {
    throw new Error('Invalid PDF filename')
  }
  const destination = await target
  if (destination.mode === 'session') {
    await writeValue('pdfs', sessionKey(bundleId, file), blob)
    return 'session'
  }
  const handle = await destination.directory.getFileHandle(file, { create: true })
  const writable = await handle.createWritable()
  try {
    await writable.write(blob)
    await writable.close()
  } catch (error) {
    await writable.abort?.().catch(() => undefined)
    throw error
  }
  // The physical PDF is durable even when browser cache space is restricted.
  await storeOfflinePdf(bundleId, file, blob).catch(() => undefined)
  await writeValue('pdfs', `${bundleId}/${file}:mode`, 'disk').catch(() => undefined)
  return 'disk'
}

export async function readOfflinePdf(bundleId: string, file: string): Promise<Blob | undefined> {
  const temporary = await readValue<Blob>('pdfs', sessionKey(bundleId, file))
  if (temporary) return temporary
  const directory = await readDirectory(bundleId)
  if (directory) {
    try {
      if (!directory.queryPermission || (await directory.queryPermission({ mode: 'readwrite' })) === 'granted') {
        const pdf = await (await directory.getFileHandle(file)).getFile()
        const bytes = await offlinePdfBytes(pdf)
        if (!new TextDecoder().decode(bytes.slice(0, 4096)).includes('/SkiplecPlaceholder true')) return pdf
      }
    } catch {
      /* Use the last saved copy while the folder is unavailable. */
    }
  }
  return readValue<Blob>('pdfs', `${bundleId}/${file}`)
}

export async function getOfflinePdfSaveMode(bundleId: string, file: string): Promise<'disk' | 'session' | undefined> {
  if (await readValue<Blob>('pdfs', sessionKey(bundleId, file))) return 'session'
  if ((await readValue<string>('pdfs', `${bundleId}/${file}:mode`)) === 'disk') return 'disk'
  const directory = await readDirectory(bundleId)
  if (directory && (await readOfflinePdf(bundleId, file))) return 'disk'
  return undefined
}

export async function storeOfflinePdf(bundleId: string, file: string, blob: Blob): Promise<void> {
  return writeValue('pdfs', `${bundleId}/${file}`, blob)
}

export async function offlinePdfBytes(blob: Blob): Promise<Uint8Array<ArrayBuffer>> {
  const buffer =
    typeof blob.arrayBuffer === 'function'
      ? await blob.arrayBuffer()
      : await new Promise<ArrayBuffer>((resolve, reject) => {
          const reader = new FileReader()
          reader.onload = () => resolve(reader.result as ArrayBuffer)
          reader.onerror = () => reject(reader.error)
          reader.readAsArrayBuffer(blob)
        })
  return new Uint8Array(buffer)
}

export async function validateOfflinePdf(blob: Blob, expectedPages = 0): Promise<void> {
  const bytes = await offlinePdfBytes(blob)
  if (!String.fromCharCode(...bytes.slice(0, 1024)).includes('%PDF-')) {
    throw new Error('请选择有效的 PDF 文件 / Please choose a valid PDF file')
  }
  if (new TextDecoder().decode(bytes.slice(0, 4096)).includes('/SkiplecPlaceholder true')) {
    throw new Error('请投入对应的原始 PDF / Choose the corresponding original PDF')
  }
  const task = getDocument({ data: bytes })
  try {
    const pdf = await task.promise
    if (expectedPages > 0 && pdf.numPages !== expectedPages) {
      throw new Error(
        `PDF 应为 ${expectedPages} 页，当前为 ${pdf.numPages} 页 / Expected ${expectedPages} pages, received ${pdf.numPages}`,
      )
    }
  } finally {
    await task.destroy()
  }
}
