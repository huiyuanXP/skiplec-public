import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { setAccountSession } from '../../lib/accountSession'
import { setAuthToken } from '../../services/api/client'
import type { StudyInput, StudyTurn, VibeRetellRecording } from '../../services/api/vibeStudyApi'
import { createVibeAgents, type AgentPrompt } from './vibeAgents'
import { explainSession, noteRetellId, retellSession, treeSession } from './vibeSessions'
import { createVibeTestServer, type VibeTestServer } from './vibeTestServer'

const { refreshKnowledge } = vi.hoisted(() => ({ refreshKnowledge: vi.fn() }))
vi.mock('../../hooks/useNoteSuggestions', () => ({ refreshKnowledge }))

const branchInput = (reply_id: string): Extract<StudyInput, { kind: 'branch' }> => ({
  kind: 'branch',
  point_id: null,
  reply_id,
  parent_id: null,
  anchor: { text: 'TLB', source: null, start: null, turn_id: null, reference: null },
  question: null,
})

const context = (taskId = 'task-a') => ({
  scope: { kind: 'html_note', task_id: taskId, file_name: 'note.md' } as never,
  model: 'model-a',
})

const turnDto = (overrides: Partial<StudyTurn> = {}): StudyTurn => ({
  id: 'remote',
  task_id: 'task-a',
  status: 'running',
  lost: false,
  scope: { kind: 'html_note', task_id: 'task-a', file_name: 'note.md' },
  model: 'model-a',
  provider: null,
  thinking: null,
  input: branchInput('server-reply'),
  error: null,
  error_kind: null,
  save_error: null,
  output: null,
  ...overrides,
})

const session = treeSession('note', 'task-a')
const stopOf = (turnId: string) => server.calls('DELETE', new RegExp(`/vibe-study/turns/${turnId}$`))

function branchPrompt(id = 'mine'): AgentPrompt {
  return {
    id,
    lock: 'lock',
    kind: 'branch',
    context: context(),
    input: { parentId: null, anchor: { text: 'TLB' } },
  }
}

let server: VibeTestServer
let agentsList: Array<ReturnType<typeof createVibeAgents>> = []

function makeAgents(stored = vi.fn().mockResolvedValue(undefined)) {
  const agents = createVibeAgents(stored)
  agentsList.push(agents)
  return { agents, stored }
}

beforeEach(() => {
  server = createVibeTestServer()
  agentsList = []
  refreshKnowledge.mockReset()
  vi.stubGlobal('fetch', server.fetch)
})

afterEach(() => {
  for (const agents of agentsList) agents.reset()
  server.reset()
  vi.unstubAllGlobals()
  setAuthToken(null)
  setAccountSession(null)
})

describe('Vibe Study agents', () => {
  it('attaches a fresh runtime to a running turn and builds its draft from the stored events', async () => {
    server.addTurn({
      id: 'turn-1',
      task_id: 'task-a',
      input: branchInput('reply-1'),
      events: [
        { type: 'step', step: { kind: 'note', id: 'read', text: 'Checking' } },
        { type: 'text', delta: 'So far' },
      ],
    })
    const { agents } = makeAgents()

    await agents.sync()

    await vi.waitFor(() => {
      const [turn] = agents.open(session).getSnapshot()
      expect(turn).toMatchObject({
        id: 'reply-1',
        turnId: 'turn-1',
        kind: 'branch',
        draft: { answer: 'So far' },
      })
      expect(turn.steps).toEqual([expect.objectContaining({ id: 'read' })])
    })
    expect(server.calls('GET', /\/agent\/turns\/turn-1\/events$/)[0].search.get('after')).toBe('0')
  })

  it('uses the id and reply id of the turn the server joined from another tab', async () => {
    server.addTurn({ id: 'remote', task_id: 'task-a', input: branchInput('server-reply') })
    const { agents } = makeAgents()

    agents.prompt(session, branchPrompt())

    await vi.waitFor(() => {
      expect(agents.open(session).getSnapshot().map((turn) => [turn.id, turn.turnId])).toEqual([
        ['server-reply', 'remote'],
      ])
    })
    expect(server.calls('GET', /\/agent\/turns\/remote\/events$/)).toHaveLength(1)
    expect(server.calls('GET', /\/agent\/turns\/mine\/events$/)).toHaveLength(0)
  })

  it('stops the returned turn when the learner cancels before submission answers', async () => {
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    server.override('POST', /\/vibe-study\/notes\/task-a\/turns$/, async (request) => {
      await gate
      const start = request.body as { input: StudyInput }
      return Response.json(turnDto({ id: 'remote', input: start.input }), { status: 201 })
    })
    const { agents } = makeAgents()

    agents.prompt(session, branchPrompt())
    await vi.waitFor(() => expect(server.calls('POST', /\/vibe-study\/notes\/task-a\/turns$/)).toHaveLength(1))
    agents.cancel(session)
    expect(server.calls('DELETE', /\/vibe-study\/turns\//)).toHaveLength(0)

    release()

    await vi.waitFor(() => expect(server.calls('DELETE', /\/vibe-study\/turns\/remote$/)).toHaveLength(1))
    expect(agents.open(session).getSnapshot()).toEqual([])
  })

  it('keeps the newer state when an older list response arrives late', async () => {
    const staleTurn = turnDto({ id: 'old', input: branchInput('old-reply') })
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    let first = true
    server.override('GET', /\/vibe-study\/turns$/, async () => {
      if (!first) return undefined
      first = false
      await gate
      return Response.json({ turns: [staleTurn] })
    })
    const { agents } = makeAgents()

    const older = agents.sync()
    await vi.waitFor(() => expect(server.calls('GET', /\/vibe-study\/turns$/)).toHaveLength(1))
    await agents.sync()
    release()
    await older

    expect(agents.open(session).getSnapshot()).toEqual([])
    expect(server.calls('GET', /\/agent\/turns\/old\/events$/)).toHaveLength(0)
  })

  it('clears the local account state without stopping server turns', async () => {
    server.addTurn({ id: 'running', task_id: 'task-a', input: branchInput('reply-1') })
    const { agents } = makeAgents()
    await agents.sync()
    await vi.waitFor(() => expect(agents.open(session).getSnapshot()).toHaveLength(1))

    agents.reset()

    expect(agents.open(session).getSnapshot()).toEqual([])
    expect(server.turns.get('running')?.status).toBe('running')
    expect(server.calls('DELETE', /\/vibe-study\/turns/)).toHaveLength(0)
  })

  it('stops every server turn when the plugin is disposed, using the current token', async () => {
    setAuthToken('token-a')
    const { agents } = makeAgents()

    agents.close()

    await vi.waitFor(() => expect(server.calls('DELETE', /\/vibe-study\/turns$/)).toHaveLength(1))
    expect(server.calls('DELETE', /\/vibe-study\/turns$/)[0].authorization).toBe('Bearer token-a')
    expect(agents.prompt(explainSession('task-a'), {
      id: 'explain',
      lock: 'explain',
      kind: 'explain',
      context: context(),
      input: {},
    })).toBeNull()
  })

  it('keeps a run without a chosen model through syncs triggered by other tabs', async () => {
    const channels: Array<{ onmessage: ((event: MessageEvent) => void) | null }> = []
    vi.stubGlobal(
      'BroadcastChannel',
      class {
        onmessage: ((event: MessageEvent) => void) | null = null
        constructor() {
          channels.push(this)
        }
        close() {}
        postMessage() {}
      },
    )
    const { agents } = makeAgents()
    agents.prompt(session, { ...branchPrompt(), context: null })
    const [run] = agents.open(session).getSnapshot()
    expect(run.error).toBe('Choose a model for Vibe Study first.')

    await agents.sync()

    expect(agents.open(session).getSnapshot()).toEqual([
      expect.objectContaining({ id: 'mine', error: 'Choose a model for Vibe Study first.' }),
    ])
    expect(channels).toHaveLength(1)
    const reads = server.calls('GET', /\/vibe-study\/turns$/).length
    channels[0].onmessage?.(new MessageEvent('message'))

    await vi.waitFor(() => expect(server.calls('GET', /\/vibe-study\/turns$/)).toHaveLength(reads + 1))
    await agents.sync()
    expect(agents.open(session).getSnapshot()).toHaveLength(1)
    expect(server.calls('POST', /\/vibe-study\/notes\/task-a\/turns$/)).toHaveLength(0)
  })

  it.each([
    ['a network error', 'offline' as const],
    ['a server error', { status: 503, detail: 'Service Unavailable' }],
  ])('resends a stop that failed with %s once the connection returns', async (_cause, failure) => {
    server.addTurn({ id: 'turn-1', task_id: 'task-a', input: branchInput('reply-1') })
    const { agents } = makeAgents()
    await agents.sync()
    await vi.waitFor(() => expect(agents.open(session).getSnapshot()).toHaveLength(1))
    const restore = server.failWhile('DELETE', /\/vibe-study\/turns\//, failure)
    agents.cancel(session)
    await vi.waitFor(() => expect(stopOf('turn-1')).toHaveLength(1))
    expect(agents.open(session).getSnapshot()).toEqual([])

    window.dispatchEvent(new Event('online'))

    await vi.waitFor(() => expect(stopOf('turn-1').length).toBeGreaterThan(1))
    expect(agents.open(session).getSnapshot()).toEqual([])
    restore()
    window.dispatchEvent(new Event('online'))
    await vi.waitFor(() => expect(server.turns.get('turn-1')?.status).toBe('stopped'))
    expect(agents.open(session).getSnapshot()).toEqual([])
  })

  it.each(['reset', 'close'])('drops a stop that has not reached the server on %s', async (how) => {
    server.addTurn({ id: 'turn-1', task_id: 'task-a', input: branchInput('reply-1') })
    const { agents } = makeAgents()
    await agents.sync()
    await vi.waitFor(() => expect(agents.open(session).getSnapshot()).toHaveLength(1))
    const restore = server.failWhile('DELETE', /\/vibe-study\/turns\//, 'offline')
    agents.cancel(session)
    await vi.waitFor(() => expect(stopOf('turn-1')).toHaveLength(1))
    window.dispatchEvent(new Event('online'))
    await vi.waitFor(() => expect(stopOf('turn-1').length).toBeGreaterThan(1))

    agents[how]()

    if (how === 'close') await vi.waitFor(() => expect(server.calls('DELETE', /\/vibe-study\/turns$/)).toHaveLength(1))
    const count = stopOf('turn-1').length
    restore()
    window.dispatchEvent(new Event('online'))
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(stopOf('turn-1')).toHaveLength(count)
  })
})

describe('retelling results and knowledge highlights', () => {
  const retellEntry = {
    id: 'entry-1',
    created_at: '2026-01-01T00:00:00Z',
    mode: 'retell' as const,
    retelling: 'My words',
    stem: '',
    reference: 'The TLB is a translation cache.',
    verdict: { correct: true, error_cause: null, feedback: 'Well put.' },
  }
  const retellOutput = (recording: VibeRetellRecording) => ({ entry: retellEntry, recording })

  function retellPrompt(): AgentPrompt {
    return {
      id: 'retell',
      lock: 'retell',
      kind: 'retell',
      context: context(),
      input: {
        mode: 'retell',
        target: { kind: 'explanation', created_at: '2026-01-01T00:00:00Z' },
        retelling: 'My words',
        language: 'en',
      },
    }
  }

  async function settleRetell(recording: VibeRetellRecording) {
    const { agents } = makeAgents()
    const retellId = noteRetellId('task-a')
    const session = retellSession(retellId)
    agents.prompt(session, retellPrompt())
    const [turn] = agents.open(session).getSnapshot()
    await vi.waitFor(() => expect(server.turns.has(turn.turnId)).toBe(true))
    server.settle(turn.turnId, { output: retellOutput(recording) })
    await vi.waitFor(() => expect(agents.open(session).getSnapshot()).toEqual([]))
  }

  it('refreshes open notes when the retelling is recorded on knowledge points', async () => {
    await settleRetell({ kind: 'recorded', count: 1 })

    expect(refreshKnowledge).toHaveBeenCalledTimes(1)
  })

  it.each(['already', 'none', 'failed'] as const)('leaves open notes alone when the retelling is %s', async (kind) => {
    await settleRetell({ kind, count: 0 })

    expect(refreshKnowledge).not.toHaveBeenCalled()
  })
})
