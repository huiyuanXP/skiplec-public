import { apiService } from '../services/api'
import { accountSession } from './accountSession'
import { LENS_SAVE_DEBOUNCE_MS, PaperReaderLensSession, type PaperReaderLensSyncApi } from './paperReaderLensSync'

interface PaperReaderLensStoreOptions {
  debounceMs?: number
}

function sameTaskIds(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((taskId, index) => taskId === b[index])
}

/** Keeps one save session per paper beyond the page, retrying saves while the paper is not open. */
export class PaperReaderLensStore {
  private readonly api: PaperReaderLensSyncApi
  private readonly debounceMs?: number
  private readonly sessions = new Map<string, PaperReaderLensSession>()
  private readonly openSessions = new Set<PaperReaderLensSession>()
  private readonly unsubscribes = new Map<PaperReaderLensSession, () => void>()
  private readonly listeners = new Set<() => void>()
  private failedTaskIds: readonly string[] = []
  private windowListenersAttached = false
  private beforeUnloadAttached = false

  constructor(api: PaperReaderLensSyncApi, options?: PaperReaderLensStoreOptions) {
    this.api = api
    this.debounceMs = options?.debounceMs
  }

  /**
   * Opens a paper: reuses its retained session and retries at once, or creates one; either way
   * starts loading. A reused session keeps the paper upload time it was opened with.
   */
  open(taskId: string, documentId: string, paperCreatedAt: string): PaperReaderLensSession {
    const existing = this.sessions.get(taskId)
    if (existing) {
      this.openSessions.add(existing)
      this.refresh()
      void existing.load()
      void existing.retry()
      return existing
    }
    const session = new PaperReaderLensSession(this.api, taskId, {
      documentId,
      debounceMs: this.debounceMs ?? LENS_SAVE_DEBOUNCE_MS,
      paperCreatedAt,
    })
    this.sessions.set(taskId, session)
    this.openSessions.add(session)
    this.unsubscribes.set(session, session.subscribe(() => this.handleSessionChange(session)))
    this.refresh()
    void session.load()
    return session
  }

  /** Leaves a paper: unsaved edits keep saving in the background and the session stays until they land. */
  close(session: PaperReaderLensSession): void {
    this.openSessions.delete(session)
    if (this.sessions.get(session.taskId) !== session) {
      this.refresh()
      return
    }
    if (!session.hasUnsavedEdits) {
      this.removeSession(session)
      return
    }
    this.refresh()
    void session.flush()
  }

  /** Drops the session of a deleted paper. */
  discard(taskId: string): void {
    const session = this.sessions.get(taskId)
    if (session) this.removeSession(session)
  }

  /** Sends one paper's unsaved edits now; resolves true once nothing unsaved remains. */
  async flush(taskId: string): Promise<boolean> {
    const session = this.sessions.get(taskId)
    if (!session) return true
    await session.flush()
    return !session.hasUnsavedEdits
  }

  /** Sends every paper's unsaved edits now; resolves true once nothing unsaved remains. */
  async flushAll(): Promise<boolean> {
    const sessions = [...this.sessions.values()]
    await Promise.all(sessions.map((session) => session.flush()))
    return sessions.every((session) => !session.hasUnsavedEdits)
  }

  /** Retries every failed load and unsaved paper now. */
  async retryAll(): Promise<void> {
    await Promise.all([...this.sessions.values()].map((session) => session.retry()))
  }

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  /** Task ids of papers whose session status is `error`; the same array while the set is unchanged. */
  readonly getFailedTaskIds = (): readonly string[] => this.failedTaskIds

  /** Drops every session, for account switches and between tests. */
  reset(): void {
    for (const session of [...this.sessions.values()]) {
      const unsubscribe = this.unsubscribes.get(session)
      if (unsubscribe) {
        this.unsubscribes.delete(session)
        unsubscribe()
      }
      session.dispose()
    }
    this.sessions.clear()
    this.openSessions.clear()
    this.unsubscribes.clear()
    this.detachWindowListeners()
    const changed = this.failedTaskIds.length > 0
    this.failedTaskIds = []
    if (changed) this.notifyListeners()
  }

  private handleSessionChange(session: PaperReaderLensSession): void {
    if (this.sessions.get(session.taskId) !== session) return
    if (!this.openSessions.has(session) && !session.hasUnsavedEdits) {
      this.removeSession(session)
      return
    }
    this.refresh()
  }

  private removeSession(session: PaperReaderLensSession): void {
    if (this.sessions.get(session.taskId) === session) this.sessions.delete(session.taskId)
    this.openSessions.delete(session)
    const unsubscribe = this.unsubscribes.get(session)
    if (unsubscribe) {
      this.unsubscribes.delete(session)
      unsubscribe()
    }
    session.dispose()
    this.refresh()
  }

  private refresh(): void {
    const failed: string[] = []
    for (const [taskId, session] of this.sessions) {
      if (session.status === 'error') failed.push(taskId)
    }
    let changed = false
    if (!sameTaskIds(failed, this.failedTaskIds)) {
      this.failedTaskIds = failed
      changed = true
    }
    if (this.sessions.size > 0) this.attachWindowListeners()
    else this.detachWindowListeners()
    this.syncBeforeUnload()
    if (changed) this.notifyListeners()
  }

  private notifyListeners(): void {
    for (const listener of [...this.listeners]) listener()
  }

  private attachWindowListeners(): void {
    if (typeof window === 'undefined' || this.windowListenersAttached) return
    window.addEventListener('pagehide', this.flushOnPageHide)
    document.addEventListener('visibilitychange', this.flushWhenHidden)
    window.addEventListener('online', this.retryOnOnline)
    this.windowListenersAttached = true
  }

  private detachWindowListeners(): void {
    if (this.windowListenersAttached) {
      window.removeEventListener('pagehide', this.flushOnPageHide)
      document.removeEventListener('visibilitychange', this.flushWhenHidden)
      window.removeEventListener('online', this.retryOnOnline)
      this.windowListenersAttached = false
    }
    if (this.beforeUnloadAttached) {
      window.removeEventListener('beforeunload', this.preventUnload)
      this.beforeUnloadAttached = false
    }
  }

  private syncBeforeUnload(): void {
    if (typeof window === 'undefined') return
    const needed = [...this.sessions.values()].some((session) => session.hasUnsavedEdits)
    if (needed && !this.beforeUnloadAttached) {
      window.addEventListener('beforeunload', this.preventUnload)
      this.beforeUnloadAttached = true
    } else if (!needed && this.beforeUnloadAttached) {
      window.removeEventListener('beforeunload', this.preventUnload)
      this.beforeUnloadAttached = false
    }
  }

  private readonly flushOnPageHide = (): void => {
    void this.flushAll()
  }

  private readonly flushWhenHidden = (): void => {
    if (document.visibilityState === 'hidden') void this.flushAll()
  }

  private readonly retryOnOnline = (): void => {
    void this.retryAll()
  }

  private readonly preventUnload = (event: BeforeUnloadEvent): void => {
    event.preventDefault()
    event.returnValue = ''
    void this.flushAll()
  }
}

export const paperReaderLensStore = new PaperReaderLensStore(apiService)

let lastAccount: string | null = accountSession.getSnapshot()
accountSession.subscribe(() => {
  const account = accountSession.getSnapshot()
  if (!account) return
  if (lastAccount && lastAccount !== account) paperReaderLensStore.reset()
  lastAccount = account
})
