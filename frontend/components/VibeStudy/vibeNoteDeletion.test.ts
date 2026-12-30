import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { AgentInputs, AgentKind } from './vibeAgents'
import { explainSession, treeSession } from './vibeDocuments'
import { createVibeRuntime, type VibeRuntime } from './vibeRuntime'

const agent = vi.hoisted(() => ({ explainNote: vi.fn(), exploreBranch: vi.fn() }))

vi.mock('../../services/api', () => ({ apiService: {}, ApiError: class extends Error {} }))
vi.mock('../../agents/vibeStudy/runVibeAgent', () => agent)

/** A model run the test finishes or fails by hand. */
interface Run {
  signal: AbortSignal
  resolve: (value: unknown) => void
  reject: (failure: Error) => void
}

const POINT = treeSession('point', 'point-1')

let runtime: VibeRuntime
/** Runs by the note they were started from, in the order they were started. */
let runs: Record<string, Run[]>

beforeEach(() => {
  vi.clearAllMocks()
  runtime = createVibeRuntime()
  runs = { a: [], b: [] }
  const hold = (context: { scope: { task_id: string } }, signal: AbortSignal) =>
    new Promise((resolve, reject) => runs[context.scope.task_id].push({ signal, resolve, reject }))
  agent.explainNote.mockImplementation((context, _handlers, signal) => hold(context, signal))
  agent.exploreBranch.mockImplementation((context, _input, _handlers, signal) => hold(context, signal))
})

/**
 * Starts a run from a note and returns its commit once the model has been asked. One at a time:
 * Vitest gives the real module to an import made while the mocked one is still loading.
 */
async function start(taskId: string, session: string, id: string, kind: AgentKind = 'branch') {
  const commit = vi.fn()
  const before = runs[taskId].length
  runtime.agents.prompt(session, {
    id,
    lock: id,
    kind,
    context: { model: 'm', scope: { kind: 'html_note', task_id: taskId, file_name: 'note.md' } } as never,
    input: {} as AgentInputs[AgentKind],
    commit,
  })
  await vi.waitFor(() => expect(runs[taskId]).toHaveLength(before + 1))
  return commit
}
const startAll = async (taskId: string) => [
  await start(taskId, explainSession(taskId), 'explain', 'explain'),
  await start(taskId, treeSession('note', taskId), `${taskId}-branch`),
  await start(taskId, POINT, `${taskId}-point`),
]
const turnIds = (session: string) => runtime.agents.open(session).getSnapshot().map((turn) => turn.id)

describe('forgetting a deleted note', () => {
  it('stops every run started from it and ignores their late results', async () => {
    const commits = await startAll('a')

    runtime.forgetNote('a')

    expect(runs.a.map((run) => run.signal.aborted)).toEqual([true, true, true])
    for (const session of [explainSession('a'), treeSession('note', 'a'), POINT]) expect(turnIds(session)).toEqual([])
    for (const run of runs.a) run.resolve({ answer: 'late' })
    await new Promise((resolve) => setTimeout(resolve))
    for (const commit of commits) expect(commit).not.toHaveBeenCalled()
  })

  it('keeps the runs of other notes, also on a concept both study', async () => {
    await startAll('a')
    const commits = await startAll('b')

    runtime.forgetNote('a')

    expect(runs.b.map((run) => run.signal.aborted)).toEqual([false, false, false])
    expect(turnIds(explainSession('b'))).toEqual(['explain'])
    expect(turnIds(treeSession('note', 'b'))).toEqual(['b-branch'])
    expect(turnIds(POINT)).toEqual(['b-point'])
    for (const run of runs.b) run.resolve({ answer: 'done' })
    await vi.waitFor(() => {
      for (const commit of commits) expect(commit).toHaveBeenCalledTimes(1)
    })
  })

  it('drops its failed requests that wait for a retry', async () => {
    await start('a', explainSession('a'), 'explain', 'explain')
    await start('a', treeSession('note', 'a'), 'a-branch')
    for (const run of runs.a) run.reject(new Error('offline'))
    const errors = () =>
      [explainSession('a'), treeSession('note', 'a')].flatMap((session) =>
        runtime.agents.open(session).getSnapshot().map((turn) => turn.error),
      )
    await vi.waitFor(() => expect(errors()).toEqual(['offline', 'offline']))

    runtime.forgetNote('a')

    expect(errors()).toEqual([])
  })
})
