import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  migrateLegacyPaperReaderLensWorkspace,
  PaperReaderLensLimitError,
  PaperReaderLensSession,
  type PaperReaderLensSyncApi,
} from './paperReaderLensSync'
import {
  emptyPaperReaderLensWorkspace,
  getLegacyPaperReaderLensWorkspaceStorageKey,
  PAPER_READER_LENS_LIMITS,
  paperReaderLensLimitKind,
  paperReaderLensStoredBytes,
  type PaperReaderLensWorkspace,
  type PaperReaderSelectionAnnotation,
} from './paperReaderLensWorkspace'

function workspaceWithNote(text: string): PaperReaderLensWorkspace {
  return workspaceWithNotes({ 'p1-b1': text })
}

function workspaceWithNotes(notes: Record<string, string>): PaperReaderLensWorkspace {
  return { ...emptyPaperReaderLensWorkspace(), notes }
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

interface FakeLensServer {
  version: number
  workspace: PaperReaderLensWorkspace
  paper_created_at: string
}

function createApi(
  initial: {
    version?: number
    workspace?: PaperReaderLensWorkspace
    paper_created_at?: string
    server?: FakeLensServer
  } = {},
) {
  const server: FakeLensServer = initial.server ?? {
    version: initial.version ?? 0,
    workspace: initial.workspace ?? emptyPaperReaderLensWorkspace(),
    paper_created_at: initial.paper_created_at ?? PAPER_CREATED_AT,
  }
  type Save = PaperReaderLensSyncApi['savePaperReaderLensWorkspace']
  const api = {
    getPaperReaderLensWorkspace: vi.fn(async () => ({ ...server })),
    savePaperReaderLensWorkspace: vi.fn<Parameters<Save>, ReturnType<Save>>(
      async (_taskId, baseVersion, paperCreatedAt, workspace) => {
        if (paperCreatedAt !== server.paper_created_at) throw new PaperReplacedError(server.version)
        if (baseVersion !== server.version) throw new ConflictError('stale')
        server.version += 1
        server.workspace = workspace
        return { ...server }
      },
    ),
    undoPaperReaderLensHighlights: vi.fn(async () => ({ ...server, undone: false })),
    locatePaperReaderLensAnnotations: vi.fn(async () => ({
      annotations: [] as PaperReaderSelectionAnnotation[],
    })),
  }
  return { api: api satisfies PaperReaderLensSyncApi, server }
}

describe('PaperReaderLensSession', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    window.localStorage.clear()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  describe('highlight steps', () => {
    const yellow: PaperReaderSelectionAnnotation = {
      id: 'a',
      anchor: null,
      blockIds: ['p1-b1'],
      selectedText: 'claim',
      selectedHtml: 'claim',
      color: 'yellow',
      noteText: '',
      createdAt: 1,
    }
    const green = { ...yellow, color: 'green' as const }
    const other = { ...yellow, id: 'b' }
    const highlights =
      (...annotations: PaperReaderSelectionAnnotation[]) =>
      (current: PaperReaderLensWorkspace) => ({ ...current, annotations })

    async function open(debounceMs = 500, initial?: Parameters<typeof createApi>[0]) {
      const { api, server } = createApi(initial)
      const session = new PaperReaderLensSession(api, 'paper-a', {
        documentId: 'paper-a-note.md',
        paperCreatedAt: PAPER_CREATED_AT,
        debounceMs,
      })
      await session.load()
      const saves = api.savePaperReaderLensWorkspace.mock.calls
      return { session, api, server, saves }
    }

    function caughtLimit(run: () => unknown): PaperReaderLensLimitError {
      try {
        run()
      } catch (error) {
        if (error instanceof PaperReaderLensLimitError) return error
        throw error
      }
      throw new Error('Expected a Lens limit error')
    }

    function trackUndo(opened: Awaited<ReturnType<typeof open>>): void {
      const { api, server } = opened
      const save = api.savePaperReaderLensWorkspace.getMockImplementation()
      if (!save) throw new Error('save implementation missing')
      const history = new Map<string, PaperReaderSelectionAnnotation[]>()
      api.savePaperReaderLensWorkspace.mockImplementation(async (...args) => {
        const before = server.workspace.annotations
        const saved = await save(...args)
        const group = args[4]
        if (group) history.set(group, before)
        return saved
      })
      api.undoPaperReaderLensHighlights.mockImplementation(async (_taskId, group) => {
        const restored = history.get(group)
        if (!restored) throw statusError(410)
        server.version += 1
        server.workspace = { ...server.workspace, annotations: restored }
        return { ...server, undone: true }
      })
    }

    function change(session: PaperReaderLensSession, ...annotations: PaperReaderSelectionAnnotation[]): string {
      const group = session.editHighlights(highlights(...annotations))
      if (!group) throw new Error('Expected a highlight undo group')
      return group
    }

    it('debounces once and saves add, recolor and erase with separate groups', async () => {
      const { session, saves } = await open()
      const add = change(session, yellow)
      expect(session.editHighlights(highlights({ ...yellow }))).toBeNull()
      const recolor = change(session, green)
      const erase = change(session)
      expect(new Set([add, recolor, erase]).size).toBe(3)
      await vi.advanceTimersByTimeAsync(499)
      expect(saves).toHaveLength(0)
      await vi.advanceTimersByTimeAsync(1)

      expect(saves.map(([, version, , workspace, group]) => [version, workspace.annotations, group])).toEqual([
        [0, [yellow], add],
        [1, [green], recolor],
        [2, [], erase],
      ])
      expect(session.hasUnsavedEdits).toBe(false)
    })

    it.each([0, 500])('saves a preceding note once, even in flight (debounce %i)', async (debounce) => {
      const { session, saves } = await open(debounce)
      const note = workspaceWithNote('before')
      session.edit(() => note)
      const add = change(session, yellow)
      const recolor = change(session, green)
      session.edit((current) => ({ ...current, notes: { 'p1-b1': 'after' } }))
      await session.flush()
      expect(saves).toEqual([
        ['paper-a', 0, PAPER_CREATED_AT, note],
        ['paper-a', 1, PAPER_CREATED_AT, highlights(yellow)(note), add],
        ['paper-a', 2, PAPER_CREATED_AT, highlights(green)(note), recolor],
        ['paper-a', 3, PAPER_CREATED_AT, highlights(green)(workspaceWithNote('after'))],
      ])
      expect(session.hasUnsavedEdits).toBe(false)
    })

    it('keeps one id for a conflicting anchor across steps, recoloring and a trailing edit after 409', async () => {
      const { session, server, saves } = await open()
      const point = { blockId: 'p1-b1', part: 'source' as const, offset: 0, text: 'claim' }
      const remote = { ...yellow, anchor: { start: point, end: { ...point, offset: 5 } } }
      server.version = 2
      server.workspace = highlights(remote)(workspaceWithNote('remote'))
      const add = change(session, yellow)
      const recolor = change(session, green)
      session.edit((current) => ({ ...current, notes: { b: 'local' } }))
      await session.flush()

      expect(saves.map(([, version, , , group]) => [version, group])).toEqual([
        [0, add],
        [2, add],
        [3, recolor],
        [4, undefined],
      ])
      const id = saves[1][3].annotations[1].id
      expect(id).not.toBe(remote.id)
      expect(saves.slice(1).map(([, , , workspace]) => workspace.annotations)).toEqual([
        [remote, { ...yellow, id }],
        [remote, { ...green, id }],
        [remote, { ...green, id }],
      ])
      expect(server.workspace.notes).toEqual({ 'p1-b1': 'remote', b: 'local' })
      expect(session.getSnapshot().workspace).toEqual(server.workspace)
      expect(session.hasUnsavedEdits).toBe(false)
    })

    it.each([true, false])('reconciles a lost response before retrying (stored %s)', async (stored) => {
      const { session, api, server, saves } = await open()
      api.savePaperReaderLensWorkspace.mockImplementationOnce(async (_taskId, _version, _created, workspace) => {
        if (stored) {
          server.workspace = workspace
          server.version++
        }
        throw statusError(504)
      })
      const add = change(session, yellow)
      const erase = change(session)
      await session.flush()
      expect(session.status).toBe('error')
      await session.retry()

      expect(saves.map((call) => call[4])).toEqual(stored ? [add, erase] : [add, add, erase])
      expect(server.version).toBe(2)
      expect(server.workspace.annotations).toEqual([])
      expect(session.hasUnsavedEdits).toBe(false)
    })

    it('keeps the next erase when a lost save was followed by a remote note', async () => {
      const { session, api, server, saves } = await open()
      api.savePaperReaderLensWorkspace.mockImplementationOnce(async () => {
        server.workspace = highlights(yellow)(workspaceWithNote('remote'))
        server.version = 2
        throw statusError(504)
      })
      const add = change(session, yellow)
      const erase = change(session)
      await session.flush()
      await session.retry()
      expect(saves.map((call) => call[4])).toEqual([add, erase])
      expect(server.workspace).toEqual(workspaceWithNote('remote'))
      await session.undoHighlights(add)
      expect(api.undoPaperReaderLensHighlights).toHaveBeenCalledWith('paper-a', add, PAPER_CREATED_AT)
    })

    it('keeps highlights added offline and saves them in order after reconnecting', async () => {
      const { session, api, server, saves } = await open()
      api.savePaperReaderLensWorkspace.mockRejectedValueOnce(new Error('offline'))
      const first = change(session, yellow)
      await session.flush()
      api.getPaperReaderLensWorkspace.mockRejectedValueOnce(new Error('offline'))
      const second = change(session, yellow, other)
      await session.flush()
      const third = change(session, green, other)
      await vi.advanceTimersByTimeAsync(500)
      expect(saves.map((call) => call[4])).toEqual([first, first, second, third])
      expect(server.workspace.annotations).toEqual([green, other])
      expect(session.status).toBe('saved')
    })

    it('rejects a highlight longer than 20000 code points before saving and still saves later edits', async () => {
      const { session, server, saves } = await open()
      const tooLong = { ...yellow, selectedText: 'a'.repeat(20_001) }
      expect(caughtLimit(() => session.editHighlights(highlights(tooLong))).kind).toBe('annotation')
      expect(saves).toHaveLength(0)
      expect(session.getSnapshot().workspace.annotations).toEqual([])
      expect(session.hasUnsavedEdits).toBe(false)

      const emoji = '😀'.repeat(20_000)
      const allowed = { ...yellow, selectedText: emoji }
      const group = change(session, allowed)
      await session.flush()
      expect(server.workspace.annotations).toEqual([allowed])
      session.edit((current) => ({ ...current, notes: { 'p1-b1': 'after' } }))
      await session.flush()
      expect(server.workspace).toEqual({ ...workspaceWithNote('after'), annotations: [allowed] })
      expect(saves.map((call) => call[4])).toEqual([group, undefined])
    })

    it('rejects a highlight while the workspace is near 2 MB and accepts it after shortening a block note', async () => {
      const notes = Object.fromEntries(Array.from({ length: 100 }, (_, index) => [`n${index}`, 'a'.repeat(19_987)]))
      const { session, api, server } = await open(500, {
        version: 1,
        workspace: { ...emptyPaperReaderLensWorkspace(), notes },
      })
      expect(caughtLimit(() => session.editHighlights(highlights(yellow))).kind).toBe('workspace')
      expect(api.savePaperReaderLensWorkspace).not.toHaveBeenCalled()
      expect(Object.keys(session.getSnapshot().workspace.notes)).toHaveLength(100)

      session.edit((current) => ({ ...current, notes: { ...current.notes, n0: 'short' } }))
      const group = change(session, yellow)
      await session.flush()
      expect(server.workspace.notes.n0).toBe('short')
      expect(server.workspace.annotations).toEqual([yellow])
      expect(api.savePaperReaderLensWorkspace).toHaveBeenLastCalledWith(
        'paper-a',
        expect.any(Number),
        PAPER_CREATED_AT,
        expect.anything(),
        group,
      )
      api.undoPaperReaderLensHighlights.mockImplementationOnce(async () => {
        server.version += 1
        server.workspace = { ...server.workspace, annotations: [] }
        return { ...server, undone: true }
      })
      await expect(session.undoHighlights(group)).resolves.toBe(true)
      expect(server.workspace.annotations).toEqual([])
      expect(api.undoPaperReaderLensHighlights).toHaveBeenCalledWith('paper-a', group, PAPER_CREATED_AT)
    })

    it('keeps the pending debounce timer when a highlight is rejected by the local limit check', async () => {
      const { session, api } = await open(500)
      session.edit(() => workspaceWithNote('a'.repeat(20_001)))
      expect(caughtLimit(() => session.editHighlights(highlights(yellow))).kind).toBe('workspace')
      expect(session.getSnapshot().workspace.annotations).toEqual([])
      await vi.advanceTimersByTimeAsync(499)
      expect(api.savePaperReaderLensWorkspace).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(1)
      expect(api.savePaperReaderLensWorkspace).toHaveBeenCalledTimes(1)
    })

    it.each(['add', 'erase'] as const)(
      'rejects a highlight %s while an unsaved block note is too long, then saves after shortening',
      async (action) => {
        const opened = await open()
        const { session, api, server } = opened
        trackUndo(opened)
        const existing = action === 'erase' ? change(session, yellow) : null
        if (existing) await session.flush()
        const ordinary = { ...workspaceWithNote('a'.repeat(20_001)), annotations: action === 'erase' ? [yellow] : [] }
        session.edit(() => ordinary)
        const run = () => session.editHighlights(highlights(...(action === 'erase' ? [] : [yellow])))
        expect(caughtLimit(run).kind).toBe('workspace')
        expect(session.getSnapshot().workspace).toEqual(ordinary)
        expect(session.getSnapshot().workspace.annotations).toEqual(action === 'erase' ? [yellow] : [])

        session.edit((current) => ({ ...current, notes: { 'p1-b1': 'short' } }))
        const group = change(session, ...(action === 'erase' ? [] : [yellow]))
        await session.flush()
        expect(server.workspace.notes).toEqual({ 'p1-b1': 'short' })
        expect(server.workspace.annotations).toEqual(action === 'erase' ? [] : [yellow])
        expect(api.savePaperReaderLensWorkspace).toHaveBeenLastCalledWith(
          'paper-a',
          expect.any(Number),
          PAPER_CREATED_AT,
          expect.anything(),
          group,
        )
        await expect(session.undoHighlights(group)).resolves.toBe(true)
        expect(server.workspace.annotations).toEqual(action === 'erase' ? [yellow] : [])
        if (existing) {
          await expect(session.undoHighlights(existing)).resolves.toBe(true)
          expect(server.workspace.annotations).toEqual([])
        }
      },
    )

    it('keeps a selection annotation when undoing an erase after an oversized highlight was refused', async () => {
      const opened = await open()
      const { session, server } = opened
      trackUndo(opened)
      const tooLong = { ...yellow, selectedText: 'a'.repeat(20_001) }
      expect(caughtLimit(() => session.editHighlights(highlights(tooLong))).kind).toBe('annotation')
      const note: PaperReaderSelectionAnnotation = { ...other, id: 'note', color: undefined, noteText: 'other passage' }
      session.edit((current) => ({ ...current, annotations: [note] }))
      await session.flush()
      change(session, note, yellow)
      await session.flush()
      const erase = change(session, note)
      await session.flush()
      await expect(session.undoHighlights(erase)).resolves.toBe(true)
      expect(server.workspace.annotations).toEqual([note, yellow])
      expect(server.workspace.annotations.some((annotation) => annotation.id === 'note')).toBe(true)
    })

    it.each([413, 422])(
      'clears step credentials after a server %i rejection and saves the next edit without one',
      async (status) => {
        const { session, api, server, saves } = await open(0)
        api.savePaperReaderLensWorkspace.mockRejectedValueOnce(statusError(status))
        const group = change(session, yellow)
        await session.flush()
        expect(session.status).toBe('error')

        session.edit((current) => ({ ...current, notes: { 'p1-b1': 'after' } }))
        await session.flush()
        expect(server.workspace).toEqual({ ...workspaceWithNote('after'), annotations: [yellow] })
        expect(saves.map((call) => call[4])).toEqual([group, undefined])
        expect(session.status).toBe('saved')

        api.undoPaperReaderLensHighlights.mockRejectedValueOnce(statusError(410))
        await expect(session.undoHighlights(group)).rejects.toMatchObject({ statusCode: 410 })
        expect(api.undoPaperReaderLensHighlights).toHaveBeenCalledWith('paper-a', group, PAPER_CREATED_AT)
      },
    )

    it('sends the latest local edit without a credential right after a rejected step', async () => {
      const { session, api, server, saves } = await open(500)
      let rejectSave!: (error: unknown) => void
      api.savePaperReaderLensWorkspace.mockImplementationOnce(
        () =>
          new Promise((_resolve, reject) => {
            rejectSave = reject
          }),
      )
      const group = change(session, yellow)
      const saving = session.flush()
      session.edit((current) => ({ ...current, notes: { 'p1-b1': 'during' } }))
      rejectSave(statusError(413))
      await saving

      expect(saves.map((call) => call[4])).toEqual([group, undefined])
      expect(server.workspace).toEqual({ ...workspaceWithNote('during'), annotations: [yellow] })
      expect(session.status).toBe('saved')
    })

    it('saves a queued highlight with its own credential before an overlong block note', async () => {
      const { session, api, server, saves } = await open(500)
      const save = api.savePaperReaderLensWorkspace.getMockImplementation()
      if (!save) throw new Error('save implementation missing')
      api.savePaperReaderLensWorkspace.mockImplementation(async (...args) => {
        if ((args[3].notes['p1-b1'] ?? '').length > 20_000) throw statusError(422)
        return save(...args)
      })
      const group = change(session, yellow)
      session.edit((current) => ({ ...current, notes: { 'p1-b1': 'a'.repeat(20_001) } }))
      await session.flush()

      expect(saves.map((call) => [call[4], call[3].notes])).toEqual([
        [group, {}],
        [undefined, { 'p1-b1': 'a'.repeat(20_001) }],
      ])
      expect(server.workspace).toEqual({ ...emptyPaperReaderLensWorkspace(), annotations: [yellow] })
      expect(session.status).toBe('error')

      session.edit((current) => ({ ...current, notes: { 'p1-b1': 'short' } }))
      await session.flush()
      api.undoPaperReaderLensHighlights.mockResolvedValueOnce({ ...server, undone: true })
      await expect(session.undoHighlights(group)).resolves.toBe(true)
      expect(api.undoPaperReaderLensHighlights).toHaveBeenCalledWith('paper-a', group, PAPER_CREATED_AT)
    })

    it('waits for another edit or retry after rejecting the latest in-flight edit', async () => {
      const { session, api, saves } = await open()
      api.savePaperReaderLensWorkspace.mockRejectedValue(statusError(422))
      change(session, yellow)
      const saving = session.flush()
      session.edit((current) => ({ ...current, notes: { 'p1-b1': 'during' } }))
      await saving
      expect(session.status).toBe('error')
      expect(saves).toHaveLength(2)
      expect(saves[1][3].notes).toEqual({ 'p1-b1': 'during' })
      expect(saves[1][4]).toBeUndefined()
      await vi.advanceTimersByTimeAsync(10000)
      expect(saves).toHaveLength(2)
    })

    it.each([503, 404])('retries a %i with the original group before saving a new edit', async (status) => {
      const { session, api, saves, server } = await open()
      api.savePaperReaderLensWorkspace.mockRejectedValueOnce(statusError(status))
      const group = change(session, yellow)
      await session.flush()
      session.edit((current) => ({ ...current, notes: { 'p1-b1': 'after' } }))
      await session.flush()
      expect(saves.map((call) => call[4])).toEqual([group, group, undefined])
      expect(server.workspace).toEqual(highlights(yellow)(workspaceWithNote('after')))
      expect(session.status).toBe('saved')
    })

    it('drops every pending step when the paper is replaced', async () => {
      const { session, server, saves } = await open()
      session.editHighlights(highlights(yellow))
      session.editHighlights(highlights(green))
      server.paper_created_at = '2026-02-01T00:00:00Z'
      server.workspace = workspaceWithNote('replacement')
      await session.flush()
      expect(saves).toHaveLength(1)
      expect(session.hasUnsavedEdits).toBe(false)
      session.editHighlights(highlights(other))
      await session.flush()
      expect(saves).toHaveLength(2)
      expect(server.workspace).toEqual(highlights(other)(workspaceWithNote('replacement')))
    })

    it('saves pending steps before undo and adopts the result even when a newer change won', async () => {
      const { session, api, server } = await open()
      session.editHighlights(highlights(yellow))
      const group = change(session, green)
      api.undoPaperReaderLensHighlights.mockImplementationOnce(async () => {
        expect(server.version).toBe(2)
        expect(server.workspace.annotations).toEqual([green])
        server.workspace = highlights(other)(workspaceWithNote('newer'))
        server.version = 4
        return { ...server, undone: false }
      })
      await expect(session.undoHighlights(group)).resolves.toBe(false)
      expect(api.undoPaperReaderLensHighlights).toHaveBeenCalledWith('paper-a', group, PAPER_CREATED_AT)
      expect(session.getSnapshot().workspace).toEqual(server.workspace)
      expect(session.hasUnsavedEdits).toBe(false)
    })

    it('reports the in-flight save error and keeps the group for retry', async () => {
      const { session, api } = await open(0)
      const error = statusError(503)
      api.savePaperReaderLensWorkspace.mockRejectedValueOnce(error)
      const group = change(session, yellow)
      await expect(session.undoHighlights(group)).rejects.toBe(error)
      expect(api.undoPaperReaderLensHighlights).not.toHaveBeenCalled()
      expect(session.hasUnsavedEdits).toBe(true)
      await session.retry()
      expect(api.undoPaperReaderLensHighlights).not.toHaveBeenCalled()
      expect(session.hasUnsavedEdits).toBe(false)
    })

    it('keeps the local workspace on failed undo, allows retry and rejects after disposal', async () => {
      const { session, api, server } = await open()
      const group = change(session, yellow)
      await session.flush()
      const before = session.getSnapshot()
      const error = statusError(410)
      api.undoPaperReaderLensHighlights.mockRejectedValueOnce(error)
      await expect(session.undoHighlights(group)).rejects.toBe(error)
      expect(session.getSnapshot()).toBe(before)
      api.undoPaperReaderLensHighlights.mockResolvedValueOnce({
        ...server,
        version: 2,
        workspace: emptyPaperReaderLensWorkspace(),
        undone: true,
      })
      await expect(session.undoHighlights(group)).resolves.toBe(true)
      expect(session.getSnapshot().workspace.annotations).toEqual([])
      session.dispose()
      await expect(session.undoHighlights(group)).rejects.toThrow()
      expect(api.undoPaperReaderLensHighlights).toHaveBeenCalledTimes(2)
    })

    it('runs a second undo only after the first request settles', async () => {
      const { session, api, server } = await open()
      const add = change(session, yellow)
      const recolor = change(session, green)
      await session.flush()
      let finish!: () => void
      api.undoPaperReaderLensHighlights.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finish = () => resolve({ ...server, undone: true })
          }),
      )
      const first = session.undoHighlights(recolor)
      const second = session.undoHighlights(add)
      await vi.advanceTimersByTimeAsync(0)
      expect(api.undoPaperReaderLensHighlights).toHaveBeenCalledTimes(1)
      finish()
      await expect(Promise.all([first, second])).resolves.toEqual([true, false])
      expect(api.undoPaperReaderLensHighlights.mock.calls).toEqual([
        ['paper-a', recolor, PAPER_CREATED_AT],
        ['paper-a', add, PAPER_CREATED_AT],
      ])
    })

    it('serializes undo with saves and merges edits made during the request onto the returned version', async () => {
      const { session, api, server, saves } = await open(0)
      const group = change(session, yellow)
      await session.flush()
      let finish!: () => void
      api.undoPaperReaderLensHighlights.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finish = () => {
              server.workspace = workspaceWithNote('remote')
              server.version = 3
              resolve({ ...server, undone: true })
            }
          }),
      )
      const undo = session.undoHighlights(group)
      await vi.advanceTimersByTimeAsync(0)
      session.edit((current) => ({ ...current, notes: { b: 'during' } }))
      const added = change(session, yellow, other)
      expect(saves).toHaveLength(1)
      finish()
      await expect(undo).resolves.toBe(true)
      const merged = workspaceWithNotes({ 'p1-b1': 'remote', b: 'during' })
      expect(saves.slice(1)).toEqual([
        ['paper-a', 3, PAPER_CREATED_AT, merged],
        ['paper-a', 4, PAPER_CREATED_AT, highlights(other)(merged), added],
      ])
      expect(session.getSnapshot().workspace).toEqual(server.workspace)
      expect(session.hasUnsavedEdits).toBe(false)
    })
  })

  it('loads the stored workspace and saves edits once after the debounce, against the stored version', async () => {
    const { api, server } = createApi({ version: 3, workspace: workspaceWithNote('stored') })
    const session = new PaperReaderLensSession(api, 'paper-a', {
      documentId: 'paper-a-note.md',
      debounceMs: 500,
      paperCreatedAt: PAPER_CREATED_AT,
    })

    await session.load()
    expect(session.getSnapshot().workspace).toEqual(workspaceWithNote('stored'))
    session.edit(() => workspaceWithNote('first'))
    session.edit(() => workspaceWithNote('second'))
    expect(session.hasUnsavedEdits).toBe(true)
    expect(api.savePaperReaderLensWorkspace).not.toHaveBeenCalled()

    await vi.advanceTimersByTimeAsync(499)
    expect(api.savePaperReaderLensWorkspace).not.toHaveBeenCalled()

    await vi.advanceTimersByTimeAsync(1)
    await session.flush()

    expect(api.savePaperReaderLensWorkspace).toHaveBeenCalledTimes(1)
    expect(api.savePaperReaderLensWorkspace).toHaveBeenCalledWith(
      'paper-a',
      3,
      PAPER_CREATED_AT,
      workspaceWithNote('second'),
    )
    expect(server.version).toBe(4)
    expect(session.status).toBe('saved')
  })

  it('chains a second save onto the version returned by the first', async () => {
    const { api, server } = createApi()
    const session = new PaperReaderLensSession(api, 'paper-a', {
      documentId: 'paper-a-note.md',
      debounceMs: 0,
      paperCreatedAt: PAPER_CREATED_AT,
    })
    await session.load()

    session.edit(() => workspaceWithNote('one'))
    session.edit(() => workspaceWithNote('two'))
    await session.flush()

    expect(api.savePaperReaderLensWorkspace).toHaveBeenCalledTimes(2)
    expect(api.savePaperReaderLensWorkspace).toHaveBeenNthCalledWith(
      1,
      'paper-a',
      0,
      PAPER_CREATED_AT,
      workspaceWithNote('one'),
    )
    expect(api.savePaperReaderLensWorkspace).toHaveBeenNthCalledWith(
      2,
      'paper-a',
      1,
      PAPER_CREATED_AT,
      workspaceWithNote('two'),
    )
    expect(server.version).toBe(2)
    expect(server.workspace).toEqual(workspaceWithNote('two'))
    expect(session.status).toBe('saved')
  })

  it('shows an edit made before load and merges it with the stored workspace when loading finishes', async () => {
    const { api, server } = createApi({
      version: 2,
      workspace: workspaceWithNotes({ 'p1-b1': 'server' }),
    })
    const session = new PaperReaderLensSession(api, 'paper-a', {
      documentId: 'paper-a-note.md',
      debounceMs: 0,
      paperCreatedAt: PAPER_CREATED_AT,
    })

    session.edit(() => workspaceWithNotes({ 'p2-b1': 'local' }))
    expect(session.getSnapshot().workspace.notes).toEqual({ 'p2-b1': 'local' })
    expect(session.hasUnsavedEdits).toBe(true)

    await session.load()

    expect(session.getSnapshot().workspace.notes).toEqual({ 'p1-b1': 'server', 'p2-b1': 'local' })
    expect(server.workspace.notes).toEqual({ 'p1-b1': 'server', 'p2-b1': 'local' })
    expect(server.version).toBe(3)
    expect(session.status).toBe('saved')
  })

  it('keeps edits after a load failure and saves both sides once the retry succeeds', async () => {
    const { api, server } = createApi({
      version: 1,
      workspace: workspaceWithNotes({ 'p1-b1': 'server' }),
    })
    api.getPaperReaderLensWorkspace.mockRejectedValueOnce(statusError(503))
    const session = new PaperReaderLensSession(api, 'paper-a', {
      documentId: 'paper-a-note.md',
      debounceMs: 500,
      paperCreatedAt: PAPER_CREATED_AT,
    })

    await session.load()
    expect(session.getSnapshot().loadFailed).toBe(true)
    expect(session.getSnapshot().workspace.notes).toEqual({})

    session.edit(() => workspaceWithNotes({ 'p2-b1': 'local' }))
    expect(session.getSnapshot().workspace.notes).toEqual({ 'p2-b1': 'local' })

    await vi.advanceTimersByTimeAsync(500)
    await session.flush()

    expect(session.getSnapshot().loadFailed).toBe(false)
    expect(session.getSnapshot().workspace.notes).toEqual({ 'p1-b1': 'server', 'p2-b1': 'local' })
    expect(server.workspace.notes).toEqual({ 'p1-b1': 'server', 'p2-b1': 'local' })
    expect(session.status).toBe('saved')
  })

  it('stays in error while retrying and reaches saved after three failures recover', async () => {
    const { api, server } = createApi({ version: 1, workspace: emptyPaperReaderLensWorkspace() })
    api.savePaperReaderLensWorkspace
      .mockRejectedValueOnce(statusError(503))
      .mockRejectedValueOnce(statusError(503))
      .mockRejectedValueOnce(statusError(503))
    const session = new PaperReaderLensSession(api, 'paper-a', {
      documentId: 'paper-a-note.md',
      debounceMs: 0,
      paperCreatedAt: PAPER_CREATED_AT,
    })
    await session.load()

    session.edit(() => workspaceWithNote('important'))
    await session.flush()
    expect(session.status).toBe('error')
    expect(session.hasUnsavedEdits).toBe(true)
    expect(api.savePaperReaderLensWorkspace).toHaveBeenCalledTimes(1)

    await vi.advanceTimersByTimeAsync(5000)
    expect(session.status).toBe('error')
    expect(api.savePaperReaderLensWorkspace).toHaveBeenCalledTimes(2)

    await vi.advanceTimersByTimeAsync(10000)
    expect(session.status).toBe('error')
    expect(api.savePaperReaderLensWorkspace).toHaveBeenCalledTimes(3)

    await vi.advanceTimersByTimeAsync(20000)
    await session.flush()

    expect(session.status).toBe('saved')
    expect(session.hasUnsavedEdits).toBe(false)
    expect(api.savePaperReaderLensWorkspace).toHaveBeenCalledTimes(4)
    expect(server.version).toBe(2)
    expect(server.workspace).toEqual(workspaceWithNote('important'))
  })

  it('retries with waits of 5, 10 and 20 seconds', async () => {
    const { api } = createApi()
    api.savePaperReaderLensWorkspace.mockRejectedValue(statusError(503))
    const session = new PaperReaderLensSession(api, 'paper-a', {
      documentId: 'paper-a-note.md',
      debounceMs: 0,
      paperCreatedAt: PAPER_CREATED_AT,
    })
    await session.load()

    session.edit(() => workspaceWithNote('retry'))
    await session.flush()
    expect(api.savePaperReaderLensWorkspace).toHaveBeenCalledTimes(1)

    await vi.advanceTimersByTimeAsync(4999)
    expect(api.savePaperReaderLensWorkspace).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1)
    expect(api.savePaperReaderLensWorkspace).toHaveBeenCalledTimes(2)

    await vi.advanceTimersByTimeAsync(9999)
    expect(api.savePaperReaderLensWorkspace).toHaveBeenCalledTimes(2)
    await vi.advanceTimersByTimeAsync(1)
    expect(api.savePaperReaderLensWorkspace).toHaveBeenCalledTimes(3)

    await vi.advanceTimersByTimeAsync(19999)
    expect(api.savePaperReaderLensWorkspace).toHaveBeenCalledTimes(3)
    await vi.advanceTimersByTimeAsync(1)
    expect(api.savePaperReaderLensWorkspace).toHaveBeenCalledTimes(4)
    expect(session.status).toBe('error')
    session.dispose()
  })

  it('does not retry a 422 automatically and sends again on the next edit', async () => {
    const { api, server } = createApi()
    api.savePaperReaderLensWorkspace.mockRejectedValueOnce(statusError(422))
    const session = new PaperReaderLensSession(api, 'paper-a', {
      documentId: 'paper-a-note.md',
      debounceMs: 0,
      paperCreatedAt: PAPER_CREATED_AT,
    })
    await session.load()

    session.edit(() => workspaceWithNote('rejected'))
    await session.flush()
    expect(session.status).toBe('error')
    expect(api.savePaperReaderLensWorkspace).toHaveBeenCalledTimes(1)

    await vi.advanceTimersByTimeAsync(60000)
    expect(api.savePaperReaderLensWorkspace).toHaveBeenCalledTimes(1)

    session.edit(() => workspaceWithNote('fixed'))
    await session.flush()

    expect(api.savePaperReaderLensWorkspace).toHaveBeenCalledTimes(2)
    expect(session.status).toBe('saved')
    expect(server.workspace).toEqual(workspaceWithNote('fixed'))
  })

  it('merges a server addition with the local edit on conflict and saves both', async () => {
    const { api, server } = createApi({
      version: 2,
      workspace: workspaceWithNotes({ 'p1-b1': 'base' }),
    })
    const session = new PaperReaderLensSession(api, 'paper-a', {
      documentId: 'paper-a-note.md',
      debounceMs: 0,
      paperCreatedAt: PAPER_CREATED_AT,
    })
    await session.load()
    server.version = 3
    server.workspace = workspaceWithNotes({ 'p1-b1': 'base', 'p9-b1': 'server addition' })

    session.edit(() => workspaceWithNotes({ 'p1-b1': 'base', 'p2-b1': 'local addition' }))
    await session.flush()

    expect(session.status).toBe('saved')
    expect(api.savePaperReaderLensWorkspace).toHaveBeenCalledTimes(2)
    expect(server.version).toBe(4)
    expect(server.workspace.notes).toEqual({
      'p1-b1': 'base',
      'p9-b1': 'server addition',
      'p2-b1': 'local addition',
    })
  })

  it('stops after three consecutive conflicts, reports error and keeps the edit', async () => {
    const { api, server } = createApi()
    api.savePaperReaderLensWorkspace.mockRejectedValue(new ConflictError('stale'))
    const session = new PaperReaderLensSession(api, 'paper-a', {
      documentId: 'paper-a-note.md',
      debounceMs: 0,
      paperCreatedAt: PAPER_CREATED_AT,
    })
    await session.load()

    session.edit(() => workspaceWithNote('kept'))
    await session.flush()

    expect(session.status).toBe('error')
    expect(session.hasUnsavedEdits).toBe(true)
    expect(session.getSnapshot().workspace).toEqual(workspaceWithNote('kept'))
    expect(api.savePaperReaderLensWorkspace).toHaveBeenCalledTimes(4)
    expect(api.getPaperReaderLensWorkspace).toHaveBeenCalledTimes(4)
    expect(server.version).toBe(0)
    session.dispose()
  })

  it('does not duplicate text when a lost response had stored the edit before a newer edit', async () => {
    const { api, server } = createApi({ version: 1, workspace: workspaceWithNote('base') })
    const session = new PaperReaderLensSession(api, 'paper-a', {
      documentId: 'paper-a-note.md',
      debounceMs: 0,
      paperCreatedAt: PAPER_CREATED_AT,
    })
    await session.load()
    api.savePaperReaderLensWorkspace.mockImplementationOnce(async (_taskId, _baseVersion, _createdAt, workspace) => {
      server.version += 1
      server.workspace = workspace
      throw statusError(504)
    })

    session.edit(() => workspaceWithNote('first'))
    await session.flush()
    expect(session.status).toBe('error')
    expect(server.workspace).toEqual(workspaceWithNote('first'))

    session.edit(() => workspaceWithNote('newer'))
    await session.flush()

    expect(session.status).toBe('saved')
    expect(api.savePaperReaderLensWorkspace).toHaveBeenCalledTimes(2)
    expect(server.version).toBe(3)
    expect(server.workspace).toEqual(workspaceWithNote('newer'))
  })

  it('sends another save when an edit arrives while a save is in flight', async () => {
    const { api, server } = createApi()
    const finishFirstSave: Array<() => void> = []
    api.savePaperReaderLensWorkspace.mockImplementationOnce((_taskId, _baseVersion, _createdAt, workspace) => {
      return new Promise((resolve) => {
        finishFirstSave.push(() => {
          server.version += 1
          server.workspace = workspace
          resolve({ ...server })
        })
      })
    })
    const session = new PaperReaderLensSession(api, 'paper-a', {
      documentId: 'paper-a-note.md',
      debounceMs: 0,
      paperCreatedAt: PAPER_CREATED_AT,
    })
    await session.load()

    session.edit(() => workspaceWithNote('first'))
    expect(api.savePaperReaderLensWorkspace).toHaveBeenCalledTimes(1)
    session.edit(() => workspaceWithNote('second'))
    expect(api.savePaperReaderLensWorkspace).toHaveBeenCalledTimes(1)
    const finish = finishFirstSave[0]
    if (!finish) throw new Error('first save did not start')
    finish()
    await session.flush()

    expect(api.savePaperReaderLensWorkspace).toHaveBeenCalledTimes(2)
    expect(api.savePaperReaderLensWorkspace).toHaveBeenLastCalledWith(
      'paper-a',
      1,
      PAPER_CREATED_AT,
      workspaceWithNote('second'),
    )
    expect(server.version).toBe(2)
    expect(server.workspace).toEqual(workspaceWithNote('second'))
    expect(session.status).toBe('saved')
  })

  it('ignores edits whose content did not change', async () => {
    const { api } = createApi({ version: 1, workspace: workspaceWithNote('same') })
    const session = new PaperReaderLensSession(api, 'paper-a', {
      documentId: 'paper-a-note.md',
      debounceMs: 0,
      paperCreatedAt: PAPER_CREATED_AT,
    })
    await session.load()
    const snapshot = session.getSnapshot()

    session.edit(() => workspaceWithNote('same'))
    session.edit((current) => current)
    expect(session.getSnapshot()).toBe(snapshot)
    expect(session.hasUnsavedEdits).toBe(false)

    await vi.advanceTimersByTimeAsync(1000)
    await session.flush()
    expect(api.savePaperReaderLensWorkspace).not.toHaveBeenCalled()
  })

  it('stops requesting after dispose', async () => {
    const { api } = createApi()
    const session = new PaperReaderLensSession(api, 'paper-a', {
      documentId: 'paper-a-note.md',
      debounceMs: 500,
      paperCreatedAt: PAPER_CREATED_AT,
    })
    await session.load()
    session.edit(() => workspaceWithNote('pending'))
    session.dispose()
    expect(session.hasUnsavedEdits).toBe(false)
    await vi.advanceTimersByTimeAsync(1000)
    expect(api.savePaperReaderLensWorkspace).not.toHaveBeenCalled()

    const retrying = new PaperReaderLensSession(api, 'paper-a', {
      documentId: 'paper-a-note.md',
      debounceMs: 0,
      paperCreatedAt: PAPER_CREATED_AT,
    })
    await retrying.load()
    api.savePaperReaderLensWorkspace.mockRejectedValueOnce(statusError(503))
    retrying.edit(() => workspaceWithNote('retry'))
    await retrying.flush()
    expect(retrying.status).toBe('error')
    retrying.dispose()
    await vi.advanceTimersByTimeAsync(60000)
    expect(api.savePaperReaderLensWorkspace).toHaveBeenCalledTimes(1)
  })

  it('flushes at once while loading when nothing is unsaved', async () => {
    const { api } = createApi()
    api.getPaperReaderLensWorkspace.mockReturnValueOnce(new Promise(() => undefined))
    const session = new PaperReaderLensSession(api, 'paper-a', {
      documentId: 'paper-a-note.md',
      debounceMs: 0,
      paperCreatedAt: PAPER_CREATED_AT,
    })
    void session.load()
    const flushed = vi.fn()
    void session.flush().then(flushed)
    await vi.advanceTimersByTimeAsync(0)
    expect(flushed).toHaveBeenCalled()
  })

  it('does not notify when an in-flight save ends after dispose', async () => {
    const { api, server } = createApi()
    const finishSave: Array<() => void> = []
    api.savePaperReaderLensWorkspace.mockImplementationOnce((_taskId, _baseVersion, _createdAt, workspace) => {
      return new Promise((resolve) => {
        finishSave.push(() => {
          server.version += 1
          server.workspace = workspace
          resolve({ ...server })
        })
      })
    })
    const session = new PaperReaderLensSession(api, 'paper-a', {
      documentId: 'paper-a-note.md',
      debounceMs: 0,
      paperCreatedAt: PAPER_CREATED_AT,
    })
    await session.load()
    session.edit(() => workspaceWithNote('in flight'))
    const listener = vi.fn()
    session.subscribe(listener)
    const snapshot = session.getSnapshot()
    session.dispose()
    const finish = finishSave[0]
    if (!finish) throw new Error('save did not start')
    finish()
    await Promise.resolve()
    await Promise.resolve()
    expect(listener).not.toHaveBeenCalled()
    expect(session.getSnapshot()).toBe(snapshot)
  })

  it('discards local edits when a paper with the same id was reuploaded after a 404', async () => {
    const { api, server } = createApi({ version: 5, workspace: workspaceWithNote('old') })
    const session = new PaperReaderLensSession(api, 'paper-a', {
      documentId: 'paper-a-note.md',
      debounceMs: 0,
      paperCreatedAt: PAPER_CREATED_AT,
    })
    await session.load()
    api.savePaperReaderLensWorkspace.mockRejectedValueOnce(statusError(404))
    session.edit(() => workspaceWithNote('stale'))
    await session.flush()
    expect(session.status).toBe('error')
    expect(session.hasUnsavedEdits).toBe(true)

    server.paper_created_at = '2026-02-01T00:00:00Z'
    server.version = 1
    server.workspace = workspaceWithNote('new paper')
    await session.retry()

    expect(session.status).toBe('saved')
    expect(session.hasUnsavedEdits).toBe(false)
    expect(session.getSnapshot().workspace).toEqual(workspaceWithNote('new paper'))
    expect(server.workspace).toEqual(workspaceWithNote('new paper'))
    expect(api.savePaperReaderLensWorkspace).toHaveBeenCalledTimes(2)
  })

  it('keeps the 404 through a 503 and drops local edits when the upload time changed', async () => {
    const { api, server } = createApi({ version: 5, workspace: workspaceWithNote('old') })
    const session = new PaperReaderLensSession(api, 'paper-a', {
      documentId: 'paper-a-note.md',
      debounceMs: 500,
      paperCreatedAt: PAPER_CREATED_AT,
    })
    await session.load()
    api.savePaperReaderLensWorkspace.mockRejectedValueOnce(statusError(404))
    session.edit(() => workspaceWithNote('one'))
    await session.flush()
    expect(session.status).toBe('error')

    api.savePaperReaderLensWorkspace.mockRejectedValueOnce(statusError(503))
    session.edit(() => workspaceWithNote('two'))
    await session.flush()
    expect(session.status).toBe('error')
    expect(session.hasUnsavedEdits).toBe(true)
    expect(api.savePaperReaderLensWorkspace).toHaveBeenCalledTimes(2)

    server.paper_created_at = '2026-02-01T00:00:00Z'
    server.version = 1
    server.workspace = workspaceWithNote('new paper')
    await session.retry()

    expect(session.status).toBe('saved')
    expect(session.hasUnsavedEdits).toBe(false)
    expect(session.getSnapshot().workspace).toEqual(workspaceWithNote('new paper'))
    expect(server.workspace).toEqual(workspaceWithNote('new paper'))
    expect(api.savePaperReaderLensWorkspace).toHaveBeenCalledTimes(2)
  })

  it('drops edits made while the first load failed once the paper is reuploaded', async () => {
    const { api, server } = createApi({ paper_created_at: PAPER_CREATED_AT })
    api.getPaperReaderLensWorkspace.mockRejectedValueOnce(statusError(503))
    const session = new PaperReaderLensSession(api, 'paper-a', {
      documentId: 'paper-a-note.md',
      debounceMs: 500,
      paperCreatedAt: PAPER_CREATED_AT,
    })
    await session.load()
    expect(session.getSnapshot().loadFailed).toBe(true)
    session.edit(() => workspaceWithNote('old edit'))
    expect(session.hasUnsavedEdits).toBe(true)

    server.paper_created_at = '2026-02-01T00:00:00Z'
    server.version = 1
    server.workspace = workspaceWithNote('new paper')
    await session.retry()

    expect(session.getSnapshot().loadFailed).toBe(false)
    expect(session.hasUnsavedEdits).toBe(false)
    expect(session.getSnapshot().workspace).toEqual(workspaceWithNote('new paper'))
    expect(server.workspace).toEqual(workspaceWithNote('new paper'))
    expect(api.savePaperReaderLensWorkspace).not.toHaveBeenCalled()
  })

  it('merges and saves edits when a paper that answered 404 returns at the same version', async () => {
    const { api, server } = createApi({ version: 2, workspace: workspaceWithNote('base') })
    const session = new PaperReaderLensSession(api, 'paper-a', {
      documentId: 'paper-a-note.md',
      debounceMs: 500,
      paperCreatedAt: PAPER_CREATED_AT,
    })
    await session.load()
    api.savePaperReaderLensWorkspace.mockRejectedValueOnce(statusError(404))
    session.edit(() => workspaceWithNote('mine'))
    await session.flush()
    expect(session.status).toBe('error')

    api.savePaperReaderLensWorkspace.mockRejectedValueOnce(statusError(503))
    session.edit(() => workspaceWithNote('mine again'))
    await session.flush()
    expect(session.status).toBe('error')
    expect(session.hasUnsavedEdits).toBe(true)

    await session.retry()

    expect(session.status).toBe('saved')
    expect(session.hasUnsavedEdits).toBe(false)
    expect(session.getSnapshot().workspace).toEqual(workspaceWithNote('mine again'))
    expect(server.workspace).toEqual(workspaceWithNote('mine again'))
    expect(server.version).toBe(3)
  })

  describe('two tabs sharing one paper', () => {
    const yellow: PaperReaderSelectionAnnotation = {
      id: 'a',
      anchor: null,
      blockIds: ['p1-b1'],
      selectedText: 'claim',
      selectedHtml: 'claim',
      color: 'yellow',
      noteText: 'OLD',
      createdAt: 1,
    }
    type TabAction = 'recolor' | 'erase' | 'writeNote'

    function applyAction(session: PaperReaderLensSession, action: TabAction): void {
      if (action === 'writeNote') {
        session.edit((current) => ({ ...current, annotations: [{ ...yellow, noteText: 'NEW' }] }))
        return
      }
      const color: PaperReaderSelectionAnnotation['color'] = action === 'recolor' ? 'green' : undefined
      session.editHighlights((current) => ({ ...current, annotations: [{ ...yellow, color }] }))
    }

    async function openTabs() {
      const initial = createApi({
        workspace: { ...emptyPaperReaderLensWorkspace(), annotations: [yellow] },
      })
      const tabA = createApi({ server: initial.server })
      const tabB = createApi({ server: initial.server })
      const options = { documentId: 'paper-a-note.md', debounceMs: 500, paperCreatedAt: PAPER_CREATED_AT }
      const sessionA = new PaperReaderLensSession(tabA.api, 'paper-a', options)
      const sessionB = new PaperReaderLensSession(tabB.api, 'paper-a', options)
      await Promise.all([sessionA.load(), sessionB.load()])
      return { sessionA, sessionB, tabA, tabB, server: initial.server }
    }

    const orders = [
      { name: 'tab A recolors first, then tab B writes the note', action: 'recolor', aFirst: true, color: 'green' },
      { name: 'tab B writes the note first, then tab A recolors', action: 'recolor', aFirst: false, color: 'green' },
      {
        name: 'tab A erases the color first, then tab B writes the note',
        action: 'erase',
        aFirst: true,
        color: undefined,
      },
      {
        name: 'tab B writes the note first, then tab A erases the color',
        action: 'erase',
        aFirst: false,
        color: undefined,
      },
    ] as const

    it.each(orders)('$name, and the 409 merge keeps both edits', async ({ action, aFirst, color }) => {
      const { sessionA, sessionB, tabA, tabB, server } = await openTabs()
      if (aFirst) {
        applyAction(sessionA, action)
        await sessionA.flush()
        applyAction(sessionB, 'writeNote')
        await sessionB.flush()
      } else {
        applyAction(sessionB, 'writeNote')
        await sessionB.flush()
        applyAction(sessionA, action)
        await sessionA.flush()
      }

      expect(server.workspace.annotations).toEqual([{ ...yellow, noteText: 'NEW', color }])
      expect(sessionA.status).toBe('saved')
      expect(sessionB.status).toBe('saved')
      const secondTab = aFirst ? tabB : tabA
      expect(secondTab.api.savePaperReaderLensWorkspace).toHaveBeenCalledTimes(2)
    })

    it('keeps the erase undo group through a 409 merge so undo can send it', async () => {
      const { sessionA, sessionB, tabA, server } = await openTabs()
      applyAction(sessionB, 'writeNote')
      await sessionB.flush()
      const group = sessionA.editHighlights((current) => ({
        ...current,
        annotations: [{ ...yellow, color: undefined }],
      }))
      if (!group) throw new Error('Expected a highlight undo group')
      await sessionA.flush()

      expect(tabA.api.savePaperReaderLensWorkspace.mock.calls.map((call) => call[4])).toEqual([group, group])
      expect(server.workspace.annotations).toEqual([{ ...yellow, noteText: 'NEW', color: undefined }])
      tabA.api.undoPaperReaderLensHighlights.mockResolvedValueOnce({ ...server, undone: true })
      await expect(sessionA.undoHighlights(group)).resolves.toBe(true)
      expect(tabA.api.undoPaperReaderLensHighlights).toHaveBeenCalledWith('paper-a', group, PAPER_CREATED_AT)
    })
  })
})

describe('migrateLegacyPaperReaderLensWorkspace', () => {
  beforeEach(() => {
    window.localStorage.clear()
  })

  const legacyKey = getLegacyPaperReaderLensWorkspaceStorageKey('paper-a-note.md')
  const annotation = {
    id: 'a1',
    blockIds: ['p1-b1'],
    selectedText: 'is all you need',
    selectedHtml: '<p>is all you need</p>',
    noteText: 'key claim',
    color: 'yellow' as const,
    createdAt: 1,
  }
  const oldAnchor = { start: { path: [0, 0], offset: 3 }, end: { path: [0, 0], offset: 9 } }
  const locatedAnchor = {
    start: { blockId: 'p1-b1', part: 'source' as const, offset: 3, text: 'is all you need' },
    end: { blockId: 'p1-b1', part: 'source' as const, offset: 9, text: 'Attention is all' },
  }

  it('uploads a browser-kept workspace to an empty server copy and clears the key', async () => {
    const { api, server } = createApi()
    window.localStorage.setItem(legacyKey, JSON.stringify({ notes: { 'p1-b1': 'from this browser' } }))

    const migrated = await migrateLegacyPaperReaderLensWorkspace(api, 'paper-a', 'paper-a-note.md', PAPER_CREATED_AT)

    expect(migrated?.workspace.notes).toEqual({ 'p1-b1': 'from this browser' })
    expect(server.workspace.notes).toEqual({ 'p1-b1': 'from this browser' })
    expect(api.locatePaperReaderLensAnnotations).not.toHaveBeenCalled()
    expect(window.localStorage.getItem(legacyKey)).toBeNull()
  })

  it('merges into an existing server copy without dropping what the server holds', async () => {
    const { api, server } = createApi({
      version: 2,
      workspace: { ...workspaceWithNote('server note'), handoff: { tags: ['os'], remarks: 'server remarks' } },
    })
    window.localStorage.setItem(
      legacyKey,
      JSON.stringify({
        notes: { 'p1-b1': 'stale local', 'p2-b1': 'local only' },
        handoff: { tags: ['local'], remarks: '' },
      }),
    )

    await migrateLegacyPaperReaderLensWorkspace(api, 'paper-a', 'paper-a-note.md', PAPER_CREATED_AT)

    expect(server.workspace.notes).toEqual({ 'p1-b1': 'server note', 'p2-b1': 'local only' })
    expect(server.workspace.handoff).toEqual({ tags: ['os'], remarks: 'server remarks' })
    expect(window.localStorage.getItem(legacyKey)).toBeNull()
  })

  it('locates an old-format anchor on the server, saves the new anchor and clears the key', async () => {
    const { api, server } = createApi()
    window.localStorage.setItem(
      legacyKey,
      JSON.stringify({ annotations: [{ ...annotation, anchor: oldAnchor }] }),
    )
    api.locatePaperReaderLensAnnotations.mockResolvedValueOnce({
      annotations: [{ ...annotation, anchor: locatedAnchor }],
    })

    const migrated = await migrateLegacyPaperReaderLensWorkspace(api, 'paper-a', 'paper-a-note.md', PAPER_CREATED_AT)

    expect(api.locatePaperReaderLensAnnotations).toHaveBeenCalledWith('paper-a', [
      { ...annotation, anchor: oldAnchor },
    ])
    expect(server.workspace.annotations).toEqual([{ ...annotation, anchor: locatedAnchor }])
    expect(migrated?.workspace.annotations).toEqual([{ ...annotation, anchor: locatedAnchor }])
    expect(window.localStorage.getItem(legacyKey)).toBeNull()
  })

  it('keeps the text and note of an annotation the server cannot locate', async () => {
    const { api, server } = createApi()
    window.localStorage.setItem(
      legacyKey,
      JSON.stringify({ annotations: [{ ...annotation, anchor: oldAnchor }] }),
    )
    api.locatePaperReaderLensAnnotations.mockResolvedValueOnce({
      annotations: [{ ...annotation, anchor: null }],
    })

    await migrateLegacyPaperReaderLensWorkspace(api, 'paper-a', 'paper-a-note.md', PAPER_CREATED_AT)

    expect(server.workspace.annotations).toEqual([{ ...annotation, anchor: null }])
    expect(window.localStorage.getItem(legacyKey)).toBeNull()
  })

  it('keeps the browser copy and skips the save when locating fails with 503', async () => {
    const { api } = createApi()
    api.locatePaperReaderLensAnnotations.mockRejectedValueOnce(
      Object.assign(new Error('unavailable'), { statusCode: 503 }),
    )
    window.localStorage.setItem(
      legacyKey,
      JSON.stringify({ annotations: [{ ...annotation, anchor: oldAnchor }] }),
    )

    await expect(migrateLegacyPaperReaderLensWorkspace(api, 'paper-a', 'paper-a-note.md', PAPER_CREATED_AT)).rejects.toThrow(
      'unavailable',
    )

    expect(api.savePaperReaderLensWorkspace).not.toHaveBeenCalled()
    expect(window.localStorage.getItem(legacyKey)).not.toBeNull()
  })

  it('keeps the browser copy when locating finds the paper is gone and retries later', async () => {
    const { api, server } = createApi()
    api.locatePaperReaderLensAnnotations.mockRejectedValueOnce(Object.assign(new Error('gone'), { statusCode: 404 }))
    window.localStorage.setItem(
      legacyKey,
      JSON.stringify({ annotations: [{ ...annotation, anchor: oldAnchor }] }),
    )

    await expect(migrateLegacyPaperReaderLensWorkspace(api, 'paper-a', 'paper-a-note.md', PAPER_CREATED_AT)).rejects.toThrow('gone')

    expect(api.savePaperReaderLensWorkspace).not.toHaveBeenCalled()
    expect(window.localStorage.getItem(legacyKey)).not.toBeNull()

    api.locatePaperReaderLensAnnotations.mockResolvedValueOnce({
      annotations: [{ ...annotation, anchor: locatedAnchor }],
    })
    const migrated = await migrateLegacyPaperReaderLensWorkspace(api, 'paper-a', 'paper-a-note.md', PAPER_CREATED_AT)

    expect(migrated?.workspace.annotations).toEqual([{ ...annotation, anchor: locatedAnchor }])
    expect(server.workspace.annotations).toEqual([{ ...annotation, anchor: locatedAnchor }])
    expect(window.localStorage.getItem(legacyKey)).toBeNull()
  })

  it('locates annotations once when a conflicting save is retried', async () => {
    const { api, server } = createApi()
    api.locatePaperReaderLensAnnotations.mockResolvedValueOnce({
      annotations: [{ ...annotation, anchor: locatedAnchor }],
    })
    api.savePaperReaderLensWorkspace.mockRejectedValueOnce(new ConflictError('stale'))
    window.localStorage.setItem(
      legacyKey,
      JSON.stringify({ annotations: [{ ...annotation, anchor: oldAnchor }] }),
    )

    const migrated = await migrateLegacyPaperReaderLensWorkspace(api, 'paper-a', 'paper-a-note.md', PAPER_CREATED_AT)

    expect(api.locatePaperReaderLensAnnotations).toHaveBeenCalledTimes(1)
    expect(api.savePaperReaderLensWorkspace).toHaveBeenCalledTimes(2)
    expect(server.workspace.annotations).toEqual([{ ...annotation, anchor: locatedAnchor }])
    expect(migrated?.version).toBe(1)
    expect(window.localStorage.getItem(legacyKey)).toBeNull()
  })

  it('keeps a current anchor without asking the server to locate it', async () => {
    const { api, server } = createApi()
    window.localStorage.setItem(
      legacyKey,
      JSON.stringify({ annotations: [{ ...annotation, anchor: locatedAnchor }] }),
    )

    await migrateLegacyPaperReaderLensWorkspace(api, 'paper-a', 'paper-a-note.md', PAPER_CREATED_AT)

    expect(api.locatePaperReaderLensAnnotations).not.toHaveBeenCalled()
    expect(server.workspace.annotations).toEqual([{ ...annotation, anchor: locatedAnchor }])
  })

  it('keeps the browser copy when the upload fails so the next visit retries', async () => {
    const { api } = createApi()
    api.savePaperReaderLensWorkspace.mockRejectedValueOnce(Object.assign(new Error('boom'), { statusCode: 503 }))
    window.localStorage.setItem(legacyKey, JSON.stringify({ notes: { 'p1-b1': 'precious' } }))

    await expect(migrateLegacyPaperReaderLensWorkspace(api, 'paper-a', 'paper-a-note.md', PAPER_CREATED_AT)).rejects.toThrow('boom')

    expect(window.localStorage.getItem(legacyKey)).not.toBeNull()
  })

  it('keeps the browser copy when the paper is gone on save and uploads it after the paper returns', async () => {
    const { api, server } = createApi()
    api.savePaperReaderLensWorkspace.mockRejectedValueOnce(Object.assign(new Error('gone'), { statusCode: 404 }))
    window.localStorage.setItem(legacyKey, JSON.stringify({ notes: { 'p1-b1': 'orphan' } }))

    await expect(migrateLegacyPaperReaderLensWorkspace(api, 'paper-a', 'paper-a-note.md', PAPER_CREATED_AT)).rejects.toThrow('gone')
    expect(window.localStorage.getItem(legacyKey)).not.toBeNull()

    const migrated = await migrateLegacyPaperReaderLensWorkspace(api, 'paper-a', 'paper-a-note.md', PAPER_CREATED_AT)

    expect(migrated?.workspace.notes).toEqual({ 'p1-b1': 'orphan' })
    expect(server.workspace.notes).toEqual({ 'p1-b1': 'orphan' })
    expect(window.localStorage.getItem(legacyKey)).toBeNull()
  })

  it('clears a browser copy when the id was reused by a new paper after its save answered 404', async () => {
    const { api, server } = createApi({ paper_created_at: PAPER_CREATED_AT })
    api.savePaperReaderLensWorkspace.mockRejectedValueOnce(statusError(404))
    window.localStorage.setItem(legacyKey, JSON.stringify({ notes: { 'p1-b1': 'orphan' } }))

    await expect(migrateLegacyPaperReaderLensWorkspace(api, 'paper-a', 'paper-a-note.md', PAPER_CREATED_AT)).rejects.toThrow(
      'status 404',
    )
    expect(JSON.parse(window.localStorage.getItem(legacyKey) ?? '{}').paperCreatedAt).toBe(PAPER_CREATED_AT)

    server.paper_created_at = '2026-02-01T00:00:00Z'
    server.version = 1
    server.workspace = workspaceWithNote('new paper')
    api.savePaperReaderLensWorkspace.mockClear()

    await expect(
      migrateLegacyPaperReaderLensWorkspace(api, 'paper-a', 'paper-a-note.md', server.paper_created_at),
    ).resolves.toBeNull()

    expect(api.savePaperReaderLensWorkspace).not.toHaveBeenCalled()
    expect(window.localStorage.getItem(legacyKey)).toBeNull()
    expect(server.workspace).toEqual(workspaceWithNote('new paper'))
  })

  it('does nothing when the browser holds no workspace for the paper', async () => {
    const { api } = createApi()

    await expect(migrateLegacyPaperReaderLensWorkspace(api, 'paper-a', 'paper-a-note.md', PAPER_CREATED_AT)).resolves.toBeNull()

    expect(api.getPaperReaderLensWorkspace).not.toHaveBeenCalled()
  })
})

describe('unsaved workspace content stays bound to its paper upload time', () => {
  const legacyKey = getLegacyPaperReaderLensWorkspaceStorageKey('paper-a-note.md')
  const NEW_PAPER_CREATED_AT = '2026-02-01T00:00:00Z'

  type ContentSource = 'page-edit' | 'legacy-copy'
  type HoldTiming = 'first-get' | 'first-put' | 'retry-after-409'
  type ServerOutcome = 'reupload' | 'restore'

  const ruleCases: Array<{ source: ContentSource; timing: HoldTiming; clearLegacyKey: boolean }> = [
    { source: 'page-edit', timing: 'first-get', clearLegacyKey: false },
    { source: 'page-edit', timing: 'first-put', clearLegacyKey: false },
    { source: 'page-edit', timing: 'retry-after-409', clearLegacyKey: false },
    { source: 'legacy-copy', timing: 'first-get', clearLegacyKey: false },
    { source: 'legacy-copy', timing: 'first-get', clearLegacyKey: true },
    { source: 'legacy-copy', timing: 'first-put', clearLegacyKey: false },
    { source: 'legacy-copy', timing: 'first-put', clearLegacyKey: true },
    { source: 'legacy-copy', timing: 'retry-after-409', clearLegacyKey: false },
    { source: 'legacy-copy', timing: 'retry-after-409', clearLegacyKey: true },
  ]

  beforeEach(() => {
    window.localStorage.clear()
  })

  async function runCase(
    scenario: (typeof ruleCases)[number],
    outcome: ServerOutcome,
  ): Promise<{ version: number; workspace: PaperReaderLensWorkspace }> {
    window.localStorage.clear()
    const { api, server } = createApi()
    if (scenario.source === 'legacy-copy') {
      window.localStorage.setItem(legacyKey, JSON.stringify({ notes: { 'p1-b1': 'old edit' } }))
    }
    let releaseGate!: () => void
    const gate = new Promise<void>((resolve) => {
      releaseGate = resolve
    })
    let signalHeld!: () => void
    const held = new Promise<void>((resolve) => {
      signalHeld = resolve
    })
    const defaultGet = api.getPaperReaderLensWorkspace.getMockImplementation()
    const defaultSave = api.savePaperReaderLensWorkspace.getMockImplementation()
    if (!defaultGet || !defaultSave) throw new Error('api implementations missing')
    let getCalls = 0
    let saveCalls = 0
    api.getPaperReaderLensWorkspace.mockImplementation(async () => {
      getCalls += 1
      const holdGetCall =
        scenario.timing === 'first-get' ? 1 : scenario.timing === 'retry-after-409' ? 2 : 0
      if (getCalls === holdGetCall) {
        signalHeld()
        await gate
      }
      return defaultGet()
    })
    api.savePaperReaderLensWorkspace.mockImplementation(async (...args) => {
      saveCalls += 1
      if (scenario.timing === 'retry-after-409' && saveCalls === 1) throw new ConflictError('stale')
      if (scenario.timing === 'first-put' && saveCalls === 1) {
        signalHeld()
        await gate
      }
      return defaultSave(...args)
    })

    const session = new PaperReaderLensSession(api, 'paper-a', {
      documentId: 'paper-a-note.md',
      debounceMs: 0,
      paperCreatedAt: PAPER_CREATED_AT,
    })
    let settled: Promise<void>
    if (scenario.source === 'page-edit' && scenario.timing === 'first-get') {
      settled = session.load()
      await held
      session.edit(() => workspaceWithNote('old edit'))
    } else if (scenario.source === 'page-edit') {
      await session.load()
      session.edit(() => workspaceWithNote('old edit'))
      settled = session.flush()
    } else {
      settled = session.load()
    }
    await held
    if (scenario.source === 'legacy-copy' && scenario.clearLegacyKey) {
      window.localStorage.removeItem(legacyKey)
    }
    if (outcome === 'reupload') {
      server.version = 1
      server.workspace = workspaceWithNote('new paper')
      server.paper_created_at = NEW_PAPER_CREATED_AT
    } else {
      server.version = 2
      server.workspace = workspaceWithNotes({ 'p0-b0': 'restored paper' })
      server.paper_created_at = PAPER_CREATED_AT
    }
    releaseGate()
    await settled
    session.dispose()
    return { version: server.version, workspace: server.workspace }
  }

  it.each(ruleCases)(
    'keeps $source content bound during $timing (legacy key cleared by another tab: $clearLegacyKey)',
    async (scenario) => {
      const reuploaded = await runCase(scenario, 'reupload')
      expect(reuploaded).toEqual({ version: 1, workspace: workspaceWithNote('new paper') })

      const restored = await runCase(scenario, 'restore')
      expect(restored).toEqual({
        version: 3,
        workspace: workspaceWithNotes({ 'p0-b0': 'restored paper', 'p1-b1': 'old edit' }),
      })
    },
  )
})
describe('Lens workspace limits mirror the server', () => {
  const read = (path: string) => readFileSync(resolve(process.cwd(), path), 'utf8')
  const pyInt = (source: string, name: string): number => {
    const match = new RegExp(`^${name}\\s*=\\s*([0-9_]+)\\s*$`, 'm').exec(source)
    if (!match) throw new Error(`Missing ${name}`)
    return Number(match[1].replaceAll('_', ''))
  }

  it('counts the bytes the server stores', () => {
    const point = { blockId: 'p1-b1', part: 'source' as const, offset: 3, text: '能量 "x"' }
    const sized = {
      id: 'a',
      blockIds: ['p1-b1', 'p1-b2'],
      selectedText: 'é',
      selectedHtml: '<b>é</b>',
      noteText: '',
      createdAt: 1700000000000,
    }
    const annotation = { ...sized, anchor: { start: point, end: { ...point, offset: 9 } } }
    const workspace: PaperReaderLensWorkspace = {
      notes: { 'p1-b1': '笔记😀\n"quoted" \\ \u0001', 'p1-b2': '' },
      annotations: [annotation, { ...annotation, id: 'b', anchor: null, blockIds: [], color: 'blue', createdAt: 1.5 }],
      board: [
        { id: 'i', blockId: 'p1-b1', kind: 'text', title: 't', text: '', pageIndex: 0, createdAt: 1700000000000 },
      ],
      handoff: { tags: ['a', 'b'], remarks: 'r' },
    }
    // len(json.dumps(LensWorkspace(...).model_dump(by_alias=True, mode="json"), ensure_ascii=False).encode())
    expect(paperReaderLensStoredBytes(workspace)).toBe(753)
    expect(paperReaderLensStoredBytes(emptyPaperReaderLensWorkspace())).toBe(85)
  })

  it('counts omitted fields with the defaults the server stores', () => {
    const workspace = {
      ...emptyPaperReaderLensWorkspace(),
      annotations: [{ id: 'a', anchor: null, blockIds: [], selectedText: 's', selectedHtml: 'h', createdAt: 1.25 }],
    } as unknown as PaperReaderLensWorkspace
    expect(paperReaderLensStoredBytes(workspace)).toBe(220)
    expect(paperReaderLensLimitKind(workspace)).toBeNull()
  })

  it('refuses a board item the server requires to carry an id, block and title', () => {
    const workspace = {
      ...emptyPaperReaderLensWorkspace(),
      board: [{ id: 'i', blockId: 'p1-b1', kind: 'text' as const, title: '', text: '', pageIndex: 0, createdAt: 1 }],
    }
    expect(paperReaderLensLimitKind(workspace)).toBe('workspace')
  })

  it('matches the constants in lens_schemas.py and lens_service.py', () => {
    const schemas = read('backend/app/paper_reader/lens_schemas.py')
    const service = read('backend/app/paper_reader/lens_service.py')
    const names = [
      'MAX_TEXT_CHARS',
      'MAX_HTML_CHARS',
      'MAX_ID_CHARS',
      'MAX_NOTES',
      'MAX_ANNOTATIONS',
      'MAX_BOARD_ITEMS',
      'MAX_ANCHOR_TEXT_CHARS',
    ] as const
    for (const name of names) expect(PAPER_READER_LENS_LIMITS[name], name).toBe(pyInt(schemas, name))
    expect(PAPER_READER_LENS_LIMITS.MAX_WORKSPACE_BYTES).toBe(pyInt(service, 'MAX_WORKSPACE_BYTES'))
    const blockIds = /block_ids: list\[str\] = Field\(default_factory=list, max_length=(\d+), alias="blockIds"\)/.exec(
      schemas,
    )
    expect(PAPER_READER_LENS_LIMITS.MAX_BLOCK_IDS).toBe(Number(blockIds?.[1]))
    expect(schemas).toContain(
      `title: str = Field(..., min_length=1, max_length=${PAPER_READER_LENS_LIMITS.MAX_BOARD_TITLE_CHARS})`,
    )
    expect(schemas).toContain(
      `tags: list[str] = Field(default_factory=list, max_length=${PAPER_READER_LENS_LIMITS.MAX_HANDOFF_TAGS})`,
    )
    expect(schemas).toContain(`if any(len(tag) > ${PAPER_READER_LENS_LIMITS.MAX_HANDOFF_TAG_CHARS} for tag in value):`)
  })
})
