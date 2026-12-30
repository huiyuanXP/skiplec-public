import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { VibeBranchNode, VibeExplanation, VibeRetellResult } from '../../services/api/vibeStudyApi'
import { createVibeDocuments, noteScoped, type AskedRequest, type TreeKind } from './vibeDocuments'

const api = vi.hoisted(() => ({
  getVibeTree: vi.fn(),
  getVibeNoteTree: vi.fn(),
  putVibeTree: vi.fn(),
  putVibeNoteTree: vi.fn(),
  deleteStudyBranch: vi.fn(),
  getVibeExplanation: vi.fn(),
  putVibeExplanation: vi.fn(),
  deleteVibeExplanation: vi.fn(),
  listVibeRetells: vi.fn(),
  judgeVibeRetell: vi.fn(),
}))

const ApiError = vi.hoisted(
  () =>
    class extends Error {
      constructor(
        message: string,
        readonly statusCode: number,
      ) {
        super(message)
      }
    },
)

vi.mock('../../services/api', () => ({ apiService: api, ApiError }))

const CONFLICT = 'The study tree changed since it was loaded'

const card = (id: string, parent: string | null = null): VibeBranchNode => ({
  id,
  parent_id: parent,
  anchor_text: id,
  answer: `About ${id}`,
  diagram: null,
  model: 'm',
  created_at: '2026-12-10T00:00:00Z',
})
const withTurns = (node: VibeBranchNode, ...ids: string[]): VibeBranchNode => ({
  ...node,
  follow_ups: [
    ...(node.follow_ups ?? []),
    ...ids.map((id) => ({
      id,
      question: `${id}?`,
      answer: id,
      diagram: null,
      model: 'm',
      created_at: node.created_at,
    })),
  ],
})

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((res) => (resolve = res))
  return { promise, resolve }
}

/** What the fake server holds: one tree, written only on top of its own version. */
let server: { version: number; nodes: VibeBranchNode[] }
let documents: ReturnType<typeof createVibeDocuments>

/** Another writer changes the tree: a restore from the trash, or another tab. */
const changeElsewhere = (...nodes: VibeBranchNode[]) => {
  server = { version: server.version + 1, nodes }
}
const ids = (nodes: readonly VibeBranchNode[]) => nodes.map((node) => node.id)
const tree = (kind: TreeKind = 'note', id = 'task-a') => documents.tree(kind, id).getSnapshot()
const save = (...nodes: VibeBranchNode[]) => documents.saveTree('note', 'task-a', nodes)
const add = (node: VibeBranchNode) => save(...tree().nodes, node)

const root = card('root')
const restored = card('restored', 'root')
const fresh = card('fresh', 'root')

beforeEach(async () => {
  vi.resetAllMocks()
  server = { version: 3, nodes: [root] }
  const read = async () => server
  const write = async (_id: string, version: number, nodes: VibeBranchNode[]) => {
    const kept = new Set(ids(nodes))
    if (version !== server.version || server.nodes.some((node) => !kept.has(node.id))) throw new ApiError(CONFLICT, 409)
    server = { version: version + 1, nodes }
    return server
  }
  api.getVibeNoteTree.mockImplementation(read)
  api.getVibeTree.mockImplementation(read)
  api.putVibeNoteTree.mockImplementation(write)
  api.putVibeTree.mockImplementation(write)
  documents = createVibeDocuments()
  await documents.loadTree('note', 'task-a')
  api.getVibeNoteTree.mockClear()
})

describe('saving a tree that changed on the server', () => {
  it('keeps a restored branch and the new card', async () => {
    server = { ...server, version: 4, nodes: [root, restored] }
    add(fresh)

    await vi.waitFor(() => expect(tree().unsaved).toBe(false))
    expect(ids(server.nodes)).toEqual(['root', 'restored', 'fresh'])
    expect(tree()).toMatchObject({ nodes: server.nodes, error: null })
  })

  it('keeps a restored branch and the new follow-up', async () => {
    changeElsewhere(withTurns(root, 'theirs'), restored)
    save(withTurns(root, 'mine'))

    await vi.waitFor(() => expect(tree().unsaved).toBe(false))
    expect(ids(server.nodes)).toEqual(['root', 'restored'])
    expect(server.nodes[0].follow_ups?.map((turn) => turn.id)).toEqual(['theirs', 'mine'])
    expect(tree().nodes).toEqual(server.nodes)
  })

  it('takes the hidden count and the trashed root from the version it merged into', async () => {
    api.getVibeNoteTree.mockImplementation(async () => ({ ...server, hidden_count: 2, root_trashed: true }))
    changeElsewhere(root, restored)
    add(fresh)

    await vi.waitFor(() => expect(tree().unsaved).toBe(false))
    expect(tree()).toMatchObject({ hiddenCount: 2, rootTrashed: true })
  })

  it('saves an answer that finishes while the newest version is on its way', async () => {
    const reading = deferred<typeof server>()
    api.getVibeNoteTree.mockReturnValueOnce(reading.promise)
    changeElsewhere(root, restored)
    add(fresh)
    await vi.waitFor(() => expect(api.getVibeNoteTree).toHaveBeenCalled())
    add(card('later', 'fresh'))
    reading.resolve(server)

    await vi.waitFor(() => expect(tree().unsaved).toBe(false))
    expect(ids(server.nodes)).toEqual(['root', 'restored', 'fresh', 'later'])
    expect(tree().nodes).toEqual(server.nodes)
    // The first write carried both answers, so the second one had nothing left to store.
    await documents.loadTree('note', 'task-a')
    expect(api.putVibeNoteTree).toHaveBeenCalledTimes(2)
  })

  it('merges again when the tree changes between the read and the write', async () => {
    api.getVibeNoteTree.mockImplementationOnce(async () => {
      const seen = server
      changeElsewhere(root, restored, card('second'))
      return seen
    })
    changeElsewhere(root, restored)
    add(fresh)

    await vi.waitFor(() => expect(tree().unsaved).toBe(false))
    expect(ids(server.nodes)).toEqual(['root', 'restored', 'second', 'fresh'])
    expect(api.putVibeNoteTree).toHaveBeenCalledTimes(3)
  })

  it('bases the next write on the version it saved', async () => {
    changeElsewhere(root, restored)
    add(fresh)
    await vi.waitFor(() => expect(tree().unsaved).toBe(false))
    add(card('next', 'fresh'))
    await vi.waitFor(() => expect(tree().unsaved).toBe(false))

    expect(ids(server.nodes)).toEqual(['root', 'restored', 'fresh', 'next'])
    expect(api.putVibeNoteTree).toHaveBeenCalledTimes(3)
  })

  it('keeps the answer here with the error when its card was deleted', async () => {
    changeElsewhere()
    add(fresh)

    await vi.waitFor(() => expect(tree().error).toBe(CONFLICT))
    expect(tree().unsaved).toBe(true)
    expect(ids(tree().nodes)).toEqual(['root', 'fresh'])
    expect(server.nodes).toEqual([])
    expect(api.putVibeNoteTree).toHaveBeenCalledTimes(1)

    // With the card restored, Retry save stores the answer.
    changeElsewhere(root)
    save(...tree().nodes)
    await vi.waitFor(() => expect(tree()).toMatchObject({ unsaved: false, error: null }))
    expect(ids(server.nodes)).toEqual(['root', 'fresh'])
  })

  it('reports a conflict that is not about the version after one write', async () => {
    api.putVibeNoteTree.mockRejectedValue(new ApiError('The update conflicts with stored study branches', 409))
    add(fresh)

    await vi.waitFor(() => expect(tree().error).toBe('The update conflicts with stored study branches'))
    expect(tree().unsaved).toBe(true)
    expect(api.putVibeNoteTree).toHaveBeenCalledTimes(1)
  })

  it('reports the conflict when the newest version cannot be read', async () => {
    api.getVibeNoteTree.mockRejectedValueOnce(new Error('offline'))
    changeElsewhere(root, restored)
    add(fresh)

    await vi.waitFor(() => expect(tree().error).toBe(CONFLICT))
    expect(tree().unsaved).toBe(true)
    expect(ids(tree().nodes)).toEqual(['root', 'fresh'])

    save(...tree().nodes)
    await vi.waitFor(() => expect(tree()).toMatchObject({ unsaved: false, error: null }))
    expect(ids(server.nodes)).toEqual(['root', 'restored', 'fresh'])
  })

  it('reports any other failure without reading the tree', async () => {
    api.putVibeNoteTree.mockRejectedValueOnce(new ApiError('down', 503))
    add(fresh)

    await vi.waitFor(() => expect(tree().error).toBe('down'))
    expect(api.getVibeNoteTree).not.toHaveBeenCalled()
  })

  it('merges a concept tree through its own endpoints', async () => {
    await documents.loadTree('point', 'p1')
    changeElsewhere(root, restored)
    documents.saveTree('point', 'p1', [root, fresh])

    await vi.waitFor(() => expect(tree('point', 'p1').unsaved).toBe(false))
    expect(ids(server.nodes)).toEqual(['root', 'restored', 'fresh'])
    expect(api.getVibeTree).toHaveBeenLastCalledWith('p1')
    expect(api.putVibeTree).toHaveBeenLastCalledWith('p1', 4, server.nodes)
    expect(api.putVibeNoteTree).not.toHaveBeenCalled()
  })

  async function twoTabsCreatingFirstCards() {
    server = { version: 0, nodes: [] }
    const writePoint = async (_id: string, version: number, nodes: VibeBranchNode[]) => {
      if (nodes.filter((node) => node.parent_id === null).length > 1)
        throw new ApiError('The tree has one root, listed first', 422)
      const kept = new Set(ids(nodes))
      if (version !== server.version || server.nodes.some((node) => !kept.has(node.id)))
        throw new ApiError(CONFLICT, 409)
      server = { version: version + 1, nodes }
      return server
    }
    api.getVibeTree.mockImplementation(async () => server)
    api.putVibeTree.mockImplementation(writePoint)
    const first = createVibeDocuments()
    const second = createVibeDocuments()
    await Promise.all([first.loadTree('point', 'p1'), second.loadTree('point', 'p1')])
    first.saveTree('point', 'p1', [card('first01')])
    second.saveTree('point', 'p1', [card('second1')])

    await vi.waitFor(() => {
      expect(first.tree('point', 'p1').getSnapshot().unsaved).toBe(false)
      expect(second.tree('point', 'p1').getSnapshot().unsaved).toBe(false)
    })
    return { first, second }
  }

  it('saves both first cards when two tabs create one at once', async () => {
    const { first, second } = await twoTabsCreatingFirstCards()

    expect(server.nodes).toHaveLength(2)
    expect(server.nodes.filter((node) => node.parent_id === null)).toHaveLength(1)
    expect(server.nodes.map((node) => node.answer).sort()).toEqual(['About first01', 'About second1'])
    expect(first.tree('point', 'p1').getSnapshot()).toMatchObject({ error: null, unsaved: false })
    expect(second.tree('point', 'p1').getSnapshot()).toMatchObject({ error: null, unsaved: false })

    await Promise.all([first.loadTree('point', 'p1'), second.loadTree('point', 'p1')])
    expect(first.tree('point', 'p1').getSnapshot().nodes).toEqual(server.nodes)
    expect(second.tree('point', 'p1').getSnapshot().nodes).toEqual(server.nodes)
  })

  it('attaches a first card made after reading another root under it and saves once', async () => {
    server = { version: 1, nodes: [card('theirs')] }
    const writePoint = async (_id: string, version: number, nodes: VibeBranchNode[]) => {
      if (nodes.some((node, index) => index > 0 && node.parent_id === null))
        throw new ApiError('The tree has one root, listed first', 422)
      const kept = new Set(ids(nodes))
      if (version !== server.version || server.nodes.some((node) => !kept.has(node.id)))
        throw new ApiError(CONFLICT, 409)
      server = { version: version + 1, nodes }
      return server
    }
    api.getVibeTree.mockImplementation(async () => server)
    api.putVibeTree.mockImplementation(writePoint)
    await documents.loadTree('point', 'p1')
    documents.saveTree('point', 'p1', [card('theirs'), card('mine')])

    await vi.waitFor(() => expect(tree('point', 'p1').unsaved).toBe(false))
    expect(api.putVibeTree).toHaveBeenCalledTimes(1)
    expect(server.nodes.map((node) => [node.id, node.parent_id])).toEqual([
      ['theirs', null],
      ['mine', 'theirs'],
    ])
    expect(tree('point', 'p1')).toMatchObject({ error: null, nodes: server.nodes })
  })

  it('lets the later tab add a follow-up to its card after the first cards merge', async () => {
    const { first, second } = await twoTabsCreatingFirstCards()
    const attached = server.nodes.find((node) => node.parent_id !== null)!
    const later = attached.id === 'second1' ? second : first
    await later.loadTree('point', 'p1')
    const nodes = later
      .tree('point', 'p1')
      .getSnapshot()
      .nodes.map((node) => (node.id === attached.id ? withTurns(node, 'follow') : node))
    later.saveTree('point', 'p1', nodes)

    await vi.waitFor(() => expect(later.tree('point', 'p1').getSnapshot().unsaved).toBe(false))
    expect(later.tree('point', 'p1').getSnapshot().error).toBeNull()
    expect(server.nodes.find((node) => node.id === attached.id)?.follow_ups?.map((turn) => turn.id)).toEqual(['follow'])
    expect(server.version).toBe(3)
  })

  it.each(['close', 'reset'] as const)('writes nothing more after %s', async (leave) => {
    const reading = deferred<typeof server>()
    api.getVibeNoteTree.mockReturnValueOnce(reading.promise)
    changeElsewhere(root, restored)
    add(fresh)
    await vi.waitFor(() => expect(api.getVibeNoteTree).toHaveBeenCalled())
    documents[leave]()
    reading.resolve(server)
    await new Promise((done) => setTimeout(done))

    expect(api.putVibeNoteTree).toHaveBeenCalledTimes(1)
    expect(ids(server.nodes)).toEqual(['root', 'restored'])
    expect(tree().nodes).toEqual([])
  })
})

const request = (id: string): AskedRequest => ({ id, anchor: { text: id }, context: null })

describe('requests waiting for a tree', () => {
  it('lists them per note in the order they were made until they are settled', () => {
    const changed = vi.fn()
    const asked = documents.asked('task-a')
    const none = asked.getSnapshot()
    asked.subscribe(changed)
    documents.ask('task-a', request('one'))
    documents.ask('task-a', request('two'))
    documents.ask('task-b', request('other'))

    expect(asked.getSnapshot().map(({ id }) => id)).toEqual(['one', 'two'])
    expect(changed).toHaveBeenCalledTimes(3)
    documents.settleAsked('task-a', 'one')
    expect(asked.getSnapshot().map(({ id }) => id)).toEqual(['two'])
    documents.settleAsked('task-a', 'two')
    expect(asked.getSnapshot()).toBe(none)
    expect(documents.asked('task-c').getSnapshot()).toBe(none)
    expect(documents.asked('task-b').getSnapshot()).toHaveLength(1)
  })

  it('drops them on reset', () => {
    documents.ask('task-a', request('one'))
    documents.reset()
    expect(documents.asked('task-a').getSnapshot()).toEqual([])
  })

  it('settles a concept for every note that asked for it', () => {
    const context = { scope: { task_id: 'task-a' }, model: 'm' } as never
    documents.unstarted.set(noteScoped('task-a', 'p1'), context)
    documents.unstarted.set(noteScoped('task-b', 'p1'), null)
    documents.unstarted.set(noteScoped('task-a', 'p2'), context)
    documents.settleConcept('p1')
    expect([...documents.unstarted]).toEqual([[noteScoped('task-a', 'p2'), context]])
  })
})

describe('forgetNote', () => {
  it('drops what the note still owed and leaves other notes alone', () => {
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
    expect(ids(tree().nodes)).toEqual(['root'])
  })

  it('stops judging its retellings and keeps the words', async () => {
    const judging: Array<{ signal: AbortSignal; resolve: (result: VibeRetellResult) => void }> = []
    api.judgeVibeRetell.mockImplementation(
      (_task: string, _body: unknown, { signal }: { signal: AbortSignal }) =>
        new Promise<VibeRetellResult>((resolve) => judging.push({ signal, resolve })),
    )
    const box = (note: string) => noteScoped(note, 'root')
    for (const note of ['task-a', 'task-b']) {
      documents.openRetell(box(note), 'retell')
      documents.editRetell(box(note), { text: 'my words' })
      documents.judgeRetell(box(note), { taskId: note } as never)
    }
    documents.forgetNote('task-a')

    expect(judging.map(({ signal }) => signal.aborted)).toEqual([true, false])
    const kept = { status: 'writing', text: 'my words', judged: null, error: null }
    expect(documents.retell(box('task-a')).getSnapshot()).toMatchObject(kept)
    for (const { resolve } of judging) resolve({ entry: {}, recording: null } as never)
    await vi.waitFor(() => expect(documents.retell(box('task-b')).getSnapshot().status).toBe('judged'))
    expect(documents.retell(box('task-a')).getSnapshot()).toMatchObject(kept)
  })
})

const explanation = (summary: string) => ({
  mode: 'draw' as const,
  summary,
  diagram: null,
  steps: [],
  model: 'm',
  created_at: '2026-12-10T00:00:00Z',
  stale: false,
})
const retellTarget = { kind: 'note_branch', reply_id: 'root' } as const
const retellResult = (retelling: string) => ({
  task_id: 'task-a',
  entries: [
    {
      id: 'entry-1',
      retelling,
      created_at: '2026-12-10T00:00:00Z',
      mode: 'retell',
      stem: 's',
      reference: 'r',
      verdict: { correct: true, error_cause: null, feedback: 'ok', comparison: null },
    },
  ],
})

describe('explanation reads', () => {
  it('keeps the explanation on hand and tracks a read failure apart from a delete failure', async () => {
    api.getVibeExplanation.mockResolvedValueOnce(explanation('Stored'))
    await documents.loadExplanation('task-a')
    expect(documents.explanation('task-a').getSnapshot().explanation?.summary).toBe('Stored')

    api.getVibeExplanation.mockRejectedValueOnce(new Error('offline'))
    await documents.loadExplanation('task-a')
    expect(documents.explanation('task-a').getSnapshot()).toMatchObject({
      explanation: { summary: 'Stored' },
      error: null,
      loading: false,
      readFailure: { cause: expect.any(Error) },
    })

    api.getVibeExplanation.mockResolvedValueOnce(explanation('Reloaded'))
    await documents.loadExplanation('task-a')
    expect(documents.explanation('task-a').getSnapshot()).toMatchObject({
      explanation: { summary: 'Reloaded' },
      readFailure: null,
    })

    api.getVibeExplanation.mockRejectedValueOnce(new Error('offline'))
    await documents.loadExplanation('task-a')
    expect(documents.explanation('task-a').getSnapshot().readFailure).not.toBeNull()
    api.putVibeExplanation.mockResolvedValueOnce(explanation('Fresh'))
    documents.saveExplanation('task-a', {
      mode: 'draw',
      summary: 'Fresh',
      diagram: null,
      steps: [],
      model: 'm',
    })
    expect(documents.explanation('task-a').getSnapshot().readFailure).toBeNull()
    await vi.waitFor(() => expect(documents.explanation('task-a').getSnapshot().saving).toBe(false))
  })

  it('keeps a delete failure in error and clears the read failure on a successful delete', async () => {
    api.getVibeExplanation.mockResolvedValueOnce(explanation('Stored'))
    await documents.loadExplanation('task-a')
    api.deleteVibeExplanation.mockRejectedValueOnce(new Error('delete failed'))
    await expect(documents.deleteExplanation('task-a')).rejects.toThrow('delete failed')
    expect(documents.explanation('task-a').getSnapshot()).toMatchObject({
      error: 'delete failed',
      readFailure: null,
      explanation: { summary: 'Stored' },
    })

    api.getVibeExplanation.mockRejectedValueOnce(new Error('offline'))
    await documents.loadExplanation('task-a')
    expect(documents.explanation('task-a').getSnapshot().readFailure).not.toBeNull()
    api.deleteVibeExplanation.mockResolvedValueOnce({ success: true, delete_id: 'task-a.0123456789ab' })
    await expect(documents.deleteExplanation('task-a')).resolves.toBe('task-a.0123456789ab')
    expect(documents.explanation('task-a').getSnapshot()).toMatchObject({
      explanation: null,
      error: null,
      readFailure: null,
    })
  })

  it('returns no Trash id when only this session held the explanation', async () => {
    api.putVibeExplanation.mockRejectedValueOnce(new Error('disk full'))
    documents.saveExplanation('task-a', {
      mode: 'draw',
      summary: 'Only here',
      diagram: null,
      steps: [],
      model: 'm',
    })
    await vi.waitFor(() => expect(documents.explanation('task-a').getSnapshot().saveError).toBe('disk full'))
    api.deleteVibeExplanation.mockRejectedValueOnce(new ApiError('Explanation not found', 404))

    await expect(documents.deleteExplanation('task-a')).resolves.toBeNull()
    expect(documents.explanation('task-a').getSnapshot().explanation).toBeNull()
  })
})

describe('explanation saves', () => {
  const body = (summary: string) => ({
    mode: 'draw' as const,
    summary,
    diagram: null,
    steps: [],
    model: 'm',
  })

  it('sends queued results one at a time in generation order and shows the newest meanwhile', async () => {
    const first = deferred<VibeExplanation>()
    api.putVibeExplanation
      .mockReturnValueOnce(first.promise)
      .mockResolvedValueOnce(explanation('Second'))
    documents.saveExplanation('task-a', body('First'))
    await vi.waitFor(() => expect(api.putVibeExplanation).toHaveBeenCalledTimes(1))

    documents.saveExplanation('task-a', body('Second'))
    expect(documents.explanation('task-a').getSnapshot()).toMatchObject({
      explanation: { summary: 'Second' },
      saving: true,
      saveError: null,
    })
    expect(api.putVibeExplanation).toHaveBeenCalledTimes(1)

    first.resolve(explanation('First'))
    await vi.waitFor(() => expect(documents.explanation('task-a').getSnapshot().saving).toBe(false))
    const calls = api.putVibeExplanation.mock.calls
    expect(calls.map(([, value]) => value.summary)).toEqual(['First', 'Second'])
    expect(calls[1][1].generation_id).not.toBe(calls[0][1].generation_id)
    expect(calls[1][1]).not.toHaveProperty('base_created_at')
    expect(documents.explanation('task-a').getSnapshot()).toMatchObject({
      explanation: { summary: 'Second' },
      saveError: null,
    })
  })

  it('keeps queued results when a read lands before they are stored', async () => {
    api.putVibeExplanation.mockRejectedValueOnce(new Error('disk full'))
    documents.saveExplanation('task-a', body('Pending'))
    await vi.waitFor(() => expect(documents.explanation('task-a').getSnapshot().saveError).toBe('disk full'))

    api.getVibeExplanation.mockResolvedValueOnce(explanation('Stored earlier'))
    await documents.loadExplanation('task-a')
    expect(documents.explanation('task-a').getSnapshot()).toMatchObject({
      explanation: { summary: 'Pending' },
      saveError: 'disk full',
      readFailure: null,
    })

    api.putVibeExplanation.mockResolvedValueOnce(explanation('Pending'))
    documents.retrySaveExplanation('task-a')
    await vi.waitFor(() => expect(documents.explanation('task-a').getSnapshot().saving).toBe(false))
    expect(api.putVibeExplanation).toHaveBeenCalledTimes(2)
    expect(documents.explanation('task-a').getSnapshot()).toMatchObject({
      explanation: { summary: 'Pending' },
      saveError: null,
    })
  })

  it('drops queued results on reset and sends a new result afterwards', async () => {
    const old = deferred<VibeExplanation>()
    api.putVibeExplanation
      .mockReturnValueOnce(old.promise)
      .mockResolvedValueOnce(explanation('Fresh'))
    documents.saveExplanation('task-a', body('Old'))
    await vi.waitFor(() => expect(api.putVibeExplanation).toHaveBeenCalledTimes(1))
    documents.saveExplanation('task-a', body('Queued'))

    documents.reset()
    documents.saveExplanation('task-a', body('Fresh'))
    await vi.waitFor(() => expect(api.putVibeExplanation).toHaveBeenCalledTimes(2))

    old.resolve(explanation('Old'))
    await vi.waitFor(() => expect(documents.explanation('task-a').getSnapshot().saving).toBe(false))
    expect(api.putVibeExplanation).toHaveBeenCalledTimes(2)
    expect(api.putVibeExplanation.mock.calls[1][1]).toMatchObject({ summary: 'Fresh' })
    expect(documents.explanation('task-a').getSnapshot()).toMatchObject({
      explanation: { summary: 'Fresh' },
      saveError: null,
    })
  })
})

describe('retell history reads', () => {
  it('records a read failure, reads the same target again, and clears it on success', async () => {
    const box = 'task-a/root'
    api.listVibeRetells.mockRejectedValueOnce(new Error('offline'))
    await documents.loadRetell(box, 'task-a', retellTarget)
    expect(documents.retell(box).getSnapshot()).toMatchObject({
      readFailure: { cause: expect.any(Error) },
      text: '',
      target: JSON.stringify(retellTarget),
    })

    api.listVibeRetells.mockResolvedValueOnce(retellResult('Earlier'))
    await documents.loadRetell(box, 'task-a', retellTarget)
    expect(api.listVibeRetells).toHaveBeenCalledTimes(2)
    expect(documents.retell(box).getSnapshot()).toMatchObject({
      readFailure: null,
      status: 'judged',
      text: 'Earlier',
    })
  })

  it('clears the failure when the retry finds no earlier attempt', async () => {
    const box = 'task-a/root'
    api.listVibeRetells.mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce({ task_id: 'task-a', entries: [] })
    await documents.loadRetell(box, 'task-a', retellTarget)
    await documents.loadRetell(box, 'task-a', retellTarget)
    expect(documents.retell(box).getSnapshot()).toMatchObject({ readFailure: null, status: 'writing', judged: null })
  })

  it('clears the failure when the learner edits or judges and keeps their words', async () => {
    const box = 'task-a/root'
    api.listVibeRetells.mockRejectedValueOnce(new Error('offline'))
    await documents.loadRetell(box, 'task-a', retellTarget)
    expect(documents.retell(box).getSnapshot().readFailure).not.toBeNull()

    documents.editRetell(box, { text: 'My words' })
    expect(documents.retell(box).getSnapshot()).toMatchObject({
      readFailure: null,
      text: 'My words',
      touched: true,
    })
    await documents.loadRetell(box, 'task-a', retellTarget)
    expect(api.listVibeRetells).toHaveBeenCalledTimes(1)
    expect(documents.retell(box).getSnapshot().text).toBe('My words')

    const judgedBox = 'task-a/other'
    api.listVibeRetells.mockRejectedValueOnce(new Error('offline'))
    await documents.loadRetell(judgedBox, 'task-a', retellTarget)
    expect(documents.retell(judgedBox).getSnapshot().readFailure).not.toBeNull()
    api.judgeVibeRetell.mockReturnValueOnce(new Promise(() => {}))
    documents.judgeRetell(judgedBox, { taskId: 'task-a' } as never)
    expect(documents.retell(judgedBox).getSnapshot()).toMatchObject({
      readFailure: null,
      status: 'judging',
    })
  })

  it('does not record a failure after the learner typed or after another target took over', async () => {
    const box = 'task-a/root'
    let failFirst: (error: unknown) => void = () => undefined
    api.listVibeRetells.mockImplementationOnce(() => new Promise((_resolve, reject) => (failFirst = reject)))
    const pending = documents.loadRetell(box, 'task-a', retellTarget)
    documents.editRetell(box, { text: 'Draft words' })
    failFirst(new Error('offline'))
    await pending
    expect(documents.retell(box).getSnapshot()).toMatchObject({ readFailure: null, text: 'Draft words' })

    const otherBox = 'task-a/inflight'
    let failOlder: (error: unknown) => void = () => undefined
    api.listVibeRetells
      .mockImplementationOnce(() => new Promise((_resolve, reject) => (failOlder = reject)))
      .mockResolvedValueOnce({ task_id: 'task-a', entries: [] })
    const older = documents.loadRetell(otherBox, 'task-a', retellTarget)
    await documents.loadRetell(otherBox, 'task-a', { kind: 'note_branch', reply_id: 'later' })
    failOlder(new Error('offline'))
    await older
    expect(documents.retell(otherBox).getSnapshot().readFailure).toBeNull()
  })
})
