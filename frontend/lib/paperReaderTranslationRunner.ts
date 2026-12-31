import { apiService } from '../services/api'
import { ApiError } from '../services/api/client'
import type { PaperReaderTranslationBlockRequest } from '../services/api/types'
import {
  EmptyTranslationError,
  failsEveryBlock,
  isRejectedReply,
  translationFailure,
  type TranslationFailure,
} from './translationFailure'

const TRANSLATION_ACTIVE_TEXT_BUDGET = 2000
const TRANSLATION_PRIORITY_MAX_CONCURRENCY = 3
const TRANSLATION_BACKGROUND_MAX_CONCURRENCY = 1
const PAGE_LEAVE_FAILURE_GRACE_MS = 3000

let pageLeaving = false
if (typeof window !== 'undefined') {
  const markPageLeaving = () => {
    pageLeaving = true
  }
  window.addEventListener('beforeunload', markPageLeaving)
  window.addEventListener('pagehide', markPageLeaving)
}

function hasHttpResponse(error: unknown): boolean {
  return error instanceof ApiError && error.statusCode !== 0
}

/** Returns true after the grace period; false when the request was stopped meanwhile. */
function waitForPageLeaveGrace(signal: AbortSignal): Promise<boolean> {
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve(false)
      return
    }
    const onAbort = () => {
      clearTimeout(timer)
      resolve(false)
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolve(true)
    }, PAGE_LEAVE_FAILURE_GRACE_MS)
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

interface PaperReaderTranslationRunnerDocument {
  id: string
  taskId: string
  fileName: string
}

export type PaperReaderTranslationError = TranslationFailure

/** `document` translates every missing block; `blocks` only the ones the reader asked for. */
type TranslationScope = 'blocks' | 'document'

export interface PaperReaderTranslationRunnerSnapshot {
  documentId: string | null
  translations: Record<string, string>
  /** True only while a full-text run is going; requested blocks report through `busyBlockIds`. */
  isTranslating: boolean
  /** Requested blocks are waiting or in flight without a full-text run. */
  isTranslatingBlocks: boolean
  queueCount: number
  activeCount: number
  activeBlockIds: string[]
  /** In flight, asked for and waiting, or being retranslated: the blocks that show progress. */
  busyBlockIds: string[]
  /** Why each failed block's latest attempt failed, keyed by block id. */
  blockFailures: Record<string, PaperReaderTranslationError>
  error: PaperReaderTranslationError | null
}

interface TranslationExecutionConfig {
  model: string
  provider: string
}

interface StartTranslationOptions extends TranslationExecutionConfig {
  document: PaperReaderTranslationRunnerDocument
  blocks: PaperReaderTranslationBlockRequest[]
  initialTranslations: Record<string, string>
  priorityBlockIds?: string[]
  /** Failed blocks of the run being resumed: kept for retry and left out of dispatch. */
  failures?: Record<string, PaperReaderTranslationError>
  /** Checked before each full-text block; a false answer stops the run on the next dispatch. */
  mayDispatch?: () => boolean
}

interface DocumentTranslationState {
  document: PaperReaderTranslationRunnerDocument
  blockMap: Map<string, PaperReaderTranslationBlockRequest>
  translations: Record<string, string>
  priorityQueue: string[]
  backgroundQueue: string[]
  /** Blocks the reader named that are still waiting or in flight. */
  requestedIds: Set<string>
  activeIds: Set<string>
  activeChars: Map<string, number>
  /** The model and source each clicked block asked for, separate from the full-text run's. */
  blockConfigs: Map<string, TranslationExecutionConfig>
  failures: Map<string, PaperReaderTranslationError>
  /** Consecutive HTTP failures of the full-text run; a 200 response zeroes it. */
  consecutiveHttpFailures: number
  controllers: Map<string, AbortController>
  retranslations: Map<string, symbol>
  /** Bumped when the translations move to the trash, so late answers are dropped. */
  revision: number
  running: boolean
  scope: TranslationScope
  model: string
  provider: string
  mayDispatch: (() => boolean) | null
  error: PaperReaderTranslationError | null
}

type Subscriber = (snapshot: PaperReaderTranslationRunnerSnapshot) => void

const DOCUMENT_FAILURE_SUMMARY_KEY =
  'Some passages could not be translated: {{failed}}. Each shows its reason; retry there.'
const CONSECUTIVE_HTTP_FAILURE_LIMIT = 3

function isAbortError(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'name' in error && error.name === 'AbortError'
}

/** Where the reader retries: the title row after a full-text run, the block's own notice after a clicked
 * block, the control beside a translation after a retranslation. */
const RUN_RETRY = 'Retry with "Full-text translation" or "Continue translation" in the title row.'
const BLOCK_RETRY = 'Retry from the failure notice after the passage.'
const RETRANSLATE_RETRY = 'Retry with the retranslate button beside the translation.'

function createDocumentState(
  document: PaperReaderTranslationRunnerDocument,
  blocks: PaperReaderTranslationBlockRequest[],
  translations: Record<string, string>,
): DocumentTranslationState {
  return {
    document,
    blockMap: new Map(blocks.map((block) => [block.id, block])),
    translations: { ...translations },
    priorityQueue: [],
    backgroundQueue: [],
    requestedIds: new Set(),
    activeIds: new Set(),
    activeChars: new Map(),
    blockConfigs: new Map(),
    failures: new Map(),
    consecutiveHttpFailures: 0,
    controllers: new Map(),
    retranslations: new Map(),
    revision: 0,
    running: false,
    scope: 'blocks',
    model: '',
    provider: '',
    mayDispatch: null,
    error: null,
  }
}

function untranslated(state: DocumentTranslationState, blockIds: Iterable<string>): string[] {
  return [...blockIds].filter((blockId) => !state.translations[blockId]?.trim())
}

/** A block whose translation changes is no longer failed. */
function clearChangedFailures(state: DocumentTranslationState, translations: Record<string, string>): void {
  for (const [blockId, text] of Object.entries(translations)) {
    if (text?.trim() && text !== state.translations[blockId]) state.failures.delete(blockId)
  }
}

function applyTranslations(state: DocumentTranslationState, translations: Record<string, string>): void {
  clearChangedFailures(state, translations)
  state.translations = { ...state.translations, ...translations }
}

interface PendingTranslationRequest {
  blockId: string
  /** The request's own identity: an active block's controller or a retranslation's token. */
  token: AbortController | symbol
}

export class PaperReaderTranslationRunner {
  private focusedDocumentId: string | null = null
  private states = new Map<string, DocumentTranslationState>()
  private subscribers = new Set<Subscriber>()

  subscribe(subscriber: Subscriber): () => void {
    this.subscribers.add(subscriber)
    subscriber(this.getSnapshot())
    return () => {
      this.subscribers.delete(subscriber)
    }
  }

  getSnapshot(documentId = this.focusedDocumentId): PaperReaderTranslationRunnerSnapshot {
    const state = documentId ? this.states.get(documentId) : null
    if (!state) {
      return {
        documentId: null,
        translations: {},
        isTranslating: false,
        isTranslatingBlocks: false,
        queueCount: 0,
        activeCount: 0,
        activeBlockIds: [],
        busyBlockIds: [],
        blockFailures: {},
        error: null,
      }
    }

    return this.createSnapshot(state)
  }

  setDocumentContext(
    document: PaperReaderTranslationRunnerDocument,
    blocks: PaperReaderTranslationBlockRequest[],
    translations: Record<string, string>,
  ): void {
    const state = this.ensureState(document, blocks, translations)
    this.focusedDocumentId = document.id
    this.notify(state)
    if (state.running) this.pump(state)
  }

  /** Translates every missing block of the paper. */
  start(options: StartTranslationOptions): void {
    const state = this.ensureState(options.document, options.blocks, options.initialTranslations)
    this.focusedDocumentId = options.document.id
    state.model = options.model
    state.provider = options.provider
    state.mayDispatch = options.mayDispatch ?? null
    // Blocks the reader already asked for stay at the front of the queue.
    const requestedIds = state.priorityQueue.filter((blockId) => state.requestedIds.has(blockId))
    state.running = true
    state.scope = 'document'
    state.error = null
    state.consecutiveHttpFailures = 0

    const restoredFailures = options.failures ?? {}
    const restoredFailureIds = new Set(Object.keys(restoredFailures))
    for (const [blockId, failure] of Object.entries(restoredFailures)) {
      if (state.blockMap.has(blockId) && !state.translations[blockId]?.trim()) {
        state.failures.set(blockId, failure)
      }
    }
    const missingIds = options.blocks
      .map((block) => block.id)
      .filter(
        (blockId) =>
          !state.translations[blockId]?.trim() &&
          !state.activeIds.has(blockId) &&
          !requestedIds.includes(blockId) &&
          !restoredFailureIds.has(blockId),
      )
    const priorityIds = new Set(options.priorityBlockIds ?? [])
    for (const blockId of [...requestedIds, ...missingIds]) {
      if (!restoredFailureIds.has(blockId)) state.failures.delete(blockId)
    }
    state.priorityQueue = [...requestedIds, ...missingIds.filter((blockId) => priorityIds.has(blockId))]
    state.backgroundQueue = missingIds.filter((blockId) => !priorityIds.has(blockId))

    this.notify(state)
    this.pump(state)
  }

  /** A block that failed on another page waits for the reader's retry instead of going out again here. */
  adoptFailures(documentId: string, failures: Record<string, PaperReaderTranslationError>): void {
    const state = this.states.get(documentId)
    if (!state?.running || state.scope !== 'document') return

    const adopted = new Set<string>()
    for (const [blockId, failure] of Object.entries(failures)) {
      if (!state.blockMap.has(blockId) || state.translations[blockId]?.trim()) continue
      if (state.failures.has(blockId) || state.activeIds.has(blockId) || state.requestedIds.has(blockId)) continue
      state.failures.set(blockId, failure)
      adopted.add(blockId)
    }
    if (adopted.size === 0) return
    state.priorityQueue = state.priorityQueue.filter((id) => !adopted.has(id))
    state.backgroundQueue = state.backgroundQueue.filter((id) => !adopted.has(id))
    this.refreshDocumentFailureSummary(state)
    this.pump(state)
  }

  /** Translates the named blocks in the order asked, ahead of a full-text run when one is going. */
  translateBlocks(documentId: string, blockIds: string[], config: TranslationExecutionConfig): void {
    const state = this.states.get(documentId)
    if (!state) return
    const wanted = blockIds.filter(
      (blockId) =>
        state.blockMap.has(blockId) && !state.translations[blockId]?.trim() && !state.requestedIds.has(blockId),
    )
    if (wanted.length === 0) return

    const documentRun = state.running && state.scope === 'document'
    if (!documentRun) {
      state.model = config.model
      state.provider = config.provider
    }
    if (!state.running) {
      state.running = true
      state.scope = 'blocks'
    }
    state.error = null
    for (const blockId of wanted) {
      state.blockConfigs.set(blockId, config)
      state.failures.delete(blockId)
      state.requestedIds.add(blockId)
    }
    const wantedIds = new Set(wanted)
    state.backgroundQueue = state.backgroundQueue.filter((queuedId) => !wantedIds.has(queuedId))
    const waiting = state.priorityQueue.filter((queuedId) => !wantedIds.has(queuedId))
    state.priorityQueue = [
      ...waiting.filter((queuedId) => state.requestedIds.has(queuedId)),
      ...wanted.filter((blockId) => !state.activeIds.has(blockId)),
      ...waiting.filter((queuedId) => !state.requestedIds.has(queuedId)),
    ]

    this.notify(state)
    this.pump(state)
  }

  /** Replaces one block's translation; a block without one is translated instead. */
  retranslateBlock(documentId: string, blockId: string, config: TranslationExecutionConfig): void {
    const state = this.states.get(documentId)
    const block = state?.blockMap.get(blockId)
    if (!state || !block || state.retranslations.has(blockId)) return
    if (!state.translations[blockId]?.trim()) {
      this.translateBlocks(documentId, [blockId], config)
      return
    }
    const token = Symbol(blockId)
    const isCurrent = () => this.states.get(documentId) === state && state.retranslations.get(blockId) === token
    state.retranslations.set(blockId, token)
    state.failures.delete(blockId)
    state.error = null
    this.notify(state)

    void apiService
      .retranslatePaperReaderBlock(state.document.taskId, {
        file_name: state.document.fileName,
        model: config.model,
        provider: config.provider,
        target_language: 'zh-CN',
        block: { id: block.id, text: block.text },
      })
      .then((response) => {
        if (!isCurrent()) return
        state.consecutiveHttpFailures = 0
        const translated = response.translations?.[blockId]
        if (translated?.trim()) {
          applyTranslations(state, { [blockId]: translated })
        } else {
          throw new EmptyTranslationError()
        }
      })
      .catch((error: unknown) => {
        if (!isCurrent()) return
        if (isRejectedReply(error)) {
          state.failures.set(blockId, translationFailure(error))
          return
        }
        const failure = translationFailure(error, RETRANSLATE_RETRY)
        state.failures.set(blockId, failure)
        state.error = failure
      })
      .finally(() => {
        if (!isCurrent()) return
        state.retranslations.delete(blockId)
        this.notify(state)
      })
  }

  /** A model the reader picked in the translation menu; later full-text blocks use it. */
  updateExecutionConfig(documentId: string, config: TranslationExecutionConfig): void {
    const state = this.states.get(documentId)
    if (!state) return
    state.model = config.model
    state.provider = config.provider
  }

  enqueuePriority(blockIds: string[], documentId = this.focusedDocumentId): void {
    if (!documentId) return
    const state = this.states.get(documentId)
    if (!state?.running || state.scope !== 'document') return
    const queued = new Set(state.priorityQueue)
    for (const blockId of blockIds) {
      if (!state.blockMap.has(blockId)) continue
      if (state.translations[blockId]?.trim()) continue
      if (state.failures.has(blockId)) continue
      if (state.activeIds.has(blockId)) continue
      if (queued.has(blockId)) continue
      state.backgroundQueue = state.backgroundQueue.filter((queuedId) => queuedId !== blockId)
      state.priorityQueue.push(blockId)
      queued.add(blockId)
    }
    this.notify(state)
    this.pump(state)
  }

  /** Replaces the translations with the full saved snapshot; blocks it leaves out return to untranslated. */
  replaceTranslations(documentId: string, translations: Record<string, string>): void {
    const state = this.states.get(documentId)
    if (!state) return
    clearChangedFailures(state, translations)
    state.translations = { ...translations }
    this.pruneQueues(state)
    this.notify(state)
  }

  /** Resolves once every translation and retranslation request in flight at this call finishes. */
  whenSettled(documentId: string): Promise<void> {
    const state = this.states.get(documentId)
    const pending = state ? this.pendingRequests(state) : []
    if (pending.length === 0) return Promise.resolve()
    const isSettled = () =>
      pending.every((request) => !this.isRequestPending(this.states.get(documentId), request))
    return new Promise<void>((resolve) => {
      let detach: () => void = () => undefined
      const check = () => {
        if (!isSettled()) return
        detach()
        resolve()
      }
      detach = this.subscribe(check)
      check()
    })
  }

  /** The reader moved on from the reported failure; failed blocks keep their retry entry. */
  dismissError(documentId: string): void {
    const state = this.states.get(documentId)
    if (state) state.error = null
  }

  stop(documentId = this.focusedDocumentId): void {
    if (!documentId) return
    const state = this.states.get(documentId)
    if (!state) return
    this.stopState(state)
  }

  /** Stops this document's work and forgets its translations, after they moved to the trash. */
  clearTranslations(documentId: string): void {
    const state = this.states.get(documentId)
    if (!state) return
    state.revision += 1
    state.translations = {}
    state.failures.clear()
    state.retranslations.clear()
    this.stopState(state)
  }

  resetForTest(): void {
    for (const state of this.states.values()) {
      state.retranslations.clear()
      this.stopState(state)
    }
    this.focusedDocumentId = null
    this.states = new Map()
    pageLeaving = false
    this.notify()
  }

  private ensureState(
    document: PaperReaderTranslationRunnerDocument,
    blocks: PaperReaderTranslationBlockRequest[],
    translations: Record<string, string>,
  ): DocumentTranslationState {
    const existing = this.states.get(document.id)
    if (!existing) {
      const state = createDocumentState(document, blocks, translations)
      this.states.set(document.id, state)
      return state
    }

    existing.document = document
    existing.blockMap = new Map(blocks.map((block) => [block.id, block]))
    applyTranslations(existing, translations)
    this.abortRemovedActiveBlocks(existing)
    this.pruneQueues(existing)
    if (existing.running) {
      if (existing.scope === 'document') this.enqueueMissingBackgroundBlocks(existing, blocks)
      if (existing.failures.size === 0) existing.error = null
    }
    return existing
  }

  private translateQueuedBlock(state: DocumentTranslationState, blockId: string): void {
    const block = state.blockMap.get(blockId)
    const config = state.blockConfigs.get(blockId) ?? { model: state.model, provider: state.provider }
    if (!block || !config.model || state.translations[blockId]?.trim()) return

    const controller = new AbortController()
    const { revision } = state
    const isStale = () => this.states.get(state.document.id) !== state || state.revision !== revision
    state.controllers.set(blockId, controller)
    state.activeIds.add(blockId)
    state.activeChars.set(blockId, block.text.length)
    this.notify(state)

    void apiService
      .generatePaperReaderTranslations(
        state.document.taskId,
        {
          file_name: state.document.fileName,
          model: config.model,
          provider: config.provider,
          target_language: 'zh-CN',
          blocks: [{ id: block.id, text: block.text }],
        },
        { signal: controller.signal },
      )
      .then((response) => {
        if (isStale()) return
        state.consecutiveHttpFailures = 0
        const failures = response.failures
        const translated = response.translations?.[blockId]
        if (translated?.trim()) {
          applyTranslations(state, response.translations)
          // One answer carries the saved store, so it can complete blocks that are still waiting.
          this.pruneQueues(state)
          this.settleFailureState(state)
          return
        }
        const message = failures?.[blockId]
        if (message !== undefined) {
          if (response.translations && Object.keys(response.translations).length > 0) {
            applyTranslations(state, response.translations)
            this.pruneQueues(state)
          }
          this.markRejected(state, blockId, { key: message })
          return
        }
        throw new EmptyTranslationError()
      })
      .catch(async (error: unknown) => {
        if (controller.signal.aborted || isAbortError(error) || isStale()) return
        if (!state.running || !state.blockMap.has(blockId)) return
        if (isRejectedReply(error)) {
          this.markRejected(state, blockId, translationFailure(error))
          return
        }
        // A page navigated away aborts its requests without an HTTP answer; the record stays for the
        // next page when the page is actually unloading, so judging it waits until the page is still here.
        if (pageLeaving && !hasHttpResponse(error)) {
          const stayed = await waitForPageLeaveGrace(controller.signal)
          if (!stayed || controller.signal.aborted || isStale()) return
          if (!state.running || !state.blockMap.has(blockId)) return
        }
        // A failed attempt may already have consumed billed usage, so it waits for the reader. Blocks
        // still waiting were never sent: they go out next, or return to untranslated when they would
        // all fail alike.
        const wasRun = state.scope === 'document'
        if (failsEveryBlock(error)) {
          if (wasRun) this.endRun(state)
          const failure = translationFailure(error, wasRun ? RUN_RETRY : BLOCK_RETRY)
          this.recordBlockFailure(state, blockId, failure)
          state.requestedIds.delete(blockId)
          this.dropWaiting(state)
          state.error = failure
          return
        }
        const failure = translationFailure(error, BLOCK_RETRY)
        this.recordBlockFailure(state, blockId, failure)
        state.requestedIds.delete(blockId)
        if (!wasRun) {
          state.error = failure
          return
        }
        state.consecutiveHttpFailures += 1
        if (state.consecutiveHttpFailures >= CONSECUTIVE_HTTP_FAILURE_LIMIT) {
          const stopFailure = translationFailure(error, RUN_RETRY)
          this.recordBlockFailure(state, blockId, stopFailure)
          this.endRun(state)
          state.error = stopFailure
          return
        }
        this.refreshDocumentFailureSummary(state)
      })
      .finally(() => {
        if (this.states.get(state.document.id) !== state) return
        // A stopped run already released this request; a later one may own the block now.
        if (state.controllers.get(blockId) === controller) {
          this.releaseBlock(state, blockId)
          state.blockConfigs.delete(blockId)
          state.requestedIds.delete(blockId)
        }
        this.notify(state)
        this.pump(state)
      })
  }

  /** A translation that arrived meanwhile already satisfies the block; a failed attempt over it changes nothing. */
  private recordBlockFailure(
    state: DocumentTranslationState,
    blockId: string,
    failure: PaperReaderTranslationError,
  ): void {
    if (!state.translations[blockId]?.trim()) state.failures.set(blockId, failure)
  }

  /** Records a reply the model could not use as a translation; the run keeps going and the reader retries. */
  private markRejected(state: DocumentTranslationState, blockId: string, reason: PaperReaderTranslationError): void {
    this.recordBlockFailure(state, blockId, reason)
    state.requestedIds.delete(blockId)
    if (state.scope === 'document') this.refreshDocumentFailureSummary(state)
  }

  private settleFailureState(state: DocumentTranslationState): void {
    if (state.scope === 'document') {
      this.refreshDocumentFailureSummary(state)
    } else if (state.failures.size === 0) {
      state.error = null
    }
  }

  private refreshDocumentFailureSummary(state: DocumentTranslationState): void {
    if (state.scope !== 'document') return
    // A failed retranslation keeps its old translation, so that passage is not one left untranslated.
    const failed = untranslated(state, state.failures.keys()).length
    state.error = failed > 0 ? { key: DOCUMENT_FAILURE_SUMMARY_KEY, values: { failed } } : null
  }

  /** Ends a full-text run; the blocks the reader asked for carry on as a block request. */
  private endRun(state: DocumentTranslationState): void {
    state.scope = 'blocks'
    state.mayDispatch = null
    state.backgroundQueue = []
    state.priorityQueue = state.priorityQueue.filter((blockId) => state.requestedIds.has(blockId))
    for (const blockId of [...state.activeIds]) {
      if (state.requestedIds.has(blockId)) continue
      state.controllers.get(blockId)?.abort()
      this.releaseBlock(state, blockId)
    }
  }

  private dropWaiting(state: DocumentTranslationState): void {
    for (const blockId of state.priorityQueue) state.requestedIds.delete(blockId)
    state.priorityQueue = []
  }

  private releaseBlock(state: DocumentTranslationState, blockId: string): void {
    state.controllers.delete(blockId)
    state.activeIds.delete(blockId)
    state.activeChars.delete(blockId)
  }

  private pump(state: DocumentTranslationState): void {
    if (!state.running) return

    while (state.priorityQueue.length > 0 || state.backgroundQueue.length > 0) {
      const hasPriorityWork = state.priorityQueue.length > 0
      const maxConcurrency = hasPriorityWork
        ? TRANSLATION_PRIORITY_MAX_CONCURRENCY
        : TRANSLATION_BACKGROUND_MAX_CONCURRENCY
      const activeChars = [...state.activeChars.values()].reduce((sum, count) => sum + count, 0)
      if (state.activeIds.size >= maxConcurrency) break

      const queue = hasPriorityWork ? state.priorityQueue : state.backgroundQueue
      const blockId = queue[0]
      if (!blockId) {
        queue.shift()
        continue
      }
      const block = state.blockMap.get(blockId)
      if (!block || state.translations[blockId]?.trim() || state.activeIds.has(blockId)) {
        queue.shift()
        continue
      }

      const isOversizedBlock = block.text.length > TRANSLATION_ACTIVE_TEXT_BUDGET
      if (isOversizedBlock && state.activeIds.size > 0) break
      if (!isOversizedBlock && state.activeIds.size > 0 && activeChars >= TRANSLATION_ACTIVE_TEXT_BUDGET) break

      if (state.scope === 'document' && state.mayDispatch && !state.mayDispatch()) {
        this.stopState(state)
        return
      }
      queue.shift()
      this.translateQueuedBlock(state, blockId)
      if (isOversizedBlock) break
    }

    if (
      state.running &&
      state.activeIds.size === 0 &&
      state.priorityQueue.length === 0 &&
      state.backgroundQueue.length === 0
    ) {
      state.running = false
      state.requestedIds.clear()
      state.mayDispatch = null
      if (state.scope === 'document') {
        this.refreshDocumentFailureSummary(state)
      } else if (state.failures.size === 0) {
        state.error = null
      }
    }
    this.notify(state)
  }

  private stopState(state: DocumentTranslationState): void {
    state.running = false
    state.mayDispatch = null
    state.priorityQueue = []
    state.backgroundQueue = []
    state.blockConfigs.clear()
    state.controllers.forEach((controller) => controller.abort())
    state.controllers.clear()
    state.requestedIds.clear()
    state.activeIds.clear()
    state.activeChars.clear()
    state.consecutiveHttpFailures = 0
    state.error = null
    this.notify(state)
  }

  private pruneQueues(state: DocumentTranslationState): void {
    const shouldKeep = (blockId: string) => state.blockMap.has(blockId) && !state.translations[blockId]?.trim()
    state.priorityQueue = state.priorityQueue.filter(shouldKeep)
    state.backgroundQueue = state.backgroundQueue.filter(shouldKeep)
    state.requestedIds = new Set([...state.requestedIds].filter(shouldKeep))
    for (const blockId of [...state.failures.keys()]) {
      if (!state.blockMap.has(blockId)) state.failures.delete(blockId)
    }
    for (const blockId of [...state.blockConfigs.keys()]) {
      if (!shouldKeep(blockId)) state.blockConfigs.delete(blockId)
    }
  }

  private abortRemovedActiveBlocks(state: DocumentTranslationState): void {
    for (const blockId of [...state.activeIds]) {
      if (state.blockMap.has(blockId) && !state.translations[blockId]?.trim()) continue
      state.controllers.get(blockId)?.abort()
      this.releaseBlock(state, blockId)
    }
  }

  private enqueueMissingBackgroundBlocks(
    state: DocumentTranslationState,
    blocks: PaperReaderTranslationBlockRequest[],
  ): void {
    const queued = new Set([...state.priorityQueue, ...state.backgroundQueue])
    for (const block of blocks) {
      if (state.translations[block.id]?.trim()) continue
      if (state.failures.has(block.id)) continue
      if (state.activeIds.has(block.id)) continue
      if (queued.has(block.id)) continue
      state.backgroundQueue.push(block.id)
      queued.add(block.id)
    }
  }

  private pendingRequests(state: DocumentTranslationState): PendingTranslationRequest[] {
    return [
      ...[...state.controllers.entries()].map(([blockId, token]) => ({ blockId, token })),
      ...[...state.retranslations.entries()].map(([blockId, token]) => ({ blockId, token })),
    ]
  }

  private isRequestPending(
    state: DocumentTranslationState | undefined,
    request: PendingTranslationRequest,
  ): boolean {
    if (!state) return false
    return typeof request.token === 'symbol'
      ? state.retranslations.get(request.blockId) === request.token
      : state.controllers.get(request.blockId) === request.token
  }

  private createSnapshot(state: DocumentTranslationState): PaperReaderTranslationRunnerSnapshot {
    return {
      documentId: state.document.id,
      translations: state.translations,
      isTranslating: state.running && state.scope === 'document',
      isTranslatingBlocks: state.running && state.scope === 'blocks',
      queueCount: state.priorityQueue.length + state.backgroundQueue.length,
      activeCount: state.activeIds.size,
      activeBlockIds: [...state.activeIds],
      // Progress ends when a translation arrives, even while the block's own request is still out.
      busyBlockIds: [
        ...new Set([...untranslated(state, [...state.activeIds, ...state.requestedIds]), ...state.retranslations.keys()]),
      ],
      blockFailures: Object.fromEntries(state.failures),
      error: state.error,
    }
  }

  private notify(state?: DocumentTranslationState): void {
    const snapshot = state ? this.createSnapshot(state) : this.getSnapshot()
    this.subscribers.forEach((subscriber) => subscriber(snapshot))
  }
}

export const paperReaderTranslationRunner = new PaperReaderTranslationRunner()
