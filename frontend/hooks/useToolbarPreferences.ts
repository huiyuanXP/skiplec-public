import { useCallback, useEffect, useSyncExternalStore } from 'react'
import {
  DEFAULT_TOOLBAR_PREFERENCES,
  loadStoredToolbarPreferences,
  migrateToolbarPreferences,
  preferencesToServerDocument,
  toolbarPreferencesStorageKey,
  writeStoredToolbarPreferences,
  type ToolbarPreferences,
} from '../lib/toolbarPreferences'
import { apiService } from '../services/api'

export type ToolbarSaveState = 'idle' | 'saving' | 'failed'

export interface ToolbarPreferencesController {
  preferences: ToolbarPreferences
  loading: boolean
  /** True once the current account's preferences are usable from the server or defaults. */
  ready: boolean
  /** Load failure for the current account's preferences. */
  error: string | null
  /** Progress of the latest user edit save. */
  saveState: ToolbarSaveState
  /** Failure message for the latest user edit save. */
  saveError: string | null
  savePreferences: (next: ToolbarPreferences) => Promise<ToolbarPreferences>
  resetPreferences: () => Promise<ToolbarPreferences>
  refresh: () => Promise<void>
}

interface ToolbarPreferencesSnapshot {
  owner: string | null
  preferences: ToolbarPreferences
  loading: boolean
  ready: boolean
  error: string | null
  saveState: ToolbarSaveState
  saveError: string | null
}

interface SaveWaiter {
  resolve: (preferences: ToolbarPreferences) => void
  reject: (failure: unknown) => void
}

interface PendingWrite {
  owner: string | null
  preferences: ToolbarPreferences
  waiters: SaveWaiter[]
}

function errorMessage(failure: unknown): string {
  return failure instanceof Error && failure.message ? failure.message : 'Toolbar preferences are unavailable'
}

const listeners = new Set<() => void>()

function initialSnapshot(userId: string | null): ToolbarPreferencesSnapshot {
  const local = loadStoredToolbarPreferences(userId)
  return {
    owner: userId,
    preferences: local.found ? local.preferences : migrateToolbarPreferences(DEFAULT_TOOLBAR_PREFERENCES),
    loading: userId !== null,
    ready: false,
    error: null,
    saveState: 'idle',
    saveError: null,
  }
}

let currentUserId: string | null = null
let snapshot = initialSnapshot(null)
let loaded = false
let dirty = false
let mutationVersion = 0
let loadPromise: Promise<void> | null = null
let generation = 0
let pendingWrite: PendingWrite | null = null
let flushSeq = 0
let activeFlush: number | null = null

function emit() {
  for (const listener of [...listeners]) listener()
}

function setSnapshot(patch: Partial<ToolbarPreferencesSnapshot>) {
  snapshot = { ...snapshot, ...patch }
  emit()
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

function getSnapshot(): ToolbarPreferencesSnapshot {
  return snapshot
}

function rejectWaiters(waiters: SaveWaiter[], failure: unknown) {
  for (const waiter of waiters) waiter.reject(failure)
}

async function runFlush(token: number): Promise<void> {
  try {
    while (token === flushSeq) {
      const job = pendingWrite
      if (!job) return
      pendingWrite = null
      if (job.owner !== currentUserId) {
        rejectWaiters(job.waiters, new Error('Toolbar preferences owner changed'))
        continue
      }
      try {
        let resolved = job.preferences
        const save = apiService.saveToolbarPreferences
        if (typeof save === 'function') {
          setSnapshot({ saveState: 'saving', saveError: null })
          const saved = await save(preferencesToServerDocument(job.preferences))
          if (token !== flushSeq || job.owner !== currentUserId) {
            rejectWaiters(job.waiters, new Error('Toolbar preferences owner changed'))
            return
          }
          if (saved?.preferences) resolved = migrateToolbarPreferences(saved.preferences)
        }
        writeStoredToolbarPreferences(job.owner, resolved)
        if (!pendingWrite) {
          dirty = false
          setSnapshot({
            preferences: resolved,
            loading: false,
            ready: true,
            error: null,
            saveState: 'idle',
            saveError: null,
          })
        }
        for (const waiter of job.waiters) waiter.resolve(resolved)
      } catch (failure) {
        if (token !== flushSeq || job.owner !== currentUserId) {
          rejectWaiters(job.waiters, new Error('Toolbar preferences owner changed'))
          return
        }
        if (!pendingWrite) {
          setSnapshot({ saveState: 'failed', saveError: errorMessage(failure) })
        }
        rejectWaiters(job.waiters, failure)
      }
    }
  } finally {
    if (activeFlush === token) activeFlush = null
  }
}

function flushWrites() {
  if (activeFlush !== null) return
  const token = ++flushSeq
  activeFlush = token
  void runFlush(token)
}

function enqueueSave(next: ToolbarPreferences): Promise<ToolbarPreferences> {
  const normalized = migrateToolbarPreferences(next)
  const owner = currentUserId
  mutationVersion += 1

  if (!owner) {
    dirty = false
    writeStoredToolbarPreferences(owner, normalized)
    setSnapshot({
      preferences: normalized,
      loading: false,
      ready: true,
      error: null,
      saveState: 'idle',
      saveError: null,
    })
    return Promise.resolve(normalized)
  }

  dirty = true
  setSnapshot({
    preferences: normalized,
    error: null,
    saveState: 'saving',
    saveError: null,
  })

  let resolveSave: (preferences: ToolbarPreferences) => void = () => undefined
  let rejectSave: (failure: unknown) => void = () => undefined
  const promise = new Promise<ToolbarPreferences>((resolve, reject) => {
    resolveSave = resolve
    rejectSave = reject
  })
  const waiter: SaveWaiter = { resolve: resolveSave, reject: rejectSave }
  if (pendingWrite) {
    pendingWrite.preferences = normalized
    pendingWrite.owner = owner
    pendingWrite.waiters.push(waiter)
  } else {
    pendingWrite = { owner, preferences: normalized, waiters: [waiter] }
  }
  flushWrites()
  return promise
}

function saveToolbarPreferences(next: ToolbarPreferences): Promise<ToolbarPreferences> {
  return enqueueSave(next)
}

async function performLoad(force: boolean): Promise<void> {
  const owner = currentUserId
  if (!owner) return
  if (dirty) return
  if (!force && loaded) return
  if (!force && loadPromise) return loadPromise
  const token = ++generation
  const startMutation = mutationVersion
  const local = loadStoredToolbarPreferences(owner)
  setSnapshot({
    preferences: local.found ? local.preferences : snapshot.preferences,
    loading: true,
    error: null,
  })
  let resolveLoad: () => void = () => undefined
  const promise = new Promise<void>((resolve) => {
    resolveLoad = resolve
  })
  loadPromise = promise
  void (async () => {
    let succeeded = false
    try {
      const getPreferences = apiService.getToolbarPreferences
      if (typeof getPreferences !== 'function') {
        if (token !== generation || owner !== currentUserId) return
        const resolved = local.found ? local.preferences : migrateToolbarPreferences(DEFAULT_TOOLBAR_PREFERENCES)
        setSnapshot({ preferences: resolved, loading: false, ready: true, error: null })
        succeeded = true
        return
      }
      const response = await getPreferences()
      if (token !== generation || owner !== currentUserId) return
      if (mutationVersion !== startMutation || dirty) {
        setSnapshot({ loading: false, error: null })
        succeeded = true
        return
      }
      if (response?.preferences) {
        const resolved = migrateToolbarPreferences(response.preferences)
        dirty = false
        writeStoredToolbarPreferences(owner, resolved)
        setSnapshot({
          preferences: resolved,
          loading: false,
          ready: true,
          error: null,
          saveState: 'idle',
          saveError: null,
        })
      } else if (local.found) {
        const resolved = local.preferences
        dirty = false
        setSnapshot({ preferences: resolved, loading: false, ready: true, error: null })
        void enqueueSave(resolved).catch(() => undefined)
      } else {
        const resolved = migrateToolbarPreferences(DEFAULT_TOOLBAR_PREFERENCES)
        dirty = false
        setSnapshot({ preferences: resolved, loading: false, ready: true, error: null })
      }
      succeeded = true
    } catch (failure) {
      if (token !== generation || owner !== currentUserId) return
      if (mutationVersion !== startMutation || dirty) {
        setSnapshot({ loading: false })
        return
      }
      loaded = false
      setSnapshot({ loading: false, ready: false, error: errorMessage(failure) })
    } finally {
      if (succeeded && token === generation && owner === currentUserId) loaded = true
      if (loadPromise === promise) loadPromise = null
      resolveLoad()
    }
  })()
  return promise
}

function handleStorage(event: StorageEvent): void {
  const owner = currentUserId
  if (!owner || event.key !== toolbarPreferencesStorageKey(owner)) return
  if (dirty || !event.newValue) return
  let normalized: ToolbarPreferences
  try {
    normalized = migrateToolbarPreferences(JSON.parse(event.newValue))
  } catch {
    return
  }
  if (
    JSON.stringify(normalized) === JSON.stringify(snapshot.preferences) &&
    snapshot.saveState === 'idle' &&
    snapshot.saveError === null
  ) {
    return
  }
  loaded = true
  mutationVersion += 1
  setSnapshot({
    preferences: normalized,
    loading: false,
    ready: true,
    error: null,
    saveState: 'idle',
    saveError: null,
  })
}

if (typeof window !== 'undefined') {
  window.addEventListener('storage', handleStorage)
}

export function resetToolbarPreferencesStore(userId: string | null = null): void {
  currentUserId = userId && userId.trim() ? userId : null
  generation += 1
  mutationVersion += 1
  flushSeq += 1
  activeFlush = null
  if (pendingWrite) {
    rejectWaiters(pendingWrite.waiters, new Error('Toolbar preferences owner changed'))
    pendingWrite = null
  }
  loaded = false
  dirty = false
  loadPromise = null
  snapshot = initialSnapshot(currentUserId)
  emit()
}

export function setToolbarPreferencesUser(userId: string | null): void {
  const next = userId && userId.trim() ? userId : null
  if (next === currentUserId) return
  resetToolbarPreferencesStore(next)
}

export function useToolbarPreferences(): ToolbarPreferencesController {
  const state = useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
  const owner = state.owner

  useEffect(() => {
    if (!owner) return undefined
    void performLoad(false)
    return undefined
  }, [owner])

  const refresh = useCallback(async () => {
    await performLoad(true)
  }, [])

  const resetPreferences = useCallback(async () => saveToolbarPreferences(DEFAULT_TOOLBAR_PREFERENCES), [])

  return {
    preferences: state.preferences,
    loading: state.loading,
    ready: state.ready,
    error: state.error,
    saveState: state.saveState,
    saveError: state.saveError,
    savePreferences: saveToolbarPreferences,
    resetPreferences,
    refresh,
  }
}
