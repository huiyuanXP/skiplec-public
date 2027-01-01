import type { HostObservable } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { BranchDraft, ExplanationDraft } from '../../../agents/vibeStudy/format.ts'
import { refreshKnowledge } from '../../hooks/useNoteSuggestions'
import { agentProviderFailure } from '../../lib/providerErrors'
import { randomUuid } from '../../lib/uuid'
import { followTurn, submitTurn, type TurnSnapshot } from '../../services/agentTurns'
import { apiService, type ChatAgentStep, type ChatResourceScope, type ProviderName } from '../../services/api'
import { ApiError } from '../../services/api/client'
import type {
  BranchResult,
  StudyInput,
  StudyTurn,
  VibeAnchorSource,
  VibeExplanationBody,
  VibeRetellEntry,
  VibeRetellRecording,
} from '../../services/api/vibeStudyApi'
import { explainSession, noteScoped, retellSession, taskFromSession, treeSession } from './vibeSessions'

export interface VibeRunContext {
  scope: ChatResourceScope
  model: string
  provider?: ProviderName
  thinking?: string
}

export interface BranchAnchor {
  text: string
  source?: VibeAnchorSource
  start?: number
  reference?: string
  turnId?: string
}

export interface AgentInputs {
  explain: Record<string, never>
  branch: { parentId: string | null; anchor: BranchAnchor; question?: string }
  follow: { cardId: string; question: string }
  retell: Omit<Extract<StudyInput, { kind: 'retell' }>, 'kind'>
}

interface AgentDrafts {
  explain: ExplanationDraft
  branch: BranchDraft
  follow: BranchDraft
  retell: null
}

export interface AgentOutputs {
  explain: VibeExplanationBody
  branch: BranchResult
  follow: BranchResult
  retell: { entry: VibeRetellEntry; recording: VibeRetellRecording | null }
}

export type AgentKind = keyof AgentInputs

export type AgentTurn<K extends AgentKind = AgentKind> = {
  [P in K]: {
    readonly id: string
    readonly turnId: string
    readonly taskId: string
    readonly kind: P
    readonly input: AgentInputs[P]
    readonly context: VibeRunContext | null
    readonly draft: AgentDrafts[P] | null
    readonly steps: ReadonlyArray<ChatAgentStep>
    readonly error: string | null
    readonly unsaved: boolean
    readonly output: AgentOutputs[P] | null
  }
}[K]

export type AgentPrompt<K extends AgentKind = AgentKind> = {
  [P in K]: {
    id: string
    lock: string
    kind: P
    context: VibeRunContext | null
    input: AgentInputs[P]
  }
}[K]

const POINT_PREFIX = treeSession('point', '')

function studyInput(session: string, request: AgentPrompt): StudyInput {
  const point_id = session.startsWith(POINT_PREFIX) ? session.slice(POINT_PREFIX.length) : null
  const { id: reply_id, kind, input } = request
  switch (kind) {
    case 'explain':
      return { kind }
    case 'retell':
      return { kind, ...input }
    case 'follow':
      return { kind, point_id, reply_id, card_id: input.cardId, question: input.question }
    case 'branch': {
      const { text, source, start, turnId, reference } = input.anchor
      return {
        kind,
        point_id,
        reply_id,
        parent_id: input.parentId,
        question: input.question ?? null,
        anchor: {
          text,
          source: source ?? null,
          start: start ?? null,
          turn_id: turnId ?? null,
          reference: reference ?? null,
        },
      }
    }
  }
}

function sessionOf({ task_id, input }: StudyTurn) {
  if (input.kind === 'explain') return explainSession(task_id)
  if (input.kind === 'retell') {
    const { target } = input
    return retellSession(noteScoped(task_id, target.kind === 'explanation' ? 'note' : target.reply_id))
  }
  return input.point_id === null ? treeSession('note', task_id) : treeSession('point', input.point_id)
}

function fromServer({ input, task_id: taskId, id: turnId, scope, model, provider, thinking }: StudyTurn): AgentTurn {
  const context: VibeRunContext = {
    scope,
    model,
    provider: provider ?? undefined,
    thinking: thinking ?? undefined,
  }
  const base = { turnId, taskId, context, steps: [], draft: null, error: null, output: null, unsaved: false }
  switch (input.kind) {
    case 'explain':
      return { ...base, id: 'explain', kind: 'explain', input: {} }
    case 'retell': {
      const { kind, ...retell } = input
      return { ...base, id: 'retell', kind, input: retell }
    }
    case 'follow':
      return {
        ...base,
        id: input.reply_id,
        kind: 'follow',
        input: { cardId: input.card_id, question: input.question },
      }
    case 'branch': {
      const { text, source, start, turn_id, reference } = input.anchor
      const anchor = {
        text,
        source: source ?? undefined,
        start: start ?? undefined,
        turnId: turn_id ?? undefined,
        reference: reference ?? undefined,
      }
      return {
        ...base,
        id: input.reply_id,
        kind: 'branch',
        input: { parentId: input.parent_id, question: input.question ?? undefined, anchor },
      }
    }
  }
}

function lockOf(turn: AgentTurn) {
  if (turn.kind === 'follow') return turn.input.cardId
  if (turn.kind !== 'branch') return turn.kind
  const {
    parentId,
    anchor: { text, source, turnId, start },
    question,
  } = turn.input
  return JSON.stringify([JSON.stringify([parentId, text, source, turnId, start]), question])
}

const insufficient = (kind: AgentKind) =>
  kind === 'retell'
    ? 'Your balance is too low to check this. Top up and try again.'
    : 'Insufficient token balance for this request'

function failureMessage(kind: AgentKind, error: unknown) {
  if (error instanceof ApiError) {
    if (error.statusCode === 402) return insufficient(kind)
    if (kind === 'retell' && !agentProviderFailure(error)) {
      if (error.statusCode === 409) return 'This content changed or was removed. Reopen it and try again.'
      if (error.statusCode === 502) return 'The model could not judge this. Try again or pick another model.'
      if (error.statusCode === 504) return 'The model took too long to answer. Try again.'
    }
  }
  return error instanceof Error ? error.message : String(error)
}

interface Run {
  session: string
  lock: string
  turn: AgentTurn
  phase: 'submitting' | 'unconfirmed' | 'checking' | 'following' | 'idle' | 'saving' | 'storing' | 'cancelling'
  controller: AbortController
  pending?: Promise<void>
  resumeStop?: () => void
}

const unconfirmed = (run: Run) => run.phase === 'unconfirmed' || run.phase === 'checking'
const canRetry = (run: Run) => run.phase === 'idle' || unconfirmed(run)

function retryableStop(error: unknown) {
  if (error instanceof ApiError) return error.statusCode >= 500
  return error instanceof TypeError || (error instanceof DOMException && error.name === 'NetworkError')
}

const IDLE: readonly AgentTurn[] = []

/** The plugin owns the subscriptions, so the panel can unmount while a turn is in progress. */
export function createVibeAgents(stored: (session: string, turn: AgentTurn) => Promise<void>) {
  const runs = new Set<Run>()
  const timelines = new Map<string, readonly AgentTurn[]>()
  const listeners = new Set<() => void>()
  let closed = false
  let ready = false
  let reading: { forgotten: Set<string> } | undefined
  let listening = false
  let channel: BroadcastChannel | undefined
  let retry: ReturnType<typeof setTimeout> | undefined

  function subscribe(listener: () => void) {
    listeners.add(listener)
    return () => listeners.delete(listener)
  }

  function emit() {
    for (const listener of [...listeners]) listener()
  }

  function open(session: string): HostObservable<readonly AgentTurn[]> {
    return { getSnapshot: () => timelines.get(session) ?? IDLE, subscribe }
  }

  const synced: HostObservable<boolean> = { getSnapshot: () => ready, subscribe }

  function publish(session: string) {
    const turns = [...runs]
      .filter((run) => run.session === session && run.phase !== 'cancelling')
      .map((run) => run.turn)
    if (turns.length) timelines.set(session, turns)
    else timelines.delete(session)
    emit()
  }

  function remove(run: Run) {
    if (!runs.delete(run)) return
    run.controller.abort()
    publish(run.session)
  }

  function fail(run: Run, error: unknown) {
    if (!runs.has(run) || run.phase === 'cancelling') return
    run.phase = run.phase === 'submitting' ? 'unconfirmed' : 'idle'
    run.turn = { ...run.turn, error: failureMessage(run.turn.kind, error) }
    publish(run.session)
  }

  async function finish(run: Run) {
    run.phase = 'storing'
    try {
      // Keep the draft visible until the document has the stored answer.
      await stored(run.session, run.turn)
      if (run.phase === 'storing') remove(run)
    } catch (error) {
      fail(run, error)
    }
  }

  function settle(
    run: Run,
    result: Pick<StudyTurn, 'status' | 'error' | 'error_kind' | 'save_error' | 'lost' | 'output'>,
  ) {
    run.turn = { ...run.turn, output: result.output } as AgentTurn
    if (run.turn.kind === 'retell') {
      const output = result.output as AgentOutputs['retell'] | null
      // Recorded answers change mastery, so the open notes highlight the new state at once.
      if (output?.recording?.kind === 'recorded') refreshKnowledge()
    }
    if (result.status === 'failed') {
      fail(
        run,
        result.error_kind === 'insufficient_tokens'
          ? insufficient(run.turn.kind)
          : result.error || 'Try again in a moment.',
      )
      if (result.lost && retry === undefined) {
        retry = setTimeout(() => {
          retry = undefined
          void sync()
        }, 4_000)
      }
    } else if (result.status === 'completed' && result.save_error) {
      run.turn = { ...run.turn, unsaved: true }
      fail(run, result.save_error)
    } else {
      void finish(run)
    }
  }

  async function follow(run: Run) {
    const { signal } = run.controller
    function confirm() {
      if (run.phase !== 'checking') return
      run.phase = 'following'
      run.turn = { ...run.turn, error: null }
    }
    let latest: TurnSnapshot
    async function onUpdate(snapshot: TurnSnapshot) {
      confirm()
      latest = snapshot
      const { content, steps } = snapshot
      const { kind } = run.turn
      const current = () => !signal.aborted && run.phase === 'following' && latest === snapshot
      try {
        // A rewrite can reset the text while the parser is still loading.
        const format = content && kind !== 'retell' ? await import('../../../agents/vibeStudy/format.ts') : null
        if (!current()) return
        const draft = !format
          ? null
          : kind === 'explain'
            ? format.parseExplanation(content)
            : format.parseBranch(content)
        run.turn = { ...run.turn, draft, steps } as AgentTurn
        publish(run.session)
      } catch (error) {
        if (current()) fail(run, error)
      }
    }

    try {
      const result = await followTurn(run.turn.turnId, { signal, onUpdate })
      if (signal.aborted) return
      if (!result) {
        if (run.phase === 'checking') {
          run.phase = 'unconfirmed'
          return
        }
        return finish(run)
      }
      confirm()
      run.turn = { ...run.turn, steps: result.steps }
      settle(run, {
        status: result.status,
        lost: result.lost,
        error: result.error ?? null,
        error_kind: result.errorKind ?? null,
        save_error: result.saveError ?? null,
        output: (result.meta.output as StudyTurn['output']) ?? null,
      })
    } catch (error) {
      if (signal.aborted) return
      if (run.phase === 'checking') run.phase = 'unconfirmed'
      else fail(run, error)
    }
  }

  function accept(item: StudyTurn, pending?: Run) {
    const session = sessionOf(item)
    const turn = fromServer(item)
    const lock = pending?.lock ?? lockOf(turn)
    const existing = [...runs].find((run) => {
      if (run === pending) return false
      if (run.turn.turnId === turn.turnId) return true
      if (pending && run.phase === 'cancelling') return false
      return run.session === session && (run.turn.id === turn.id || run.lock === lock)
    })
    if (pending) runs.delete(pending)
    // Only the exact turn id confirms a local submission.
    const confirms = existing && unconfirmed(existing) && existing.turn.turnId === item.id
    if (existing && existing.phase !== 'idle' && !confirms) {
      if (pending) publish(pending.session)
      return
    }
    if (existing) {
      existing.controller.abort()
      runs.delete(existing)
    }
    const run: Run = { session, turn, lock, controller: new AbortController(), phase: 'following' }
    runs.add(run)
    if (item.status === 'queued' || item.status === 'running') {
      publish(session)
      void follow(run)
    } else {
      if (existing?.turn.turnId === item.id) {
        const context = existing.turn.error ? (existing.turn.context ?? turn.context) : turn.context
        run.turn = { ...turn, context, steps: existing.turn.steps, draft: existing.turn.draft } as AgentTurn
      }
      // A submission answered with a saved result stays on screen as submitted until its document is read.
      settle(run, item)
    }
  }

  async function drop(run: Run, submitting?: Promise<void>) {
    // A joined turn gets its server id in the submission response.
    if (submitting) await submitting
    if (run.phase !== 'cancelling') return
    const { signal } = run.controller
    let delay = 500
    while (!signal.aborted) {
      try {
        await apiService.dropVibeTurn(run.turn.turnId)
        if (runs.has(run)) channel?.postMessage(null)
        break
      } catch (error) {
        if (signal.aborted) return
        if (!retryableStop(error)) {
          console.warn('Could not stop the Vibe Study turn', error)
          break
        }
        await new Promise<void>((resolve) => {
          const resume = () => {
            clearTimeout(timer)
            signal.removeEventListener('abort', resume)
            run.resumeStop = undefined
            resolve()
          }
          const timer = setTimeout(resume, delay)
          run.resumeStop = resume
          signal.addEventListener('abort', resume)
        })
        delay = Math.min(delay * 2, 5_000)
      }
    }
    remove(run)
  }

  async function submit(
    run: Run,
    context: VibeRunContext,
    input: StudyInput,
    stops: Promise<void>[],
    previous?: AgentTurn,
  ) {
    if (stops.length) {
      await Promise.all(stops)
      if (!runs.has(run)) return
      if (run.phase === 'cancelling') return remove(run)
    }
    const { turnId, taskId } = run.turn
    const { scope, provider, model, thinking } = context
    const body = { turn_id: turnId, scope, provider: provider ?? null, model, thinking: thinking ?? null, input }
    try {
      const item = await submitTurn(
        (signal) => apiService.startVibeTurn(taskId, body, { signal }),
        run.controller.signal,
      )
      if (!runs.has(run)) return
      // The server saved the previous answer before starting this turn, even if we stop it now.
      if (previous) {
        void stored(run.session, previous).catch((error) => console.warn('Could not reload the saved answer', error))
      }
      if (run.phase === 'cancelling') run.turn = fromServer(item)
      else accept(item, run)
      channel?.postMessage(null)
    } catch (error) {
      if (!runs.has(run)) return
      if (previous && error instanceof ApiError && error.statusCode === 503) {
        run.turn = previous
        run.phase = 'idle'
      }
      fail(run, error)
    }
  }

  function chooseSource(source: { model: string; provider?: ProviderName; thinking?: string }) {
    const sessions = new Set<string>()
    for (const run of runs) {
      const { turn } = run
      if (!canRetry(run) || !turn.error || turn.unsaved || !turn.context) continue
      run.turn = {
        ...turn,
        context: {
          scope: turn.context.scope,
          model: source.model,
          provider: source.provider,
          thinking: source.thinking,
        },
      } as AgentTurn
      sessions.add(run.session)
    }
    for (const session of sessions) publish(session)
  }

  function prompt(session: string, request: AgentPrompt): string | null {
    if (closed) return null
    const { id, lock, kind, context, input } = request
    const stops: Promise<void>[] = []
    let previous: AgentTurn | undefined
    for (const run of runs) {
      if (run.session !== session || (run.lock !== lock && run.turn.id !== id)) continue
      if (run.phase === 'cancelling') {
        if (run.pending) stops.push(run.pending)
        continue
      }
      if (!canRetry(run)) return run.turn.id
      if (run.turn.unsaved && kind !== 'retell') previous = run.turn
      run.controller.abort()
      runs.delete(run)
    }
    const turn = {
      id,
      kind,
      input,
      turnId: randomUuid(),
      taskId: context?.scope.task_id ?? taskFromSession(session),
      context,
      draft: null,
      steps: [],
      output: null,
      unsaved: false,
      error: context ? null : 'Choose a model for Vibe Study first.',
    } as AgentTurn
    const run: Run = {
      session,
      lock,
      turn,
      controller: new AbortController(),
      phase: context ? 'submitting' : 'unconfirmed',
    }
    runs.add(run)
    if (context) run.pending = submit(run, context, studyInput(session, request), stops, previous)
    publish(session)
    return id
  }

  function save(session: string, id: string) {
    const run = [...runs].find((run) => run.session === session && run.turn.id === id && run.phase === 'idle')
    if (!run?.turn.unsaved) return
    run.phase = 'saving'
    void apiService
      .saveVibeTurn(run.turn.turnId)
      .then((item) => {
        if (run.phase !== 'saving' || !runs.has(run)) return
        channel?.postMessage(null)
        run.turn = fromServer(item)
        settle(run, item)
      })
      .catch((error) => {
        if (run.phase !== 'saving' || !runs.has(run)) return
        // Another tab saved it already, which removed the turn.
        if (error instanceof ApiError && error.statusCode === 404) return finish(run)
        fail(run, error)
      })
  }

  function cancel(session: string, id?: string) {
    for (const run of runs) {
      if (run.session !== session || (id !== undefined && run.turn.id !== id) || run.phase === 'cancelling') continue
      const submitting = run.phase === 'submitting'
      run.phase = 'cancelling'
      if (!submitting) {
        run.controller.abort()
        run.controller = new AbortController()
      }
      listen()
      run.pending = drop(run, submitting ? run.pending : undefined)
    }
    publish(session)
  }

  function onVisible() {
    if (document.visibilityState === 'visible') void sync()
  }

  function listen() {
    if (listening) return
    listening = true
    window.addEventListener('online', sync)
    document.addEventListener('visibilitychange', onVisible)
    if (typeof BroadcastChannel !== 'undefined') {
      channel = new BroadcastChannel('skiplec-vibe-turns')
      channel.onmessage = sync
    }
  }

  async function sync() {
    if (closed) return
    listen()
    for (const run of runs) run.resumeStop?.()
    const read = { forgotten: new Set<string>() }
    reading = read
    // A submission or stream can settle while this list is in flight. Its result is newer.
    const known = new Map([...runs].map((run) => [run.turn.turnId, run]))
    const idle = new Map([...runs].filter(canRetry).map((run) => [run, run.turn]))
    try {
      const { turns } = await apiService.listVibeTurns()
      if (read !== reading) return
      const openIds = new Set(turns.map((item) => item.id))
      for (const item of turns) {
        const run = known.get(item.id)
        if (read.forgotten.has(item.task_id)) continue
        if (run && (idle.get(run) !== run.turn || !runs.has(run) || !canRetry(run))) continue
        accept(item)
      }
      const reads: Promise<void>[] = []
      for (const [run, turn] of idle) {
        if (!runs.has(run) || run.turn !== turn || openIds.has(turn.turnId)) continue
        if (run.phase === 'idle') reads.push(finish(run))
        else if (run.phase === 'unconfirmed') {
          // A completed turn can already be absent from the list when its POST response was lost.
          run.phase = 'checking'
          void follow(run)
        }
      }
      await Promise.all(reads)
    } catch (error) {
      if (read === reading) console.warn('Could not read Vibe Study turns', error)
    } finally {
      if (read === reading) {
        reading = undefined
        if (!ready) {
          ready = true
          emit()
        }
      }
    }
  }

  function forgetNote(taskId: string) {
    reading?.forgotten.add(taskId)
    for (const run of runs) if (run.turn.taskId === taskId) remove(run)
  }

  function reset() {
    reading = undefined
    ready = false
    if (listening) {
      window.removeEventListener('online', sync)
      document.removeEventListener('visibilitychange', onVisible)
      channel?.close()
      channel = undefined
      listening = false
    }
    clearTimeout(retry)
    retry = undefined
    for (const run of runs) run.controller.abort()
    runs.clear()
    timelines.clear()
    emit()
  }

  return {
    open,
    synced,
    sync,
    prompt,
    chooseSource,
    save,
    cancel,
    forgetNote,
    reset,
    close() {
      closed = true
      reset()
      void apiService.stopVibeTurns().catch(() => undefined)
    },
  }
}

export type VibeAgents = ReturnType<typeof createVibeAgents>
