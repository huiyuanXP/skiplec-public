import {
  endPaperReaderBlockQueue,
  endPaperReaderTranslationRun,
  hasPaperReaderBlockQueue,
  isPaperReaderTranslationRunShared,
  listPaperReaderBlockQueuePages,
  markPaperReaderBlockQueue,
  newRunId,
  readPaperReaderTranslationRun,
  subscribePaperReaderBlockQueues,
  subscribePaperReaderTranslationRun,
  updatePaperReaderTranslationRunFailures,
  writePaperReaderTranslationRun,
  type PaperReaderTranslationRun,
  type PaperReaderTranslationRunLock,
} from './paperReaderTranslationRun'
import { paperReaderTranslationRunner, type PaperReaderTranslationRunnerSnapshot } from './paperReaderTranslationRunner'

export interface HeldPaperReaderTranslationRun {
  readonly runId: string
  markStarted: () => void
  stop: () => void
}

interface RunHost {
  documentId: string
  run: PaperReaderTranslationRun
  source: { model: string; provider: string }
  started: boolean
  failuresSignature: string
  active: boolean
  lock: PaperReaderTranslationRunLock | null
  unsubscribeStorage: () => void
  unsubscribeRunner: () => void
}

type HostListener = (run: PaperReaderTranslationRun | null) => void

const hosts = new Map<string, RunHost>()
const listeners = new Map<string, Set<HostListener>>()
const pageId = newRunId()
const queuedDocuments = new Set<string>()
const previousResults = new Map<string, Pick<PaperReaderTranslationRunnerSnapshot, 'blockFailures' | 'translations'>>()

function failureSignature(failures: PaperReaderTranslationRun['failures']): string {
  return Object.entries(failures)
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([blockId, failure]) => `${blockId}:${JSON.stringify(failure)}`)
    .join('|')
}

paperReaderTranslationRunner.subscribe(({ documentId, isTranslatingBlocks, blockFailures, translations }) => {
  if (!documentId || !isPaperReaderTranslationRunShared()) return
  if (isTranslatingBlocks && !queuedDocuments.has(documentId)) {
    if (markPaperReaderBlockQueue(documentId, pageId)) queuedDocuments.add(documentId)
  } else if (!isTranslatingBlocks && queuedDocuments.delete(documentId)) {
    endPaperReaderBlockQueue(documentId, pageId)
  }

  const previous = previousResults.get(documentId)
  previousResults.set(documentId, { blockFailures, translations })
  if (hosts.get(documentId)?.started) return

  // Starting a full-text run asks to retry earlier failures, so only fresh failures can block dispatch.
  const newFailures = Object.entries(blockFailures).filter(
    ([id, failure]) => failure !== previous?.blockFailures[id] && !translations[id]?.trim(),
  )
  if (newFailures.length === 0 && translations === previous?.translations) return
  const run = readPaperReaderTranslationRun(documentId)
  if (!run) return
  const failures = Object.fromEntries([
    ...Object.entries(run.failures).filter(([id]) => !translations[id]?.trim()),
    ...newFailures,
  ])
  if (failureSignature(failures) !== failureSignature(run.failures)) {
    updatePaperReaderTranslationRunFailures(documentId, run.runId, failures)
  }
})

// A missing key of our own means another page pressed Stop.
subscribePaperReaderBlockQueues(() => {
  for (const documentId of queuedDocuments) {
    if (hasPaperReaderBlockQueue(documentId, pageId)) continue
    queuedDocuments.delete(documentId)
    paperReaderTranslationRunner.stop(documentId)
  }
})

function clearPageQueues(): void {
  for (const documentId of queuedDocuments) endPaperReaderBlockQueue(documentId, pageId)
  queuedDocuments.clear()
}

if (typeof window !== 'undefined') window.addEventListener('pagehide', clearPageQueues)

export function isPaperReaderBlockQueueActiveElsewhere(documentId: string): boolean {
  return listPaperReaderBlockQueuePages(documentId).some((id) => id !== pageId)
}

export function getHeldPaperReaderTranslationRun(documentId: string): PaperReaderTranslationRun | null {
  return hosts.get(documentId)?.run ?? null
}

export function hasPaperReaderTranslationRun(documentId: string): boolean {
  return hosts.has(documentId)
}

export function isHeldPaperReaderTranslationRun(documentId: string, runId: string): boolean {
  return hosts.get(documentId)?.run.runId === runId
}

export function subscribePaperReaderTranslationRunHost(
  documentId: string,
  listener: HostListener,
): () => void {
  const forDocument = listeners.get(documentId) ?? new Set<HostListener>()
  forDocument.add(listener)
  listeners.set(documentId, forDocument)
  return () => {
    const current = listeners.get(documentId)
    if (!current) return
    current.delete(listener)
    if (current.size === 0) listeners.delete(documentId)
  }
}

function notifyHost(documentId: string): void {
  const run = getHeldPaperReaderTranslationRun(documentId)
  for (const listener of [...(listeners.get(documentId) ?? [])]) listener(run)
}

function finishHost(host: RunHost, endRecord: boolean): void {
  if (!host.active) return
  host.active = false
  if (endRecord) endPaperReaderTranslationRun(host.documentId, host.run.runId)
  host.unsubscribeRunner()
  host.unsubscribeStorage()
  host.lock?.release()
  if (hosts.get(host.documentId) === host) hosts.delete(host.documentId)
  notifyHost(host.documentId)
}

function updateHostSource(host: RunHost, model: string, provider: string): void {
  host.source = { model, provider }
  host.run = { ...host.run, model, provider }
  const current = readPaperReaderTranslationRun(host.documentId)
  if (current?.runId === host.run.runId) {
    writePaperReaderTranslationRun(host.documentId, { ...current, model, provider })
  }
  notifyHost(host.documentId)
}

function stopHost(host: RunHost): void {
  if (!host.active) return
  endPaperReaderTranslationRun(host.documentId, host.run.runId)
  if (host.started && paperReaderTranslationRunner.getSnapshot(host.documentId).isTranslating) {
    paperReaderTranslationRunner.stop(host.documentId)
  }
  finishHost(host, false)
}

export function updateHeldPaperReaderTranslationRunSource(
  documentId: string,
  model: string,
  provider: string,
): boolean {
  const host = hosts.get(documentId)
  if (!host) return false
  updateHostSource(host, model, provider)
  return true
}

export function stopPaperReaderTranslationRun(documentId: string, runId?: string): void {
  const host = hosts.get(documentId)
  if (host && (runId === undefined || host.run.runId === runId)) {
    stopHost(host)
    return
  }
  endPaperReaderTranslationRun(documentId, runId)
}

/** Stops the full-text run and every page's requested blocks for this paper. */
export function stopAllPaperReaderTranslation(documentId: string): void {
  stopPaperReaderTranslationRun(documentId)
  for (const id of listPaperReaderBlockQueuePages(documentId)) endPaperReaderBlockQueue(documentId, id)
  paperReaderTranslationRunner.stop(documentId)
}

/** Keeps a run's record, dispatch lock and failure list in step with its runner after the page closes. */
export function holdPaperReaderTranslationRun(
  documentId: string,
  run: PaperReaderTranslationRun,
  lock: PaperReaderTranslationRunLock | null,
): HeldPaperReaderTranslationRun {
  const existing = hosts.get(documentId)
  if (existing) throw new Error(`A translation run is already held for ${documentId}`)
  const host: RunHost = {
    documentId,
    run,
    source: { model: run.model, provider: run.provider },
    started: false,
    failuresSignature: failureSignature(run.failures),
    active: true,
    lock,
    unsubscribeStorage: () => undefined,
    unsubscribeRunner: () => undefined,
  }
  hosts.set(documentId, host)

  host.unsubscribeStorage = subscribePaperReaderTranslationRun(documentId, (current) => {
    if (!host.active) return
    if (current?.runId === run.runId) {
      host.run = current
      if (current.model !== host.source.model || current.provider !== host.source.provider) {
        host.source = { model: current.model, provider: current.provider }
        paperReaderTranslationRunner.updateExecutionConfig(documentId, host.source)
      }
      if (host.started) paperReaderTranslationRunner.adoptFailures(documentId, current.failures)
      notifyHost(documentId)
      return
    }
    if (host.started && paperReaderTranslationRunner.getSnapshot(documentId).isTranslating) {
      paperReaderTranslationRunner.stop(documentId)
    }
    finishHost(host, true)
  })

  host.unsubscribeRunner = paperReaderTranslationRunner.subscribe((snapshot) => {
    if (!host.active || snapshot.documentId !== documentId || !host.started) return
    if (snapshot.isTranslating) {
      const nextFailures = failureSignature(snapshot.blockFailures)
      if (nextFailures !== host.failuresSignature) {
        host.failuresSignature = nextFailures
        host.run = { ...host.run, failures: snapshot.blockFailures }
        updatePaperReaderTranslationRunFailures(documentId, run.runId, snapshot.blockFailures)
        notifyHost(documentId)
      }
      return
    }
    finishHost(host, true)
  })

  return {
    runId: run.runId,
    markStarted: () => {
      if (host.active) host.started = true
    },
    stop: () => stopHost(host),
  }
}

export function resetPaperReaderTranslationRunHostForTest(): void {
  for (const host of [...hosts.values()]) finishHost(host, false)
  listeners.clear()
  clearPageQueues()
  previousResults.clear()
}
