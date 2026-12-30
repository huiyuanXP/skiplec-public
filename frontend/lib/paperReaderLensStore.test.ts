import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { setAccountSession } from './accountSession'
import { PaperReaderLensStore, paperReaderLensStore } from './paperReaderLensStore'
import type { PaperReaderLensSyncApi } from './paperReaderLensSync'
import {
  emptyPaperReaderLensWorkspace,
  type PaperReaderLensWorkspace,
  type PaperReaderSelectionAnnotation,
} from './paperReaderLensWorkspace'

const { mockGetPaperReaderLensWorkspace, mockSavePaperReaderLensWorkspace, mockLocatePaperReaderLensAnnotations } =
  vi.hoisted(() => ({
    mockGetPaperReaderLensWorkspace: vi.fn(),
    mockSavePaperReaderLensWorkspace: vi.fn(),
    mockLocatePaperReaderLensAnnotations: vi.fn(),
  }))

vi.mock('../services/api', () => ({
  apiService: {
    getPaperReaderLensWorkspace: (...args: unknown[]) => mockGetPaperReaderLensWorkspace(...args),
    savePaperReaderLensWorkspace: (...args: unknown[]) => mockSavePaperReaderLensWorkspace(...args),
    locatePaperReaderLensAnnotations: (...args: unknown[]) => mockLocatePaperReaderLensAnnotations(...args),
  },
}))

function workspaceWithNote(text: string): PaperReaderLensWorkspace {
  return { ...emptyPaperReaderLensWorkspace(), notes: { 'p1-b1': text } }
}

function statusError(statusCode: number): Error {
  return Object.assign(new Error(`status ${statusCode}`), { statusCode })
}

class ConflictError extends Error {
  readonly statusCode = 409
}

class PaperReplacedError extends Error {
  readonly statusCode = 409
  readonly detail: { reason: 'paper_replaced'; current_version: number }

  constructor(currentVersion: number) {
    super('paper replaced')
    this.detail = { reason: 'paper_replaced', current_version: currentVersion }
  }
}

const PAPER_CREATED_AT = '2026-01-01T00:00:00Z'

interface ServerCopy {
  version: number
  workspace: PaperReaderLensWorkspace
  paperCreatedAt: string
}

function createStoreApi(
  initial: Record<string, { version: number; workspace: PaperReaderLensWorkspace; paperCreatedAt?: string }> = {},
) {
  const servers = new Map<string, ServerCopy>()
  for (const [taskId, copy] of Object.entries(initial)) {
    servers.set(taskId, { ...copy, paperCreatedAt: copy.paperCreatedAt ?? PAPER_CREATED_AT })
  }
  const serverOf = (taskId: string): ServerCopy => {
    let copy = servers.get(taskId)
    if (!copy) {
      copy = { version: 0, workspace: emptyPaperReaderLensWorkspace(), paperCreatedAt: PAPER_CREATED_AT }
      servers.set(taskId, copy)
    }
    return copy
  }
  const api = {
    getPaperReaderLensWorkspace: vi.fn(async (taskId: string) => {
      const server = serverOf(taskId)
      return { version: server.version, workspace: server.workspace, paper_created_at: server.paperCreatedAt }
    }),
    savePaperReaderLensWorkspace: vi.fn(
      async (
        taskId: string,
        baseVersion: number,
        paperCreatedAt: string,
        workspace: PaperReaderLensWorkspace,
      ) => {
        const server = serverOf(taskId)
        if (paperCreatedAt !== server.paperCreatedAt) throw new PaperReplacedError(server.version)
        if (baseVersion !== server.version) throw new ConflictError('stale')
        server.version += 1
        server.workspace = workspace
        return { version: server.version, workspace: server.workspace, paper_created_at: server.paperCreatedAt }
      },
    ),
    undoPaperReaderLensHighlights: vi.fn(),
    locatePaperReaderLensAnnotations: vi.fn(async () => ({
      annotations: [] as PaperReaderSelectionAnnotation[],
    })),
  }
  return { api: api satisfies PaperReaderLensSyncApi, servers, serverOf }
}

const stores: PaperReaderLensStore[] = []

function createStore(api: PaperReaderLensSyncApi, debounceMs = 0): PaperReaderLensStore {
  const store = new PaperReaderLensStore(api, { debounceMs })
  stores.push(store)
  return store
}

describe('PaperReaderLensStore', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.clearAllMocks()
    window.localStorage.clear()
    paperReaderLensStore.reset()
  })

  afterEach(() => {
    for (const store of stores.splice(0)) store.reset()
    paperReaderLensStore.reset()
    setAccountSession(null)
    vi.useRealTimers()
  })

  it('returns the same failed session with its edits when reopened after close', async () => {
    const { api } = createStoreApi()
    api.savePaperReaderLensWorkspace.mockRejectedValue(statusError(503))
    const store = createStore(api)
    const session = store.open('paper-a', 'paper-a-note.md', PAPER_CREATED_AT)
    await session.load()

    session.edit(() => workspaceWithNote('mine'))
    await session.flush()
    expect(session.status).toBe('error')
    expect(store.getFailedTaskIds()).toEqual(['paper-a'])

    store.close(session)
    await vi.advanceTimersByTimeAsync(0)
    expect(store.getFailedTaskIds()).toEqual(['paper-a'])

    const reopened = store.open('paper-a', 'paper-a-note.md', PAPER_CREATED_AT)
    expect(reopened).toBe(session)
    expect(reopened.getSnapshot().workspace).toEqual(workspaceWithNote('mine'))
    expect(reopened.hasUnsavedEdits).toBe(true)
  })

  it('saves a closed session after it recovers and removes its failure', async () => {
    const { api, serverOf } = createStoreApi()
    api.savePaperReaderLensWorkspace
      .mockRejectedValueOnce(statusError(503))
      .mockRejectedValueOnce(statusError(503))
    const store = createStore(api)
    const session = store.open('paper-a', 'paper-a-note.md', PAPER_CREATED_AT)
    await session.load()

    session.edit(() => workspaceWithNote('mine'))
    await session.flush()
    expect(session.status).toBe('error')
    store.close(session)
    await vi.advanceTimersByTimeAsync(0)
    expect(store.getFailedTaskIds()).toEqual(['paper-a'])

    await vi.advanceTimersByTimeAsync(5000)
    await store.flushAll()
    expect(session.status).toBe('saved')
    expect(store.getFailedTaskIds()).toEqual([])
    expect(serverOf('paper-a').workspace).toEqual(workspaceWithNote('mine'))

    const reopened = store.open('paper-a', 'paper-a-note.md', PAPER_CREATED_AT)
    expect(reopened).not.toBe(session)
    await reopened.load()
    expect(reopened.getSnapshot().workspace).toEqual(workspaceWithNote('mine'))
  })

  it('loads a clean paper again when opened after close', async () => {
    const { api } = createStoreApi({
      'paper-a': { version: 2, workspace: workspaceWithNote('stored') },
    })
    const store = createStore(api)
    const first = store.open('paper-a', 'paper-a-note.md', PAPER_CREATED_AT)
    await first.load()
    expect(first.getSnapshot().workspace).toEqual(workspaceWithNote('stored'))

    store.close(first)
    const second = store.open('paper-a', 'paper-a-note.md', PAPER_CREATED_AT)
    expect(second).not.toBe(first)
    await second.load()

    expect(api.getPaperReaderLensWorkspace).toHaveBeenCalledTimes(2)
    expect(second.getSnapshot().workspace).toEqual(workspaceWithNote('stored'))
  })

  it('keeps two papers independent when one fails to save', async () => {
    const { api, serverOf } = createStoreApi()
    const save = api.savePaperReaderLensWorkspace.getMockImplementation()
    if (!save) throw new Error('save implementation missing')
    api.savePaperReaderLensWorkspace.mockImplementation(async (taskId, baseVersion, paperCreatedAt, workspace) => {
      if (taskId === 'paper-a') throw statusError(422)
      return save(taskId, baseVersion, paperCreatedAt, workspace)
    })
    const store = createStore(api)
    const first = store.open('paper-a', 'paper-a-note.md', PAPER_CREATED_AT)
    const second = store.open('paper-b', 'paper-b-note.md', PAPER_CREATED_AT)
    await first.load()
    await second.load()

    first.edit(() => workspaceWithNote('a'))
    second.edit(() => workspaceWithNote('b'))
    await store.flushAll()

    expect(first.status).toBe('error')
    expect(first.getSnapshot().workspace).toEqual(workspaceWithNote('a'))
    expect(second.status).toBe('saved')
    expect(serverOf('paper-b').workspace).toEqual(workspaceWithNote('b'))
    expect(serverOf('paper-a').workspace).toEqual(emptyPaperReaderLensWorkspace())
    expect(store.getFailedTaskIds()).toEqual(['paper-a'])
  })

  it('reports every paper saved only once a failed paper saves', async () => {
    const { api, serverOf } = createStoreApi()
    api.savePaperReaderLensWorkspace.mockRejectedValueOnce(statusError(503))
    const store = createStore(api)
    const session = store.open('paper-a', 'paper-a-note.md', PAPER_CREATED_AT)
    await session.load()

    session.edit(() => workspaceWithNote('saved later'))
    await expect(store.flushAll()).resolves.toBe(false)
    expect(session.status).toBe('error')

    await expect(store.flushAll()).resolves.toBe(true)
    expect(session.status).toBe('saved')
    expect(serverOf('paper-a').workspace).toEqual(workspaceWithNote('saved later'))
  })

  it('prevents unload only while some session has unsaved edits', async () => {
    const { api } = createStoreApi()
    const store = createStore(api, 500)
    const session = store.open('paper-a', 'paper-a-note.md', PAPER_CREATED_AT)
    await session.load()

    const clean = new Event('beforeunload', { cancelable: true })
    window.dispatchEvent(clean)
    expect(clean.defaultPrevented).toBe(false)

    session.edit(() => workspaceWithNote('dirty'))
    const dirty = new Event('beforeunload', { cancelable: true })
    window.dispatchEvent(dirty)
    expect(dirty.defaultPrevented).toBe(true)

    await store.flushAll()
    const saved = new Event('beforeunload', { cancelable: true })
    window.dispatchEvent(saved)
    expect(saved.defaultPrevented).toBe(false)
  })

  it('retries a failed save when the browser comes online', async () => {
    const { api, serverOf } = createStoreApi()
    api.savePaperReaderLensWorkspace.mockRejectedValueOnce(statusError(503))
    const store = createStore(api)
    const session = store.open('paper-a', 'paper-a-note.md', PAPER_CREATED_AT)
    await session.load()

    session.edit(() => workspaceWithNote('queued'))
    await session.flush()
    expect(session.status).toBe('error')

    window.dispatchEvent(new Event('online'))
    await vi.advanceTimersByTimeAsync(0)
    await store.flushAll()

    expect(session.status).toBe('saved')
    expect(api.savePaperReaderLensWorkspace).toHaveBeenCalledTimes(2)
    expect(serverOf('paper-a').workspace).toEqual(workspaceWithNote('queued'))
  })

  it('discards a paper session and clears its failure', async () => {
    const { api } = createStoreApi()
    api.savePaperReaderLensWorkspace.mockRejectedValueOnce(statusError(422))
    const store = createStore(api)
    const session = store.open('paper-a', 'paper-a-note.md', PAPER_CREATED_AT)
    await session.load()

    session.edit(() => workspaceWithNote('mine'))
    await session.flush()
    expect(store.getFailedTaskIds()).toEqual(['paper-a'])

    store.discard('paper-a')
    expect(store.getFailedTaskIds()).toEqual([])
    expect(session.hasUnsavedEdits).toBe(false)

    const reopened = store.open('paper-a', 'paper-a-note.md', PAPER_CREATED_AT)
    expect(reopened).not.toBe(session)
    await reopened.load()
    expect(reopened.getSnapshot().workspace).toEqual(emptyPaperReaderLensWorkspace())
  })

  it('resolves true from flush when the paper has no session', async () => {
    const { api } = createStoreApi()
    const store = createStore(api)
    await expect(store.flush('missing-paper')).resolves.toBe(true)
    expect(api.savePaperReaderLensWorkspace).not.toHaveBeenCalled()
  })

  it('flushes one paper and resolves true once its edits are saved', async () => {
    const { api, serverOf } = createStoreApi()
    const store = createStore(api, 500)
    const session = store.open('paper-a', 'paper-a-note.md', PAPER_CREATED_AT)
    await session.load()
    session.edit(() => workspaceWithNote('mine'))

    await expect(store.flush('paper-a')).resolves.toBe(true)
    expect(session.hasUnsavedEdits).toBe(false)
    expect(session.status).toBe('saved')
    expect(serverOf('paper-a').workspace).toEqual(workspaceWithNote('mine'))
  })

  it('resolves false from flush when a save fails and keeps the edits', async () => {
    const { api } = createStoreApi()
    api.savePaperReaderLensWorkspace.mockRejectedValue(statusError(503))
    const store = createStore(api, 500)
    const session = store.open('paper-a', 'paper-a-note.md', PAPER_CREATED_AT)
    await session.load()
    session.edit(() => workspaceWithNote('mine'))

    await expect(store.flush('paper-a')).resolves.toBe(false)
    expect(session.status).toBe('error')
    expect(session.hasUnsavedEdits).toBe(true)
    expect(session.getSnapshot().workspace).toEqual(workspaceWithNote('mine'))
  })

  it('flushes a closed session kept in the background', async () => {
    const { api, serverOf } = createStoreApi()
    api.savePaperReaderLensWorkspace.mockRejectedValueOnce(statusError(503))
    const store = createStore(api, 500)
    const session = store.open('paper-a', 'paper-a-note.md', PAPER_CREATED_AT)
    await session.load()
    session.edit(() => workspaceWithNote('mine'))

    store.close(session)
    await vi.advanceTimersByTimeAsync(0)
    expect(session.status).toBe('error')
    expect(session.hasUnsavedEdits).toBe(true)

    await expect(store.flush('paper-a')).resolves.toBe(true)
    expect(session.hasUnsavedEdits).toBe(false)
    expect(serverOf('paper-a').workspace).toEqual(workspaceWithNote('mine'))
  })

  it('resets all sessions when the account changes and keeps them across a null refresh', async () => {
    mockGetPaperReaderLensWorkspace.mockResolvedValue({
      version: 0,
      workspace: emptyPaperReaderLensWorkspace(),
      paper_created_at: PAPER_CREATED_AT,
    })
    mockSavePaperReaderLensWorkspace.mockResolvedValue({
      version: 1,
      workspace: emptyPaperReaderLensWorkspace(),
      paper_created_at: PAPER_CREATED_AT,
    })
    mockLocatePaperReaderLensAnnotations.mockResolvedValue({ annotations: [] as PaperReaderSelectionAnnotation[] })

    setAccountSession('account-one')
    const session = paperReaderLensStore.open('paper-a', 'paper-a-note.md', PAPER_CREATED_AT)
    await session.load()

    setAccountSession(null)
    const sameAfterRefresh = paperReaderLensStore.open('paper-a', 'paper-a-note.md', PAPER_CREATED_AT)
    expect(sameAfterRefresh).toBe(session)

    setAccountSession('account-two')
    const reopened = paperReaderLensStore.open('paper-a', 'paper-a-note.md', PAPER_CREATED_AT)
    expect(reopened).not.toBe(session)
    await reopened.load()
  })

  it('keeps a closed session when saving answers 404 and saves once the paper recovers', async () => {
    const { api, serverOf } = createStoreApi()
    api.savePaperReaderLensWorkspace
      .mockRejectedValueOnce(statusError(404))
      .mockRejectedValueOnce(statusError(404))
    const store = createStore(api, 500)
    const session = store.open('paper-a', 'paper-a-note.md', PAPER_CREATED_AT)
    await session.load()

    session.edit(() => workspaceWithNote('mine'))
    store.close(session)
    await vi.advanceTimersByTimeAsync(0)

    expect(session.status).toBe('error')
    expect(session.hasUnsavedEdits).toBe(true)
    expect(store.getFailedTaskIds()).toEqual(['paper-a'])
    await expect(store.flush('paper-a')).resolves.toBe(false)
    expect(session.hasUnsavedEdits).toBe(true)

    const reopened = store.open('paper-a', 'paper-a-note.md', PAPER_CREATED_AT)
    expect(reopened).toBe(session)
    await reopened.retry()
    expect(reopened.status).toBe('saved')
    expect(reopened.hasUnsavedEdits).toBe(false)
    expect(serverOf('paper-a').workspace).toEqual(workspaceWithNote('mine'))
  })

  it('keeps unsaved edits when loading a background paper before saving answers 404', async () => {
    const { api, serverOf } = createStoreApi()
    const get = api.getPaperReaderLensWorkspace.getMockImplementation()
    if (!get) throw new Error('get implementation missing')
    let getFails = true
    api.getPaperReaderLensWorkspace.mockImplementation(async (taskId: string) => {
      if (getFails) throw statusError(404)
      return get(taskId)
    })
    const store = createStore(api, 500)
    const session = store.open('paper-a', 'paper-a-note.md', PAPER_CREATED_AT)
    await session.load()
    session.edit(() => workspaceWithNote('mine'))

    await expect(store.flush('paper-a')).resolves.toBe(false)
    expect(session.hasUnsavedEdits).toBe(true)
    store.close(session)
    await vi.advanceTimersByTimeAsync(0)
    expect(store.getFailedTaskIds()).toEqual(['paper-a'])

    getFails = false
    const reopened = store.open('paper-a', 'paper-a-note.md', PAPER_CREATED_AT)
    expect(reopened).toBe(session)
    await reopened.retry()
    expect(reopened.status).toBe('saved')
    expect(reopened.hasUnsavedEdits).toBe(false)
    expect(serverOf('paper-a').workspace).toEqual(workspaceWithNote('mine'))
  })

  it('keeps edits of a paper that answered 404 once and saves again', async () => {
    const { api } = createStoreApi()
    const store = createStore(api)
    const session = store.open('paper-a', 'paper-a-note.md', PAPER_CREATED_AT)
    await session.load()
    api.savePaperReaderLensWorkspace.mockRejectedValueOnce(statusError(404))
    session.edit(() => workspaceWithNote('one'))
    await session.flush()
    await session.retry()
    expect(session.status).toBe('saved')

    api.savePaperReaderLensWorkspace.mockRejectedValue(statusError(503))
    session.edit(() => workspaceWithNote('two'))
    store.close(session)
    await vi.advanceTimersByTimeAsync(0)

    expect(store.open('paper-a', 'paper-a-note.md', PAPER_CREATED_AT).getSnapshot().workspace).toEqual(workspaceWithNote('two'))
  })

  describe.each([
    { trigger: 'online retry', mode: 'online' as const },
    { trigger: 'reopen', mode: 'reopen' as const },
  ])('when a new paper reuses the id ($trigger)', ({ mode }) => {
    it.each([
      [0, 0],
      [1, 1],
      [1, 0],
      [0, 1],
      [1, 2],
    ])('does not write old edits into the new paper (versions %i -> %i)', async (oldVersion, newVersion) => {
      const { api, serverOf } = createStoreApi({
        'paper-a': { version: oldVersion, workspace: workspaceWithNote('old paper') },
      })
      const save = api.savePaperReaderLensWorkspace.getMockImplementation()
      if (!save) throw new Error('save implementation missing')
      const store = createStore(api, 500)
      const session = store.open('paper-a', 'paper-a-note.md', PAPER_CREATED_AT)
      await session.load()
      session.edit(() => workspaceWithNote('old edit'))

      if (mode === 'reopen') {
        api.savePaperReaderLensWorkspace.mockRejectedValue(Object.assign(new Error('offline'), { statusCode: 503 }))
        await expect(store.flush('paper-a')).resolves.toBe(false)
        store.close(session)
        await vi.advanceTimersByTimeAsync(0)
        api.savePaperReaderLensWorkspace.mockImplementation(save)
      }

      const server = serverOf('paper-a')
      server.paperCreatedAt = '2026-02-01T00:00:00Z'
      server.version = newVersion
      server.workspace = workspaceWithNote('new paper')

      if (mode === 'online') {
        window.dispatchEvent(new Event('online'))
        await vi.advanceTimersByTimeAsync(0)
        await session.retry()
      } else {
        const reopened = store.open('paper-a', 'paper-a-note.md', server.paperCreatedAt)
        expect(reopened).toBe(session)
        await reopened.retry()
      }

      expect(session.status).toBe('saved')
      expect(session.hasUnsavedEdits).toBe(false)
      expect(session.getSnapshot().workspace).toEqual(workspaceWithNote('new paper'))
      expect(server.workspace).toEqual(workspaceWithNote('new paper'))
      expect(server.version).toBe(newVersion)
    })

    it.each([
      [0, 0],
      [1, 1],
    ])('saves unsaved edits back once the original paper returns (versions %i -> %i)', async (version, restoredVersion) => {
      const { api, serverOf } = createStoreApi({
        'paper-a': { version, workspace: workspaceWithNote('old paper') },
      })
      const save = api.savePaperReaderLensWorkspace.getMockImplementation()
      if (!save) throw new Error('save implementation missing')
      api.savePaperReaderLensWorkspace.mockRejectedValueOnce(statusError(404))
      const store = createStore(api, 500)
      const session = store.open('paper-a', 'paper-a-note.md', PAPER_CREATED_AT)
      await session.load()
      session.edit(() => workspaceWithNote('unsaved edit'))
      await expect(store.flush('paper-a')).resolves.toBe(false)
      if (mode === 'reopen') {
        api.savePaperReaderLensWorkspace.mockRejectedValue(Object.assign(new Error('offline'), { statusCode: 503 }))
        store.close(session)
        await vi.advanceTimersByTimeAsync(0)
        api.savePaperReaderLensWorkspace.mockImplementation(save)
      }

      const server = serverOf('paper-a')
      server.version = restoredVersion
      if (mode === 'reopen') {
        const reopened = store.open('paper-a', 'paper-a-note.md', PAPER_CREATED_AT)
        expect(reopened).toBe(session)
        await reopened.retry()
      } else {
        window.dispatchEvent(new Event('online'))
        await vi.advanceTimersByTimeAsync(0)
        await session.retry()
      }

      expect(session.status).toBe('saved')
      expect(session.hasUnsavedEdits).toBe(false)
      expect(server.workspace).toEqual(workspaceWithNote('unsaved edit'))
      expect(server.version).toBe(restoredVersion + 1)
    })
  })
})
