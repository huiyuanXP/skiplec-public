import { isPaperAnchor } from './paperReaderAnchor'
import { mergeLensEdits, sameLensValue } from './paperReaderLensMerge'
import {
  clearLegacyPaperReaderLensWorkspace,
  emptyPaperReaderLensWorkspace,
  isEmptyPaperReaderLensWorkspace,
  mergePaperReaderLensWorkspaces,
  normalizePaperReaderLensWorkspace,
  paperReaderLensLimitKind,
  readLegacyPaperReaderLensWorkspace,
  type PaperReaderLegacySelectionAnnotation,
  type PaperReaderLensLimitKind,
  type PaperReaderLensWorkspace,
  type PaperReaderSelectionAnnotation,
} from './paperReaderLensWorkspace'

export const LENS_SAVE_DEBOUNCE_MS = 800

export class PaperReaderLensLimitError extends Error {
  readonly kind: PaperReaderLensLimitKind

  constructor(kind: PaperReaderLensLimitKind) {
    super(kind === 'annotation' ? 'Lens annotation exceeds the size limit' : 'Lens workspace exceeds the size limit')
    this.name = 'PaperReaderLensLimitError'
    this.kind = kind
  }
}

/** `error`: the last save failed; it stays until a save succeeds, also while a retry is running. */
export type PaperReaderLensSyncStatus = 'idle' | 'saving' | 'saved' | 'error'

export interface PaperReaderLensSnapshot {
  workspace: PaperReaderLensWorkspace
  status: PaperReaderLensSyncStatus
  /** The stored workspace has not been read yet because the request failed. */
  loadFailed: boolean
}

export interface PaperReaderLensStoredWorkspace {
  version: number
  workspace: PaperReaderLensWorkspace
  paper_created_at: string
}

export interface PaperReaderLensSyncApi {
  getPaperReaderLensWorkspace: (taskId: string) => Promise<PaperReaderLensStoredWorkspace>
  savePaperReaderLensWorkspace: (
    taskId: string,
    baseVersion: number,
    paperCreatedAt: string,
    workspace: PaperReaderLensWorkspace,
    undoGroupId?: string,
  ) => Promise<PaperReaderLensStoredWorkspace>
  undoPaperReaderLensHighlights: (
    taskId: string,
    undoGroupId: string,
    paperCreatedAt: string,
  ) => Promise<PaperReaderLensStoredWorkspace & { undone: boolean }>
  locatePaperReaderLensAnnotations: (
    taskId: string,
    annotations: PaperReaderLegacySelectionAnnotation[],
  ) => Promise<{ annotations: PaperReaderSelectionAnnotation[] }>
}

function statusCodeOf(error: unknown): number | null {
  const code = (error as { statusCode?: unknown } | null)?.statusCode
  return typeof code === 'number' ? code : null
}

const migrations = new Map<string, Promise<PaperReaderLensStoredWorkspace | null>>()

/**
 * Moves the workspace a browser kept in localStorage to the server, then clears the key.
 * Returns the resulting server copy, or null when the browser held nothing for the paper
 * or the copy belonged to a purged paper whose id was reused.
 * A failed request leaves the key in place, so the next visit tries again.
 */
export function migrateLegacyPaperReaderLensWorkspace(
  api: PaperReaderLensSyncApi,
  taskId: string,
  documentId: string,
  paperCreatedAt: string,
): Promise<PaperReaderLensStoredWorkspace | null> {
  const running = migrations.get(taskId)
  if (running) return running
  const migration = runMigration(api, taskId, documentId, paperCreatedAt).finally(() => migrations.delete(taskId))
  migrations.set(taskId, migration)
  return migration
}

async function runMigration(
  api: PaperReaderLensSyncApi,
  taskId: string,
  documentId: string,
  paperCreatedAt: string,
): Promise<PaperReaderLensStoredWorkspace | null> {
  const copy = readLegacyPaperReaderLensWorkspace(documentId, paperCreatedAt)
  if (!copy) return null
  const local = copy.workspace
  if (isEmptyPaperReaderLensWorkspace(local)) {
    clearLegacyPaperReaderLensWorkspace(documentId)
    return null
  }
  const copyCreatedAt = copy.paperCreatedAt
  let localWorkspace: PaperReaderLensWorkspace | null = null
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const stored = await api.getPaperReaderLensWorkspace(taskId)
    if (copyCreatedAt !== stored.paper_created_at) {
      // The paper the copy came from was purged and another one reused its id.
      clearLegacyPaperReaderLensWorkspace(documentId)
      return null
    }
    if (!localWorkspace) {
      const located = await locateLegacyAnnotations(api, taskId, local.annotations)
      localWorkspace = { ...local, annotations: located }
    }
    const merged =
      stored.version === 0
        ? localWorkspace
        : mergePaperReaderLensWorkspaces(normalizePaperReaderLensWorkspace(stored.workspace), localWorkspace)
    try {
      const saved = await api.savePaperReaderLensWorkspace(taskId, stored.version, copyCreatedAt, merged)
      clearLegacyPaperReaderLensWorkspace(documentId)
      return { version: saved.version, workspace: merged, paper_created_at: copyCreatedAt }
    } catch (error) {
      if (statusCodeOf(error) !== 409 || attempt === 1) throw error
    }
  }
  return null
}

/** Replaces old-format anchors with the server's located ones. */
async function locateLegacyAnnotations(
  api: PaperReaderLensSyncApi,
  taskId: string,
  annotations: PaperReaderLegacySelectionAnnotation[],
): Promise<PaperReaderSelectionAnnotation[]> {
  const unresolved = annotations.filter((annotation) => !isPaperAnchor(annotation.anchor))
  if (unresolved.length === 0) {
    return annotations.map((annotation) => ({
      ...annotation,
      anchor: isPaperAnchor(annotation.anchor) ? annotation.anchor : null,
    }))
  }
  const located = (await api.locatePaperReaderLensAnnotations(taskId, unresolved)).annotations
  let next = 0
  return annotations.map((annotation) => {
    if (isPaperAnchor(annotation.anchor)) return { ...annotation, anchor: annotation.anchor }
    const placed = located[next]
    next += 1
    return { ...annotation, anchor: isPaperAnchor(placed?.anchor) ? placed.anchor : null }
  })
}

const RETRY_INITIAL_MS = 5000
const RETRY_MAX_MS = 60000
const MAX_CONFLICTS = 3
const NON_REJECTED_STATUS_CODES = new Set([401, 408, 409, 429])

function isRejected(error: unknown): boolean {
  const code = statusCodeOf(error)
  return code !== null && code >= 400 && code < 500 && !NON_REJECTED_STATUS_CODES.has(code)
}

/** The paper accepts saves, but this snapshot is invalid or too large. A trashed paper (404) keeps every step. */
function isContentRejected(error: unknown): boolean {
  const code = statusCodeOf(error)
  return code === 413 || code === 422
}

type LensUpdater = (current: PaperReaderLensWorkspace) => PaperReaderLensWorkspace

interface SaveStep {
  workspace: PaperReaderLensWorkspace
  groupId: string | null
}

interface PendingUndo {
  groupId: string
  paperCreatedAt: string
  undone?: boolean
  error?: unknown
}

interface SessionOptions {
  documentId: string
  debounceMs?: number
  /** Upload time of the paper this session was opened for. */
  paperCreatedAt: string
}

/**
 * One paper's saved session. Edits stay on `local` and are saved debounced against the stored version;
 * `pull()` reconciles the server copy with local edits after loads, version conflicts and lost responses.
 */
export class PaperReaderLensSession {
  readonly taskId: string
  private readonly api: PaperReaderLensSyncApi
  private readonly documentId: string
  private readonly debounceMs: number
  private base: PaperReaderLensWorkspace = emptyPaperReaderLensWorkspace()
  private version = 0
  private loaded = false
  private local: PaperReaderLensWorkspace = emptyPaperReaderLensWorkspace()
  private saved: PaperReaderLensWorkspace = this.local
  private readonly steps: SaveStep[] = []
  private readonly undos: PendingUndo[] = []
  private unconfirmed: PaperReaderLensWorkspace | null = null
  /** Upload time of the paper this session holds; replaced together with a newly read paper. */
  private paperCreatedAt: string
  private current: PaperReaderLensSyncStatus = 'idle'
  private loadFailedState = false
  private disposed = false
  private timer: ReturnType<typeof setTimeout> | null = null
  private retryTimer: ReturnType<typeof setTimeout> | null = null
  private retryDelay = RETRY_INITIAL_MS
  private running: Promise<void> | null = null
  private readonly listeners = new Set<() => void>()
  private snapshot: PaperReaderLensSnapshot = {
    workspace: this.local,
    status: this.current,
    loadFailed: this.loadFailedState,
  }

  constructor(api: PaperReaderLensSyncApi, taskId: string, options: SessionOptions) {
    this.api = api
    this.taskId = taskId
    this.documentId = options.documentId
    this.debounceMs = options.debounceMs ?? LENS_SAVE_DEBOUNCE_MS
    this.paperCreatedAt = options.paperCreatedAt
  }

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  readonly getSnapshot = (): PaperReaderLensSnapshot => this.snapshot

  get status(): PaperReaderLensSyncStatus {
    return this.current
  }

  get hasUnsavedEdits(): boolean {
    return this.steps.length > 0 || this.local !== this.saved
  }

  /** Reads the stored workspace once; resolves normally when the request fails and records `loadFailed`. */
  load(): Promise<void> {
    if (this.disposed) return Promise.resolve()
    if (this.loaded) return this.running ?? Promise.resolve()
    if (this.running) return this.running
    return this.run()
  }

  /** Accepts an edit at any time, including before loading; equal content is ignored. */
  edit(updater: LensUpdater): void {
    this.applyEdit(updater, false)
  }

  editHighlights(updater: LensUpdater): string | null {
    return this.applyEdit(updater, true)
  }

  private applyEdit(updater: LensUpdater, highlight: boolean): string | null {
    if (this.disposed) return null
    const previous = this.steps[this.steps.length - 1]?.workspace ?? this.saved
    // A highlight step saves after the ordinary snapshot before it, so both must fit the server limits.
    if (highlight && !sameLensValue(previous, this.local)) {
      const kind = paperReaderLensLimitKind(this.local)
      if (kind) throw new PaperReaderLensLimitError(kind)
    }
    const next = updater(this.local)
    if (sameLensValue(next, this.local)) return null
    if (highlight) {
      const kind = paperReaderLensLimitKind(next)
      if (kind) throw new PaperReaderLensLimitError(kind)
    }
    // crypto.randomUUID is missing on a self-hosted page opened over plain HTTP.
    const groupId = highlight ? `undo-${Date.now()}-${Math.random().toString(36).slice(2)}` : null
    if (groupId) {
      // Keep ordinary edits out of the checkpoint for this highlight.
      if (!sameLensValue(previous, this.local)) {
        this.steps.push({ workspace: this.local, groupId: null })
      }
      this.steps.push({ workspace: next, groupId })
    }
    this.local = next
    this.cancelTimer()
    this.cancelRetryTimer()
    this.notify()
    if (this.debounceMs <= 0) {
      void this.flush()
    } else {
      this.timer = setTimeout(() => {
        this.timer = null
        void this.flush()
      }, this.debounceMs)
    }
    return groupId
  }

  async undoHighlights(groupId: string): Promise<boolean> {
    if (this.disposed) throw new Error('Paper reader session disposed')
    const request: PendingUndo = { groupId, paperCreatedAt: this.paperCreatedAt }
    this.undos.push(request)
    this.cancelTimer()
    this.cancelRetryTimer()
    do {
      await this.run()
    } while (!this.disposed && this.undos.includes(request))
    if (this.disposed) throw new Error('Paper reader session disposed')
    if (request.undone === undefined) throw request.error
    return request.undone
  }

  /** Sends unsaved edits now and resolves once they settle; without any it resolves at once, also while loading. */
  flush(): Promise<void> {
    if (this.disposed) return Promise.resolve()
    // Without edits a failed load keeps its scheduled retry.
    if (!this.hasUnsavedEdits) return Promise.resolve()
    this.cancelTimer()
    this.cancelRetryTimer()
    return this.run()
  }

  /** Retries loading or saving now. */
  retry(): Promise<void> {
    if (this.disposed) return Promise.resolve()
    this.cancelTimer()
    this.cancelRetryTimer()
    if (!this.loaded || this.hasUnsavedEdits) return this.run()
    return Promise.resolve()
  }

  /** Stops all future requests and retries; an in-flight request finishes without notifying. */
  dispose(): void {
    this.disposed = true
    this.cancelTimer()
    this.cancelRetryTimer()
    this.saved = this.local
    this.steps.length = 0
    this.undos.length = 0
    this.listeners.clear()
  }

  private setStatus(status: PaperReaderLensSyncStatus): void {
    if (this.current === status) return
    this.current = status
    this.notify()
  }

  private notify(): void {
    if (this.disposed) return
    const snapshot = this.snapshot
    if (
      snapshot.workspace !== this.local ||
      snapshot.status !== this.current ||
      snapshot.loadFailed !== this.loadFailedState
    ) {
      this.snapshot = { workspace: this.local, status: this.current, loadFailed: this.loadFailedState }
    }
    for (const listener of [...this.listeners]) listener()
  }

  private cancelTimer(): void {
    if (this.timer) clearTimeout(this.timer)
    this.timer = null
  }

  private cancelRetryTimer(): void {
    if (this.retryTimer) clearTimeout(this.retryTimer)
    this.retryTimer = null
  }

  private scheduleRetry(): void {
    if (this.disposed) return
    this.cancelRetryTimer()
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null
      this.retryDelay = Math.min(this.retryDelay * 2, RETRY_MAX_MS)
      void this.retry()
    }, this.retryDelay)
  }

  private run(): Promise<void> {
    if (this.running) return this.running
    const task = this.drain().finally(() => {
      if (this.running === task) this.running = null
    })
    this.running = task
    return task
  }

  private async drain(): Promise<void> {
    let conflicts = 0
    while (!this.disposed) {
      let sent: PaperReaderLensWorkspace | null = null
      try {
        if (!this.loaded || this.unconfirmed) {
          await this.pull()
          if (this.disposed) return
        }
        if (!this.hasUnsavedEdits) {
          const undo = this.undos.shift()
          if (!undo) break
          try {
            const response = await this.api.undoPaperReaderLensHighlights(
              this.taskId,
              undo.groupId,
              undo.paperCreatedAt,
            )
            if (this.disposed) return
            this.adopt(response)
            undo.undone = response.undone
          } catch (error) {
            undo.error = error
          }
          continue
        }
        if (this.current !== 'error') this.setStatus('saving')
        const step = this.steps[0]
        sent = step?.workspace ?? this.local
        const saved = await this.api.savePaperReaderLensWorkspace(
          this.taskId,
          this.version,
          this.paperCreatedAt,
          sent,
          ...(step?.groupId ? [step.groupId] : []),
        )
        if (this.disposed) return
        this.version = saved.version
        // A highlight may have queued the ordinary edit while its PUT was in flight.
        if (this.steps[0]?.workspace === sent) this.steps.shift()
        this.saved = sameLensValue(sent, this.local) ? this.local : sent
        this.base = normalizePaperReaderLensWorkspace(sent)
        this.unconfirmed = null
        conflicts = 0
      } catch (error) {
        if (this.disposed) return
        if (sent && isContentRejected(error) && this.steps.length > 0) {
          // A server refusal this client could not predict (for example after merging another tab):
          // drop the per-step credentials so later edits save normally without attributing them
          // to an operation that never landed.
          this.steps.length = 0
          this.cancelTimer()
          if (!sameLensValue(sent, this.local)) {
            // Send the newer local content at once as an ordinary save without a credential.
            continue
          }
        }
        const code = statusCodeOf(error)
        if (code === 409 && sent !== null && conflicts < MAX_CONFLICTS) {
          conflicts += 1
          try {
            await this.pull()
          } catch (pullError) {
            if (this.disposed) return
            this.handleFailure(pullError, null)
            return
          }
          if (this.disposed) return
          continue
        }
        this.handleFailure(error, sent)
        return
      }
    }
    if (this.disposed) return
    if (!this.hasUnsavedEdits) {
      if (this.current === 'saving' || this.current === 'error') this.setStatus('saved')
      this.retryDelay = RETRY_INITIAL_MS
    }
  }

  private async pull(): Promise<void> {
    const migrated = !this.loaded
      ? await migrateLegacyPaperReaderLensWorkspace(this.api, this.taskId, this.documentId, this.paperCreatedAt)
      : null
    if (this.disposed) return
    const response = migrated ?? (await this.api.getPaperReaderLensWorkspace(this.taskId))
    if (this.disposed) return
    this.adopt(response)
  }

  private adopt(response: PaperReaderLensStoredWorkspace): void {
    const stored = normalizePaperReaderLensWorkspace(response.workspace)
    if (this.paperCreatedAt !== response.paper_created_at || !this.hasUnsavedEdits) {
      // A replacement paper owns a new workspace even when it reuses the same task id.
      this.paperCreatedAt = response.paper_created_at
      this.steps.length = 0
      this.local = stored
    } else {
      this.mergePending(stored)
    }
    this.saved = sameLensValue(this.local, stored) ? this.local : stored
    this.unconfirmed = null
    this.base = stored
    this.version = response.version
    this.loaded = true
    this.loadFailedState = false
    this.notify()
  }

  private mergePending(stored: PaperReaderLensWorkspace): void {
    const confirmed = sameLensValue(this.unconfirmed, stored)
    let base = confirmed ? stored : this.base
    const conflictIds = new Map<string, string>()
    const storedIds = new Set(stored.annotations.map((item) => item.id))
    const merge = (local: PaperReaderLensWorkspace) => {
      const merged = mergeLensEdits(base, local, stored)
      // A split puts the renamed local copy right after its stored counterpart.
      // Reuse that id so later steps can recolor or erase the same copy.
      const localIds = new Set(local.annotations.map((item) => item.id))
      merged.annotations.forEach((item, index) => {
        if (storedIds.has(item.id) || localIds.has(item.id)) return
        const originalId = merged.annotations[index - 1].id
        const id = conflictIds.get(originalId)
        if (id) item.id = id
        else conflictIds.set(originalId, item.id)
      })
      return merged
    }

    const last = this.steps[this.steps.length - 1]
    const localQueued = last?.workspace === this.local
    let applied = 0
    this.steps.forEach((step, index) => {
      const original = normalizePaperReaderLensWorkspace(step.workspace)
      step.workspace = merge(original)
      if (index === applied && sameLensValue(step.workspace, stored)) {
        // A later erase is relative to this confirmed step, even if another tab also edited the paper.
        base = original
        applied++
      }
    })
    this.steps.splice(0, applied)
    this.local = localQueued ? last.workspace : merge(normalizePaperReaderLensWorkspace(this.local))
  }

  private handleFailure(error: unknown, sent: PaperReaderLensWorkspace | null): void {
    const code = statusCodeOf(error)
    for (const undo of this.undos.splice(0)) undo.error = error
    const rejected = isRejected(error)
    if (sent && !rejected && code !== 409 && code !== 429 && code !== 401) {
      this.unconfirmed = normalizePaperReaderLensWorkspace(sent)
    }
    if (!this.loaded) this.loadFailedState = true
    if (this.hasUnsavedEdits) this.current = 'error'
    if (!rejected) this.scheduleRetry()
    this.notify()
  }
}
