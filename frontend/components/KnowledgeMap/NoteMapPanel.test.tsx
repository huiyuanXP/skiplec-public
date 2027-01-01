import '../../test/pointerEvent'
import { useState } from 'react'
import { act, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { BrowserRouter } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useNoteLocation } from '../../pages/HtmlNotes/useNoteLocation'
import type { HtmlNoteView } from '../../pages/HtmlNotes/types'
import { noteMapFixture, notePoint, noteSuggestion, requires, suggestionsFixture } from './mapFixtures'
import { jumpForNode, NoteMapPanel } from './NoteMapPanel'
import { noteNodeId, PREREQUISITES_GROUP_ID, sectionNodeId } from './mapLayout'
import { testChineseErrors } from '@/test/localeI18n'

vi.mock('@panzoom/panzoom', () => vi.importActual('@panzoom/panzoom/dist/panzoom.es.js'))
vi.mock('react-i18next', async () => (await import('@/test/localeI18n')).keyLabelMock)

const { api, captureError, notifications } = vi.hoisted(() => ({
  api: {
    getNoteMap: vi.fn(),
    listRelationSuggestions: vi.fn(),
    listPointRelations: vi.fn(),
    decideRelations: vi.fn(),
    scanNoteSuggestions: vi.fn(),
    getTaskStatus: vi.fn(),
    decideKnowledgeSuggestion: vi.fn(),
  },
  captureError: vi.fn((error: unknown) => (error instanceof Error ? error.message : String(error))),
  notifications: { notifySuccess: vi.fn(), notifyError: vi.fn(), notifyInfo: vi.fn() },
}))

vi.mock('../../services/api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../services/api')>()),
  apiService: api,
}))
vi.mock('../../lib/errors', () => ({ captureError }))
vi.mock('../../components/NotificationSystem', () => ({ useTaskNotifications: () => notifications }))

import { ApiError } from '../../services/api'

const URL_PANELS = ['chat', 'vibe', 'map']
const NOTES = ['task-1', 'task-2'].map(
  (taskId) => ({ id: `${taskId}-note.md`, taskId, fileName: 'note.md' }) as HtmlNoteView,
)

/** The panel wired to the location hook the way HtmlNotes wires it. */
function Host({ initial = 'task-2' }: { initial?: string }): JSX.Element {
  const [selected, setSelected] = useState(initial)
  const location = useNoteLocation({
    notes: NOTES,
    loadingNotes: false,
    selectedTaskId: selected,
    urlPanels: URL_PANELS,
    selectNote: (noteId) => setSelected(NOTES.find((note) => note.id === noteId)?.taskId ?? selected),
  })
  return (
    <>
      <p data-testid="selected">{selected}</p>
      <NoteMapPanel
        taskId={selected}
        activeNodeId={location.urlState.panel === 'map' ? location.urlState.node : undefined}
        onJump={(jump) => location.jumpTo({ ...jump, panel: 'map' })}
        onSelectNode={location.setNode}
      />
    </>
  )
}

function renderHost(url = '/html-notes?note=task-2&panel=map') {
  window.history.replaceState({}, '', url)
  window.sessionStorage.clear()
  return render(
    <BrowserRouter>
      <Host />
    </BrowserRouter>,
  )
}

interface PanelProps {
  taskId?: string
  activeNodeId?: string
  onJump?: (jump: unknown) => void
  onSelectNode?: (nodeId: string | undefined) => void
  revision?: number
}

function renderPanel({ taskId = 'task-2', ...props }: PanelProps = {}) {
  return render(
    <BrowserRouter>
      <NoteMapPanel
        taskId={taskId}
        onJump={props.onJump ?? vi.fn()}
        onSelectNode={props.onSelectNode ?? vi.fn()}
        activeNodeId={props.activeNodeId}
        revision={props.revision}
      />
    </BrowserRouter>,
  )
}

const params = () => Object.fromEntries(new URLSearchParams(window.location.search))

/** A suggestion seen before the first heading and again under Eigenvalues. */
const lambdaSuggestion = () =>
  noteSuggestion({
    id: 's-lambda',
    term: 'Lambda',
    definition: 'A value',
    definition_source: 'wikipedia',
    source_url: 'https://en.wikipedia.org/wiki/Lambda',
    occurrences: [
      { task_id: 'task-2', section_id: null, count: 1 },
      { task_id: 'task-2', section_id: 'eigenvalues', count: 1 },
    ],
  })

beforeEach(() => {
  api.listRelationSuggestions.mockResolvedValue({ suggestions: [], running_task_id: null })
  api.listPointRelations.mockResolvedValue({ point_id: 'p-matrix', relations: [] })
  api.scanNoteSuggestions.mockReset().mockResolvedValue({ state: 'idle', job_id: null })
  api.getTaskStatus.mockReset()
  api.decideKnowledgeSuggestion.mockReset()
  notifications.notifySuccess.mockReset()
  notifications.notifyError.mockReset()
  notifications.notifyInfo.mockReset()
})

describe('NoteMapPanel states', () => {
  beforeEach(() => {
    api.getNoteMap.mockReset()
    captureError.mockClear()
  })

  it('asks for a note when none is open', () => {
    render(
      <BrowserRouter>
        <NoteMapPanel taskId={null} onJump={vi.fn()} onSelectNode={vi.fn()} />
      </BrowserRouter>,
    )

    expect(screen.getByText('Open a note to see its map.')).toBeInTheDocument()
    expect(api.getNoteMap).not.toHaveBeenCalled()
    expect(api.scanNoteSuggestions).not.toHaveBeenCalled()
  })

  it('shows the loading state, then the map', async () => {
    let resolve: (value: unknown) => void = () => undefined
    api.getNoteMap.mockReturnValue(new Promise((done) => (resolve = done)))
    renderHost()

    expect(screen.getByText('Loading the map...')).toBeInTheDocument()
    await act(async () => resolve(noteMapFixture()))

    expect(await screen.findByRole('treeitem', { name: 'Eigenvalue' })).toBeInTheDocument()
  })

  it('explains a note without a map', async () => {
    api.getNoteMap.mockRejectedValue(new ApiError('Note not found', 404, 'Not Found'))
    renderHost()

    expect(await screen.findByText('This note has no map. Only Markdown notes have one.')).toBeInTheDocument()
  })

  testChineseErrors('loading the note map', async (message, expected) => {
    api.getNoteMap.mockRejectedValueOnce(new Error(message))
    renderHost()
    expect(await screen.findByRole('alert')).toHaveTextContent(expected)
  })

  it('shows a failure with its message and retries', async () => {
    api.getNoteMap.mockRejectedValueOnce(new Error('Knowledge storage is temporarily unavailable'))
    api.getNoteMap.mockResolvedValueOnce(noteMapFixture())
    renderHost()

    expect(await screen.findByRole('alert')).toHaveTextContent('Knowledge storage is temporarily unavailable')
    await userEvent.click(screen.getByRole('button', { name: 'Retry' }))

    expect(await screen.findByRole('treeitem', { name: 'Eigenvalue' })).toBeInTheDocument()
  })

  it('explains an empty map', async () => {
    api.getNoteMap.mockResolvedValue({ ...noteMapFixture(), sections: [], points: [], edges: [] })
    renderHost()

    expect(await screen.findByText('No knowledge points in this note yet')).toBeInTheDocument()
  })

  it('shows the heading tree and a hint when the note has headings but no points', async () => {
    api.getNoteMap.mockResolvedValue({ ...noteMapFixture(), points: [], edges: [] })
    renderHost()

    expect(await screen.findByRole('treeitem', { name: 'Spectra' })).toBeInTheDocument()
    expect(screen.getByRole('treeitem', { name: 'Eigenvalues' })).toBeInTheDocument()
    expect(
      screen.getByText('Terms you add as knowledge points show up here once they appear in the note.'),
    ).toBeInTheDocument()
    expect(screen.queryByText('No knowledge points in this note yet')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /^Find relations/ })).not.toBeInTheDocument()

    await userEvent.click(screen.getByRole('treeitem', { name: 'Spectra' }))

    expect(params().sec).toBe('spectra')
  })

  it('links to the course map and says when earlier notes were not all read', async () => {
    api.getNoteMap.mockResolvedValue({ ...noteMapFixture(), earlier_truncated: true })
    renderHost()

    expect(await screen.findByRole('link', { name: 'Course map' })).toHaveAttribute('href', '/courses/course-1/map')
    expect(screen.getByText('Only the first earlier notes of the course were checked.')).toBeInTheDocument()
  })
})

describe('NoteMapPanel navigation', () => {
  beforeEach(() => {
    api.getNoteMap.mockReset()
    api.getNoteMap.mockResolvedValue(noteMapFixture())
  })
  afterEach(() => window.sessionStorage.clear())

  it('jumps to the section of a point in this note and Back returns to the reader position', async () => {
    renderHost()
    const user = userEvent.setup()
    await screen.findByRole('treeitem', { name: 'Eigenvalue' })
    const entries = window.history.length

    await user.click(screen.getByRole('treeitem', { name: 'Eigenvalue' }))

    expect(params()).toEqual({ note: 'task-2', sec: 'eigenvalues', panel: 'map', node: 'p-eigen' })
    expect(window.history.length).toBe(entries + 1)
    expect(screen.getByRole('treeitem', { name: 'Eigenvalue' })).toHaveAttribute('aria-current', 'true')

    act(() => window.history.back())
    await waitFor(() => expect(params()).toEqual({ note: 'task-2', panel: 'map' }))
    expect(screen.getByRole('treeitem', { name: 'Eigenvalue' })).not.toHaveAttribute('aria-current')
  })

  it('jumps to a section node of this note', async () => {
    renderHost()
    await screen.findByRole('treeitem', { name: 'Spectra' })

    await userEvent.click(screen.getByRole('treeitem', { name: 'Spectra' }))

    expect(params()).toEqual({ note: 'task-2', sec: 'spectra', panel: 'map', node: 'sec:spectra' })
  })

  it('opens the earlier note where a prerequisite was met and Back returns to this note', async () => {
    renderHost()
    const user = userEvent.setup()
    await screen.findByRole('treeitem', { name: 'Vector' })

    await user.click(screen.getByRole('treeitem', { name: 'Vector' }))

    await waitFor(() => expect(screen.getByTestId('selected')).toHaveTextContent('task-1'))
    expect(params()).toEqual({ note: 'task-1', panel: 'map', node: 'p-vector' })

    act(() => window.history.back())
    await waitFor(() => expect(screen.getByTestId('selected')).toHaveTextContent('task-2'))
    expect(params()).toEqual({ note: 'task-2', panel: 'map' })
  })

  it('offers the earlier note and each section of the selected point in a detail bar', async () => {
    renderHost('/html-notes?note=task-2&panel=map&node=p-matrix')
    const user = userEvent.setup()

    const detail = await screen.findByTestId('point-detail')
    expect(detail).toHaveTextContent('Matrix')
    expect(detail).toHaveTextContent('Mastery 100%')

    await user.click(screen.getByRole('button', { name: 'Met before in Lecture 1' }))

    await waitFor(() => expect(screen.getByTestId('selected')).toHaveTextContent('task-1'))
    expect(params()).toEqual({ note: 'task-1', sec: 'matrices', panel: 'map', node: 'p-matrix' })
  })

  it('selects a point that has no place to go without adding a history entry', async () => {
    renderHost()
    await screen.findByRole('treeitem', { name: 'Field' })
    const entries = window.history.length

    await userEvent.click(screen.getByRole('treeitem', { name: 'Field' }))

    expect(params()).toEqual({ note: 'task-2', panel: 'map', node: 'p-field' })
    expect(window.history.length).toBe(entries)
    expect(await screen.findByTestId('point-detail')).toHaveTextContent('Not met in the earlier notes of this course')
  })

  it('activates a node with the keyboard', async () => {
    renderHost()
    await screen.findByRole('treeitem', { name: 'Eigenvalue' })

    screen.getByRole('treeitem', { name: 'Eigenvalue' }).focus()
    await userEvent.keyboard('{Enter}')

    expect(params().node).toBe('p-eigen')
  })

  it('refreshes the map in the background when the revision changes', async () => {
    vi.useFakeTimers()
    try {
      window.history.replaceState({}, '', '/html-notes?note=task-2&panel=map')
      const view = render(
        <BrowserRouter>
          <NoteMapPanel taskId="task-2" revision={1} onJump={vi.fn()} onSelectNode={vi.fn()} />
        </BrowserRouter>,
      )
      await act(async () => undefined)
      expect(api.getNoteMap).toHaveBeenCalledTimes(1)

      view.rerender(
        <BrowserRouter>
          <NoteMapPanel taskId="task-2" revision={2} onJump={vi.fn()} onSelectNode={vi.fn()} />
        </BrowserRouter>,
      )

      expect(screen.queryByText('Loading the map...')).not.toBeInTheDocument()
      await act(async () => {
        vi.advanceTimersByTime(2000)
      })
      expect(api.getNoteMap).toHaveBeenCalledTimes(2)
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('NoteMapPanel suggestions', () => {
  beforeEach(() => {
    api.getNoteMap.mockReset()
  })

  it('puts a suggestion under its first named section and opens it from the map', async () => {
    api.getNoteMap.mockResolvedValue({ ...noteMapFixture(), suggestions: [lambdaSuggestion()] })
    renderHost()

    const node = await screen.findByRole('treeitem', { name: 'Lambda' })
    expect(node).toHaveAttribute('data-tone', 'suggested')
    expect(node.querySelector('[data-mastery]')).toBeNull()
    expect(screen.getByRole('treeitem', { name: 'Matrix' }).querySelector('[data-mastery]')).toHaveAttribute(
      'data-mastery',
      '100',
    )
    const x = (element: Element) => Number(/translate\(([-\d.]+)/.exec(element.getAttribute('transform') ?? '')?.[1])
    expect(x(node)).toBe(x(screen.getByRole('treeitem', { name: 'Eigenvalue' })))
    expect(screen.getByRole('list', { name: 'Legend' })).toHaveTextContent('Suggested, not added yet')

    await userEvent.click(node)

    expect(params()).toEqual({ note: 'task-2', sec: 'eigenvalues', panel: 'map', node: 's-lambda' })
    expect(screen.queryByTestId('point-detail')).toBeNull()
  })

  it('draws the heading tree for suggestions alone and hides relation search', async () => {
    api.getNoteMap.mockResolvedValue({
      ...noteMapFixture(),
      points: [],
      edges: [],
      suggestions: [lambdaSuggestion()],
    })
    renderHost()

    expect(await screen.findByRole('treeitem', { name: 'Spectra' })).toBeInTheDocument()
    expect(screen.getByRole('treeitem', { name: 'Lambda' })).toHaveAttribute('data-tone', 'suggested')
    expect(screen.getByRole('list', { name: 'Legend' })).toHaveTextContent('Suggested, not added yet')
    expect(screen.queryByRole('button', { name: /^Find relations/ })).not.toBeInTheDocument()
  })

  it('opens the explanation on keyboard focus and accepts the suggestion', async () => {
    const suggestion = lambdaSuggestion()
    const accepted = notePoint({ id: 'p-lambda', term: 'Lambda', occurrences: suggestion.occurrences })
    api.getNoteMap
      .mockResolvedValueOnce({ ...noteMapFixture(), suggestions: [suggestion] })
      .mockResolvedValue({ ...noteMapFixture(), points: [...noteMapFixture().points, accepted] })
    api.decideKnowledgeSuggestion.mockResolvedValue({
      suggestion_id: 's-lambda',
      state: 'accepted',
      point: null,
    })
    renderPanel()

    const node = await screen.findByRole('treeitem', { name: 'Lambda' })
    act(() => node.focus())
    const card = await screen.findByRole('dialog', { name: 'Lambda' })
    expect(card).toHaveTextContent('A value')
    const source = within(card).getByRole('link', { name: 'Wikipedia · CC BY-SA 4.0' })
    expect(source).toHaveAttribute('href', 'https://en.wikipedia.org/wiki/Lambda')

    await userEvent.click(within(card).getByRole('button', { name: 'Add to knowledge points' }))

    await waitFor(() => expect(api.decideKnowledgeSuggestion).toHaveBeenCalledWith('s-lambda', 'accept'))
    await waitFor(() => expect(api.getNoteMap).toHaveBeenCalledTimes(2))
    await waitFor(() =>
      expect(screen.getByRole('treeitem', { name: 'Lambda' })).toHaveAttribute('data-tone', 'new'),
    )
  })

  it('ignores a suggestion and restores it from the notification undo', async () => {
    const suggestion = lambdaSuggestion()
    const withSuggestion = { ...noteMapFixture(), suggestions: [suggestion] }
    api.getNoteMap
      .mockResolvedValueOnce(withSuggestion)
      .mockResolvedValueOnce(noteMapFixture())
      .mockResolvedValue(withSuggestion)
    api.decideKnowledgeSuggestion.mockResolvedValue({
      suggestion_id: 's-lambda',
      state: 'ignored',
      point: null,
    })
    renderPanel()

    const node = await screen.findByRole('treeitem', { name: 'Lambda' })
    act(() => node.focus())
    const card = await screen.findByRole('dialog', { name: 'Lambda' })

    await userEvent.click(within(card).getByRole('button', { name: 'Ignore' }))

    await waitFor(() => expect(api.decideKnowledgeSuggestion).toHaveBeenCalledWith('s-lambda', 'ignore'))
    await waitFor(() => expect(api.getNoteMap).toHaveBeenCalledTimes(2))
    await waitFor(() => expect(screen.queryByRole('treeitem', { name: 'Lambda' })).toBeNull())

    const [title, term, autoClose, undo] = notifications.notifySuccess.mock.calls[0]
    expect([title, term, autoClose, undo.label]).toEqual(['Ignored', 'Lambda', true, 'Undo'])
    await act(async () => {
      await undo.onClick()
    })
    expect(api.decideKnowledgeSuggestion).toHaveBeenLastCalledWith('s-lambda', 'restore')
    await waitFor(() => expect(api.getNoteMap).toHaveBeenCalledTimes(3))
    expect(await screen.findByRole('treeitem', { name: 'Lambda' })).toBeInTheDocument()
  })

  it('shows only the term for a point without a definition', async () => {
    api.getNoteMap.mockResolvedValue(noteMapFixture())
    renderPanel()

    const node = await screen.findByRole('treeitem', { name: 'Eigenvalue' })
    act(() => node.focus())
    const card = await screen.findByRole('dialog', { name: 'Eigenvalue' })

    expect(card.textContent).toBe('Eigenvalue')
    expect(card).not.toHaveTextContent('No definition yet')
  })
})

describe('NoteMapPanel scan', () => {
  beforeEach(() => {
    api.getNoteMap.mockReset()
  })

  it('keeps the heading tree while a scan runs and shows suggestions when it finishes', async () => {
    vi.useFakeTimers()
    try {
      const map = noteMapFixture()
      const suggestion = lambdaSuggestion()
      api.getNoteMap.mockResolvedValueOnce(map).mockResolvedValue({ ...map, suggestions: [suggestion] })
      api.scanNoteSuggestions
        .mockResolvedValueOnce({ state: 'running', job_id: 'job-1' })
        .mockResolvedValue({ state: 'idle', job_id: null })
      api.getTaskStatus.mockResolvedValueOnce({ status: 'completed', progress: 100 })
      renderPanel()

      await act(async () => {
        await vi.advanceTimersByTimeAsync(0)
      })
      expect(screen.getByRole('treeitem', { name: 'Spectra' })).toBeInTheDocument()
      expect(screen.getByRole('status')).toHaveTextContent('Finding the knowledge points of this note...')

      await act(async () => {
        await vi.advanceTimersByTimeAsync(2000)
      })
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0)
      })

      expect(screen.getByRole('treeitem', { name: 'Lambda' })).toBeInTheDocument()
      expect(api.getNoteMap).toHaveBeenCalledTimes(2)
      expect(screen.queryByRole('status')).toBeNull()
    } finally {
      vi.useRealTimers()
    }
  })

  it('shows why suggestions failed and retries the scan', async () => {
    const reason = 'Term extraction failed for some passages'
    api.getNoteMap.mockResolvedValue(noteMapFixture())
    api.scanNoteSuggestions
      .mockResolvedValueOnce({ state: 'idle', job_id: null, error: reason })
      .mockResolvedValueOnce({ state: 'running', job_id: 'job-1' })
    renderPanel()

    const retry = await screen.findByRole('button', { name: 'Retry' })
    expect(screen.getByRole('status')).toHaveTextContent(`Knowledge points could not be generated: ${reason}`)

    await userEvent.click(retry)

    await waitFor(() =>
      expect(api.scanNoteSuggestions).toHaveBeenLastCalledWith('task-2', { changed: true }, expect.any(AbortSignal)),
    )
    expect(screen.getByRole('status')).toHaveTextContent('Finding the knowledge points of this note...')
  })

  it.each([
    ['a failed status check keeps the note switched off', false, { changed: true }],
    ['a failed Generate switches it on again', true, { changed: true, enable: true }],
  ])('repeats the failed request on Retry: %s', async (_, generate, options) => {
    api.getNoteMap.mockResolvedValue({ ...noteMapFixture(), suggestions_enabled: false })
    if (generate) api.scanNoteSuggestions.mockResolvedValueOnce({ state: 'off', job_id: null })
    api.scanNoteSuggestions
      .mockRejectedValueOnce(new ApiError('Storage is unavailable', 500, 'Error'))
      .mockResolvedValue({ state: 'off', job_id: null })
    renderPanel()
    if (generate) await userEvent.click(await screen.findByRole('button', { name: 'Generate knowledge points' }))

    await userEvent.click(await screen.findByRole('button', { name: 'Retry' }))

    await waitFor(() =>
      expect(api.scanNoteSuggestions).toHaveBeenLastCalledWith('task-2', options, expect.any(AbortSignal)),
    )
    expect(await screen.findByRole('button', { name: 'Generate knowledge points' })).toBeInTheDocument()
  })

  it('offers to generate knowledge points when the note has them off', async () => {
    api.getNoteMap.mockResolvedValue({ ...noteMapFixture(), suggestions_enabled: false })
    api.scanNoteSuggestions
      .mockResolvedValueOnce({ state: 'off', job_id: null })
      .mockResolvedValue({ state: 'running', job_id: 'job-1' })
    renderPanel()

    const generate = await screen.findByRole('button', { name: 'Generate knowledge points' })
    expect(generate).toHaveAttribute(
      'aria-description',
      'Uses the model for knowledge suggestions in Settings → Models.',
    )
    expect(screen.getByRole('status')).toHaveTextContent(
      'Knowledge points are not generated automatically for this note.',
    )

    await userEvent.click(generate)

    await waitFor(() =>
      expect(api.scanNoteSuggestions).toHaveBeenLastCalledWith(
        'task-2',
        { changed: true, enable: true },
        expect.any(AbortSignal),
      ),
    )
    expect(screen.getByRole('status')).toHaveTextContent('Finding the knowledge points of this note...')
  })

  it('shows no status row or generate button while suggestions are on and idle', async () => {
    api.getNoteMap.mockResolvedValue(noteMapFixture())
    renderPanel()

    await screen.findByRole('treeitem', { name: 'Spectra' })
    await waitFor(() => expect(api.scanNoteSuggestions).toHaveBeenCalledTimes(1))
    await act(async () => undefined)

    expect(screen.queryByRole('button', { name: 'Generate knowledge points' })).toBeNull()
    expect(screen.queryByRole('status')).toBeNull()
  })

  it('does not ask for suggestions when the note has no map', async () => {
    api.getNoteMap.mockRejectedValue(new ApiError('Note not found', 404, 'Not Found'))
    renderHost()

    expect(await screen.findByText('This note has no map. Only Markdown notes have one.')).toBeInTheDocument()
  })
})

describe('NoteMapPanel relations', () => {
  beforeEach(() => {
    api.getNoteMap.mockReset()
  })

  it('names every relation and lists only the drawn kinds in the legend', async () => {
    const map = noteMapFixture()
    map.edges = [
      requires('p-matrix', 'p-eigen'),
      { from_id: 'p-matrix', to_id: 'p-vector', kind: 'contains', source: 'model', confidence: 61 },
    ]
    api.getNoteMap.mockResolvedValue(map)
    const view = renderHost()

    expect(
      await screen.findByRole('img', { name: 'Matrix is a prerequisite of Eigenvalue · Added by you' }),
    ).toBeInTheDocument()
    expect(
      screen.getByRole('img', { name: 'Matrix contains Vector · Suggested by the model, confidence 61%' }),
    ).toBeInTheDocument()
    expect(view.container.querySelector('path[data-edge="contains"]')).toHaveAttribute(
      'marker-start',
      expect.stringContaining('diamond'),
    )
    const legend = screen.getByRole('list', { name: 'Legend' })
    expect(legend).toHaveTextContent('Contains (diamond on the whole)')
    expect(legend).not.toHaveTextContent('Similar (dotted line)')
  })

  it('shows the relations of the selected point and opens its relations dialog', async () => {
    api.getNoteMap.mockResolvedValue(noteMapFixture())
    renderHost('/html-notes?note=task-2&panel=map&node=p-matrix')
    const user = userEvent.setup()

    const detail = await screen.findByTestId('point-detail')
    expect(detail).toHaveTextContent('Needed for Eigenvalue')
    expect(detail).toHaveTextContent('Requires Vector')
    const trigger = within(detail).getByRole('button', { name: 'Relations' })
    await user.click(trigger)

    expect(await screen.findByRole('dialog', { name: 'Relations: Matrix' })).toBeInTheDocument()
    expect(api.listPointRelations).toHaveBeenCalledWith('p-matrix')
    await user.keyboard('{Escape}')
    expect(trigger).toHaveFocus()
  })
})

describe('NoteMapPanel background refresh', () => {
  const stale = 'The map could not be updated. It may be out of date.'
  const added = 'Matrix contains Vector · Suggested by the model, confidence 61%'
  const updated = () => {
    const map = noteMapFixture()
    map.edges.push({ from_id: 'p-matrix', to_id: 'p-vector', kind: 'contains', source: 'model', confidence: 61 })
    return map
  }
  const panel = (revision: number) => (
    <BrowserRouter>
      <NoteMapPanel taskId="task-2" revision={revision} onJump={vi.fn()} onSelectNode={vi.fn()} />
    </BrowserRouter>
  )
  /** Save the note and let the delayed re-read answer. */
  const save = async (view: ReturnType<typeof render>, revision: number) => {
    view.rerender(panel(revision))
    await act(async () => {
      vi.advanceTimersByTime(2000)
    })
  }

  beforeEach(() => {
    api.getNoteMap.mockReset()
  })
  afterEach(() => vi.useRealTimers())

  it('keeps the map and the search dialog when the re-read after an accepted suggestion fails', async () => {
    const [first, second] = suggestionsFixture()
    api.getNoteMap.mockResolvedValue(noteMapFixture())
    api.listRelationSuggestions.mockResolvedValue({ suggestions: [first, second], running_task_id: null })
    api.decideRelations.mockResolvedValue({
      accepted: [{ kind: first.kind, from_id: first.from.id, to_id: first.to.id }],
      rejected: [],
      blocked: [],
      stale: [],
    })
    const user = userEvent.setup()
    renderHost()
    await user.click(await screen.findByRole('button', { name: /^Find relations/ }))
    const dialog = screen.getByRole('dialog', { name: 'Find relations' })
    const accept = await within(dialog).findByRole('button', { name: 'Accept: Matrix contains Vector' })
    api.listRelationSuggestions.mockResolvedValue({ suggestions: [second], running_task_id: null })
    api.getNoteMap.mockRejectedValueOnce(new Error('Failed to fetch'))

    await user.click(accept)

    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent(stale)
    expect(alert).toHaveTextContent('Failed to fetch')
    expect(screen.getByRole('treeitem', { name: 'Eigenvalue' })).toBeInTheDocument()
    expect(screen.getByRole('dialog', { name: 'Find relations' })).toBe(dialog)
    expect(within(dialog).getAllByRole('button', { name: /^Accept: / })).toHaveLength(1)

    await user.keyboard('{Escape}')
    let answer: (value: unknown) => void = () => undefined
    api.getNoteMap.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)))
    await user.click(within(alert).getByRole('button', { name: 'Retry' }))
    await waitFor(() => expect(screen.queryByRole('alert')).not.toBeInTheDocument())
    expect(screen.getByRole('treeitem', { name: 'Eigenvalue' })).toBeInTheDocument()
    await act(async () => answer(updated()))

    expect(screen.getByRole('img', { name: added })).toBeInTheDocument()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })

  testChineseErrors('refreshing a visible note map', async (message, expected) => {
    vi.useFakeTimers()
    api.getNoteMap.mockResolvedValueOnce(noteMapFixture()).mockRejectedValueOnce(new Error(message))
    const view = render(panel(1))
    await act(async () => undefined)
    await save(view, 2)
    expect(screen.getByRole('alert')).toHaveTextContent(expected)
    expect(screen.getByRole('treeitem', { name: 'Eigenvalue' })).toBeInTheDocument()
  })

  it('keeps the map when the re-read after a save fails, until the server says there is none', async () => {
    vi.useFakeTimers()
    api.getNoteMap.mockResolvedValueOnce(noteMapFixture())
    const view = render(panel(1))
    await act(async () => undefined)

    api.getNoteMap.mockRejectedValueOnce(new Error('Failed to fetch'))
    await save(view, 2)
    expect(screen.getByRole('alert')).toHaveTextContent(stale)
    expect(screen.getByRole('treeitem', { name: 'Eigenvalue' })).toBeInTheDocument()

    api.getNoteMap.mockRejectedValueOnce(new ApiError('Note not found', 404, 'Not Found'))
    await save(view, 3)
    expect(screen.getByText('This note has no map. Only Markdown notes have one.')).toBeInTheDocument()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })

  it('says an empty map is out of date when its re-read fails', async () => {
    vi.useFakeTimers()
    api.getNoteMap.mockResolvedValueOnce({ ...noteMapFixture(), sections: [], points: [], edges: [] })
    const view = render(panel(1))
    await act(async () => undefined)

    api.getNoteMap.mockRejectedValueOnce(new Error('Failed to fetch'))
    await save(view, 2)

    expect(screen.getByRole('alert')).toHaveTextContent(stale)
    expect(screen.getByText('No knowledge points in this note yet')).toBeInTheDocument()
  })

  it('leaves the legend words without a native title', async () => {
    api.getNoteMap.mockResolvedValue(noteMapFixture())
    render(panel(1))

    const legend = await screen.findByRole('list', { name: 'Legend' })
    for (const item of within(legend).getAllByRole('listitem')) expect(item).not.toHaveAttribute('title')
  })
})

describe('jumpForNode', () => {
  const map = noteMapFixture()

  it('maps every kind of node to a place', () => {
    expect(jumpForNode(map, noteNodeId('task-2'))).toEqual({ note: 'task-2' })
    expect(jumpForNode(map, sectionNodeId('spectra'))).toEqual({ note: 'task-2', sec: 'spectra', node: 'sec:spectra' })
    expect(jumpForNode(map, 'p-eigen')).toEqual({ note: 'task-2', sec: 'eigenvalues', node: 'p-eigen' })
    expect(jumpForNode(map, 'p-vector')).toEqual({ note: 'task-1', sec: undefined, node: 'p-vector' })
    expect(jumpForNode(map, 'p-field')).toBeNull()
    expect(jumpForNode(map, PREREQUISITES_GROUP_ID)).toBeNull()
    expect(jumpForNode(map, 'unknown')).toBeNull()
  })

  it('sends a suggestion to its first named section', () => {
    const withSuggestion = { ...map, suggestions: [lambdaSuggestion()] }
    expect(jumpForNode(withSuggestion, 's-lambda')).toEqual({
      note: 'task-2',
      sec: 'eigenvalues',
      node: 's-lambda',
    })
    const rootOnly = {
      ...map,
      suggestions: [
        noteSuggestion({
          id: 's-root',
          term: 'Root suggestion',
          occurrences: [{ task_id: 'task-2', section_id: null, count: 1 }],
        }),
      ],
    }
    expect(jumpForNode(rootOnly, 's-root')).toEqual({ note: 'task-2', sec: undefined, node: 's-root' })
  })
})
