import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AgentPrompt } from './vibeAgents'
import { explainSession, treeSession } from './vibeSessions'
import { createVibeRuntime, type VibeRuntime } from './vibeRuntime'
import { createVibeTestServer, type VibeTestServer } from './vibeTestServer'

const POINT = treeSession('point', 'point-1')
const branchPrompt = (taskId: string, id: string): AgentPrompt => ({
  id,
  lock: id,
  kind: 'branch',
  context: { model: 'm', scope: { kind: 'html_note', task_id: taskId, file_name: 'note.md' } as never },
  input: { parentId: null, anchor: { text: `${taskId}-${id}` } },
})
const explainPrompt = (taskId: string): AgentPrompt => ({
  id: 'explain',
  lock: 'explain',
  kind: 'explain',
  context: { model: 'm', scope: { kind: 'html_note', task_id: taskId, file_name: 'note.md' } as never },
  input: {},
})

let server: VibeTestServer
let runtime: VibeRuntime

const turnIds = (session: string) => runtime.agents.open(session).getSnapshot().map((turn) => turn.id)
const runningFor = (taskId: string) =>
  [...server.turns.values()].filter(
    (turn) => turn.task_id === taskId && (turn.status === 'running' || turn.status === 'queued'),
  )

async function start(taskId: string, session: string, prompt: AgentPrompt) {
  const before = runningFor(taskId).length
  runtime.agents.prompt(session, prompt)
  await vi.waitFor(() => expect(runningFor(taskId)).toHaveLength(before + 1))
  await vi.waitFor(() => expect(turnIds(session)).toContain(prompt.id))
}

const startAll = async (taskId: string) => {
  await start(taskId, explainSession(taskId), explainPrompt(taskId))
  await start(taskId, treeSession('note', taskId), branchPrompt(taskId, `${taskId}-branch`))
  await start(taskId, POINT, branchPrompt(taskId, `${taskId}-point`))
}

const outputFor = (kind: 'explain' | 'branch') =>
  kind === 'explain'
    ? ({ mode: 'draw', summary: 'done', diagram: null, steps: [], model: 'm' } as never)
    : ({ answer: 'done', diagram: null } as never)

function settleTask(taskId: string) {
  for (const turn of runningFor(taskId)) {
    server.settle(turn.id, { output: outputFor(turn.input.kind === 'explain' ? 'explain' : 'branch') })
  }
}

beforeEach(() => {
  server = createVibeTestServer()
  vi.stubGlobal('fetch', server.fetch)
  runtime = createVibeRuntime()
})

afterEach(() => {
  runtime.reset()
  server.reset()
  vi.unstubAllGlobals()
})

describe('forgetting a deleted note', () => {
  it('drops every run started from it, leaves the server turns, and ignores their late results', async () => {
    await startAll('a')
    runtime.documents.explanation('a')
    runtime.documents.tree('note', 'a')

    runtime.forgetNote('a')

    for (const session of [explainSession('a'), treeSession('note', 'a'), POINT]) expect(turnIds(session)).toEqual([])
    expect(server.calls('DELETE', /\/vibe-study\/turns/)).toHaveLength(0)
    expect(runningFor('a')).toHaveLength(3)

    settleTask('a')
    await new Promise((resolve) => setTimeout(() => resolve(undefined)))

    for (const session of [explainSession('a'), treeSession('note', 'a'), POINT]) expect(turnIds(session)).toEqual([])
    expect(server.calls('GET', /\/notes\/a\/explanation$/)).toHaveLength(0)
    expect(server.calls('GET', /\/notes\/a\/tree$/)).toHaveLength(0)
  })

  it('keeps the runs of other notes, also on a concept both study', async () => {
    await startAll('a')
    await startAll('b')

    runtime.forgetNote('a')

    expect(turnIds(explainSession('b'))).toEqual(['explain'])
    expect(turnIds(treeSession('note', 'b'))).toEqual(['b-branch'])
    expect(turnIds(POINT)).toEqual(['b-point'])
    expect(server.calls('DELETE', /\/vibe-study\/turns/)).toHaveLength(0)

    settleTask('b')
    await vi.waitFor(() => {
      expect(turnIds(explainSession('b'))).toEqual([])
      expect(turnIds(treeSession('note', 'b'))).toEqual([])
      expect(turnIds(POINT)).toEqual([])
    })
    expect(server.noteTrees.get('b')?.nodes.map((node) => node.id)).toEqual(['b-branch'])
    expect(server.pointTrees.get('point-1')?.nodes.map((node) => node.id)).toEqual(['b-point'])
  })

  it('drops its failed requests that wait for a retry', async () => {
    server.failNext('POST', /\/notes\/a\/turns$/, { status: 400, detail: 'offline' })
    runtime.agents.prompt(explainSession('a'), explainPrompt('a'))
    await vi.waitFor(() => expect(turnIds(explainSession('a'))).toEqual(['explain']))
    server.failNext('POST', /\/notes\/a\/turns$/, { status: 400, detail: 'offline' })
    runtime.agents.prompt(treeSession('note', 'a'), branchPrompt('a', 'a-branch'))
    const errors = () =>
      [explainSession('a'), treeSession('note', 'a')].flatMap((session) =>
        runtime.agents.open(session).getSnapshot().map((turn) => turn.error),
      )
    await vi.waitFor(() => expect(errors()).toEqual(['offline', 'offline']))

    runtime.forgetNote('a')

    expect(errors()).toEqual([])
  })
})
