import type { HostObservable } from '@deepseek-ai/dsh-client-ui-slots/client'
import { apiService, ApiError } from '../../services/api'
import type {
  VibeBranchNode,
  VibeExplanation,
  VibeExplanationVersion,
  VibeRetellMode,
  VibeRetellTarget,
} from '../../services/api/vibeStudyApi'
import type { AgentOutputs, AgentTurn, BranchAnchor, VibeRunContext } from './vibeAgents'
import { noteRetellId, noteScoped, retellSession, treeSession, type TreeKind } from './vibeSessions'

export interface ExplanationDoc {
  loaded: boolean
  loading: boolean
  explanation: VibeExplanation | null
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
  error: string | null
  /** The last read found that the concept is gone. */
  missing: boolean
}

export const retellTargetKey = (target: VibeRetellTarget) =>
  JSON.stringify(target, ['kind', 'created_at', 'point_id', 'reply_id'])

export interface RetellDoc {
  mode: VibeRetellMode
  /** The stored content the box is showing or judging against. */
  target: string | null
  text: string
  /** The learner has typed or submitted, so a stored retelling no longer replaces what is here. */
  touched: boolean
  judged: AgentOutputs['retell'] | null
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

const NEW_EXPLANATION: ExplanationDoc = {
  loaded: false,
  loading: true,
  explanation: null,
  error: null,
  readFailure: null,
}

const NEW_TREE: TreeDoc = {
  loaded: false,
  loading: true,
  nodes: [],
  hiddenCount: 0,
  rootTrashed: false,
  deleting: false,
  error: null,
  missing: false,
}
const NEW_RETELL: RetellDoc = {
  mode: 'retell',
  target: null,
  text: '',
  touched: false,
  judged: null,
  readFailure: null,
  focus: false,
  subject: null,
}

const NO_REQUESTS: readonly AskedRequest[] = []

const messageOf = (failure: unknown) => (failure instanceof Error ? failure.message : String(failure))
const isMissing = (reason: unknown) => reason instanceof ApiError && reason.statusCode === 404

interface Entry<S> {
  state: S
  /** Counts reads and results, so an older read never replaces something newer. */
  request: number
  /** The server version a tree write is based on. */
  version: number
  /** Callers of a tree read, all answered when the newest read lands. */
  waiting: Array<(loaded: boolean) => void>
}

export function createVibeDocuments(cancelRetell?: (retellId: string) => void) {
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
          request: 0,
          version: 0,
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
    try {
      const explanation = await apiService.getVibeExplanation(taskId)
      if (!current()) return
      // With the explanation gone there is nothing left to retell.
      if (!explanation) closeRetell(noteRetellId(taskId))
      explanations.patch(item, { explanation, loaded: true, loading: false, readFailure: null })
    } catch (failure) {
      if (current()) explanations.patch(item, { loading: false, readFailure: { cause: failure } })
    }
  }

  async function deleteExplanation(taskId: string): Promise<string | null> {
    const item = explanations.entry(taskId)
    try {
      const { delete_id } = await apiService.deleteVibeExplanation(taskId)
      if (!explanations.alive(taskId, item)) return null
      item.request += 1
      closeRetell(noteRetellId(taskId))
      explanations.patch(item, { explanation: null, loaded: true, loading: false, error: null, readFailure: null })
      return delete_id
    } catch (failure) {
      if (explanations.alive(taskId, item)) explanations.patch(item, { error: messageOf(failure) })
      throw failure
    }
  }

  /** Overlapping requests share the outcome of the newest read. */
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
    try {
      const tree = await fetchTree(kind, id)
      if (!current()) return
      item.version = tree.version
      trees.patch(item, {
        nodes: tree.nodes,
        hiddenCount: tree.hidden_count ?? 0,
        rootTrashed: !!tree.root_trashed,
        loaded: true,
        loading: false,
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

  /** Keep drafts for a note restored from Trash. */
  function forgetNote(taskId: string): void {
    const prefix = noteScoped(taskId, '')
    askedRequests.delete(taskId)
    for (const owed of [unstarted, selfTests])
      for (const key of owed.keys()) if (key.startsWith(prefix)) owed.delete(key)
    emit()
  }

  function closeRetell(retellId: string): void {
    if (!retells.entries.delete(retellId)) return
    cancelRetell?.(retellId)
    emit()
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

  /** A resumed turn owns the box until the learner edits it or closes it. */
  function resumeRetell(retellId: string, { mode, target, retelling }: AgentTurn<'retell'>['input']): void {
    const item = retells.entry(retellId)
    item.request += 1
    retells.patch(item, {
      mode,
      target: retellTargetKey(target),
      text: item.state.touched ? item.state.text : retelling,
      touched: true,
      judged: null,
      readFailure: null,
    })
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

  function editRetell(retellId: string, change: Partial<Pick<RetellDoc, 'text' | 'judged' | 'focus'>>): void {
    const item = retells.entry(retellId)
    item.request += 1
    retells.patch(item, { ...change, touched: true, readFailure: null })
  }

  /** The learner's draft takes precedence over history when switching versions. */
  async function loadRetell(
    retellId: string,
    taskId: string,
    target: VibeRetellTarget,
    refresh = false,
  ): Promise<void> {
    const item = retells.entry(retellId)
    const key = retellTargetKey(target)
    if (!refresh && item.state.target === key && !item.state.readFailure) return
    if (!refresh && item.state.target !== key) {
      const { touched } = item.state
      retells.patch(item, { target: key, judged: null, readFailure: null, ...(touched ? {} : { text: '' }) })
      if (touched) return
    } else {
      retells.patch(item, { target: key, readFailure: null })
    }
    const request = ++item.request
    const current = () => retells.alive(retellId, item) && request === item.request
    try {
      const response = await apiService.listVibeRetells(taskId, item.state.mode, target)
      const latest = response.entries[0]
      if (!current()) return
      retells.patch(item, {
        text: latest?.retelling ?? item.state.text,
        judged: latest ? { entry: latest, recording: null } : null,
        readFailure: null,
      })
    } catch (failure) {
      if (current()) retells.patch(item, { readFailure: { cause: failure } })
    }
  }

  /** A panel opened later reads its own documents on mount. */
  async function stored(session: string, turn: AgentTurn): Promise<void> {
    const { taskId } = turn
    if (turn.kind === 'explain') {
      if (explanations.entries.has(taskId)) await loadExplanation(taskId)
    } else if (turn.kind === 'retell') {
      const retellId = session.slice(retellSession('').length)
      const item = retells.entries.get(retellId)
      if (!item || item.state.mode !== turn.input.mode) return
      const target = retellTargetKey(turn.input.target)
      if (item.state.target && item.state.target !== target) return
      if (turn.output) {
        item.request += 1
        retells.patch(item, { target, text: turn.output.entry.retelling, judged: turn.output, readFailure: null })
      } else {
        await loadRetell(retellId, taskId, turn.input.target, true)
      }
    } else if (trees.entries.has(session)) {
      const kind = session.startsWith(treeSession('point', '')) ? 'point' : 'note'
      await loadTree(kind, session.slice(treeSession(kind, '').length))
    }
  }

  function reset(): void {
    explanations.entries.clear()
    for (const item of trees.entries.values()) for (const resolve of item.waiting) resolve(false)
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
    stored,
    deleteExplanation,
    tree: (kind: TreeKind, id: string) => trees.observe(treeSession(kind, id)),
    loadTree,
    removeBranch,
    retell: retells.observe,
    /** The mode of an open retelling box, or null. */
    openModeOf: (retellId: string) => retells.entries.get(retellId)?.state.mode ?? null,
    subscribe,
    openRetell,
    resumeRetell,
    startRetell,
    holdSubject,
    takeRetellFocus,
    closeRetell,
    editRetell,
    loadRetell,
    reset,
    close() {
      closed = true
      reset()
    },
  }
}
