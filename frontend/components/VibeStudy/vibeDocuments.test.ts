import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type {
  VibeBranchNode,
  VibeExplanation,
  VibeRetellEntry,
  VibeRetellTarget,
} from '../../services/api/vibeStudyApi'
import { createVibeDocuments, retellTargetKey, type AskedRequest } from './vibeDocuments'
import { explainSession, noteScoped, retellSession, treeSession } from './vibeSessions'
import { createVibeTestServer, type VibeTestServer } from './vibeTestServer'

const card = (id: string, parent: string | null = null, followUps: VibeBranchNode['follow_ups'] = []): VibeBranchNode => ({
  id,
  parent_id: parent,
  anchor_text: id,
  answer: `About ${id}`,
  diagram: null,
  model: 'm',
  created_at: '2026-12-10T00:00:00Z',
  ...(followUps.length ? { follow_ups: followUps } : {}),
})

const explanation = (summary: string): VibeExplanation => ({
  mode: 'draw',
  summary,
  diagram: null,
  steps: [],
  model: 'm',
  created_at: '2026-12-10T00:00:00Z',
  stale: false,
})

const target: VibeRetellTarget = { kind: 'note_branch', reply_id: 'root' }

const retellEntry = (retelling: string, created_at = '2026-12-10T00:00:00Z'): VibeRetellEntry => ({
  id: 'entry-1',
  retelling,
  created_at,
  mode: 'retell',
  stem: 's',
  reference: 'r',
  verdict: { correct: true, error_cause: null, feedback: 'ok', comparison: null },
})

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

const request = (id: string): AskedRequest => ({ id, anchor: { text: id }, context: null })

const treeTurn = (taskId: string) => ({ kind: 'branch', taskId }) as never
const explainTurn = (taskId: string) => ({ kind: 'explain', taskId }) as never
const retellTurn = (taskId: string, input: unknown, output: unknown) =>
  ({ kind: 'retell', taskId, input, output }) as never

let server: VibeTestServer
let documents: ReturnType<typeof createVibeDocuments>
let cancelled: string[]

const tree = (kind: 'note' | 'point' = 'note', id = 'task-a') => documents.tree(kind, id).getSnapshot()

beforeEach(() => {
  server = createVibeTestServer()
  vi.stubGlobal('fetch', server.fetch)
  cancelled = []
  documents = createVibeDocuments((id) => cancelled.push(id))
})

afterEach(() => {
  server.reset()
  vi.unstubAllGlobals()
})

describe('tree reads and deletes', () => {
  it('keeps the newest read when an older overlapping read lands late', async () => {
    const gate = deferred<Response>()
    let count = 0
    server.override('GET', /\/vibe-study\/notes\/task-a\/tree$/, async () => {
      if (++count === 1) return gate.promise
      return undefined
    })
    server.setTree('note', 'task-a', { version: 2, nodes: [card('new')] })

    const first = documents.loadTree('note', 'task-a')
    await vi.waitFor(() => expect(count).toBe(1))
    const second = documents.loadTree('note', 'task-a')

    await expect(Promise.all([first, second])).resolves.toEqual([true, true])
    expect(tree().nodes.map((node) => node.id)).toEqual(['new'])
    expect(count).toBe(2)
    gate.resolve(Response.json({ task_id: 'task-a', version: 1, nodes: [card('old')] }))
    await new Promise((resolve) => setTimeout(() => resolve(undefined)))
    expect(tree().nodes.map((node) => node.id)).toEqual(['new'])
  })

  it('reports a failed read and marks a missing concept', async () => {
    server.failNext('GET', /\/vibe-study\/points\/p1\/tree$/, { status: 404, detail: 'Knowledge point not found' })

    await expect(documents.loadTree('point', 'p1')).resolves.toBe(false)

    expect(documents.tree('point', 'p1').getSnapshot()).toMatchObject({
      error: 'Knowledge point not found',
      missing: true,
      loading: false,
    })
  })

  it('deletes a branch in the loaded version and closes the retelling boxes of its replies', async () => {
    server.setTree('note', 'task-a', {
      version: 3,
      nodes: [card('root00', null, [{ ...card('follow1'), question: 'f?' }]), card('child00', 'root00')],
    })
    await documents.loadTree('note', 'task-a')
    for (const [note, reply] of [
      ['task-a', 'child00'],
      ['task-b', 'child00'],
    ]) {
      documents.openRetell(noteScoped(note, reply), 'retell')
    }

    const trashId = await documents.removeBranch('note', 'task-a', 'root00')

    expect(trashId).toEqual(expect.any(String))
    expect(tree().nodes).toEqual([])
    expect(cancelled.sort()).toEqual(['task-a/child00', 'task-b/child00'])
    expect(documents.openModeOf(noteScoped('task-a', 'child00'))).toBeNull()
    expect(documents.openModeOf(noteScoped('task-b', 'child00'))).toBeNull()
  })

  it('resolves waiting readers and ignores a late read after reset', async () => {
    const gate = deferred<Response>()
    server.override('GET', /\/vibe-study\/notes\/task-a\/tree$/, () => gate.promise)
    documents.ask('task-a', request('one'))
    documents.unstarted.set(noteScoped('task-a', 'p1'), null)
    documents.selfTests.set(noteScoped('task-a', 'p1'), { requestId: 1, focus: true })
    documents.positions.set('task-a', { tab: 'note', point: null })

    const pending = documents.loadTree('note', 'task-a')
    documents.reset()

    await expect(pending).resolves.toBe(false)
    expect(documents.asked('task-a').getSnapshot()).toEqual([])
    expect(documents.unstarted.size).toBe(0)
    expect(documents.selfTests.size).toBe(0)
    expect(documents.positions.size).toBe(0)
    gate.resolve(Response.json({ task_id: 'task-a', version: 1, nodes: [card('late')] }))
    await new Promise((resolve) => setTimeout(() => resolve(undefined)))
    expect(tree().nodes).toEqual([])
  })
})

describe('explanation reads and deletes', () => {
  it('keeps the explanation on hand and tracks a read failure apart from a delete failure', async () => {
    server.setExplanation('task-a', explanation('Stored'))
    await documents.loadExplanation('task-a')
    expect(documents.explanation('task-a').getSnapshot().explanation?.summary).toBe('Stored')

    server.failNext('GET', /\/explanation$/, 'offline')
    await documents.loadExplanation('task-a')
    expect(documents.explanation('task-a').getSnapshot()).toMatchObject({
      explanation: { summary: 'Stored' },
      error: null,
      readFailure: { cause: expect.any(Error) },
    })

    await documents.loadExplanation('task-a')
    expect(documents.explanation('task-a').getSnapshot()).toMatchObject({
      explanation: { summary: 'Stored' },
      error: null,
      readFailure: null,
    })

    server.failNext('DELETE', /\/explanation$/, { status: 409, detail: 'delete failed' })
    await expect(documents.deleteExplanation('task-a')).rejects.toThrow('delete failed')
    expect(documents.explanation('task-a').getSnapshot()).toMatchObject({
      error: 'delete failed',
      readFailure: null,
      explanation: { summary: 'Stored' },
    })

    await expect(documents.deleteExplanation('task-a')).resolves.toEqual(expect.any(String))
    expect(documents.explanation('task-a').getSnapshot()).toMatchObject({
      explanation: null,
      error: null,
      readFailure: null,
    })
  })
})

describe('settled answers', () => {
  it('re-reads only the explanation and tree a view has already opened', async () => {
    server.setExplanation('task-a', explanation('Stored'))
    server.setTree('note', 'task-a', { version: 1, nodes: [card('root')] })

    await documents.stored(explainSession('task-a'), explainTurn('task-a'))
    await documents.stored(treeSession('note', 'task-a'), treeTurn('task-a'))
    expect(server.requests).toHaveLength(0)

    await documents.loadExplanation('task-a')
    await documents.loadTree('note', 'task-a')
    server.setExplanation('task-a', explanation('Fresh'))
    server.setTree('note', 'task-a', { version: 2, nodes: [card('fresh')] })
    await documents.stored(explainSession('task-a'), explainTurn('task-a'))
    await documents.stored(treeSession('note', 'task-a'), treeTurn('task-a'))

    expect(documents.explanation('task-a').getSnapshot().explanation?.summary).toBe('Fresh')
    expect(tree().nodes.map((node) => node.id)).toEqual(['fresh'])
    expect(server.calls('GET', /\/explanation$/)).toHaveLength(2)
    expect(server.calls('GET', /\/notes\/task-a\/tree$/)).toHaveLength(2)
  })

  it('uses the settled retelling for the open box and reads history when the output is empty', async () => {
    const box = 'task-a/reply-1'
    const boxTarget: VibeRetellTarget = { kind: 'note_branch', reply_id: 'reply-1' }
    const judged = { entry: retellEntry('My words'), recording: { kind: 'recorded', count: 1 } }
    documents.openRetell(box, 'retell')

    await documents.stored(
      retellSession(box),
      retellTurn('task-a', { mode: 'retell', target: boxTarget, retelling: 'My words', language: 'en' }, judged),
    )
    expect(documents.retell(box).getSnapshot()).toMatchObject({
      target: retellTargetKey(boxTarget),
      text: 'My words',
      judged,
      readFailure: null,
    })

    const otherBox = 'task-a/reply-2'
    const otherTarget: VibeRetellTarget = { kind: 'note_branch', reply_id: 'reply-2' }
    const otherJudged = { ...judged, entry: retellEntry('Other') }
    documents.openRetell(otherBox, 'retell')
    await documents.stored(
      retellSession(otherBox),
      retellTurn('task-a', { mode: 'retell', target: otherTarget, retelling: 'Other', language: 'en' }, otherJudged),
    )
    await documents.stored(
      retellSession(otherBox),
      retellTurn(
        'task-a',
        { mode: 'retell', target: boxTarget, retelling: 'Stale', language: 'en' },
        { ...judged, entry: retellEntry('Stale') },
      ),
    )
    expect(documents.retell(otherBox).getSnapshot()).toMatchObject({
      text: 'Other',
      judged: { entry: { retelling: 'Other' } },
    })

    const historyBox = 'task-a/reply-3'
    const historyTarget: VibeRetellTarget = { kind: 'note_branch', reply_id: 'reply-3' }
    server.addRetell('task-a', 'retell', historyTarget, retellEntry('Earlier'))
    documents.openRetell(historyBox, 'retell')
    await documents.stored(
      retellSession(historyBox),
      retellTurn('task-a', { mode: 'retell', target: historyTarget, retelling: 'Words', language: 'en' }, null),
    )
    expect(documents.retell(historyBox).getSnapshot()).toMatchObject({
      text: 'Earlier',
      judged: { entry: { retelling: 'Earlier' }, recording: null },
    })
    expect(server.calls('GET', /\/notes\/task-a\/retell$/)[0].search.get('reply_id')).toBe('reply-3')
  })

  it('keeps the target key independent of property order', () => {
    expect(retellTargetKey({ reply_id: 'r', kind: 'note_branch' } as VibeRetellTarget)).toBe(
      retellTargetKey({ kind: 'note_branch', reply_id: 'r' }),
    )
    expect(retellTargetKey({ reply_id: 'r', point_id: 'p', kind: 'point_branch' } as VibeRetellTarget)).toBe(
      retellTargetKey({ kind: 'point_branch', point_id: 'p', reply_id: 'r' }),
    )
  })
})

describe('requests waiting for a tree', () => {
  it('lists them per note in the order they were made until they are settled', () => {
    documents.ask('task-a', request('one'))
    documents.ask('task-a', request('two'))
    documents.ask('task-b', request('other'))

    expect(documents.asked('task-a').getSnapshot().map(({ id }) => id)).toEqual(['one', 'two'])
    documents.settleAsked('task-a', 'one')
    expect(documents.asked('task-a').getSnapshot().map(({ id }) => id)).toEqual(['two'])
    documents.settleAsked('task-a', 'two')
    expect(documents.asked('task-a').getSnapshot()).toEqual([])
    expect(documents.asked('task-b').getSnapshot()).toHaveLength(1)
  })

  it('settles a concept for every note that asked for it', () => {
    const context = { scope: { task_id: 'task-a' }, model: 'm' } as never
    documents.unstarted.set(noteScoped('task-a', 'p1'), context)
    documents.unstarted.set(noteScoped('task-b', 'p1'), null)
    documents.unstarted.set(noteScoped('task-a', 'p2'), context)

    documents.settleConcept('p1')

    expect([...documents.unstarted]).toEqual([[noteScoped('task-a', 'p2'), context]])
  })

  it('drops what a forgotten note owed and leaves other notes and positions alone', () => {
    for (const note of ['task-a', 'task-b']) {
      documents.ask(note, request('one'))
      documents.unstarted.set(noteScoped(note, 'p1'), null)
      documents.selfTests.set(noteScoped(note, 'p1'), { requestId: 1, focus: true })
      documents.positions.set(note, { tab: 'note', point: null })
    }

    documents.forgetNote('task-a')

    expect(documents.asked('task-a').getSnapshot()).toEqual([])
    expect(documents.asked('task-b').getSnapshot()).toHaveLength(1)
    expect([...documents.unstarted.keys()]).toEqual([noteScoped('task-b', 'p1')])
    expect([...documents.selfTests.keys()]).toEqual([noteScoped('task-b', 'p1')])
    expect(documents.positions.has('task-a')).toBe(true)
  })
})

describe('retell boxes and history', () => {
  it('cancels the matching turn when a box closes or switches mode', () => {
    const box = 'task-a/root'
    documents.startRetell(box, 'retell')
    expect(documents.retell(box).getSnapshot().focus).toBe(true)
    documents.takeRetellFocus(box)
    expect(documents.retell(box).getSnapshot().focus).toBe(false)

    documents.resumeRetell(box, { mode: 'self-test', target, retelling: 'Given', language: 'en' })
    expect(documents.retell(box).getSnapshot()).toMatchObject({
      mode: 'self-test',
      text: 'Given',
      touched: true,
    })
    documents.editRetell(box, { text: 'Mine' })
    documents.resumeRetell(box, { mode: 'self-test', target, retelling: 'Given', language: 'en' })
    expect(documents.retell(box).getSnapshot().text).toBe('Mine')

    documents.closeRetell(box)
    expect(documents.openModeOf(box)).toBeNull()
    expect(cancelled).toEqual([box])

    documents.openRetell(box, 'retell')
    documents.openRetell(box, 'self-test')
    expect(documents.openModeOf(box)).toBe('self-test')
    expect(cancelled).toEqual([box, box])
  })

  it('records a read failure, reads again on retry, and clears it on success', async () => {
    const box = 'task-a/root'
    server.failNext('GET', /\/retell$/, 'offline')
    await documents.loadRetell(box, 'task-a', target)
    expect(documents.retell(box).getSnapshot()).toMatchObject({
      readFailure: { cause: expect.any(Error) },
      text: '',
      target: retellTargetKey(target),
    })

    server.addRetell('task-a', 'retell', target, retellEntry('Earlier'))
    await documents.loadRetell(box, 'task-a', target)
    expect(server.calls('GET', /\/retell$/)).toHaveLength(2)
    expect(documents.retell(box).getSnapshot()).toMatchObject({
      readFailure: null,
      text: 'Earlier',
      judged: { entry: { retelling: 'Earlier' }, recording: null },
    })
  })

  it('clears the failure when the learner edits and keeps their words', async () => {
    const box = 'task-a/root'
    server.failNext('GET', /\/retell$/, 'offline')
    await documents.loadRetell(box, 'task-a', target)

    documents.editRetell(box, { text: 'My words' })
    expect(documents.retell(box).getSnapshot()).toMatchObject({
      readFailure: null,
      text: 'My words',
      touched: true,
    })
    await documents.loadRetell(box, 'task-a', target)
    expect(server.calls('GET', /\/retell$/)).toHaveLength(1)
    expect(documents.retell(box).getSnapshot().text).toBe('My words')
  })

  it('ignores a failure after the learner typed or another target took over', async () => {
    const box = 'task-a/root'
    const gate = deferred<Response>()
    let firstOverrideUsed = false
    server.override('GET', /\/retell$/, async () => {
      if (firstOverrideUsed) return undefined
      firstOverrideUsed = true
      return gate.promise
    })
    const pending = documents.loadRetell(box, 'task-a', target)
    await vi.waitFor(() => expect(server.calls('GET', /\/retell$/)).toHaveLength(1))
    documents.editRetell(box, { text: 'Draft words' })
    gate.reject(new Error('offline'))
    await pending
    expect(documents.retell(box).getSnapshot()).toMatchObject({ readFailure: null, text: 'Draft words' })

    const otherBox = 'task-a/other'
    let count = 0
    let rejectFirst!: (error: unknown) => void
    const firstGate = new Promise<Response>((_resolve, reject) => {
      rejectFirst = reject
    })
    server.override('GET', /\/retell$/, async () => {
      if (++count === 1) return firstGate
      return undefined
    })
    const older = documents.loadRetell(otherBox, 'task-a', { kind: 'note_branch', reply_id: 'older' })
    await vi.waitFor(() => expect(count).toBe(1))
    await documents.loadRetell(otherBox, 'task-a', { kind: 'note_branch', reply_id: 'later' })
    rejectFirst(new Error('offline'))
    await older
    expect(documents.retell(otherBox).getSnapshot()).toMatchObject({
      readFailure: null,
      target: retellTargetKey({ kind: 'note_branch', reply_id: 'later' }),
    })
  })
})
