import { act, fireEvent, render, renderHook, screen, waitFor, within } from '@testing-library/react'
import { useState } from 'react'
import { BrowserRouter } from 'react-router-dom'
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { HtmlNoteView } from '../../pages/HtmlNotes/types'
import { useNoteLocation } from '../../pages/HtmlNotes/useNoteLocation'
import type { VibeBranchNode, VibeExplanation, VibeRetellRequest, VibeRetellResult } from '../../services/api/vibeStudyApi'
import { TEST_URL_PANELS } from '../../test/workbenchFixture'
import { NotificationContainer, NotificationProvider } from '../NotificationSystem'
import { useNoteExplanation } from './useNoteExplanation'
import { noteScoped } from './vibeDocuments'
import { createVibeRuntime, VibeRuntimeContext, type VibeRuntime } from './vibeRuntime'
import { VibeStudyPanel, type DeepLearnRequest } from './VibeStudyPanel'

vi.mock('@panzoom/panzoom', () => vi.importActual('@panzoom/panzoom/dist/panzoom.es.js'))
beforeAll(() => {
  HTMLDialogElement.prototype.showModal = function () {
    this.open = true
  }
})
vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    i18n: { language: 'en', resolvedLanguage: 'en' },
    t: (key: string, options?: Record<string, unknown>) =>
      Object.entries(options ?? {}).reduce((text, [name, value]) => text.replace(`{{${name}}}`, String(value)), key),
  }),
}))

const api = vi.hoisted(() => ({
  getVibeExplanation: vi.fn(),
  putVibeExplanation: vi.fn(),
  deleteVibeExplanation: vi.fn(),
  listVibeRetells: vi.fn(),
  judgeVibeRetell: vi.fn(),
  getVibeTree: vi.fn(),
  getVibeNoteTree: vi.fn(),
  deleteStudyBranch: vi.fn(),
  putVibeNoteTree: vi.fn(),
  putVibeTree: vi.fn(),
}))
const agent = vi.hoisted(() => ({ explainNote: vi.fn(), exploreBranch: vi.fn() }))
const catalogState = vi.hoisted(() => ({
  current: {
    sources: [
      {
        source: 'p1',
        provider_id: 'pi',
        endpoint_id: 'p1',
        label: 'Endpoint One',
        kind: 'endpoint',
        driver: 'openai_chat',
        is_default: true,
        usable: true,
        code: '',
        reason: '',
        models: [
          {
            id: 'model-a',
            label: 'model-a',
            thinking_options: [],
            blocked: {},
          },
        ],
      },
    ],
    status: 'ready',
    error: null,
    refresh: vi.fn(),
  },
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
vi.mock('../../agents/vibeStudy/runVibeAgent', () => agent)
vi.mock('../../contexts/ModelCatalogContext', () => ({
  useModelCatalog: () => catalogState.current,
  useOptionalModelCatalog: () => catalogState.current,
}))
vi.mock('../MarkdownRenderer', () => ({ MarkdownRenderer: ({ content }: { content: string }) => <p>{content}</p> }))
vi.mock('../ChatInterface/AgentStepTrail', () => ({
  AgentStepTrail: ({ steps }: { steps: ReadonlyArray<{ id: string }> }) => (
    <ul>
      {steps.map((step) => (
        <li key={step.id}>{step.id}</li>
      ))}
    </ul>
  ),
}))

/** A model run the test finishes, fails or feeds by hand. */
interface Run {
  context: { model: string; scope: { task_id: string } }
  input: Record<string, unknown>
  handlers: { onDraft: (draft: unknown) => void; onStep: (step: unknown) => void }
  signal: AbortSignal
  resolve: (value: unknown) => void
  reject: (failure: Error) => void
}
interface Judgment {
  taskId: string
  body: VibeRetellRequest
  signal: AbortSignal
  resolve: (result: VibeRetellResult) => void
  reject: (failure: Error) => void
}
let explains: Run[]
let branches: Run[]
let judgments: Judgment[]

function hold(runs: Run[], context: Run['context'], input: Run['input'], handlers: Run['handlers'], signal: AbortSignal) {
  return new Promise((resolve, reject) => runs.push({ context, input, handlers, signal, resolve, reject }))
}

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((res) => (resolve = res))
  return { promise, resolve }
}

/** The nth run of a kind, once the model has been asked. */
async function asked(runs: Run[], index = 0): Promise<Run> {
  await waitFor(() => expect(runs.length).toBeGreaterThan(index))
  return runs[index]
}

async function askedJudge(index = 0): Promise<Judgment> {
  await waitFor(() => expect(judgments.length).toBeGreaterThan(index))
  return judgments[index]
}

const body = (summary: string) => ({ mode: 'draw', summary, diagram: null, steps: [], model: 'model-a' })
const stored = (summary: string): VibeExplanation => ({
  ...(body(summary) as Omit<VibeExplanation, 'created_at' | 'stale'>),
  created_at: '2026-01-01T00:00:00Z',
  stale: false,
})
type StoredTree = { version: number; nodes: VibeBranchNode[]; hidden_count?: number }
const node = (id: string, anchor: string, answer: string): VibeBranchNode => ({
  id,
  parent_id: null,
  anchor_text: anchor,
  answer,
  diagram: null,
  model: 'model-a',
  created_at: '2026-01-01T00:00:00Z',
})
const answer = (text: string) => ({ answer: text, diagram: null })

let runtime: VibeRuntime
/** What the fake server holds, by note. */
let explanations: Map<string, VibeExplanation>
let trees: Map<string, { version: number; nodes: VibeBranchNode[] }>

beforeEach(() => {
  vi.clearAllMocks()
  runtime = createVibeRuntime()
  explains = []
  branches = []
  judgments = []
  explanations = new Map()
  trees = new Map()
  const tree = (id: string) => trees.get(id) ?? { version: 0, nodes: [] }
  agent.explainNote.mockImplementation((context, handlers, signal) => hold(explains, context, {}, handlers, signal))
  agent.exploreBranch.mockImplementation((context, input, handlers, signal) =>
    hold(branches, context, input, handlers, signal),
  )
  api.judgeVibeRetell.mockImplementation(
    (taskId: string, body: VibeRetellRequest, options: { signal: AbortSignal }) =>
      new Promise<VibeRetellResult>((resolve, reject) =>
        judgments.push({ taskId, body, signal: options.signal, resolve, reject }),
      ),
  )
  api.getVibeExplanation.mockImplementation(async (id: string) => explanations.get(id) ?? null)
  api.putVibeExplanation.mockImplementation(async (id: string, value: VibeExplanation) => {
    const saved = { ...value, created_at: '2026-01-01T00:00:00Z', stale: false }
    explanations.set(id, saved)
    return saved
  })
  api.listVibeRetells.mockResolvedValue({ entries: [] })
  api.getVibeNoteTree.mockImplementation(async (id: string) => tree(id))
  api.getVibeTree.mockImplementation(async (id: string) => tree(id))
  const put = async (id: string, version: number, nodes: VibeBranchNode[]) => {
    trees.set(id, { version: version + 1, nodes })
    return trees.get(id)
  }
  api.putVibeNoteTree.mockImplementation(put)
  api.putVibeTree.mockImplementation(put)
})

const wrapper = ({ children }: { children: React.ReactNode }) => (
  <VibeRuntimeContext.Provider value={runtime}>{children}</VibeRuntimeContext.Provider>
)

function panel(
  props: {
    note?: string
    model?: string
    deepLearn?: DeepLearnRequest
    onNoteBranches?: () => void
  } = {},
) {
  const note = props.note ?? 'task-a'
  return (
    <NotificationProvider>
      <VibeStudyPanel
        scope={{ task_id: note, kind: 'html_note', file_name: 'note.md' } as never}
        noteTitle={note}
        selection={{
          model: props.model ?? 'model-a',
          provider: 'p1',
          thinking: '',
          select: vi.fn(),
        }}
        unavailableReason={null}
        deepLearn={props.deepLearn ?? null}
        onNoteBranches={props.onNoteBranches}
      />
      <NotificationContainer />
    </NotificationProvider>
  )
}
const open = (props: Parameters<typeof panel>[0] = {}) => render(panel(props), { wrapper })
const click = (name: string) => fireEvent.click(screen.getByRole('button', { name }))
const explain = async () => fireEvent.click(await screen.findByRole('button', { name: 'Explain this note' }))
const deepDive = () => fireEvent.click(screen.getByRole('tab', { name: 'Deep dive' }))
const ask = async (question: string) => {
  const input = await screen.findByRole('textbox', { name: 'Ask about this note' })
  await waitFor(() => expect(input).toBeEnabled())
  fireEvent.change(input, { target: { value: question } })
  fireEvent.keyDown(input, { key: 'Enter' })
}

describe('an explanation run while the reader is elsewhere', () => {
  const unsavedWarning =
    'If this version was not saved, you cannot restore it after deletion. If an earlier version was saved, it moves to Trash and can be restored for 7 days. When your history storage is full, the oldest items are deleted sooner.'

  it('goes on, and shows its steps and draft on return', async () => {
    const view = open()
    await explain()
    const run = await asked(explains)
    act(() => run.handlers.onStep({ id: 'read-slides' }))
    view.unmount()

    act(() => {
      run.handlers.onStep({ id: 'read-pages' })
      run.handlers.onDraft({ summary: 'Half written', diagram: null, drawing: false })
    })
    open()

    expect(await screen.findByText('Half written')).toBeVisible()
    expect(screen.getByText('read-slides')).toBeVisible()
    expect(screen.getByText('read-pages')).toBeVisible()
    expect(screen.getByRole('button', { name: 'Stop' })).toBeVisible()
    expect(run.signal.aborted).toBe(false)
    expect(explains).toHaveLength(1)
  })

  it('is saved to the note it was started on, with another note open', async () => {
    const first = open()
    await explain()
    const run = await asked(explains)
    first.unmount()
    const second = open({ note: 'task-b' })
    await screen.findByRole('button', { name: 'Explain this note' })

    await act(async () => run.resolve(body('Answer for A')))

    expect(api.putVibeExplanation).toHaveBeenCalledWith(
      'task-a',
      expect.objectContaining({ ...body('Answer for A'), generation_id: expect.any(String) }),
    )
    expect(screen.queryByText('Answer for A')).toBeNull()
    second.unmount()
    open()
    expect(await screen.findByText('Answer for A')).toBeVisible()
  })

  it('keeps a result that could not be saved, and says so on return', async () => {
    api.putVibeExplanation.mockRejectedValue(new Error('disk full'))
    const view = open()
    await explain()
    const run = await asked(explains)
    view.unmount()
    await act(async () => run.resolve(body('Kept in memory')))

    open()

    expect(await screen.findByText('Kept in memory')).toBeVisible()
    expect(screen.getByRole('alert')).toHaveTextContent('Explained, but it could not be saved: disk full')
    // Reading the server again would replace the only copy.
    expect(api.getVibeExplanation).toHaveBeenCalledTimes(1)
  })

  it('retries the save of a result kept from before the reader left', async () => {
    api.putVibeExplanation
      .mockRejectedValueOnce(new Error('disk full'))
      .mockResolvedValueOnce(stored('Kept in memory'))
    const view = open()
    await explain()
    const run = await asked(explains)
    view.unmount()
    await act(async () => run.resolve(body('Kept in memory')))

    open()

    expect(await screen.findByText('Kept in memory')).toBeVisible()
    await act(async () => click('Save again'))

    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull())
    expect(screen.getByText('Kept in memory')).toBeVisible()
    expect(screen.getByRole('button', { name: 'Retell' })).toBeEnabled()
    expect(api.putVibeExplanation).toHaveBeenCalledTimes(2)
    expect(api.getVibeExplanation).toHaveBeenCalledTimes(1)
    expect(explains).toHaveLength(1)
  })

  it('saves an unsaved explanation before the newer one when regenerating', async () => {
    api.putVibeExplanation
      .mockRejectedValueOnce(new Error('disk full'))
      .mockResolvedValueOnce(stored('Older unsaved'))
      .mockResolvedValueOnce(stored('Newer result'))
    open()
    await explain()
    await act(async () => (await asked(explains)).resolve(body('Older unsaved')))
    await screen.findByRole('alert')

    click('Regenerate')
    await act(async () => (await asked(explains, 1)).resolve(body('Newer result')))

    await waitFor(() => expect(api.putVibeExplanation).toHaveBeenCalledTimes(3))
    const calls = api.putVibeExplanation.mock.calls
    expect(calls[1][1]).toMatchObject({
      summary: 'Older unsaved',
      generation_id: calls[0][1].generation_id,
      base_created_at: null,
    })
    expect(calls[2][1]).toMatchObject({
      summary: 'Newer result',
      generation_id: expect.any(String),
    })
    expect(calls[2][1].generation_id).not.toBe(calls[0][1].generation_id)
    expect(calls[2][1]).not.toHaveProperty('base_created_at')
    expect(await screen.findByText('Newer result')).toBeVisible()
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull())
  })

  it('keeps both unsaved explanations in order when saving the older one fails again', async () => {
    api.putVibeExplanation
      .mockRejectedValueOnce(new Error('disk full'))
      .mockRejectedValueOnce(new Error('still full'))
      .mockResolvedValueOnce(stored('Older unsaved'))
      .mockResolvedValueOnce(stored('Newer result'))
    open()
    await explain()
    await act(async () => (await asked(explains)).resolve(body('Older unsaved')))
    await screen.findByRole('alert')

    click('Regenerate')
    await act(async () => (await asked(explains, 1)).resolve(body('Newer result')))

    await waitFor(() => expect(api.putVibeExplanation).toHaveBeenCalledTimes(2))
    expect(await screen.findByText('Newer result')).toBeVisible()
    expect(screen.getByRole('alert')).toHaveTextContent('Explained, but it could not be saved: still full')
    expect(explains).toHaveLength(2)

    await act(async () => click('Save again'))

    await waitFor(() => expect(api.putVibeExplanation).toHaveBeenCalledTimes(4))
    const calls = api.putVibeExplanation.mock.calls
    expect(calls[1][1]).toMatchObject({
      summary: 'Older unsaved',
      generation_id: calls[0][1].generation_id,
      base_created_at: null,
    })
    expect(calls[2][1]).toMatchObject({
      summary: 'Older unsaved',
      generation_id: calls[0][1].generation_id,
      base_created_at: null,
    })
    expect(calls[3][1]).toMatchObject({ summary: 'Newer result', generation_id: expect.any(String) })
    expect(calls[3][1].generation_id).not.toBe(calls[0][1].generation_id)
    expect(calls[3][1]).not.toHaveProperty('base_created_at')
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull())
    expect(screen.getByText('Newer result')).toBeVisible()
    expect(explains).toHaveLength(2)
  })

  it('retries only the newer explanation against the older one once it is stored', async () => {
    api.putVibeExplanation
      .mockRejectedValueOnce(new Error('disk full'))
      .mockRejectedValueOnce(new Error('still full'))
      .mockResolvedValueOnce({ ...stored('Older unsaved'), created_at: '2026-01-02T00:00:00Z' })
      .mockRejectedValueOnce(new Error('still full'))
      .mockResolvedValueOnce(stored('Newer result'))
    open()
    await explain()
    await act(async () => (await asked(explains)).resolve(body('Older unsaved')))
    await screen.findByRole('alert')

    click('Regenerate')
    await act(async () => (await asked(explains, 1)).resolve(body('Newer result')))
    await waitFor(() => expect(api.putVibeExplanation).toHaveBeenCalledTimes(2))
    await act(async () => click('Save again'))
    await waitFor(() => expect(api.putVibeExplanation).toHaveBeenCalledTimes(4))
    await screen.findByRole('alert')

    await act(async () => click('Save again'))

    await waitFor(() => expect(api.putVibeExplanation).toHaveBeenCalledTimes(5))
    const calls = api.putVibeExplanation.mock.calls
    expect(calls[2][1]).toMatchObject({
      summary: 'Older unsaved',
      generation_id: calls[0][1].generation_id,
      base_created_at: null,
    })
    expect(calls[3][1]).toMatchObject({ summary: 'Newer result', generation_id: expect.any(String) })
    expect(calls[4][1]).toMatchObject({
      summary: 'Newer result',
      generation_id: calls[3][1].generation_id,
      base_created_at: '2026-01-02T00:00:00Z',
    })
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull())
    expect(screen.getByText('Newer result')).toBeVisible()
    expect(explains).toHaveLength(2)
  })

  it('discards on Delete a result that was never stored, with nothing to undo', async () => {
    api.putVibeExplanation.mockRejectedValue(new Error('disk full'))
    api.deleteVibeExplanation.mockRejectedValueOnce(new Error('offline'))
    api.deleteVibeExplanation.mockRejectedValueOnce(new ApiError('Explanation not found', 404))
    const view = open()
    await explain()
    await act(async () => (await asked(explains)).resolve(body('Only copy')))
    const remove = async () => {
      click('Delete explanation')
      const dialog = screen.getByRole('dialog')
      expect(dialog).toHaveTextContent(unsavedWarning)
      expect(dialog).not.toHaveTextContent('This cannot be undone.')
      await act(async () => click('Delete'))
    }

    // A deletion that did not reach the server keeps the only copy.
    await remove()
    expect(screen.getByRole('alert')).toHaveTextContent('offline')
    expect(screen.getByText('Only copy')).toBeInTheDocument()

    await remove()
    expect(screen.queryByText('Only copy')).not.toBeInTheDocument()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Undo' })).not.toBeInTheDocument()
    view.unmount()
    open()
    expect(await screen.findByRole('button', { name: 'Explain this note' })).toBeInTheDocument()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })

  it('offers Trash recovery when deleting a saved explanation', async () => {
    open()
    await explain()
    await act(async () => (await asked(explains)).resolve(body('Saved')))
    click('Delete explanation')

    const dialog = screen.getByRole('dialog')
    expect(dialog).toHaveTextContent('Moves to Trash and can be restored for 7 days.')
    expect(dialog).not.toHaveTextContent('This cannot be undone.')
  })

  it('waits for the regenerated explanation to save and warns if only the earlier version can be restored', async () => {
    open()
    await explain()
    await act(async () => (await asked(explains)).resolve(body('Saved')))
    const saving = deferred<void>()
    api.putVibeExplanation.mockImplementationOnce(async () => {
      await saving.promise
      throw new Error('disk full')
    })
    click('Regenerate')
    await act(async () => (await asked(explains, 1)).resolve(body('New version')))
    const remove = screen.getByRole('button', { name: 'Delete explanation' })
    expect(remove).toBeDisabled()

    await act(async () => saving.resolve())
    expect(remove).toBeEnabled()
    expect(remove).toHaveAttribute('data-tooltip-hint', unsavedWarning)
    click('Delete explanation')
    const dialog = screen.getByRole('dialog')
    expect(dialog).toHaveTextContent(unsavedWarning)
    expect(dialog).not.toHaveTextContent('This cannot be undone.')

    api.deleteVibeExplanation.mockResolvedValueOnce({ success: true, delete_id: 'task-a.0123456789ab' })
    await act(async () => click('Delete'))
    expect(screen.queryByText('New version')).not.toBeInTheDocument()
    expect(await screen.findByRole('button', { name: 'Undo' })).toBeInTheDocument()
  })

  it('stops the queue and keeps the shown result when an earlier save fails late', async () => {
    let failFirst: () => void = () => undefined
    api.putVibeExplanation.mockImplementationOnce(
      () => new Promise((_resolve, reject) => (failFirst = () => reject(new Error('disk full')))),
    )
    runtime.documents.saveExplanation('task-a', body('First') as never)
    await waitFor(() => expect(api.putVibeExplanation).toHaveBeenCalledTimes(1))
    runtime.documents.saveExplanation('task-a', body('Second') as never)

    await act(async () => failFirst())

    await waitFor(() => expect(runtime.documents.explanation('task-a').getSnapshot().saving).toBe(false))
    expect(runtime.documents.explanation('task-a').getSnapshot()).toMatchObject({
      explanation: { summary: 'Second' },
      saveError: 'disk full',
      error: null,
    })
    expect(api.putVibeExplanation).toHaveBeenCalledTimes(1)
  })

  it('still says the shown result is unsaved after a later run fails', async () => {
    api.putVibeExplanation.mockRejectedValue(new Error('disk full'))
    open()
    await explain()
    await act(async () => (await asked(explains)).resolve(body('Only copy')))
    click('Regenerate')

    await act(async () => (await asked(explains, 1)).reject(new Error('provider down')))

    expect(screen.getByRole('alert')).toHaveTextContent('Explained, but it could not be saved: disk full')
    expect(screen.getByRole('alert')).toHaveTextContent('provider down')
    expect(screen.getByText('Only copy')).toBeVisible()
  })

  it('shows on return why it failed, and runs again on request', async () => {
    const view = open()
    await explain()
    const run = await asked(explains)
    view.unmount()
    await act(async () => run.reject(new Error('provider down')))

    open()

    expect(await screen.findByRole('alert')).toHaveTextContent('provider down')
    await explain()
    await act(async () => (await asked(explains, 1)).resolve(body('Second try')))
    expect(await screen.findByText('Second try')).toBeVisible()
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('runs once per note however often it is asked, and notes stay apart', async () => {
    const a = renderHook(() => useNoteExplanation('task-a', { model: 'model-a', scope: { task_id: 'task-a' } } as never), {
      wrapper,
    })
    const b = renderHook(() => useNoteExplanation('task-b', { model: 'model-a', scope: { task_id: 'task-b' } } as never), {
      wrapper,
    })
    await waitFor(() => expect(b.result.current.loading).toBe(false))
    act(() => {
      a.result.current.generate()
      a.result.current.generate()
    })
    await asked(explains)
    act(() => b.result.current.generate())
    await asked(explains, 1)
    expect(explains).toHaveLength(2)

    await act(async () => {
      explains.find((run) => run.context.scope.task_id === 'task-b')?.resolve(body('For B'))
    })
    await act(async () => {
      explains.find((run) => run.context.scope.task_id === 'task-a')?.resolve(body('For A'))
    })

    expect(api.putVibeExplanation.mock.calls.map(([id, value]) => [id, value.summary])).toEqual([
      ['task-b', 'For B'],
      ['task-a', 'For A'],
    ])
    expect(a.result.current.explanation?.summary).toBe('For A')
    expect(b.result.current.explanation?.summary).toBe('For B')
  })

  it('is not replaced by an older read that arrives after it', async () => {
    const hook = renderHook(
      () => useNoteExplanation('task-a', { model: 'model-a', scope: { task_id: 'task-a' } } as never),
      { wrapper },
    )
    await waitFor(() => expect(hook.result.current.loading).toBe(false))
    const slow = deferred<VibeExplanation>()
    api.getVibeExplanation.mockReturnValueOnce(slow.promise)
    act(() => {
      void hook.result.current.reload()
    })
    act(() => hook.result.current.generate())
    await act(async () => (await asked(explains)).resolve(body('Newer')))

    await act(async () => slow.resolve(stored('Older')))

    expect(hook.result.current.explanation?.summary).toBe('Newer')
    expect(hook.result.current.loading).toBe(false)
  })

  it('stays in view on return while the note has not been read yet', async () => {
    const view = open()
    await explain()
    const run = await asked(explains)
    view.unmount()
    act(() => run.handlers.onDraft({ summary: 'Half written', diagram: null, drawing: false }))
    api.getVibeExplanation.mockReturnValue(deferred<VibeExplanation>().promise)

    open()

    expect(await screen.findByText('Half written')).toBeVisible()
    expect(screen.getByRole('button', { name: 'Stop' })).toBeVisible()
  })

  it('stops on Stop without touching another run, and a late reply is dropped', async () => {
    open()
    deepDive()
    await ask('Why?')
    const branch = await asked(branches)
    fireEvent.click(screen.getByRole('tab', { name: 'Explain' }))
    await explain()
    const run = await asked(explains)

    fireEvent.click(within(screen.getByRole('tabpanel')).getByRole('button', { name: 'Stop' }))
    await act(async () => run.resolve(body('Too late')))

    expect(run.signal.aborted).toBe(true)
    expect(branch.signal.aborted).toBe(false)
    expect(api.putVibeExplanation).not.toHaveBeenCalled()
    expect(screen.getByRole('button', { name: 'Explain this note' })).toBeEnabled()
  })
})

describe('study tree runs while the reader is elsewhere', () => {
  const request: DeepLearnRequest = { pointId: 'p1', term: 'TLB', requestId: 1 }

  it('finishes a concept run, saves it, and returns the reader to it without a second run', async () => {
    const view = open({ deepLearn: request })
    const run = await asked(branches)
    view.unmount()
    act(() => run.handlers.onDraft({ answer: 'So far', diagram: null, drawing: false }))
    const away = open()
    expect(await screen.findByText('So far')).toBeVisible()
    away.unmount()

    await act(async () => run.resolve(answer('A translation cache.')))
    expect(api.putVibeTree).toHaveBeenCalledWith('p1', 0, [expect.objectContaining({ anchor_text: 'TLB' })])
    open()

    expect(await screen.findByText('A translation cache.')).toBeVisible()
    expect(screen.getByRole('tab', { name: 'Deep dive' })).toHaveAttribute('aria-selected', 'true')
    expect(branches).toHaveLength(1)
  })

  it.each(['while it is generating', 'after it was stopped'])(
    'owes no run once stopped, having been asked for again %s',
    async (when) => {
      const view = open({ deepLearn: request })
      await asked(branches)
      const stop = await screen.findByRole('button', { name: 'Stop' })
      const again = () => view.rerender(panel({ deepLearn: { ...request, requestId: 2 } }))
      if (when === 'while it is generating') again()
      fireEvent.click(stop)
      if (when === 'after it was stopped') again()
      view.unmount()

      open()

      expect(await screen.findByRole('button', { name: 'Study this concept' })).toBeVisible()
      expect(branches).toHaveLength(1)
    },
  )

  it('gives the focus to a self-test the learner is waiting on', async () => {
    open({ deepLearn: { ...request, test: true } })
    await act(async () => (await asked(branches)).resolve(answer('A translation cache.')))

    expect(await screen.findByRole('textbox', { name: 'Your answer' })).toHaveFocus()
  })

  it('opens the self-test that was asked for, though the concept finished while away', async () => {
    const view = open({ deepLearn: { ...request, test: true } })
    const run = await asked(branches)
    view.unmount()
    await act(async () => run.resolve(answer('A translation cache.')))

    const slow = deferred<{ version: number; nodes: VibeBranchNode[] }>()
    api.getVibeTree.mockReturnValueOnce(slow.promise)
    const back = open()
    const elsewhere = document.body.appendChild(document.createElement('textarea'))
    elsewhere.focus()
    await act(async () => slow.resolve(trees.get('p1')!))

    expect(await screen.findByRole('region', { name: 'Self-test' })).toBeVisible()
    expect(elsewhere).toHaveFocus()
    elsewhere.remove()
    // Finishing the test ends the request: coming back again opens nothing.
    click('Cancel')
    back.unmount()
    open()
    await screen.findByText('A translation cache.')
    expect(screen.queryByRole('region', { name: 'Self-test' })).toBeNull()
  })

  it('returns the reader to the explanation when the concept they were on is gone', async () => {
    trees.set('p1', { version: 1, nodes: [node('root01', 'TLB', 'Stored.')] })
    const view = open({ deepLearn: { pointId: 'p1', term: 'TLB', requestId: 1 } })
    await screen.findByText('Stored.')
    view.unmount()

    api.getVibeTree.mockRejectedValue(new ApiError('Knowledge point not found', 404))
    const back = open()
    await waitFor(() => expect(screen.getByRole('tab', { name: 'Explain' })).toHaveAttribute('aria-selected', 'true'))
    expect(screen.queryByText('Knowledge point not found')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'TLB' })).not.toBeInTheDocument()
    back.unmount()

    api.getVibeTree.mockClear()
    open()
    await screen.findByRole('button', { name: 'Explain this note' })
    expect(api.getVibeTree).not.toHaveBeenCalled()
  })

  it('keeps the reader on a concept that could not be read, to reload it', async () => {
    trees.set('p1', { version: 1, nodes: [node('root01', 'TLB', 'Stored.')] })
    const view = open({ deepLearn: { pointId: 'p1', term: 'TLB', requestId: 1 } })
    await screen.findByText('Stored.')
    view.unmount()

    api.getVibeTree.mockRejectedValue(new ApiError('offline', 503))
    open()
    expect(await screen.findByRole('button', { name: 'Reload' })).toBeInTheDocument()
    expect(screen.getByRole('tab', { name: 'Deep dive' })).toHaveAttribute('aria-selected', 'true')
  })

  it('starts the asked-for run though the reader left before the tree was read', async () => {
    const slow = deferred<{ version: number; nodes: VibeBranchNode[] }>()
    api.getVibeTree.mockReturnValueOnce(slow.promise)
    const view = open({ deepLearn: request })
    await waitFor(() => expect(api.getVibeTree).toHaveBeenCalledTimes(1))
    view.unmount()

    await act(async () => slow.resolve({ version: 0, nodes: [] }))
    const run = await asked(branches)
    expect(run.context.model).toBe('model-a')
    open({ model: 'model-b' })

    expect(await screen.findByRole('button', { name: 'Stop' })).toBeVisible()
    expect(branches).toHaveLength(1)
  })

  /** Leaves task-b parked on the concept, with its run stopped and the tree empty. */
  const park = async () => {
    const view = open({ note: 'task-b', deepLearn: request })
    await asked(branches)
    fireEvent.click(await screen.findByRole('button', { name: 'Stop' }))
    view.unmount()
  }

  it('leaves a run still owed to one note alone when another shows the concept', async () => {
    await park()
    api.getVibeTree.mockRejectedValueOnce(new ApiError('offline', 503))
    const view = open({ deepLearn: { ...request, requestId: 2 } })
    await screen.findByRole('button', { name: 'Reload' })
    view.unmount()

    const other = open({ note: 'task-b' })
    expect(await screen.findByRole('button', { name: 'Study this concept' })).toBeVisible()
    expect(branches).toHaveLength(1)
    other.unmount()

    open()
    expect((await asked(branches, 1)).context.scope.task_id).toBe('task-a')
  })

  it('starts an owed run for its own note though another note reads the tree meanwhile', async () => {
    await park()
    const slow = deferred<{ version: number; nodes: VibeBranchNode[] }>()
    api.getVibeTree.mockReturnValueOnce(slow.promise)
    const view = open({ deepLearn: { ...request, requestId: 2 } })
    await waitFor(() => expect(api.getVibeTree).toHaveBeenCalledTimes(2))
    view.unmount()

    open({ note: 'task-b' })
    await act(async () => slow.resolve({ version: 0, nodes: [] }))

    expect((await asked(branches, 1)).context.scope.task_id).toBe('task-a')
    expect(branches).toHaveLength(2)
  })

  it.each(['arrives', 'fails'])('stays stopped when an overtaken first read late %s', async (outcome) => {
    let finish: () => void = () => undefined
    api.getVibeTree.mockImplementationOnce(
      () =>
        new Promise((resolve, reject) => {
          finish = () =>
            outcome === 'arrives' ? resolve({ version: 0, nodes: [] }) : reject(new ApiError('timeout', 504))
        }),
    )
    const view = open({ deepLearn: request })
    await waitFor(() => expect(api.getVibeTree).toHaveBeenCalledTimes(1))
    view.unmount()
    open()
    await asked(branches)
    fireEvent.click(await screen.findByRole('button', { name: 'Stop' }))

    await act(async () => finish())

    expect(screen.getByRole('button', { name: 'Study this concept' })).toBeVisible()
    expect(branches).toHaveLength(1)
  })

  it('stays stopped for the note that asked, after another note stopped the run', async () => {
    const slow = deferred<{ version: number; nodes: VibeBranchNode[] }>()
    api.getVibeTree.mockReturnValueOnce(slow.promise)
    const view = open({ deepLearn: request })
    await waitFor(() => expect(api.getVibeTree).toHaveBeenCalledTimes(1))
    view.unmount()
    await act(async () => slow.resolve({ version: 0, nodes: [] }))
    const run = await asked(branches)

    await park()
    open()

    expect(await screen.findByRole('button', { name: 'Study this concept' })).toBeVisible()
    expect(run.signal.aborted).toBe(true)
    expect(branches).toHaveLength(1)
  })

  it('counts a run started by another note as the one still owed after a failed read', async () => {
    api.getVibeTree.mockRejectedValueOnce(new ApiError('offline', 503))
    const view = open({ deepLearn: request })
    await screen.findByRole('button', { name: 'Reload' })
    view.unmount()

    await park()
    open()

    expect(await screen.findByRole('button', { name: 'Study this concept' })).toBeVisible()
    expect(branches).toHaveLength(1)
  })

  it('owes nothing once the tree was read with branches, even with the reader away', async () => {
    const slow = deferred<{ version: number; nodes: VibeBranchNode[] }>()
    api.getVibeTree.mockReturnValueOnce(slow.promise)
    const view = open({ deepLearn: request })
    await waitFor(() => expect(api.getVibeTree).toHaveBeenCalledTimes(1))
    view.unmount()
    await act(async () => slow.resolve({ version: 1, nodes: [node('n1', 'TLB', 'Cached.')] }))

    // The branches are deleted elsewhere before the reader returns.
    open()

    expect(await screen.findByRole('button', { name: 'Study this concept' })).toBeVisible()
    expect(branches).toHaveLength(0)
  })

  it('keeps the model a concept was asked with while its tree is read', async () => {
    const slow = deferred<StoredTree>()
    api.getVibeTree.mockReturnValueOnce(slow.promise)
    const view = open({ deepLearn: request })
    await waitFor(() => expect(api.getVibeTree).toHaveBeenCalledTimes(1))
    view.rerender(panel({ deepLearn: request, model: 'model-b' }))

    await act(async () => slow.resolve({ version: 0, nodes: [] }))

    expect((await asked(branches)).context.model).toBe('model-a')
    expect(branches).toHaveLength(1)
  })

  it.each(['after leaving and returning', 'on Reload'])(
    'starts a concept that could not be read %s, with the model it was asked with',
    async (when) => {
      api.getVibeTree.mockRejectedValueOnce(new ApiError('offline', 503))
      const view = open({ deepLearn: request })
      await screen.findByRole('button', { name: 'Reload' })
      if (when === 'on Reload') {
        view.rerender(panel({ deepLearn: request, model: 'model-b' }))
        click('Reload')
      } else {
        view.unmount()
        open({ model: 'model-b' })
      }

      expect((await asked(branches)).context.model).toBe('model-a')
      expect(await screen.findByRole('button', { name: 'Stop' })).toBeVisible()
      expect(branches).toHaveLength(1)
    },
  )

  describe('asked for before the note tree is read', () => {
    const RELOAD_HINT = 'Reload to send this question.'
    const diagram = { title: 'TLB path', alt: 'CPU asks the TLB', svg: '<svg viewBox="0 0 10 10"></svg>' }
    const holdTree = () => {
      const slow = deferred<StoredTree>()
      api.getVibeNoteTree.mockReturnValueOnce(slow.promise)
      return slow
    }
    const clickDiagram = async () =>
      fireEvent.click(await screen.findByRole('button', { name: 'Ask about this diagram' }))
    const backToExplain = () => fireEvent.click(screen.getByRole('tab', { name: 'Explain' }))
    const questions = () => branches.map((run) => run.input.question)

    it('takes a question while the tree is read, shows it, and answers it once', async () => {
      const slow = holdTree()
      open({ onNoteBranches: () => undefined })
      await ask('Why slow?')
      expect(screen.getByRole('tab', { name: 'Deep dive' })).toHaveAttribute('aria-selected', 'true')
      expect(screen.getByText('Why slow?')).toBeVisible()
      expect(screen.queryByText(RELOAD_HINT)).not.toBeInTheDocument()
      expect(branches).toHaveLength(0)

      await act(async () => slow.resolve({ version: 0, nodes: [] }))

      await asked(branches)
      expect(questions()).toEqual(['Why slow?'])
      expect(screen.getByRole('article', { name: 'Why slow?' })).toBeVisible()
      expect(screen.queryByRole('button', { name: 'Dismiss' })).not.toBeInTheDocument()
    })

    it('keeps a question the tree could not be read for until the reader is back', async () => {
      api.getVibeNoteTree.mockRejectedValueOnce(new ApiError('offline', 503))
      const view = open()
      await ask('Why slow?')
      expect(await screen.findByText(RELOAD_HINT)).toBeVisible()
      expect(screen.getByText('Why slow?')).toBeVisible()
      view.unmount()
      expect(branches).toHaveLength(0)

      open({ model: 'model-b' })

      const run = await asked(branches)
      expect(run.context.model).toBe('model-a')
      expect(questions()).toEqual(['Why slow?'])
      expect(await screen.findByRole('article', { name: 'Why slow?' })).toBeVisible()
      expect(screen.queryByText(RELOAD_HINT)).not.toBeInTheDocument()
    })

    it('sends the question once on Reload', async () => {
      api.getVibeNoteTree.mockRejectedValueOnce(new ApiError('offline', 503))
      const view = open()
      await ask('Why slow?')
      await screen.findByText(RELOAD_HINT)
      view.rerender(panel({ model: 'model-b' }))
      click('Reload')

      expect((await asked(branches)).context.model).toBe('model-a')
      await act(async () => branches[0].resolve(answer('Sorting.')))
      expect(await screen.findByText('Sorting.')).toBeVisible()
      expect(questions()).toEqual(['Why slow?'])
    })

    it('drops a dismissed question', async () => {
      api.getVibeNoteTree.mockRejectedValueOnce(new ApiError('offline', 503))
      open()
      await ask('Why slow?')
      await screen.findByText(RELOAD_HINT)
      click('Dismiss')
      expect(screen.queryByText('Why slow?')).not.toBeInTheDocument()
      click('Reload')

      expect(await screen.findByText(/^Select a passage in the note/)).toBeVisible()
      expect(branches).toHaveLength(0)
    })

    it('carries out a diagram click once though the reader left before the tree was read', async () => {
      explanations.set('task-a', { ...stored('Summary'), diagram })
      const slow = holdTree()
      const view = open({ onNoteBranches: () => undefined })
      await clickDiagram()
      expect(screen.getByRole('tab', { name: 'Deep dive' })).toHaveAttribute('aria-selected', 'true')
      view.unmount()

      await act(async () => slow.resolve({ version: 0, nodes: [] }))
      expect((await asked(branches)).input.anchor).toBe('TLB path')
      open()

      expect(await screen.findByRole('article', { name: 'TLB path' })).toBeVisible()
      expect(screen.getByRole('button', { name: 'Stop' })).toBeVisible()
      expect(branches).toHaveLength(1)
    })

    it('answers questions in the order they were asked, each once', async () => {
      // Observed where runs start: Vitest hands the real module to the second of two simultaneous imports.
      const prompt = vi.spyOn(runtime.agents, 'prompt').mockImplementation((_session, { id }) => id)
      const slow = holdTree()
      open({ onNoteBranches: () => undefined })
      await ask('First?')
      backToExplain()
      await ask('Second?')

      await act(async () => slow.resolve({ version: 0, nodes: [] }))

      expect(prompt.mock.calls.map(([, turn]) => turn.input)).toEqual([
        expect.objectContaining({ question: 'First?' }),
        expect.objectContaining({ question: 'Second?' }),
      ])
      expect(runtime.documents.asked('task-a').getSnapshot()).toEqual([])
    })

    it('opens the card a diagram click already has instead of asking again', async () => {
      explanations.set('task-a', { ...stored('Summary'), diagram })
      const slow = holdTree()
      open({ onNoteBranches: () => undefined })
      await clickDiagram()

      const cards = [
        node('root01', 'Cache', 'Stored.'),
        { ...node('root02', 'TLB path', 'Known.'), anchor_source: 'diagram' as const, anchor_start: null },
      ]
      await act(async () => slow.resolve({ version: 1, nodes: cards }))

      expect(await screen.findByText('Known.')).toBeVisible()
      expect(screen.getByRole('button', { name: 'TLB path' })).toHaveAttribute('aria-current', 'location')
      expect(branches).toHaveLength(0)
    })

    it.each(['after the read', 'before the read'])(
      'opens a diagram card the reader left before the read, returning %s',
      async (when) => {
        explanations.set('task-a', { ...stored('Summary'), diagram })
        const cards = [
          node('root01', 'Cache', 'Stored.'),
          { ...node('root02', 'TLB path', 'Known.'), anchor_source: 'diagram' as const, anchor_start: null },
        ]
        trees.set('task-a', { version: 1, nodes: cards })
        const slow = holdTree()
        const view = open({ onNoteBranches: () => undefined })
        await clickDiagram()
        view.unmount()
        const landing = when === 'before the read' ? holdTree() : null
        if (landing) open({ onNoteBranches: () => undefined })
        await act(async () => {
          slow.resolve({ version: 1, nodes: cards })
          landing?.resolve({ version: 1, nodes: cards })
        })
        if (when === 'after the read') {
          expect(runtime.documents.asked('task-a').getSnapshot()).toHaveLength(1)
          open({ onNoteBranches: () => undefined })
        }

        await waitFor(() => expect(runtime.documents.asked('task-a').getSnapshot()).toEqual([]))
        expect(await screen.findByText('Known.')).toBeVisible()
        expect(screen.getByRole('button', { name: 'TLB path' })).toHaveAttribute('aria-current', 'location')
        expect(branches).toHaveLength(0)
      },
    )

    it('opens a new question asked before the read when the reader returns before it lands', async () => {
      const slow = holdTree()
      const view = open({ onNoteBranches: () => undefined })
      await ask('Why slow?')
      view.unmount()
      const landing = holdTree()
      open({ model: 'model-b', onNoteBranches: () => undefined })
      await act(async () => {
        slow.resolve({ version: 0, nodes: [] })
        landing.resolve({ version: 0, nodes: [] })
      })

      expect((await asked(branches)).context.model).toBe('model-a')
      expect(screen.getByRole('button', { name: 'Why slow?' })).toHaveAttribute('aria-current', 'location')
      expect(branches).toHaveLength(1)
    })

    it('opens a draft that names the limit when the tree turns out to be full', async () => {
      const slow = holdTree()
      const view = open({ onNoteBranches: () => undefined })
      await ask('One more?')
      view.unmount()
      await act(async () => slow.resolve({ version: 1, nodes: [], hidden_count: 200 }))
      api.getVibeNoteTree.mockResolvedValue({ version: 1, nodes: [], hidden_count: 200 })

      open()

      expect(await screen.findByText('This note has reached its branch limit.')).toBeVisible()
      expect(screen.getByText('One more?')).toBeVisible()
      expect(branches).toHaveLength(0)
    })

    it('stays quiet for a note deleted meanwhile', async () => {
      const [note, concept] = [holdTree(), deferred<StoredTree>()]
      api.getVibeTree.mockReturnValueOnce(concept.promise)
      const view = open({ onNoteBranches: () => undefined, deepLearn: request })
      await waitFor(() => expect(api.getVibeTree).toHaveBeenCalledTimes(1))
      backToExplain()
      await ask('Why slow?')
      view.unmount()
      act(() => runtime.forgetNote('task-a'))

      await act(async () => {
        note.resolve({ version: 0, nodes: [] })
        concept.resolve({ version: 0, nodes: [] })
      })
      open()

      expect(await screen.findByText(/^Select a passage in the note/)).toBeVisible()
      expect(branches).toHaveLength(0)
    })
  })

  it('runs a question once while it is being answered', async () => {
    const view = open()
    deepDive()
    await ask('Same?')
    await asked(branches)
    view.unmount()
    open()
    await ask('Same?')
    await ask('Another?')
    await asked(branches, 1)

    expect(branches.map((run) => run.input.question)).toEqual(['Same?', 'Another?'])
  })

  it('lets go of a failed request whose card was deleted elsewhere', async () => {
    const cards = [node('root01', 'Cache', 'Stored.'), node('root02', 'TLB', 'Also stored.')]
    trees.set('task-a', { version: 3, nodes: cards })
    const view = open()
    deepDive()
    const card = await screen.findByRole('article', { name: 'Cache' })
    const follow = within(card).getByRole('textbox', { name: 'Follow up' })
    await waitFor(() => expect(follow).toBeEnabled())
    fireEvent.change(follow, { target: { value: 'And on a miss?' } })
    fireEvent.keyDown(follow, { key: 'Enter' })
    const run = await asked(branches)
    view.unmount()
    await act(async () => run.reject(new Error('offline')))
    trees.set('task-a', { version: 4, nodes: [cards[1]] })

    open()

    expect(await screen.findByText('And on a miss?')).toBeVisible()
    expect(screen.getByRole('alert')).toHaveTextContent('The card this request belongs to was deleted.')
    expect(screen.getByRole('button', { name: 'Delete branch' })).toBeEnabled()
    click('Dismiss')
    expect(screen.queryByText('And on a miss?')).not.toBeInTheDocument()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })

  it('shows a follow-up that failed while away, and retries it', async () => {
    trees.set('task-a', { version: 3, nodes: [node('root01', 'Cache', 'Stored.')] })
    const view = open()
    deepDive()
    const follow = await screen.findByRole('textbox', { name: 'Follow up' })
    await waitFor(() => expect(follow).toBeEnabled())
    fireEvent.change(follow, { target: { value: 'And on a miss?' } })
    fireEvent.keyDown(follow, { key: 'Enter' })
    const run = await asked(branches)
    view.unmount()
    await act(async () => run.reject(new Error('offline')))

    open()

    expect(await screen.findByRole('alert')).toHaveTextContent('offline')
    click('Try again')
    await act(async () => (await asked(branches, 1)).resolve(answer('Walk the table.')))
    expect(await screen.findByText('Walk the table.')).toBeVisible()
  })

  it('retries a failed first card under another root after leaving and returning', async () => {
    api.putVibeTree.mockImplementation(async (id: string, version: number, nodes: VibeBranchNode[]) => {
      const held = trees.get(id) ?? { version: 0, nodes: [] }
      if (nodes.some((card, index) => index > 0 && card.parent_id === null))
        throw new ApiError('The tree has one root, listed first', 422)
      if (version !== held.version) throw new ApiError('The study tree changed since it was loaded', 409)
      const saved = { version: version + 1, nodes }
      trees.set(id, saved)
      return saved
    })
    const view = open({ deepLearn: request })
    const failed = await asked(branches)
    await act(async () => failed.reject(new Error('provider down')))
    trees.set('p1', { version: 1, nodes: [node('root01', 'TLB', 'Other tab answer.')] })
    view.unmount()
    open()

    expect(await screen.findByText('Other tab answer.')).toBeVisible()
    await act(async () => click('Try again'))
    const retry = await asked(branches, 1)
    await act(async () => retry.resolve(answer('My answer.')))

    await waitFor(() => expect(trees.get('p1')?.version).toBe(2))
    expect(trees.get('p1')?.nodes.map((card) => card.answer).sort()).toEqual(['My answer.', 'Other tab answer.'])
    expect(trees.get('p1')?.nodes.filter((card) => card.parent_id === null)).toHaveLength(1)
    expect(screen.queryAllByRole('alert')).toEqual([])
    expect(screen.queryByRole('button', { name: 'Retry save' })).toBeNull()
  })

  it('leaves a stopped concept run stopped on return', async () => {
    const view = open({ deepLearn: request })
    const run = await asked(branches)
    fireEvent.click(await screen.findByRole('button', { name: 'Stop' }))
    view.unmount()

    open()

    expect(await screen.findByRole('button', { name: 'Study this concept' })).toBeVisible()
    expect(run.signal.aborted).toBe(true)
    expect(branches).toHaveLength(1)
  })

  it('finishes a follow-up asked before leaving, with the model it was asked with', async () => {
    trees.set('task-a', { version: 3, nodes: [node('root01', 'Cache', 'Stored.')] })
    const view = open()
    deepDive()
    const follow = await screen.findByRole('textbox', { name: 'Follow up' })
    await waitFor(() => expect(follow).toBeEnabled())
    fireEvent.change(follow, { target: { value: 'And on a miss?' } })
    fireEvent.keyDown(follow, { key: 'Enter' })
    view.rerender(panel({ model: 'model-b' }))
    const run = await asked(branches)
    view.unmount()

    await act(async () => run.resolve(answer('Walk the table.')))

    expect(run.context.model).toBe('model-a')
    expect(api.putVibeNoteTree).toHaveBeenCalledWith('task-a', 3, [
      expect.objectContaining({
        follow_ups: [expect.objectContaining({ answer: 'Walk the table.', model: 'model-a' })],
      }),
    ])
  })

  it('writes two branches that finish while away one version after the other', async () => {
    const view = open()
    deepDive()
    await ask('First?')
    await ask('Second?')
    await asked(branches, 1)
    view.unmount()

    await act(async () => branches[1].resolve(answer('Second.')))
    await act(async () => branches[0].resolve(answer('First.')))

    expect(api.putVibeNoteTree.mock.calls.map(([, version, nodes]) => [version, nodes.length])).toEqual([
      [0, 1],
      [1, 2],
    ])
  })

  it('keeps an answer the server rejected until the reader reloads', async () => {
    api.putVibeNoteTree.mockRejectedValue(new Error('Tree changed in another tab'))
    const view = open()
    deepDive()
    await ask('Why?')
    const run = await asked(branches)
    view.unmount()
    await act(async () => run.resolve(answer('Unsaved answer.')))

    open()

    expect(await screen.findByText('Unsaved answer.')).toBeVisible()
    expect(screen.getByRole('button', { name: 'Retry save' })).toBeVisible()
    expect(api.getVibeNoteTree).toHaveBeenCalledTimes(1)
    click('Reload')
    await waitFor(() => expect(screen.queryByText('Unsaved answer.')).toBeNull())
    expect(api.getVibeNoteTree).toHaveBeenCalledTimes(2)
  })

  it('closes the retelling box of a deleted branch', async () => {
    trees.set('task-a', { version: 1, nodes: [node('root01', 'Cache', 'Stored.')] })
    api.deleteStudyBranch.mockResolvedValue({ version: 2, nodes: [], trash_id: 'trash1' })
    open()
    deepDive()
    fireEvent.click(await within(await screen.findByRole('article', { name: 'Cache' })).findByText('Retell'))
    expect(runtime.documents.openModeOf(noteScoped('task-a', 'root01'))).toBe('retell')
    // Another note retelling the same card, as happens on a concept's tree.
    act(() => runtime.documents.startRetell(noteScoped('task-b', 'root01'), 'retell'))

    click('Delete branch')
    click('Delete')

    await waitFor(() => expect(runtime.documents.openModeOf(noteScoped('task-a', 'root01'))).toBeNull())
    expect(runtime.documents.openModeOf(noteScoped('task-b', 'root01'))).toBeNull()
  })
})

describe('a retelling while the reader is elsewhere', () => {
  const result = (
    feedback = 'Well put.',
    recording: VibeRetellResult['recording'] = { kind: 'recorded', count: 1 },
  ): VibeRetellResult => ({
    entry: {
      id: 'entry-1',
      created_at: '2026-01-01T00:00:00Z',
      mode: 'retell',
      retelling: 'My words',
      stem: '',
      reference: '',
      verdict: { correct: true, error_cause: null, feedback, comparison: null },
    },
    recording,
  })
  const typed = async () => {
    explanations.set('task-a', stored('The idea.'))
    const view = open()
    fireEvent.click(await screen.findByRole('button', { name: 'Retell' }))
    fireEvent.change(screen.getByRole('textbox', { name: 'Your retelling' }), { target: { value: 'My words' } })
    return view
  }
  const words = async () => expect(await screen.findByRole('textbox', { name: 'Your retelling' })).toHaveValue('My words')

  it('takes the focus when the learner opens it, and leaves it alone when the panel returns', async () => {
    explanations.set('task-a', stored('The idea.'))
    const box = () => screen.findByRole('textbox', { name: 'Your retelling' })
    const view = open()
    fireEvent.click(await screen.findByRole('button', { name: 'Retell' }))
    expect(await box()).toHaveFocus()
    view.unmount()

    const elsewhere = document.body.appendChild(document.createElement('textarea'))
    elsewhere.focus()
    open()
    await box()
    expect(elsewhere).toHaveFocus()
    elsewhere.remove()

    fireEvent.change(await box(), { target: { value: 'My words' } })
    click('Check my retelling')
    await act(async () => (await askedJudge()).resolve(result('')))
    fireEvent.click(await screen.findByRole('button', { name: 'Retell again' }))
    expect(await box()).toHaveFocus()
  })

  it('stays with its note on a concept two notes share', async () => {
    trees.set('p1', { version: 1, nodes: [node('root01', 'TLB', 'Shared.')] })
    const deepLearn = { pointId: 'p1', term: 'TLB', requestId: 1 }
    const view = open({ deepLearn })
    fireEvent.click(await screen.findByRole('button', { name: 'Retell' }))
    fireEvent.change(screen.getByRole('textbox', { name: 'Your retelling' }), { target: { value: 'My words' } })
    click('Check my retelling')
    const run = await askedJudge()
    view.unmount()

    const other = open({ note: 'task-b', deepLearn: { ...deepLearn, requestId: 2 } })
    expect(await screen.findByRole('button', { name: 'Retell' })).toBeVisible()
    expect(screen.queryByRole('textbox', { name: 'Your retelling' })).not.toBeInTheDocument()
    other.rerender(panel({ note: 'task-b', deepLearn: { ...deepLearn, requestId: 3, test: true } }))
    expect(await screen.findByRole('textbox', { name: 'Your answer' })).toHaveValue('')
    other.unmount()
    expect(run.signal.aborted).toBe(false)

    open()
    await words()
    await act(async () => run.resolve(result()))
    expect(await screen.findByText('Well put.')).toBeVisible()
    expect(api.judgeVibeRetell.mock.calls.map(([id]) => id)).toEqual(['task-a'])
  })

  it('is judged against the version it retells, also on a retry after returning', async () => {
    const previous = { ...stored('Previous idea.'), created_at: '2025-12-31T00:00:00Z' }
    explanations.set('task-a', { ...stored('Current idea.'), previous })
    const view = open()
    fireEvent.click(await screen.findByRole('button', { name: 'Previous version' }))
    fireEvent.click(screen.getByRole('button', { name: 'Retell' }))
    fireEvent.change(screen.getByRole('textbox', { name: 'Your retelling' }), { target: { value: 'My words' } })
    click('Check my retelling')
    const run = await askedJudge()
    expect(run.body.target).toEqual({ kind: 'explanation', created_at: previous.created_at })
    view.unmount()
    await act(async () => run.reject(new Error('no verdict')))

    open()

    await words()
    expect(screen.getByRole('button', { name: 'Previous version' })).toHaveAttribute('aria-pressed', 'true')
    click('Check my retelling')
    const retry = await askedJudge(1)
    expect(retry.body.target).toEqual(run.body.target)
    await act(async () => retry.reject(new Error('no verdict')))
    // Choosing the other version moves the retelling to it.
    click('Current version')
    click('Check my retelling')
    expect((await askedJudge(2)).body.target).toEqual({ kind: 'explanation', created_at: '2026-01-01T00:00:00Z' })
  })

  it('keeps words that were not yet checked', async () => {
    ;(await typed()).unmount()
    open()
    await words()
    expect(judgments).toHaveLength(0)
  })

  it('is judged, saved and recorded while away', async () => {
    const view = await typed()
    click('Check my retelling')
    const run = await askedJudge()
    view.unmount()
    const back = open()
    await words()
    expect(screen.getByRole('button', { name: 'Checking...' })).toBeDisabled()
    back.unmount()

    await act(async () => run.resolve(result()))

    expect(api.judgeVibeRetell).toHaveBeenCalledWith(
      'task-a',
      expect.objectContaining({ retelling: 'My words', target: { kind: 'explanation', created_at: '2026-01-01T00:00:00Z' } }),
      { signal: expect.any(AbortSignal) },
    )
    open()
    expect(await screen.findByText('Well put.')).toBeVisible()
    expect(screen.getByText('Recorded as an answer on 1 knowledge points.')).toBeVisible()
  })

  it('keeps the words and the reason when judging failed while away', async () => {
    const view = await typed()
    click('Check my retelling')
    const run = await askedJudge()
    view.unmount()
    await act(async () => run.reject(new Error('no verdict')))

    open()

    await words()
    expect(screen.getByRole('alert')).toHaveTextContent('no verdict')
    click('Check my retelling')
    await act(async () => (await askedJudge(1)).resolve(result()))
    expect(await screen.findByText('Well put.')).toBeVisible()
  })
})

describe('a linked branch and the note it belongs to', () => {
  const POINT = '11111111-1111-4111-8111-111111111111'
  const POINT_LINK = `point.${POINT}.tlb001`
  const NOTES = ['task-a', 'task-b'].map(
    (taskId) => ({ id: `${taskId}-note.md`, taskId, fileName: 'note.md' }) as HtmlNoteView,
  )

  /** The panel wired to the location hook the way the notes page wires it. */
  function Host({ initial, saving }: { initial: string; saving?: Promise<unknown> }) {
    const [selected, setSelected] = useState(initial)
    const location = useNoteLocation({
      notes: NOTES,
      loadingNotes: false,
      selectedTaskId: selected,
      urlPanels: TEST_URL_PANELS,
      selectNote: async (id) => {
        await saving
        setSelected(NOTES.find((note) => note.id === id)?.taskId ?? selected)
        return true
      },
    })
    return (
      <>
        {NOTES.map(({ taskId }) => (
          <button key={taskId} type="button" onClick={() => setSelected(taskId)}>
            {`Open ${taskId}`}
          </button>
        ))}
        <button type="button" onClick={() => location.setNode('note.sel001', 'vibe')}>
          Branch in the note text
        </button>
        <NotificationProvider>
          <VibeStudyPanel
            scope={{ task_id: selected, kind: 'html_note', file_name: 'note.md' } as never}
            noteTitle={selected}
            selection={{ model: 'model-a', provider: 'p1', thinking: '', select: vi.fn() }}
            unavailableReason={null}
            deepLearn={null}
            activeNodeId={location.urlState.panel === 'vibe' ? location.urlState.node : undefined}
            onSelectNode={(id) => location.setNode(id, 'vibe')}
          />
        </NotificationProvider>
      </>
    )
  }
  const visit = (note: string, branch?: string, saving?: Promise<unknown>) => {
    window.history.replaceState({}, '', `/html-notes?note=${note}&panel=vibe${branch ? `&node=${branch}` : ''}`)
    return render(
      <BrowserRouter>
        <Host initial={note} saving={saving} />
      </BrowserRouter>,
      { wrapper },
    )
  }
  const linked = () => new URLSearchParams(window.location.search).get('node')
  const selectedTab = (name: string) =>
    expect(screen.getByRole('tab', { name })).toHaveAttribute('aria-selected', 'true')
  const explaining = async () => {
    expect(await screen.findByText('Draft for B')).toBeVisible()
    selectedTab('Explain')
    expect(screen.getByRole('button', { name: 'Stop' })).toBeVisible()
    expect(screen.queryByText('TLB answer')).not.toBeInTheDocument()
  }

  beforeEach(() => {
    window.sessionStorage.clear()
    trees.set(POINT, { version: 1, nodes: [node('tlb001', 'TLB', 'TLB answer')] })
    trees.set('task-a', { version: 1, nodes: [node('sel001', 'Paging', 'Paging answer')] })
  })

  it('leaves the other note on its explanation, at once and after returning to the page', async () => {
    const view = visit('task-b')
    await explain()
    const run = await asked(explains)
    act(() => run.handlers.onDraft({ summary: 'Draft for B', diagram: null, drawing: false }))
    view.unmount()

    const reading = visit('task-a', POINT_LINK)
    expect(await screen.findByText('TLB answer')).toBeVisible()
    click('Open task-b')
    await explaining()
    expect(linked()).toBeNull()
    reading.unmount()

    visit('task-b')
    await explaining()
    expect(explains).toHaveLength(1)
  })

  it('opens from a link, from the note text and from a diagram', async () => {
    const diagram = { title: 'TLB path', alt: 'CPU asks the TLB', svg: '<svg viewBox="0 0 10 10"></svg>' }
    explanations.set('task-a', { ...stored('Summary'), diagram })
    visit('task-a', POINT_LINK)
    expect(await screen.findByText('TLB answer')).toBeVisible()
    selectedTab('Deep dive')

    fireEvent.click(screen.getByRole('tab', { name: 'Explain' }))
    expect(linked()).toBeNull()
    click('Branch in the note text')
    expect(await screen.findByText('Paging answer')).toBeVisible()
    expect(linked()).toBe('note.sel001')

    fireEvent.click(screen.getByRole('tab', { name: 'Explain' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Ask about this diagram' }))
    await act(async () => (await asked(branches)).resolve(answer('Diagram answer')))
    expect(await screen.findByText('Diagram answer')).toBeVisible()
    await waitFor(() => expect(linked()).toMatch(/^note\.(?!sel001)/))
  })

  it('comes back with Back, and Forward leaves the other note where it was', async () => {
    visit('task-a', POINT_LINK)
    expect(await screen.findByText('TLB answer')).toBeVisible()
    click('Open task-b')
    expect(await screen.findByRole('button', { name: 'Explain this note' })).toBeVisible()

    act(() => window.history.back())
    expect(await screen.findByText('TLB answer')).toBeVisible()
    expect(linked()).toBe(POINT_LINK)

    act(() => window.history.forward())
    expect(await screen.findByRole('button', { name: 'Explain this note' })).toBeVisible()
    selectedTab('Explain')
    expect(runtime.documents.positions.get('task-b')).toEqual({ tab: 'explain', point: null })
  })

  it('stays out of the note Back names while the open one is still being saved', async () => {
    const saving = deferred<void>()
    visit('task-b', undefined, saving.promise)
    click('Open task-a')
    await waitFor(() => expect(window.location.search).toContain('note=task-a'))
    act(() => window.history.back())
    await waitFor(() => expect(window.location.search).toContain('note=task-b'))

    click('Branch in the note text')
    await act(async () => saving.resolve())

    expect(await screen.findByRole('button', { name: 'Explain this note' })).toBeVisible()
    expect(linked()).toBeNull()
    expect(runtime.documents.positions.get('task-b')).toEqual({ tab: 'explain', point: null })
  })
})

describe('leaving the account', () => {
  it('aborts every run and sends nothing more', async () => {
    explanations.set('task-a', stored('The idea.'))
    const view = open()
    fireEvent.click(await screen.findByRole('button', { name: 'Retell' }))
    fireEvent.change(screen.getByRole('textbox', { name: 'Your retelling' }), { target: { value: 'My words' } })
    click('Check my retelling')
    const run = await askedJudge()
    deepDive()
    await ask('Why?')
    const branch = await asked(branches)
    view.unmount()

    act(() => runtime.reset())
    expect(run.signal.aborted).toBe(true)
    await act(async () => {
      run.resolve({
        entry: {
          id: 'entry-1',
          created_at: '2026-01-01T00:00:00Z',
          mode: 'retell',
          retelling: 'My words',
          stem: '',
          reference: '',
          verdict: { correct: true, error_cause: null, feedback: 'Good.', comparison: null },
        },
        recording: { kind: 'recorded', count: 1 },
      })
      branch.resolve(answer('Too late.'))
    })

    expect(branch.signal.aborted).toBe(true)
    expect(api.putVibeNoteTree).not.toHaveBeenCalled()
    expect(runtime.documents.explanation('task-a').getSnapshot().explanation).toBeNull()
    expect(runtime.documents.retell(noteScoped('task-a', 'note')).getSnapshot().status).toBe('writing')
    expect(runtime.documents.positions.size).toBe(0)
  })

  it('drops writes still waiting their turn', async () => {
    const first = deferred<{ version: number }>()
    api.putVibeNoteTree.mockReturnValueOnce(first.promise)
    runtime.documents.saveTree('note', 'task-a', [node('one001', 'A', 'a')])
    runtime.documents.saveTree('note', 'task-a', [node('one001', 'A', 'a'), node('two002', 'B', 'b')])
    await waitFor(() => expect(api.putVibeNoteTree).toHaveBeenCalledTimes(1))

    runtime.reset()
    await act(async () => first.resolve({ version: 1 }))

    expect(api.putVibeNoteTree).toHaveBeenCalledTimes(1)
  })

  it('starts nothing once the plugin is disposed', () => {
    runtime.dispose()
    const started = runtime.agents.prompt('explain:task-a', {
      id: 'explain',
      lock: 'explain',
      kind: 'explain',
      context: { model: 'model-a', scope: { task_id: 'task-a' } } as never,
      input: {},
      commit: () => undefined,
    })
    expect(started).toBeNull()
  })
})
