import type { HostObservable } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { VibeRunContext } from '../../agents/vibeStudy/runVibeAgent'
import { agentProviderFailure } from '../../lib/providerErrors'
import { randomUuid } from '../../lib/uuid'
import { apiService, ApiError } from '../../services/api'
import type {
  VibeBranchNode,
  VibeExplanation,
  VibeExplanationBody,
  VibeExplanationVersion,
  VibeRetellEntry,
  VibeRetellMode,
  VibeRetellRecording,
  VibeRetellRequest,
  VibeRetellTarget,
} from '../../services/api/vibeStudyApi'
import { mergeReplies, withOneRoot } from './studyTree'
import type { BranchAnchor } from './useStudyTree'

/**
 * What Vibe Study's runs produce and how it is stored: explanations, study trees and retellings.
 * Held beside the runs so a result is saved to the note it belongs to with nobody watching, and
 * stays on hand when the reader returns.
 */

export interface ExplanationDoc {
  loaded: boolean
  loading: boolean
  explanation: VibeExplanation | null
  saving: boolean
  /** Why the explanation on hand is not stored; it then exists only in this session. */
  saveError: string | null
  /** Why the last delete failed. Run failures belong to the run's turn. */
  error: string | null
  /** Why the stored explanation could not be read; the explanation on hand stays visible. */
  readFailure: { cause: unknown } | null
}

export interface TreeDoc {
  loaded: boolean
  loading: boolean
  nodes: VibeBranchNode[]
  hiddenCount: number
  rootTrashed: boolean
  deleting: boolean
  unsaved: boolean
  error: string | null
  /** The last read found that the concept is gone. */
  missing: boolean
}

export type TreeKind = 'note' | 'point'

export interface Judged {
  /** The server-stored retelling with its verdict. */
  entry: VibeRetellEntry
  /** Null when the retelling was read back from storage. */
  recording: VibeRetellRecording | null
}

export interface RetellDoc {
  mode: VibeRetellMode
  /** The stored content the box is showing or judging against. */
  target: string | null
  text: string
  /** The learner has typed or submitted, so a stored retelling no longer replaces what is here. */
  touched: boolean
  status: 'writing' | 'judging' | 'judged'
  judged: Judged | null
  /** Why the last judging request failed; the words stay in the box for another try. */
  error: string | null
  /** Why the stored retelling could not be read; the learner's words stay in the box. */
  readFailure: { cause: unknown } | null
  /** The learner just asked for the box, so it takes the focus once. A restored box leaves focus alone. */
  focus: boolean
  /** The explanation version the note's box retells, kept as it was when the learner chose it. */
  subject: VibeExplanationVersion | null
}

/** A self-test asked for on a concept, waiting for the card it opens on. */
export interface SelfTestRequest {
  requestId: number
  /** True while the learner who asked is still here, so the box may take the focus. */
  focus: boolean
}

/** A question on a note, waiting for the note's tree to be read. */
export interface AskedRequest {
  id: string
  anchor: BranchAnchor
  question?: string
  /** The model it was asked with. */
  context: VibeRunContext | null
}

/** Where the reader was in a note's panel. */
export interface VibePosition {
  tab: 'explain' | 'note' | 'point'
  point: { kind: 'point'; id: string; title: string } | null
}

export const explainSession = (taskId: string) => 'explain:' + taskId
export const treeSession = (kind: TreeKind, id: string) => 'tree:' + kind + ':' + id
/** A concept's tree is shared between notes; what a learner does with it belongs to one note. */
export const noteScoped = (taskId: string, id: string) => taskId + '/' + id
/** The box that retells a whole note; a card's box is scoped by the reply it retells. */
export const noteRetellId = (taskId: string) => noteScoped(taskId, 'note')

const NEW_EXPLANATION: ExplanationDoc = {
  loaded: false,
  loading: true,
  explanation: null,
  saving: false,
  saveError: null,
  error: null,
  readFailure: null,
}

/** A generation's result and the identity a retry sends back with it. */
interface ExplanationSave {
  body: VibeExplanationBody
  generationId: string
  /** A resend carries the known server version it replaces, so it detects a save in another window. */
  sent: boolean
}

const EXPLANATION_CHANGED_MESSAGE =
  'Another window saved a newer explanation. Save again to make this one current; the other one stays as the previous version.'
const NEW_TREE: TreeDoc = {
  loaded: false,
  loading: true,
  nodes: [],
  hiddenCount: 0,
  rootTrashed: false,
  deleting: false,
  unsaved: false,
  error: null,
  missing: false,
}
const NEW_RETELL: RetellDoc = {
  mode: 'retell',
  target: null,
  text: '',
  touched: false,
  status: 'writing',
  judged: null,
  error: null,
  readFailure: null,
  focus: false,
  subject: null,
}

const NO_REQUESTS: readonly AskedRequest[] = []

const messageOf = (failure: unknown) => (failure instanceof Error ? failure.message : String(failure))
const isMissing = (reason: unknown) => reason instanceof ApiError && reason.statusCode === 404
const isConflict = (reason: unknown) => reason instanceof ApiError && reason.statusCode === 409

/** The server refused a save because another window stored a newer explanation. */
function explanationConflict(failure: unknown): { createdAt: string | null } | null {
  if (!(failure instanceof ApiError) || failure.statusCode !== 409) return null
  const detail = failure.detail
  if (!detail || typeof detail !== 'object') return null
  const { code, created_at: createdAt } = detail as { code?: unknown; created_at?: unknown }
  if (code !== 'EXPLANATION_CHANGED') return null
  return { createdAt: typeof createdAt === 'string' ? createdAt : null }
}

function explanationPayload(record: ExplanationSave, baseCreatedAt: string | null): VibeExplanationBody {
  const payload: VibeExplanationBody = { ...record.body, generation_id: record.generationId }
  if (record.sent) payload.base_created_at = baseCreatedAt
  else delete payload.base_created_at
  return payload
}
const oneRoot = (kind: TreeKind, nodes: VibeBranchNode[]) => (kind === 'point' ? withOneRoot(nodes) : nodes)

function retellFailureKey(failure: unknown): string {
  const agent = agentProviderFailure(failure)
  if (agent) return agent
  switch (failure instanceof ApiError ? failure.statusCode : 0) {
    case 402:
      return 'Your balance is too low to check this. Top up and try again.'
    case 409:
      return 'This content changed or was removed. Reopen it and try again.'
    case 502:
      return 'The model could not judge this. Try again or pick another model.'
    case 504:
      return 'The model took too long to answer. Try again.'
    default:
      return messageOf(failure)
  }
}

interface Entry<S> {
  state: S
  /** Writes run one at a time, in the order they were made. */
  queue: Promise<unknown>
  /** Counts reads and results, so an older read never replaces something newer. */
  request: number
  /** The server version a tree write is based on. */
  version: number
  /** The tree at that version, so additions made here can be told from changes made elsewhere. */
  stored: VibeBranchNode[]
  /** Callers of a tree read, all answered when the newest read lands. */
  waiting: Array<(loaded: boolean) => void>
}

export function createVibeDocuments() {
  const listeners = new Set<() => void>()
  const positions = new Map<string, VibePosition>()
  // What a concept request still has to do, kept until it is done however often the panel leaves.
  /**
   * Concepts a note asked for whose tree has not been read or run yet, so their first run is still due,
   * with the model each was asked with. By `noteScoped(taskId, pointId)`.
   */
  const unstarted = new Map<string, VibeRunContext | null>()
  /** Self-tests still to be opened, by note and concept. */
  const selfTests = new Map<string, SelfTestRequest>()
  /** Requests on a note's tree, waiting for the tree to be read, in the order they were made. */
  const askedRequests = new Map<string, readonly AskedRequest[]>()
  /** Views currently showing each tree; one tree may briefly have two, so each view holds a token. */
  const shownTrees = new Set<{ key: string }>()
  /** Judging requests in flight, one per retelling box. */
  const retellControllers = new Map<string, AbortController>()
  /** Generated explanations still to store, one note at a time, oldest first. */
  const explanationSaves = new Map<string, ExplanationSave[]>()
  /** The entry whose queue is being sent right now, so a reset entry can start its own. */
  const explanationSending = new Map<string, Entry<ExplanationDoc>>()
  /** The server's current explanation created_at for each note, or null when it stores none. */
  const storedExplanationAt = new Map<string, string | null>()
  let closed = false
  const emit = () => {
    for (const listener of [...listeners]) listener()
  }

  const subscribe = (listener: () => void) => {
    listeners.add(listener)
    return () => {
      listeners.delete(listener)
    }
  }

  function shelf<S extends object>(initial: S) {
    const entries = new Map<string, Entry<S>>()
    const entry = (key: string) => {
      let found = entries.get(key)
      if (!found) {
        found = {
          state: initial,
          queue: Promise.resolve(),
          request: 0,
          version: 0,
          stored: [],
          waiting: [],
        }
        entries.set(key, found)
      }
      return found
    }
    return {
      entries,
      entry,
      /** False once the entry was dropped or the account left: nothing more is read or written for it. */
      alive: (key: string, item: Entry<S>) => !closed && entries.get(key) === item,
      patch(item: Entry<S>, change: Partial<S>) {
        item.state = { ...item.state, ...change }
        emit()
      },
      observe: (key: string): HostObservable<S> => ({
        getSnapshot: () => entries.get(key)?.state ?? initial,
        subscribe,
      }),
    }
  }

  const explanations = shelf(NEW_EXPLANATION)
  const trees = shelf(NEW_TREE)
  const retells = shelf(NEW_RETELL)

  async function loadExplanation(taskId: string): Promise<void> {
    const item = explanations.entry(taskId)
    const request = ++item.request
    const current = () => explanations.alive(taskId, item) && request === item.request
    explanations.patch(item, { loading: true, error: null, readFailure: null })
    await item.queue
    if (!current()) return
    try {
      const explanation = await apiService.getVibeExplanation(taskId)
      if (!current()) return
      storedExplanationAt.set(taskId, explanation?.created_at ?? null)
      // Results still waiting to be stored are newer than what the server holds.
      if ((explanationSaves.get(taskId)?.length ?? 0) > 0) {
        explanations.patch(item, { loaded: true, loading: false, readFailure: null })
        return
      }
      // With the explanation gone there is nothing left to retell.
      if (!explanation) closeRetell(noteRetellId(taskId))
      explanations.patch(item, { explanation, loaded: true, loading: false, saveError: null, readFailure: null })
    } catch (failure) {
      if (current()) explanations.patch(item, { loading: false, readFailure: { cause: failure } })
    }
  }

  /**
   * Sends queued results for a note oldest first. A failure or a conflicting write stays at the
   * head and stops the queue until the next save or retry; the newest result stays on screen.
   */
  function sendExplanations(taskId: string, item: Entry<ExplanationDoc>): void {
    if (explanationSending.get(taskId) === item) return
    explanationSending.set(taskId, item)
    item.queue = item.queue.then(async () => {
      try {
        while (explanations.alive(taskId, item)) {
          const queue = explanationSaves.get(taskId)
          const record = queue?.[0]
          if (!queue || !record) break
          const payload = explanationPayload(record, storedExplanationAt.get(taskId) ?? null)
          record.sent = true
          try {
            const stored = await apiService.putVibeExplanation(taskId, payload)
            if (!explanations.alive(taskId, item)) return
            storedExplanationAt.set(taskId, stored.created_at)
            queue.shift()
            if (queue.length === 0) {
              explanationSaves.delete(taskId)
              explanations.patch(item, {
                explanation: stored,
                saving: false,
                saveError: null,
                error: null,
                readFailure: null,
              })
            } else {
              explanations.patch(item, { saving: true, saveError: null })
            }
          } catch (failure) {
            if (!explanations.alive(taskId, item)) return
            const conflict = explanationConflict(failure)
            if (conflict) {
              // The next attempt replaces the version the server now holds.
              storedExplanationAt.set(taskId, conflict.createdAt)
              explanations.patch(item, { saving: false, saveError: EXPLANATION_CHANGED_MESSAGE })
            } else {
              explanations.patch(item, { saving: false, saveError: messageOf(failure) })
            }
            return
          }
        }
      } finally {
        if (explanationSending.get(taskId) === item) explanationSending.delete(taskId)
      }
    })
  }

  /** Shows a finished explanation at once, then stores it on its note after older results. */
  function saveExplanation(taskId: string, body: VibeExplanationBody): void {
    const item = explanations.entry(taskId)
    // A read still on its way holds something older than this.
    item.request += 1
    const queue = explanationSaves.get(taskId) ?? []
    queue.push({ body, generationId: randomUuid(), sent: false })
    explanationSaves.set(taskId, queue)
    explanations.patch(item, {
      explanation: { ...body, created_at: new Date().toISOString(), stale: false },
      loaded: true,
      loading: false,
      saving: true,
      saveError: null,
      error: null,
      readFailure: null,
    })
    sendExplanations(taskId, item)
  }

  /** Sends the queued explanations again from the oldest one that failed. */
  function retrySaveExplanation(taskId: string): void {
    const item = explanations.entry(taskId)
    if (
      item.state.saving ||
      item.state.saveError === null ||
      !explanationSaves.get(taskId)?.length ||
      item.state.explanation === null
    )
      return
    item.request += 1
    explanations.patch(item, { saving: true, error: null })
    sendExplanations(taskId, item)
  }

  /**
   * Removes the explanation, after any save still on its way, and drops its queued results.
   * Resolves the Trash delete id, or null when only this session held it and there is nothing to restore.
   */
  function deleteExplanation(taskId: string): Promise<string | null> {
    const item = explanations.entry(taskId)
    const deletion = item.queue.then(async () => {
      if (!explanations.alive(taskId, item)) return null
      let deleteId: string | null = null
      try {
        ;({ delete_id: deleteId } = await apiService.deleteVibeExplanation(taskId))
      } catch (failure) {
        const neverStored = item.state.saveError !== null && isMissing(failure)
        if (!neverStored) {
          if (explanations.alive(taskId, item)) explanations.patch(item, { error: messageOf(failure) })
          throw failure
        }
      }
      if (!explanations.alive(taskId, item)) return null
      item.request += 1
      closeRetell(noteRetellId(taskId))
      explanationSaves.delete(taskId)
      storedExplanationAt.set(taskId, null)
      explanations.patch(item, {
        explanation: null,
        loading: false,
        saving: false,
        saveError: null,
        error: null,
        readFailure: null,
      })
      return deleteId
    })
    item.queue = deletion.catch(() => undefined)
    return deletion
  }

  /**
   * Reads a tree once earlier writes have landed. Resolves when the newest read of this tree lands,
   * true if it replaced the tree, so a caller overtaken by a later read hears as soon as it does.
   */
  function loadTree(kind: TreeKind, id: string): Promise<boolean> {
    const item = trees.entry(treeSession(kind, id))
    const request = ++item.request
    return new Promise((resolve) => {
      item.waiting.push(resolve)
      void readTree(kind, id, item, request)
    })
  }

  const fetchTree = (kind: TreeKind, id: string) =>
    kind === 'point' ? apiService.getVibeTree(id) : apiService.getVibeNoteTree(id)

  async function readTree(kind: TreeKind, id: string, item: Entry<TreeDoc>, request: number): Promise<void> {
    const key = treeSession(kind, id)
    const current = () => trees.alive(key, item) && request === item.request
    const settle = (loaded: boolean) => {
      for (const resolve of item.waiting.splice(0)) resolve(loaded)
    }
    trees.patch(item, { loading: true, error: null, missing: false })
    await item.queue
    if (!current()) return
    try {
      const tree = await fetchTree(kind, id)
      if (!current()) return
      item.version = tree.version
      item.stored = tree.nodes
      trees.patch(item, {
        nodes: tree.nodes,
        hiddenCount: tree.hidden_count ?? 0,
        rootTrashed: !!tree.root_trashed,
        loaded: true,
        loading: false,
        unsaved: false,
      })
      settle(true)
    } catch (failure) {
      if (!current()) return
      trees.patch(item, {
        loading: false,
        error: messageOf(failure),
        missing: kind === 'point' && isMissing(failure),
      })
      settle(false)
    }
  }

  function saveTree(kind: TreeKind, id: string, nodes: VibeBranchNode[]): void {
    const item = trees.entry(treeSession(kind, id))
    trees.patch(item, { nodes: oneRoot(kind, nodes), unsaved: true })
    item.queue = item.queue.then(() => writeTree(kind, id, item))
  }

  /**
   * Stores the tree on hand. When the server holds a newer version, the answers added here are merged
   * into it and written again. Only a write of the newest nodes reports whether the tree is stored.
   */
  async function writeTree(kind: TreeKind, id: string, item: Entry<TreeDoc>): Promise<void> {
    const alive = () => trees.alive(treeSession(kind, id), item)
    // An earlier write in the queue may have stored everything already.
    while (alive() && item.state.unsaved) {
      const { nodes } = item.state
      const { version } = item
      try {
        const saved =
          kind === 'point'
            ? await apiService.putVibeTree(id, version, nodes)
            : await apiService.putVibeNoteTree(id, version, nodes)
        if (!alive()) return
        item.version = saved.version
        item.stored = nodes
        if (nodes === item.state.nodes) trees.patch(item, { error: null, unsaved: false })
        return
      } catch (failure) {
        if (!alive()) return
        const latest = isConflict(failure) ? await fetchTree(kind, id).catch(() => null) : null
        if (!alive()) return
        // The same version means the server refused the content, which a merge leaves as it is.
        const merged =
          latest && latest.version !== version ? mergeReplies(item.stored, item.state.nodes, latest.nodes) : null
        if (!latest || !merged) {
          if (nodes === item.state.nodes) trees.patch(item, { error: messageOf(failure) })
          return
        }
        item.version = latest.version
        item.stored = latest.nodes
        trees.patch(item, {
          nodes: oneRoot(kind, merged),
          hiddenCount: latest.hidden_count ?? 0,
          rootTrashed: !!latest.root_trashed,
        })
      }
    }
  }

  /** A run on a concept answers what every note still owes it, so a later Stop or deletion stays. */
  function settleConcept(pointId: string): void {
    for (const key of unstarted.keys()) if (key.endsWith('/' + pointId)) unstarted.delete(key)
  }

  /** Registers a view showing this tree; the returned cleanup removes its own token, also after reset. */
  function showTree(kind: TreeKind, id: string): () => void {
    const token = { key: treeSession(kind, id) }
    shownTrees.add(token)
    return () => {
      shownTrees.delete(token)
    }
  }

  function treeShown(kind: TreeKind, id: string): boolean {
    const key = treeSession(kind, id)
    for (const token of shownTrees) if (token.key === key) return true
    return false
  }

  function ask(taskId: string, request: AskedRequest): void {
    askedRequests.set(taskId, [...(askedRequests.get(taskId) ?? []), request])
    emit()
  }

  function settleAsked(taskId: string, requestId: string): void {
    const left = (askedRequests.get(taskId) ?? []).filter((request) => request.id !== requestId)
    if (left.length > 0) askedRequests.set(taskId, left)
    else askedRequests.delete(taskId)
    emit()
  }

  /**
   * The note was deleted: what it still owed is dropped and its retellings are no longer judged.
   * What it holds stays, for a note restored from the trash.
   */
  function forgetNote(taskId: string): void {
    const prefix = noteScoped(taskId, '')
    askedRequests.delete(taskId)
    for (const owed of [unstarted, selfTests])
      for (const key of owed.keys()) if (key.startsWith(prefix)) owed.delete(key)
    for (const [retellId, controller] of retellControllers) {
      if (!retellId.startsWith(prefix)) continue
      controller.abort()
      retellControllers.delete(retellId)
      const item = retells.entry(retellId)
      item.request += 1
      retells.patch(item, { status: 'writing' })
    }
    emit()
  }

  function closeRetell(retellId: string): void {
    retellControllers.get(retellId)?.abort()
    retellControllers.delete(retellId)
    const item = retells.entries.get(retellId)
    if (item) {
      item.request += 1
      retells.entries.delete(retellId)
      emit()
    }
  }

  async function removeBranch(kind: TreeKind, id: string, nodeId: string): Promise<string | undefined> {
    const key = treeSession(kind, id)
    const item = trees.entry(key)
    if (item.state.deleting) return
    trees.patch(item, { deleting: true })
    try {
      const response = await apiService.deleteStudyBranch(kind, id, nodeId, item.version)
      if (!trees.alive(key, item)) return
      const kept = new Set(response.nodes.map((node) => node.id))
      const deleted = new Set(
        item.state.nodes
          .filter((node) => !kept.has(node.id))
          .flatMap((node) => [node.id, ...(node.follow_ups ?? []).map((turn) => turn.id)]),
      )
      // Every note that studies this tree may have a box on a deleted reply.
      for (const retellId of [...retells.entries.keys()])
        if (deleted.has(retellId.slice(retellId.lastIndexOf('/') + 1))) closeRetell(retellId)
      item.version = response.version
      item.stored = response.nodes
      trees.patch(item, {
        nodes: response.nodes,
        rootTrashed: !!response.root_trashed,
        hiddenCount: response.hidden_count ?? 0,
        deleting: false,
        error: null,
      })
      return response.trash_id
    } catch (failure) {
      if (trees.alive(key, item)) trees.patch(item, { deleting: false, error: messageOf(failure) })
    }
  }

  /** Opens a retelling box; asking for the other mode on the same card starts that one over. */
  function openRetell(retellId: string, mode: VibeRetellMode): void {
    const found = retells.entries.get(retellId)
    if (found?.state.mode === mode) return
    if (found) closeRetell(retellId)
    retells.patch(retells.entry(retellId), { mode })
  }

  /** Opens a box at the learner's request. */
  function startRetell(retellId: string, mode: VibeRetellMode): void {
    openRetell(retellId, mode)
    retells.patch(retells.entry(retellId), { focus: true })
  }

  function holdSubject(retellId: string, subject: VibeExplanationVersion): void {
    retells.patch(retells.entry(retellId), { subject })
  }

  function takeRetellFocus(retellId: string): void {
    retells.patch(retells.entry(retellId), { focus: false })
  }

  function editRetell(
    retellId: string,
    change: Partial<Pick<RetellDoc, 'text' | 'status' | 'judged' | 'focus' | 'error'>>,
  ): void {
    retells.patch(retells.entry(retellId), { ...change, touched: true, readFailure: null })
  }

  /** Shows the newest stored retelling of this content in a box the learner has not used yet. */
  async function loadRetell(retellId: string, taskId: string, target: VibeRetellTarget): Promise<void> {
    const item = retells.entry(retellId)
    const key = JSON.stringify(target)
    const sameTarget = item.state.target === key
    if (sameTarget && !item.state.readFailure) return
    const switched = item.state.target !== null && !sameTarget
    const touched = item.state.touched
    if (switched) {
      retellControllers.get(retellId)?.abort()
      retellControllers.delete(retellId)
      item.request += 1
    }
    retells.patch(item, {
      target: key,
      status: 'writing',
      judged: null,
      error: null,
      readFailure: null,
      ...(touched ? {} : { text: '' }),
    })
    if (touched) return
    const request = ++item.request
    try {
      const response = await apiService.listVibeRetells(taskId, item.state.mode, target)
      const latest = response.entries[0]
      if (!latest || !retells.alive(retellId, item) || request !== item.request || item.state.touched) return
      retells.patch(item, {
        text: latest.retelling,
        status: 'judged',
        judged: { entry: latest, recording: null },
        error: null,
      })
    } catch (failure) {
      // The stored retelling is a convenience: the box stays ready for a new one.
      if (retells.alive(retellId, item) && request === item.request && !item.state.touched)
        retells.patch(item, { readFailure: { cause: failure } })
    }
  }

  /** Sends the retelling to the server, which judges it, stores it and records it on the learner's points. */
  function judgeRetell(retellId: string, request: { taskId: string } & VibeRetellRequest): void {
    const item = retells.entry(retellId)
    const requestId = ++item.request
    retellControllers.get(retellId)?.abort()
    const controller = new AbortController()
    retellControllers.set(retellId, controller)
    const { taskId, ...body } = request
    retells.patch(item, { status: 'judging', judged: null, error: null, touched: true, readFailure: null })
    void apiService
      .judgeVibeRetell(taskId, body, { signal: controller.signal })
      .then((result) => {
        if (!retells.alive(retellId, item) || requestId !== item.request) return
        retells.patch(item, {
          status: 'judged',
          judged: { entry: result.entry, recording: result.recording },
          error: null,
        })
      })
      .catch((failure) => {
        if (controller.signal.aborted || !retells.alive(retellId, item) || requestId !== item.request) return
        retells.patch(item, { status: 'writing', error: retellFailureKey(failure) })
      })
      .finally(() => {
        if (retellControllers.get(retellId) === controller) retellControllers.delete(retellId)
      })
  }

  function reset(): void {
    for (const controller of retellControllers.values()) controller.abort()
    retellControllers.clear()
    explanations.entries.clear()
    explanationSaves.clear()
    explanationSending.clear()
    storedExplanationAt.clear()
    trees.entries.clear()
    retells.entries.clear()
    positions.clear()
    unstarted.clear()
    selfTests.clear()
    askedRequests.clear()
    shownTrees.clear()
    emit()
  }

  return {
    positions,
    unstarted,
    settleConcept,
    selfTests,
    asked: (taskId: string): HostObservable<readonly AskedRequest[]> => ({
      getSnapshot: () => askedRequests.get(taskId) ?? NO_REQUESTS,
      subscribe,
    }),
    showTree,
    treeShown,
    ask,
    settleAsked,
    forgetNote,
    explanation: explanations.observe,
    loadExplanation,
    saveExplanation,
    retrySaveExplanation,
    deleteExplanation,
    tree: (kind: TreeKind, id: string) => trees.observe(treeSession(kind, id)),
    loadTree,
    saveTree,
    removeBranch,
    retell: retells.observe,
    /** The mode of an open retelling box, or null. */
    openModeOf: (retellId: string) => retells.entries.get(retellId)?.state.mode ?? null,
    subscribe,
    openRetell,
    startRetell,
    holdSubject,
    takeRetellFocus,
    closeRetell,
    editRetell,
    loadRetell,
    judgeRetell,
    reset,
    close() {
      closed = true
      reset()
    },
  }
}
