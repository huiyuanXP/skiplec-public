import type { TranslationFailure } from './translationFailure'

/** One page's full-text translation run for a paper, shared with other pages through localStorage. */
export interface PaperReaderTranslationRun {
  runId: string
  model: string
  provider: string
  failures: Record<string, TranslationFailure>
}

export interface PaperReaderTranslationRunLock {
  release: () => void
}

const RUN_STORAGE_KEY_PREFIX = 'paper-reader-translation-run:'
const BLOCK_QUEUE_KEY_PREFIX = 'paper-reader-translation-queue:'
const LOCK_NAME_PREFIX = 'paper-reader-translation-run:'
const LEGACY_RUNNING_DOCUMENT_KEY = 'paper-reader-local-running-translation-document'

/** Run records coordinate pages and resume after reload in the self-hosted local edition. */
export function isPaperReaderTranslationRunShared(): boolean {
  return isLocalAuthMode()
}

function isLocalAuthMode(): boolean {
  return import.meta.env.VITE_AUTH_MODE === 'local'
}

export function paperReaderTranslationRunStorageKey(documentId: string): string {
  return `${RUN_STORAGE_KEY_PREFIX}${documentId}`
}

function removeLegacyRunningMarker(): void {
  if (!isLocalAuthMode() || typeof window === 'undefined') return
  try {
    window.localStorage.removeItem(LEGACY_RUNNING_DOCUMENT_KEY)
  } catch {
    // Stored preferences may be unavailable in private mode; translation still works.
  }
}

removeLegacyRunningMarker()

export function newRunId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') return crypto.randomUUID()
  return `${Date.now()}-${Math.random().toString(36).slice(2)}`
}

export function createPaperReaderTranslationRun(
  model: string,
  provider: string,
  failures: Record<string, TranslationFailure> = {},
): PaperReaderTranslationRun {
  return { runId: newRunId(), model, provider, failures }
}

function isFailureRecord(value: unknown): value is TranslationFailure {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const candidate = value as { key?: unknown; agent?: unknown }
  return typeof candidate.key === 'string' || typeof candidate.agent === 'string'
}

function isRecordOfFailures(value: unknown): value is Record<string, TranslationFailure> {
  return typeof value === 'object' && value !== null && !Array.isArray(value) &&
    Object.values(value as Record<string, unknown>).every(isFailureRecord)
}

export function readPaperReaderTranslationRun(documentId: string): PaperReaderTranslationRun | null {
  if (!isLocalAuthMode() || typeof window === 'undefined') return null
  try {
    const raw = window.localStorage.getItem(paperReaderTranslationRunStorageKey(documentId))
    if (!raw) return null
    const parsed = JSON.parse(raw) as Partial<Record<keyof PaperReaderTranslationRun, unknown>>
    if (typeof parsed.runId !== 'string' || !parsed.runId) return null
    if (typeof parsed.model !== 'string' || typeof parsed.provider !== 'string') return null
    return {
      runId: parsed.runId,
      model: parsed.model,
      provider: parsed.provider,
      failures: isRecordOfFailures(parsed.failures) ? parsed.failures : {},
    }
  } catch {
    return null
  }
}

/** Stores the run record; returns whether shared tracking through storage is available. */
export function writePaperReaderTranslationRun(documentId: string, run: PaperReaderTranslationRun): boolean {
  if (!isLocalAuthMode() || typeof window === 'undefined') return false
  try {
    window.localStorage.setItem(paperReaderTranslationRunStorageKey(documentId), JSON.stringify(run))
    return true
  } catch {
    // Translation works without a shared record when storage is unavailable.
    return false
  }
}

export function updatePaperReaderTranslationRunFailures(
  documentId: string,
  runId: string,
  failures: Record<string, TranslationFailure>,
): void {
  const existing = readPaperReaderTranslationRun(documentId)
  if (!existing || existing.runId !== runId) return
  writePaperReaderTranslationRun(documentId, { ...existing, failures })
}

/** Removes the record; with `runId`, only while that run still owns it. */
export function endPaperReaderTranslationRun(documentId: string, runId?: string): void {
  if (!isLocalAuthMode() || typeof window === 'undefined') return
  try {
    if (runId !== undefined) {
      const existing = readPaperReaderTranslationRun(documentId)
      if (!existing || existing.runId !== runId) return
    }
    window.localStorage.removeItem(paperReaderTranslationRunStorageKey(documentId))
  } catch {
    // Nothing was stored when storage is unavailable.
  }
}

export function listPaperReaderTranslationRunDocumentIds(): string[] {
  if (!isLocalAuthMode() || typeof window === 'undefined') return []
  try {
    const documentIds: string[] = []
    for (let index = 0; index < window.localStorage.length; index += 1) {
      const key = window.localStorage.key(index)
      if (!key?.startsWith(RUN_STORAGE_KEY_PREFIX)) continue
      const documentId = key.slice(RUN_STORAGE_KEY_PREFIX.length)
      if (readPaperReaderTranslationRun(documentId)) documentIds.push(documentId)
    }
    return documentIds
  } catch {
    return []
  }
}

/** Calls `listener` when another page writes or removes this paper's run record. */
export function subscribePaperReaderTranslationRun(
  documentId: string,
  listener: (run: PaperReaderTranslationRun | null) => void,
): () => void {
  if (!isLocalAuthMode() || typeof window === 'undefined') return () => undefined
  const key = paperReaderTranslationRunStorageKey(documentId)
  const handleStorage = (event: StorageEvent) => {
    if (event.key !== key && event.key !== null) return
    listener(readPaperReaderTranslationRun(documentId))
  }
  window.addEventListener('storage', handleStorage)
  return () => window.removeEventListener('storage', handleStorage)
}

// Requested blocks queue in one page's memory; a key per page lets every page see and stop them.
function blockQueueKey(documentId: string, pageId: string): string {
  return `${BLOCK_QUEUE_KEY_PREFIX}${pageId}:${documentId}`
}

export function markPaperReaderBlockQueue(documentId: string, pageId: string): boolean {
  if (!isLocalAuthMode() || typeof window === 'undefined') return false
  try {
    window.localStorage.setItem(blockQueueKey(documentId, pageId), '1')
    return true
  } catch {
    return false
  }
}

export function hasPaperReaderBlockQueue(documentId: string, pageId: string): boolean {
  if (!isLocalAuthMode() || typeof window === 'undefined') return false
  try {
    return window.localStorage.getItem(blockQueueKey(documentId, pageId)) !== null
  } catch {
    return false
  }
}

export function endPaperReaderBlockQueue(documentId: string, pageId: string): void {
  if (!isLocalAuthMode() || typeof window === 'undefined') return
  try {
    window.localStorage.removeItem(blockQueueKey(documentId, pageId))
  } catch {
    // A page can still stop its own queue when storage is unavailable.
  }
}

export function listPaperReaderBlockQueuePages(documentId: string): string[] {
  if (!isLocalAuthMode() || typeof window === 'undefined') return []
  try {
    const pages: string[] = []
    for (let index = 0; index < window.localStorage.length; index += 1) {
      const key = window.localStorage.key(index)
      if (!key?.startsWith(BLOCK_QUEUE_KEY_PREFIX)) continue
      const separator = key.indexOf(':', BLOCK_QUEUE_KEY_PREFIX.length)
      if (separator <= BLOCK_QUEUE_KEY_PREFIX.length || key.slice(separator + 1) !== documentId) continue
      pages.push(key.slice(BLOCK_QUEUE_KEY_PREFIX.length, separator))
    }
    return pages
  } catch {
    return []
  }
}

export function subscribePaperReaderBlockQueues(listener: () => void): () => void {
  if (typeof window === 'undefined') return () => undefined
  const handleStorage = (event: StorageEvent) => {
    if (!isLocalAuthMode()) return
    if (event.key === null || event.key.startsWith(BLOCK_QUEUE_KEY_PREFIX)) listener()
  }
  window.addEventListener('storage', handleStorage)
  return () => window.removeEventListener('storage', handleStorage)
}

function noLock(): PaperReaderTranslationRunLock {
  return { release: () => undefined }
}

function webLocks(): LockManager | undefined {
  if (typeof navigator === 'undefined') return undefined
  return navigator.locks
}

function requestRunLock(
  locks: LockManager,
  documentId: string,
  options: LockOptions,
  signal?: AbortSignal,
): Promise<PaperReaderTranslationRunLock | null> {
  return new Promise((resolve) => {
    let released = false
    let releaseHeld: () => void = () => undefined
    const held = new Promise<void>((resolveHeld) => {
      releaseHeld = resolveHeld
    })
    const lock: PaperReaderTranslationRunLock = {
      release: () => {
        if (released) return
        released = true
        releaseHeld()
      },
    }
    const request = locks.request(`${LOCK_NAME_PREFIX}${documentId}`, options, (granted) => {
      if (!granted) {
        resolve(null)
        return undefined
      }
      resolve(lock)
      return held
    })
    void request.catch(() => {
      resolve(signal?.aborted ? null : noLock())
    })
  })
}

/** Takes the paper's dispatch lock when no other page holds it; null means another page is dispatching. */
export function acquirePaperReaderTranslationRunLock(
  documentId: string,
): Promise<PaperReaderTranslationRunLock | null> {
  const locks = webLocks()
  if (!locks) return Promise.resolve(noLock())
  return requestRunLock(locks, documentId, { ifAvailable: true })
}

/** Waits for the paper's dispatch lock, giving way when `signal` aborts. */
export function waitForPaperReaderTranslationRunLock(
  documentId: string,
  signal?: AbortSignal,
): Promise<PaperReaderTranslationRunLock | null> {
  const locks = webLocks()
  if (!locks) return Promise.resolve(signal?.aborted ? null : noLock())
  if (signal?.aborted) return Promise.resolve(null)
  return requestRunLock(locks, documentId, signal ? { signal } : {}, signal)
}
