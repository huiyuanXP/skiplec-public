import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { newNodeId, type BranchDraft } from '../../agents/vibeStudy/format'
import type { BranchResult, VibeRunContext } from '../../agents/vibeStudy/runVibeAgent'
import type { ChatAgentStep } from '../../services/api'
import type { VibeAnchorSource, VibeBranchNode } from '../../services/api/vibeStudyApi'
import type { AgentTurn } from './vibeAgents'
import { noteScoped, treeSession, type AskedRequest, type TreeDoc } from './vibeDocuments'
import { MAX_TREE_DEPTH, MAX_TREE_NODES, depthOf, threadTo } from './studyTree'
import { useAgentTurns, useObservable, useVibeRuntime } from './vibeRuntime'

export type StudyTarget = {
  kind: 'note' | 'point'
  id: string
  title: string
  /** The note the tree is studied from. */
  taskId: string
}

export interface BranchAnchor {
  text: string
  source?: VibeAnchorSource
  start?: number
  reference?: string
  turnId?: string
}

type Request = {
  id: string
  anchor: BranchAnchor
} & (
  | { kind: 'branch'; parentId: string | null; question?: string }
  | { kind: 'follow'; cardId: string; question: string }
)

export type PendingBranch = Request & {
  draft: BranchDraft | null
  steps: ReadonlyArray<ChatAgentStep>
  error: string | null
}

export const MAX_FOLLOW_UPS = 20

type TreeTurns = readonly AgentTurn<'branch' | 'follow'>[]

/** The tree's requests, apart from those whose card was deleted elsewhere: these can only be dismissed. */
function splitRequests(turns: TreeTurns, nodes: readonly VibeBranchNode[], loaded: boolean) {
  const cards = new Set(nodes.map((node) => node.id))
  const pending: PendingBranch[] = []
  const orphaned: PendingBranch[] = []
  for (const { input, id, kind, draft, steps, error } of turns) {
    const request = { ...input, id, kind, draft, steps, error } as PendingBranch
    const cardId = request.kind === 'follow' ? request.cardId : request.parentId
    ;(loaded && cardId !== null && !cards.has(cardId) ? orphaned : pending).push(request)
  }
  return [pending, orphaned] as const
}

const anchorKey = (parentId: string | null, { text, source, turnId, start }: BranchAnchor) =>
  JSON.stringify([parentId, text, source, turnId, start])

/** The card a passage already has, stored or still being answered. */
export function findCard(
  nodes: readonly VibeBranchNode[],
  pending: readonly PendingBranch[],
  parentId: string | null,
  anchor: BranchAnchor,
): string | undefined {
  const key = anchorKey(parentId, anchor)
  const stored = nodes.find(
    (node) =>
      key ===
      JSON.stringify([node.parent_id, node.anchor_text, node.anchor_source, node.anchor_turn_id, node.anchor_start]),
  )
  return (stored ?? pending.find((p) => p.kind === 'branch' && key === anchorKey(p.parentId, p.anchor)))?.id
}

/** The tree on hand is the one to add to. A failed save leaves it so; a failed read or deletion does not. */
const isUsable = (doc: TreeDoc) => !doc.loading && !doc.deleting && (!doc.error || doc.unsaved)

const isFull = (doc: TreeDoc, pending: readonly PendingBranch[]) =>
  doc.hiddenCount + doc.nodes.length + pending.filter((p) => p.kind === 'branch').length >= MAX_TREE_NODES

/** The tree with a finished answer added: a new card, or one more exchange on its card. */
function withReply(
  nodes: VibeBranchNode[],
  request: Request,
  result: BranchResult,
  model: string,
): VibeBranchNode[] {
  const reply = {
    id: request.id,
    answer: result.answer,
    diagram: result.diagram,
    model,
    created_at: new Date().toISOString(),
    ...(result.output_truncated ? { output_truncated: true } : {}),
  }
  if (request.kind === 'follow')
    return nodes.map((node) =>
      node.id === request.cardId
        ? { ...node, follow_ups: [...(node.follow_ups ?? []), { ...reply, question: request.question }] }
        : node,
    )
  const { anchor } = request
  return [
    ...nodes,
    {
      ...reply,
      parent_id: request.parentId,
      anchor_text: anchor.text,
      anchor_source: anchor.source,
      anchor_start: anchor.start,
      anchor_turn_id: anchor.turnId,
      question: request.question,
    },
  ]
}

/** One keyed instance per note or point. Replies extend a card without increasing tree depth. */
export function useStudyTree(target: StudyTarget, context: VibeRunContext | null, readAttempt = 0) {
  const { id, kind, taskId } = target
  const { agents, documents } = useVibeRuntime()
  const session = treeSession(kind, id)
  const doc = useObservable(useMemo(() => documents.tree(kind, id), [documents, kind, id]))
  const turns = useAgentTurns(session) as TreeTurns
  const asked = useObservable(useMemo(() => documents.asked(kind === 'note' ? id : ''), [documents, kind, id]))
  const [revision, setRevision] = useState(0)
  /** The read has landed and what waited for it is settled. */
  const [ready, setReady] = useState(false)
  const forced = useRef(false)
  const seenReadAttempt = useRef(readAttempt)
  const contextRef = useRef(context)
  contextRef.current = context
  const titleRef = useRef(target.title)
  titleRef.current = target.title

  const [pending, orphaned] = useMemo(() => splitRequests(turns, doc.nodes, doc.loaded), [turns, doc.nodes, doc.loaded])

  const run = useCallback(
    (request: Request, askedWith?: VibeRunContext | null) => {
      const { anchor, question } = request
      const runContext = askedWith ?? contextRef.current
      const nodes = documents.tree(kind, id).getSnapshot().nodes
      const previous = request.kind === 'follow' ? request.cardId : request.parentId
      const prompt = {
        term: titleRef.current || nodes[0]?.anchor_text || anchor.text,
        thread: previous
          ? threadTo(nodes, previous, request.kind === 'follow' ? undefined : (anchor.turnId ?? previous))
          : [],
        anchor: anchor.text,
        source: anchor.source,
        question,
        reference: anchor.reference,
      }
      const turn = {
        id: request.id,
        context: runContext,
        commit: (result: BranchResult) =>
          documents.saveTree(
            kind,
            id,
            withReply(documents.tree(kind, id).getSnapshot().nodes, request, result, runContext?.model ?? ''),
          ),
      }
      const key = treeSession(kind, id)
      if (kind === 'point') documents.settleConcept(id)
      if (request.kind === 'follow')
        return agents.prompt(key, {
          ...turn,
          lock: request.cardId,
          kind: 'follow',
          input: { cardId: request.cardId, question: request.question, anchor, request: prompt },
        })
      return agents.prompt(key, {
        ...turn,
        // The same question about the same passage is one operation, however often it is sent.
        lock: JSON.stringify([anchorKey(request.parentId, anchor), question]),
        kind: 'branch',
        input: { parentId: request.parentId, question, anchor, request: prompt },
      })
    },
    [agents, documents, id, kind],
  )

  const startPoint = useCallback(
    (askedWith?: VibeRunContext | null) => {
      run({ kind: 'branch', id: newNodeId(), parentId: null, anchor: { text: titleRef.current } }, askedWith)
    },
    [run],
  )

  /**
   * Carries out what was asked of the note, in order, once its tree can take it. Works on what the
   * runtime holds, so runs also start for a reader who has left; with no view showing, requests that
   * only open an existing card stay asked. Returns the card to show, and the request the branch
   * limit holds back, which stays asked.
   */
  const carryOut = useCallback((): { cardId: string | null; refused: AskedRequest | null } => {
    let cardId: string | null = null
    if (kind !== 'note') return { cardId, refused: null }
    const shown = documents.treeShown(kind, id)
    for (const request of documents.asked(id).getSnapshot()) {
      const tree = documents.tree(kind, id).getSnapshot()
      if (!isUsable(tree)) break
      const { anchor, question } = request
      const [running] = splitRequests(
        agents.open(treeSession(kind, id)).getSnapshot() as TreeTurns,
        tree.nodes,
        tree.loaded,
      )
      const existing = anchor.source === 'question' ? undefined : findCard(tree.nodes, running, null, anchor)
      // An existing card opens in a view, so with no view showing it stays asked for the next one.
      if (existing && !shown) continue
      if (!existing && isFull(tree, running)) return { cardId, refused: request }
      documents.settleAsked(id, request.id)
      cardId = existing ?? run({ kind: 'branch', id: request.id, parentId: null, anchor, question }, request.context)
    }
    return { cardId, refused: null }
  }, [agents, documents, id, kind, run])

  useEffect(() => documents.showTree(kind, id), [documents, kind, id])

  useEffect(() => {
    const key = treeSession(kind, id)
    const held = documents.tree(kind, id).getSnapshot()
    const running = agents.open(key).getSnapshot().some((turn) => !turn.error)
    // Runs, unsaved branches and deletions in flight are newer than anything the server holds.
    const keep = !forced.current && held.loaded && (running || held.unsaved || held.deleting)
    forced.current = false
    const loading = keep ? Promise.resolve(false) : documents.loadTree(kind, id)
    // A read with no view showing starts the runs it was waiting for; a request that opens an
    // existing card stays asked for the next view.
    void loading.then((loaded) => {
      if (kind === 'point' && loaded) {
        const owed = noteScoped(taskId, id)
        const askedWith = documents.unstarted.get(owed)
        const tree = documents.tree(kind, id).getSnapshot()
        const empty = tree.nodes.length === 0 && !tree.rootTrashed && agents.open(key).getSnapshot().length === 0
        if (documents.unstarted.delete(owed) && empty) startPoint(askedWith)
      }
      // A view on screen carries the note's requests out itself, to show the cards.
      if (!documents.treeShown(kind, id)) carryOut()
      setReady(true)
    })
  }, [agents, documents, id, kind, taskId, revision, startPoint, carryOut])

  const loading = !ready || doc.loading
  const { nodes, error, unsaved, rootTrashed, deleting } = doc

  /** Drops local changes and runs, then reads the tree the server holds. */
  const reload = useCallback(() => {
    agents.cancel(session)
    forced.current = true
    setReady(false)
    setRevision((r) => r + 1)
  }, [agents, session])

  useEffect(() => {
    if (seenReadAttempt.current === readAttempt || loading) return
    seenReadAttempt.current = readAttempt
    if (error && !unsaved && !deleting && turns.length === 0) reload()
  }, [readAttempt, loading, error, unsaved, deleting, turns.length, reload])

  // A concept asked for again with its tree already on screen reads nothing anew, so it is settled here.
  useEffect(() => {
    if (kind === 'point' && !loading && !error) documents.unstarted.delete(noteScoped(taskId, id))
  })

  const canBranchFrom = (parentId: string | null) =>
    !loading &&
    isUsable(doc) &&
    !isFull(doc, pending) &&
    (parentId === null ? kind === 'note' : depthOf(nodes, parentId) < MAX_TREE_DEPTH)

  function branchFrom(parentId: string | null, anchor: BranchAnchor, question?: string) {
    if (!canBranchFrom(parentId) || !anchor.text.trim()) return null
    return run({ kind: 'branch', id: newNodeId(), parentId, anchor, question })
  }

  function follow(node: VibeBranchNode, question: string) {
    if (
      loading ||
      deleting ||
      !question.trim() ||
      (node.follow_ups?.length ?? 0) >= MAX_FOLLOW_UPS ||
      pending.some((p) => p.kind === 'follow' && p.cardId === node.id)
    )
      return
    run({ kind: 'follow', id: newNodeId(), cardId: node.id, question, anchor: { text: node.anchor_text } })
  }

  async function removeBranch(nodeId: string) {
    if (loading || pending.length || unsaved) return
    return documents.removeBranch(kind, id, nodeId)
  }

  return {
    initialLoad: loading && revision === 0,
    startPoint: () => startPoint(),
    loading,
    nodes,
    pending,
    orphaned,
    /** Requests waiting for the note's tree. */
    asked,
    carryOut,
    drop: (request: AskedRequest) => documents.settleAsked(id, request.id),
    error,
    unsaved,
    rootTrashed,
    deleting,
    removeBranch,
    canBranchFrom,
    branchFrom,
    follow,
    retry: (request: PendingBranch) => run(request),
    dismiss: (request: PendingBranch) => agents.cancel(session, request.id),
    reload,
    retrySave: () => documents.saveTree(kind, id, documents.tree(kind, id).getSnapshot().nodes),
  }
}
