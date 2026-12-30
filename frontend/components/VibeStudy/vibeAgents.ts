import type { HostObservable } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { BranchDraft, ExplanationDraft } from '../../agents/vibeStudy/format'
import type { BranchRequest } from '../../agents/vibeStudy/prompt'
import type { BranchResult, VibeRunContext } from '../../agents/vibeStudy/runVibeAgent'
import type { ChatAgentStep } from '../../services/api'
import type { VibeExplanationBody } from '../../services/api/vibeStudyApi'
import { upsertStep } from '../ChatInterface/agentSteps'
import type { BranchAnchor } from './useStudyTree'
import { explainSession, treeSession } from './vibeDocuments'

/**
 * Vibe Study's model runs, owned outside the components so they continue while the panel is away.
 * Components open a session, prompt it with plain data and cancel runs through the same
 * interface so the session can move to a server without changing the components.
 */

export interface AgentInputs {
  explain: Record<string, never>
  branch: { parentId: string | null; anchor: BranchAnchor; question?: string; request: BranchRequest }
  follow: { cardId: string; anchor: BranchAnchor; question: string; request: BranchRequest }
}

interface AgentDrafts {
  explain: ExplanationDraft
  branch: BranchDraft
  follow: BranchDraft
}

export interface AgentOutputs {
  explain: VibeExplanationBody
  branch: BranchResult
  follow: BranchResult
}

export type AgentKind = keyof AgentInputs

/** A run in flight, or a failed one waiting for the reader to retry or dismiss it. */
export type AgentTurn<K extends AgentKind = AgentKind> = {
  [P in K]: {
    readonly id: string
    readonly kind: P
    readonly input: AgentInputs[P]
    /** The reply as far as it has streamed. */
    readonly draft: AgentDrafts[P] | null
    readonly steps: ReadonlyArray<ChatAgentStep>
    readonly error: string | null
  }
}[K]

export interface AgentPrompt<K extends AgentKind> {
  id: string
  /** At most one turn per lock runs in a session. */
  lock: string
  kind: K
  /** The model and note scope the run keeps to its end; null fails the turn. */
  context: VibeRunContext | null
  input: AgentInputs[K]
  /** Receives the result of a run that was not cancelled, as the turn leaves the timeline. */
  commit: (output: AgentOutputs[K]) => void
}

interface ActiveRun {
  lock: string
  /** The note the run was started from. */
  taskId: string
  controller: AbortController
}

type Runner = typeof import('../../agents/vibeStudy/runVibeAgent')

interface Handlers<Draft> {
  onDraft: (draft: Draft) => void
  onStep: (step: ChatAgentStep) => void
}

const RUNS: {
  [K in AgentKind]: (
    runner: Runner,
    context: VibeRunContext,
    input: AgentInputs[K],
    handlers: Handlers<AgentDrafts[K]>,
    signal: AbortSignal,
  ) => Promise<AgentOutputs[K]>
} = {
  explain: (runner, context, _input, handlers, signal) => runner.explainNote(context, handlers, signal),
  branch: (runner, context, input, handlers, signal) =>
    runner.exploreBranch(context, input.request, handlers, signal),
  follow: (runner, context, input, handlers, signal) =>
    runner.exploreBranch(context, input.request, handlers, signal),
}

const IDLE: readonly AgentTurn[] = []

export function createVibeAgents() {
  const timelines = new Map<string, readonly AgentTurn[]>()
  /** Runs in flight per session, by turn id. */
  const running = new Map<string, Map<string, ActiveRun>>()
  const listeners = new Set<() => void>()
  let closed = false

  const publish = (session: string, turns: readonly AgentTurn[]) => {
    if (turns.length) timelines.set(session, turns)
    else timelines.delete(session)
    for (const listener of [...listeners]) listener()
  }
  const turnsOf = (session: string) => timelines.get(session) ?? IDLE
  const patch = (session: string, turnId: string, change: object) =>
    publish(
      session,
      turnsOf(session).map((turn) => (turn.id === turnId ? ({ ...turn, ...change } as AgentTurn) : turn)),
    )

  function open(session: string): HostObservable<readonly AgentTurn[]> {
    return {
      getSnapshot: () => turnsOf(session),
      subscribe: (listener) => {
        listeners.add(listener)
        return () => {
          listeners.delete(listener)
        }
      },
    }
  }

  /**
   * Returns the id of the turn that answers the request. A lock that is already running keeps its
   * turn, so a repeated request costs nothing. Null once closed.
   */
  function prompt<K extends AgentKind>(session: string, request: AgentPrompt<K>): string | null {
    const { id, lock, kind, context, input, commit } = request
    if (closed) return null
    const runs = running.get(session) ?? new Map<string, ActiveRun>()
    const held = [...runs].find(([, run]) => run.lock === lock)
    if (held) return held[0]
    const turn = {
      id,
      kind,
      input,
      draft: null,
      steps: [],
      error: context ? null : 'Choose a model for Vibe Study first.',
    } as unknown as AgentTurn
    const controller = new AbortController()
    if (context) {
      runs.set(id, { lock, taskId: context.scope.task_id, controller })
      running.set(session, runs)
    }
    publish(session, [...turnsOf(session).filter((item) => item.id !== id), turn])
    if (context) void execute(session, id, kind, context, input, commit, controller)
    return id
  }

  async function execute<K extends AgentKind>(
    session: string,
    turnId: string,
    kind: K,
    context: VibeRunContext,
    input: AgentInputs[K],
    commit: (output: AgentOutputs[K]) => void,
    controller: AbortController,
  ) {
    const { signal } = controller
    let steps: ReadonlyArray<ChatAgentStep> = []
    const finish = () => running.get(session)?.delete(turnId)
    try {
      // Loaded on the first run: the plugin, and so this module, is part of the first screen.
      const runner = await import('../../agents/vibeStudy/runVibeAgent')
      if (signal.aborted) return
      const output = await RUNS[kind](
        runner,
        context,
        input,
        {
          onDraft: (draft) => {
            if (!signal.aborted) patch(session, turnId, { draft })
          },
          onStep: (step) => {
            if (signal.aborted) return
            steps = upsertStep(steps, step)
            patch(session, turnId, { steps })
          },
        },
        signal,
      )
      if (signal.aborted) return
      // Committing and leaving the timeline happen together, so no render shows the reply twice.
      commit(output)
      finish()
      publish(
        session,
        turnsOf(session).filter((turn) => turn.id !== turnId),
      )
    } catch (failure) {
      if (signal.aborted) return
      finish()
      patch(session, turnId, { error: failure instanceof Error ? failure.message : String(failure) })
    }
  }

  /** Aborts and drops one turn of a session, or all of them. */
  function cancel(session: string, turnId?: string): void {
    const runs = running.get(session)
    for (const [id, run] of runs ?? []) {
      if (turnId !== undefined && id !== turnId) continue
      run.controller.abort()
      runs?.delete(id)
    }
    if (!timelines.has(session)) return
    publish(session, turnId === undefined ? IDLE : turnsOf(session).filter((turn) => turn.id !== turnId))
  }

  /** Stops everything a note started. A concept's session is shared, so its runs are told apart by their note. */
  function cancelNote(taskId: string): void {
    cancel(explainSession(taskId))
    cancel(treeSession('note', taskId))
    for (const [session, runs] of running)
      for (const [id, run] of runs) if (run.taskId === taskId) cancel(session, id)
  }

  function reset(): void {
    for (const session of new Set([...timelines.keys(), ...running.keys()])) cancel(session)
    running.clear()
  }

  return {
    open,
    prompt,
    cancel,
    cancelNote,
    reset,
    close() {
      closed = true
      reset()
    },
  }
}

export type VibeAgents = ReturnType<typeof createVibeAgents>
