import {
  endPaperReaderTranslationRun,
  readPaperReaderTranslationRun,
  subscribePaperReaderTranslationRun,
  updatePaperReaderTranslationRunFailures,
  writePaperReaderTranslationRun,
  type PaperReaderTranslationRun,
  type PaperReaderTranslationRunLock,
} from './paperReaderTranslationRun'
import { paperReaderTranslationRunner } from './paperReaderTranslationRunner'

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

function failureSignature(failures: PaperReaderTranslationRun['failures']): string {
  return Object.entries(failures)
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([blockId, failure]) => `${blockId}:${JSON.stringify(failure)}`)
    .join('|')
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
}
