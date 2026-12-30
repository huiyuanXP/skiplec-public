import { arrayMove } from '@dnd-kit/sortable'
import i18n from 'i18next'
import { useCallback, useEffect, useSyncExternalStore } from 'react'
import { useTranslation } from 'react-i18next'
import { useTaskNotifications } from '../components/NotificationSystem'
import { accountSession } from '../lib/accountSession'
import { randomUuid } from '../lib/uuid'
import { apiService } from '../services/api'
import type { SuggestedPromptsDocument, SuggestedPromptsResponse } from '../services/api/types'

export const MAX_SUGGESTED_PROMPTS = 20
export const MAX_SUGGESTED_PROMPT_TEXT = 300
export const SUGGESTED_PROMPTS_VERSION = 1

export const SUGGESTED_QUESTION_TEMPLATES = [
  'Explain “{{section}}” with an example',
  'Why is “{{section}}” important?',
  'Quiz me on “{{section}}” with two questions',
] as const

export interface SuggestedPrompt {
  id: string
  text: string
}

export interface SuggestedPrompts {
  version: number
  fromChapters: boolean
  prompts: SuggestedPrompt[]
}

type Update =
  | { kind: 'chapters'; enabled: boolean; intent?: 'defaults' | 'undo' }
  | { kind: 'order'; activeId: string; overId: string; afterTarget: boolean }
  | { kind: 'insert'; prompt: SuggestedPrompt; order?: string[] }
  | { kind: 'delete'; prompt: SuggestedPrompt }
  | { kind: 'edit'; prompt: SuggestedPrompt; text: string; copyId: string }

type ChapterPreference = Pick<SuggestedPrompts, 'fromChapters'>
export type SuggestedPromptsInput = Update | Update[] | ((current: ChapterPreference) => ChapterPreference)
export type SuggestedPromptsSaveState = 'idle' | 'saving' | 'failed'

const MAX_CONFLICT_REPLAYS = 3
const UNAVAILABLE_MESSAGE = 'Suggested question preferences are unavailable'
const ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/

export function createSuggestedPromptId(): string {
  return `prompt-${randomUuid()}`
}

export function defaultSuggestedPrompts(): SuggestedPrompts {
  return { version: SUGGESTED_PROMPTS_VERSION, fromChapters: true, prompts: [] }
}

/** Normalizes a server document or a client value; trims text, drops blanks and stops at the limits. */
export function normalizeSuggestedPrompts(raw: unknown): SuggestedPrompts {
  const input = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {}
  const fromChaptersValue = input.from_chapters ?? input.fromChapters
  const fromChapters = typeof fromChaptersValue === 'boolean' ? fromChaptersValue : true
  const rawPrompts = Array.isArray(input.prompts) ? input.prompts : []
  const prompts: SuggestedPrompt[] = []
  const seen = new Set<string>()
  for (const rawPrompt of rawPrompts) {
    if (prompts.length >= MAX_SUGGESTED_PROMPTS) break
    if (!rawPrompt || typeof rawPrompt !== 'object') continue
    const prompt = rawPrompt as Record<string, unknown>
    const id = typeof prompt.id === 'string' && ID_PATTERN.test(prompt.id) ? prompt.id : null
    const text = typeof prompt.text === 'string' ? prompt.text.trim().slice(0, MAX_SUGGESTED_PROMPT_TEXT) : ''
    if (!id || !text || seen.has(id)) continue
    seen.add(id)
    prompts.push({ id, text })
  }
  return { version: SUGGESTED_PROMPTS_VERSION, fromChapters, prompts }
}

export function suggestedPromptsToDocument(preferences: SuggestedPrompts): SuggestedPromptsDocument {
  return {
    version: SUGGESTED_PROMPTS_VERSION,
    from_chapters: preferences.fromChapters,
    prompts: preferences.prompts.map(({ id, text }) => ({ id, text })),
  }
}

export interface SuggestedPromptsController {
  owner: string | null
  preferences: SuggestedPrompts
  loading: boolean
  /** The account's stored preferences are available and may be edited. */
  ready: boolean
  /** Read failure for the current account's preferences. */
  error: string | null
  saveState: SuggestedPromptsSaveState
  saveError: string | null
  savePreferences: (next: SuggestedPromptsInput) => Promise<SuggestedPrompts>
  retrySave: () => Promise<SuggestedPrompts>
  refresh: () => Promise<void>
}

interface Snapshot {
  owner: string | null
  preferences: SuggestedPrompts
  loading: boolean
  ready: boolean
  error: string | null
  saveState: SuggestedPromptsSaveState
  saveError: string | null
}

interface SaveResult {
  preferences: SuggestedPrompts
  changes?: ReturnType<typeof applyUpdates>
}

interface SaveBatch {
  updates: Update[]
  unconfirmed?: {
    version: number
    preferences: SuggestedPrompts
    undo: ReturnType<typeof applyUpdates>['undo']
  }
}

interface SaveJob extends SaveBatch {
  retry: boolean
  resolve: (result: SaveResult) => void
  reject: (failure: unknown) => void
}

function errorMessage(failure: unknown): string {
  return failure instanceof Error && failure.message ? failure.message : UNAVAILABLE_MESSAGE
}

function initialSnapshot(userId: string | null): Snapshot {
  return {
    owner: userId,
    preferences: defaultSuggestedPrompts(),
    loading: userId !== null,
    ready: userId === null,
    error: null,
    saveState: 'idle',
    saveError: null,
  }
}

const listeners = new Set<() => void>()
let owner: string | null = accountSession.getSnapshot()
let snapshot: Snapshot = initialSnapshot(owner)
let confirmed = defaultSuggestedPrompts()
let baseVersion = 0
let loadedOwner: string | null = null
let loadPromise: Promise<void> | null = null
let generation = 0
let mutationVersion = 0
let flushSeq = 0
const queue: SaveJob[] = []
let failed: SaveBatch = { updates: [] }
let promptOrder: string[] = []

// Consecutive deletions share their neighbours, even when the last visible row is removed.
function orderFor(prompts: SuggestedPrompt[], previous: string[]): string[] {
  const ids = prompts.map(({ id }) => id)
  const positions = ids.map((id) => previous.indexOf(id))
  return positions.every((position, i) => position > (positions[i - 1] ?? -1)) ? previous : ids
}

function insertionIndex(prompts: SuggestedPrompt[], id: string, order: string[]): number {
  const position = order.indexOf(id)
  const next = prompts.findIndex((prompt) => order.indexOf(prompt.id) > position)
  if (next >= 0) return next
  for (let i = prompts.length - 1; i >= 0; i--) {
    if (order.includes(prompts[i].id)) return i + 1
  }
  return 0
}

function acceptResponse(response: SuggestedPromptsResponse) {
  confirmed = normalizeSuggestedPrompts(response.preferences)
  promptOrder = orderFor(confirmed.prompts, promptOrder)
  baseVersion = response.base_version
}

function emit() {
  for (const listener of [...listeners]) listener()
}

function setSnapshot(patch: Partial<Snapshot>) {
  snapshot = { ...snapshot, ...patch }
  emit()
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

function getSnapshot(): Snapshot {
  return snapshot
}

function rejectJobs(jobs: SaveJob[], failure: unknown) {
  for (const job of jobs) job.reject(failure)
}

async function performLoad(force: boolean): Promise<void> {
  const currentOwner = owner
  if (!currentOwner || queue.length) return
  if (!force && loadedOwner === currentOwner && !snapshot.error) return
  if (!force && loadPromise) return loadPromise
  const token = ++generation
  const startMutation = mutationVersion
  setSnapshot({ loading: true, error: null })
  let resolveLoad: () => void = () => undefined
  const promise = new Promise<void>((resolve) => {
    resolveLoad = resolve
  })
  loadPromise = promise
  void (async () => {
    try {
      const response = await apiService.getSuggestedPrompts()
      if (token !== generation || currentOwner !== owner) return
      if (mutationVersion !== startMutation) {
        setSnapshot({ loading: false })
        return
      }
      loadedOwner = currentOwner
      acceptResponse(response)
      setSnapshot({
        preferences: confirmed,
        loading: false,
        ready: true,
        error: null,
      })
    } catch (failure) {
      if (token !== generation || currentOwner !== owner) return
      if (mutationVersion !== startMutation) return
      loadedOwner = null
      confirmed = defaultSuggestedPrompts()
      baseVersion = 0
      setSnapshot({
        preferences: defaultSuggestedPrompts(),
        loading: false,
        ready: false,
        error: errorMessage(failure),
      })
    } finally {
      if (token === generation && loadPromise === promise) loadPromise = null
      resolveLoad()
    }
  })()
  return promise
}

function target(update: Update): string {
  return 'prompt' in update ? `prompt:${update.prompt.id}` : update.kind
}

function remainingFailures(previous: SaveBatch, latest: Update[]): SaveBatch {
  const replaced = new Set(latest.map(target))
  const keep = (update: Update) => !replaced.has(target(update))
  const updates = previous.updates.filter(keep)
  const { unconfirmed } = previous
  if (!unconfirmed) return { updates }
  const undo = unconfirmed.undo.filter(keep)
  return undo.length ? { updates, unconfirmed: { ...unconfirmed, undo } } : { updates }
}

function samePreferences(a: SuggestedPrompts, b: SuggestedPrompts): boolean {
  return a.fromChapters === b.fromChapters && a.prompts.length === b.prompts.length &&
    a.prompts.every(({ id, text }, i) => id === b.prompts[i].id && text === b.prompts[i].text)
}

// Follow the local copy for actions made while the conflicting edit was in flight.
function retarget(update: Update, copies: Map<string, string>): Update {
  if (update.kind === 'chapters') return update
  if (update.kind === 'order') {
    return {
      ...update,
      activeId: copies.get(update.activeId) ?? update.activeId,
      overId: copies.get(update.overId) ?? update.overId,
    }
  }
  const id = copies.get(update.prompt.id)
  return id ? { ...update, prompt: { ...update.prompt, id } } : update
}

function applyUpdates(current: SuggestedPrompts, updates: Update[], order: string[] = []) {
  const copies = new Map<string, string>()
  const undo: Array<Extract<Update, { kind: 'insert' | 'chapters' }>> = []
  let keptEdit = false
  let chapters: Extract<Update, { kind: 'chapters' }> | undefined
  let prompts = [...current.prompts]
  for (const action of updates) {
    const update = retarget(action, copies)
    if (update.kind === 'chapters') {
      chapters = update
      continue
    }
    if (update.kind === 'order') {
      const from = prompts.findIndex(({ id }) => id === update.activeId)
      const to = prompts.findIndex(({ id }) => id === update.overId)
      if (from >= 0 && to >= 0) {
        const target = to + Number(update.afterTarget) - Number(from < to)
        prompts = arrayMove(prompts, from, target)
      }
      continue
    }

    const { prompt } = update
    const index = prompts.findIndex(({ id }) => id === prompt.id)
    const existing = prompts[index]
    if (update.kind === 'insert') {
      if (!existing) {
        const at = update.order ? insertionIndex(prompts, prompt.id, update.order) : prompts.length
        prompts.splice(at, 0, prompt)
      }
    } else if (update.kind === 'delete') {
      if (existing?.text === prompt.text) {
        if (current.prompts.some(({ id }) => id === prompt.id)) {
          undo.unshift({ kind: 'insert', prompt: existing, order: orderFor(prompts, order) })
        }
        prompts.splice(index, 1)
      } else if (existing) {
        keptEdit = true
      }
    } else if (!existing) {
      prompts.push({ id: prompt.id, text: update.text })
    } else if (existing.text === update.text) {
      continue
    } else if (existing.text === prompt.text) {
      prompts[index] = { id: prompt.id, text: update.text }
    } else {
      copies.set(prompt.id, update.copyId)
      if (!prompts.some(({ id }) => id === update.copyId)) {
        prompts.splice(index + 1, 0, { id: update.copyId, text: update.text })
      }
    }
  }
  const fromChapters = chapters?.enabled ?? current.fromChapters
  const reset = chapters?.intent === 'defaults'
  if (fromChapters !== current.fromChapters && (reset || (!fromChapters && chapters?.intent !== 'undo'))) {
    undo.push({ kind: 'chapters', enabled: current.fromChapters, intent: 'undo' })
  }
  const next = { ...current, fromChapters, prompts }
  return {
    preferences: samePreferences(next, current) ? current : next,
    copies, undo, keptEdit, reset,
  }
}

function preview(current: SuggestedPrompts, updates: Update[]): SuggestedPrompts {
  const { preferences } = applyUpdates(current, updates)
  return preferences.prompts.length > MAX_SUGGESTED_PROMPTS ? current : normalizeSuggestedPrompts(preferences)
}

async function saveJob(job: SaveJob, token: number) {
  for (let replay = 0; ; replay++) {
    if (job.retry || replay > 0) {
      const latest = await apiService.getSuggestedPrompts()
      if (token !== flushSeq) return
      acceptResponse(latest)
    }
    const changes = applyUpdates(confirmed, job.updates, promptOrder)
    const { unconfirmed } = job
    // A lost response can only belong to the immediately following revision with the exact payload.
    if (unconfirmed && unconfirmed.version === baseVersion && samePreferences(unconfirmed.preferences, confirmed)) {
      changes.undo.push(...unconfirmed.undo)
    }
    const next = changes.preferences
    if (next === confirmed && (job.retry || replay > 0)) return changes
    if (next.prompts.length > MAX_SUGGESTED_PROMPTS) {
      throw new Error(i18n.t('You can keep up to {{count}} suggested questions.', { count: MAX_SUGGESTED_PROMPTS }))
    }
    const preferences = normalizeSuggestedPrompts(next)
    try {
      const response = await apiService.saveSuggestedPrompts({
        ...suggestedPromptsToDocument(preferences),
        base_version: baseVersion,
      })
      if (token === flushSeq) acceptResponse(response)
      return changes
    } catch (failure) {
      const status = failure instanceof Error && 'statusCode' in failure ? Number(failure.statusCode) : 0
      // A gateway error says nothing about whether the server finished the write.
      if (changes.undo.length && (status < 400 || status === 502 || status === 504)) {
        job.unconfirmed = { version: baseVersion + 1, preferences, undo: changes.undo }
      }
      if (token !== flushSeq || status !== 409 || replay >= MAX_CONFLICT_REPLAYS) throw failure
    }
  }
}

async function runQueue(token: number): Promise<void> {
  while (token === flushSeq && queue.length) {
    const job = queue[0]
    try {
      const changes = await saveJob(job, token)
      if (token !== flushSeq || !changes) return
      const { copies } = changes
      queue.shift()
      if (copies.size && queue.length) {
        for (const pending of queue) pending.updates = pending.updates.map((update) => retarget(update, copies))
        setSnapshot({ preferences: preview(confirmed, queue.flatMap((pending) => pending.updates)) })
      }
      failed = remainingFailures(failed, job.updates)
      job.resolve({ preferences: confirmed, changes })
    } catch (failure) {
      if (token !== flushSeq) return
      const dropped = queue.splice(0)
      const unsaved = dropped.flatMap((pending) => pending.updates)
      // Each new batch starts from the rollback, while edits within a batch build on each other.
      const remaining = remainingFailures(failed, unsaved)
      failed = {
        updates: [...remaining.updates, ...unsaved],
        unconfirmed: job.unconfirmed ?? remaining.unconfirmed,
      }
      rejectJobs(dropped, failure)
      setSnapshot({ preferences: confirmed, saveState: 'failed', saveError: errorMessage(failure) })
      return
    }
    if (!queue.length) {
      setSnapshot({
        preferences: confirmed,
        saveState: failed.updates.length ? 'failed' : 'idle',
        saveError: failed.updates.length ? snapshot.saveError : null,
      })
      return
    }
  }
}

function enqueueSave(activeOwner: string | null, update?: SuggestedPromptsInput): Promise<SaveResult> {
  if (activeOwner !== owner || !snapshot.ready) {
    return Promise.reject(new Error(snapshot.error ?? UNAVAILABLE_MESSAGE))
  }
  if (!update && !failed.updates.length) return Promise.resolve({ preferences: snapshot.preferences })
  let batch = failed
  if (typeof update === 'function') {
    batch = { updates: [{ kind: 'chapters', enabled: update(snapshot.preferences).fromChapters }] }
  } else if (update) {
    batch = { updates: Array.isArray(update) ? update : [update] }
  }
  const next = preview(snapshot.preferences, batch.updates)
  mutationVersion += 1
  if (!update) failed = { updates: [] }
  if (!owner) {
    confirmed = next
    setSnapshot({ preferences: next, loading: false, ready: true, error: null, saveState: 'idle', saveError: null })
    return Promise.resolve({ preferences: next })
  }
  return new Promise<SaveResult>((resolve, reject) => {
    queue.push({ ...batch, retry: !update, resolve, reject })
    setSnapshot({
      preferences: next,
      loading: false,
      error: null,
      saveState: 'saving',
      saveError: failed.updates.length ? snapshot.saveError : null,
    })
    if (queue.length === 1) void runQueue(flushSeq)
  })
}

function setSuggestedPromptsUser(userId: string | null): void {
  const next = userId && userId.trim() ? userId.trim() : null
  if (next !== owner) resetSuggestedPromptsStore(next)
}

export function resetSuggestedPromptsStore(userId: string | null = null): void {
  owner = userId
  generation += 1
  mutationVersion += 1
  flushSeq += 1
  rejectJobs(queue.splice(0), new Error(UNAVAILABLE_MESSAGE))
  failed = { updates: [] }
  promptOrder = []
  loadedOwner = null
  loadPromise = null
  confirmed = defaultSuggestedPrompts()
  baseVersion = 0
  snapshot = initialSnapshot(owner)
  emit()
}

if (typeof window !== 'undefined') {
  accountSession.subscribe(() => setSuggestedPromptsUser(accountSession.getSnapshot()))
}

export { setSuggestedPromptsUser }

export function useSuggestedPrompts(): SuggestedPromptsController {
  const { t } = useTranslation()
  const { notifyInfo, notifySuccess } = useTaskNotifications()
  const state = useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
  const activeOwner = state.owner

  useEffect(() => {
    if (!activeOwner) return
    void performLoad(false)
  }, [activeOwner])

  const refresh = useCallback(() => performLoad(true), [])
  const save = useCallback(async (next?: SuggestedPromptsInput) => {
    const { preferences, changes } = await enqueueSave(activeOwner, next)
    if (!changes || activeOwner !== owner) return preferences
    if (changes.keptEdit) {
      notifyInfo(t('A suggested question was kept because it changed elsewhere, so you can review it before deleting it again.'), '')
    }
    const undo = changes.undo.filter((action) => action.kind === 'chapters'
      ? preferences.fromChapters !== action.enabled
      : !preferences.prompts.some(({ id }) => id === action.prompt.id))
    if (undo.length) {
      let title = t('Saved')
      if (changes.reset && !preferences.prompts.length) title = t('Restored defaults')
      else if (!changes.reset && undo.length === 1) {
        title = undo[0].kind === 'insert' ? t('Suggested question deleted') : t('Automatic questions turned off')
      }
      notifySuccess(title, '', true, {
        label: t('Undo'),
        onClick: () => {
          void enqueueSave(activeOwner, undo).catch(() => undefined)
        },
      })
    }
    return preferences
  }, [activeOwner, notifyInfo, notifySuccess, t])

  return {
    owner: activeOwner,
    preferences: state.preferences,
    loading: state.loading,
    ready: state.ready,
    error: state.error,
    saveState: state.saveState,
    saveError: state.saveError,
    savePreferences: save,
    retrySave: save,
    refresh,
  }
}
