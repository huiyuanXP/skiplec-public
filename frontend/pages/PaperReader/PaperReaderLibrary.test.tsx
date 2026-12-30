import { useRef, useState, type ComponentProps } from 'react'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { dragClickGuardLifted } from '../../test/dragClickGuard'
import userEvent from '@testing-library/user-event'
import { I18nextProvider } from 'react-i18next'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createLocaleI18n } from '@/test/localeI18n'
import '../../test/pointerEvent'
import { loadPaperSortMode, orderPaperDocuments, savePaperSortMode, sortPapersInManualOrder } from '../../lib/paperReaderLibrary'
import type { Course, PaperFolder, PaperMove, PaperMoveResult } from '../../services/api/types'
import { PaperReaderLibrary, type PaperLibraryDocument, type PaperPlacement } from './PaperReaderLibrary'

const notifications = vi.hoisted(() => ({
  notifySuccess: vi.fn(),
  notifyError: vi.fn(),
  removeNotification: vi.fn(),
}))
vi.mock('../../components/NotificationSystem', () => ({
  useTaskNotifications: () => notifications,
}))

const COURSE_OS: Course = {
  id: 'os',
  name: 'Operating Systems',
  sort_order: 0,
  prerequisite_ids: [],
  created_at: '',
  updated_at: '',
}
const COURSE_ML: Course = {
  id: 'ml',
  name: 'Deep Learning',
  sort_order: 1,
  prerequisite_ids: [],
  created_at: '',
  updated_at: '',
}

const paper = (id: string, overrides: Partial<PaperLibraryDocument> = {}): PaperLibraryDocument => ({
  id,
  title: id.toUpperCase(),
  taskId: `task-${id}`,
  mtime: 1,
  courseId: null,
  parseStatus: 'completed',
  parseError: null,
  parseTaskId: null,
  folderId: null,
  placementVersion: 0,
  ...overrides,
})

const folder = (
  id: string,
  name: string,
  courseId: string | null = null,
  overrides: Partial<PaperFolder> = {},
): PaperFolder => ({
  id,
  name,
  sort_order: 0,
  is_collapsed: false,
  course_id: courseId,
  version: 1,
  created_at: '',
  updated_at: '',
  ...overrides,
})

const placementOf = (document: PaperLibraryDocument): PaperPlacement => ({
  taskId: document.taskId,
  folderId: document.folderId ?? null,
  courseId: document.courseId ?? null,
  placementVersion: document.placementVersion ?? 0,
})

function placementsInOrder(
  order: readonly string[],
  documents: readonly PaperLibraryDocument[],
): PaperPlacement[] {
  const byTask = new Map(documents.map((document) => [document.taskId, document]))
  return order.map((taskId) => {
    const document = byTask.get(taskId)
    return document
      ? placementOf(document)
      : { taskId, folderId: null, courseId: null, placementVersion: 0 }
  })
}

function okMoveResult(
  move: PaperMove,
  documents: readonly PaperLibraryDocument[],
  folders: readonly PaperFolder[],
): PaperMoveResult {
  const document = documents.find((entry) => entry.taskId === move.task_id)
  const folderId = move.folder_id ?? null
  const targetFolder = folderId !== null ? folders.find((entry) => entry.id === folderId) : undefined
  const courseId =
    folderId !== null
      ? (targetFolder?.course_id ?? null)
      : Object.prototype.hasOwnProperty.call(move, 'course_id')
        ? (move.course_id ?? null)
        : (document?.courseId ?? null)
  return {
    task_id: move.task_id,
    ok: true,
    error: null,
    folder_id: folderId,
    course_id: courseId,
    placement_version: (document?.placementVersion ?? 0) + 1,
  }
}

type LibraryProps = ComponentProps<typeof PaperReaderLibrary>

const defaultProps = () => ({
  documents: [] as PaperLibraryDocument[],
  courses: [COURSE_OS, COURSE_ML],
  selectedDocumentId: null as string | null,
  loading: false,
  error: null as string | null,
  folders: [] as PaperFolder[],
  foldersReady: true,
  foldersError: undefined as unknown,
  onSelect: vi.fn(),
  onUpload: vi.fn(),
  onUploadFiles: vi.fn(),
  onRefresh: vi.fn(),
  onRename: vi.fn().mockResolvedValue(undefined),
  onDelete: vi.fn(),
  onDeleteSelected: vi.fn().mockResolvedValue([]),
  onRetryParse: vi.fn(),
  onOpenTrash: vi.fn(),
  onCreateFolder: vi.fn(
    async (name: string, courseId: string | null) =>
      folder(`new-${name}`, name, courseId) as PaperFolder,
  ),
  onRenameFolder: vi.fn().mockResolvedValue(undefined),
  onDeleteFolder: vi.fn().mockResolvedValue(undefined),
  onToggleFolder: vi.fn(),
  onReorderFolders: vi.fn().mockResolvedValue(undefined),
  onMovePapers: vi.fn(async (moves: PaperMove[]) =>
    moves.map((move) => ({
      task_id: move.task_id,
      ok: true,
      error: null,
      folder_id: move.folder_id ?? null,
      course_id: Object.prototype.hasOwnProperty.call(move, 'course_id')
        ? (move.course_id ?? null)
        : null,
      placement_version: 1,
    })),
  ),
  onPlacementsChange: vi.fn(),
  onReorder: vi.fn().mockResolvedValue(undefined),
  onReorderDocuments: vi.fn(),
})

type StatefulProps = Omit<LibraryProps, 'readPlacements'> & {
  initialDocuments: PaperLibraryDocument[]
  initialFolders?: PaperFolder[]
  readPlacements?: () => Promise<PaperPlacement[]>
}

function renderLibrary(overrides: Partial<LibraryProps> = {}) {
  const documents = overrides.documents ?? []
  const folders = overrides.folders ?? []
  const props: LibraryProps = {
    ...defaultProps(),
    readPlacements: vi.fn(async () => documents.map(placementOf)),
    onMovePapers: vi.fn(async (moves: PaperMove[]) =>
      moves.map((move) => okMoveResult(move, documents, folders)),
    ),
    ...overrides,
  }
  const view = render(
    <I18nextProvider i18n={createLocaleI18n('en')}>
      <PaperReaderLibrary {...props} />
    </I18nextProvider>,
  )
  return { props, ...view }
}

function StatefulLibrary({
  initialDocuments,
  initialFolders = [],
  onReorderDocuments,
  readPlacements,
  ...props
}: StatefulProps) {
  const [documents, setDocuments] = useState(initialDocuments)
  const [folders] = useState(initialFolders)
  const saved = useRef(initialDocuments.map((doc) => doc.taskId))
  const documentsRef = useRef(documents)
  documentsRef.current = documents
  const readCurrentPlacements = async (): Promise<PaperPlacement[]> => {
    const byTask = new Map(documentsRef.current.map((document) => [document.taskId, document]))
    return saved.current.flatMap((taskId) => {
      const document = byTask.get(taskId)
      return document ? [placementOf(document)] : []
    })
  }
  return (
    <I18nextProvider i18n={createLocaleI18n('en')}>
      <PaperReaderLibrary
        {...props}
        documents={documents}
        folders={folders}
        readPlacements={readPlacements ?? readCurrentPlacements}
        onPlacementsChange={(changes) => {
          props.onPlacementsChange(changes)
          setDocuments((current) => {
            const byTask = new Map(changes.map((change) => [change.taskId, change]))
            return current.map((document) => {
              const change = byTask.get(document.taskId)
              return change
                ? {
                    ...document,
                    folderId: change.folderId,
                    courseId: change.courseId,
                    placementVersion: change.placementVersion,
                  }
                : document
            })
          })
        }}

        onReorder={async (tasks) => {
          await props.onReorder(tasks)
          saved.current = tasks
        }}
        onReorderDocuments={(ids) => {
          setDocuments((current) => orderPaperDocuments(current, ids))
          onReorderDocuments(ids)
        }}
      />
    </I18nextProvider>
  )
}

const rowOrder = () => Array.from(document.querySelectorAll<HTMLElement>('[data-row]')).map((row) => row.dataset.row ?? '')
const rowButton = (id: string) => {
  const button = document.querySelector<HTMLButtonElement>(`[data-row="${id}"] [data-row-open]`)
  if (!button) throw new Error(`Missing row ${id}`)
  return button
}
const openActions = async (title: string) => {
  await userEvent.click(screen.getByRole('button', { name: `More actions for ${title}` }))
  return screen.getByRole('menu', { name: 'More actions' })
}
const openFilter = async () => {
  await userEvent.click(screen.getByRole('button', { name: 'Filter and search' }))
  return screen.getByRole('searchbox', { name: 'Search paper titles' })
}
const openSelectionMenu = async () => {
  await userEvent.click(screen.getByRole('button', { name: 'Actions for selected items' }))
  return screen.getByRole('menu', { name: 'Actions for selected items' })
}
const box = (left: number, top: number, width: number, height: number) =>
  ({
    left,
    top,
    width,
    height,
    right: left + width,
    bottom: top + height,
    x: left,
    y: top,
    toJSON: () => ({}),
  }) as DOMRect
function placeRects(rects: Record<string, DOMRect>) {
  vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
    for (const [selector, rect] of Object.entries(rects)) if (this.matches(selector)) return rect
    return box(0, 0, 0, 0)
  })
}
// dnd-kit keeps swallowing clicks for a moment after a drag, so only a test that dragged waits it out.
let dragged = false

function mouseDrag(from: Element, fromPoint: [number, number], toPoint: [number, number]) {
  dragged = true
  fireEvent.mouseDown(from, { button: 0, clientX: fromPoint[0], clientY: fromPoint[1] })
  fireEvent.mouseMove(document, { clientX: fromPoint[0] + 8, clientY: fromPoint[1] })
  fireEvent.mouseMove(document, { clientX: toPoint[0], clientY: toPoint[1] })
  fireEvent.mouseUp(document, { clientX: toPoint[0], clientY: toPoint[1] })
}

beforeEach(() => {
  localStorage.clear()
  notifications.notifySuccess.mockReset().mockReturnValue('toast-1')
  notifications.notifyError.mockReset()
  notifications.removeNotification.mockReset()
})

afterEach(async () => {
  cleanup()
  vi.restoreAllMocks()
  if (dragged) await dragClickGuardLifted()
  dragged = false
})

describe('PaperReaderLibrary list and menus', () => {
  it('offers upload, trash, list actions and file drop without list controls when empty', async () => {
    const user = userEvent.setup()
    const onUploadFiles = vi.fn()
    const { props } = renderLibrary({ onUploadFiles })

    expect(screen.getByRole('heading', { name: 'Paper library' })).toBeVisible()
    expect(screen.getByText('No papers yet. Upload a PDF to start reading here.')).toBeVisible()
    expect(screen.queryByRole('searchbox')).not.toBeInTheDocument()
    expect(screen.queryByRole('combobox')).not.toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: 'Upload PDF' }))
    expect(props.onUpload).toHaveBeenCalledWith({ folderId: null, courseId: null })
    await user.click(screen.getByRole('button', { name: 'Trash' }))
    expect(props.onOpenTrash).toHaveBeenCalledOnce()

    await user.click(screen.getByRole('button', { name: 'Paper library: Switch and list actions' }))
    await user.click(screen.getByRole('menuitem', { name: 'Refresh' }))
    expect(props.onRefresh).toHaveBeenCalledOnce()

    const pdf = new File(['%PDF-1.4'], 'paper.pdf', { type: 'application/pdf' })
    const root = document.querySelector<HTMLElement>('[data-library="paper"]')
    if (!root) throw new Error('Missing paper library')
    fireEvent.drop(root, { dataTransfer: { types: ['Files'], files: [pdf] } })
    expect(onUploadFiles).toHaveBeenCalledWith([pdf], { folderId: null, courseId: null })
  })

  it('shows parsing and failure lines with retry, course name, and all paper menu actions', async () => {
    const user = userEvent.setup()
    const failed = paper('failed', {
      title: 'Failed Paper',
      courseId: 'os',
      parseStatus: 'failed',
      parseError: 'Page 3 layout failed',
      parseTaskId: 'parse-failed',
    })
    const parsing = paper('parsing', { title: 'Parsing Paper', parseStatus: 'parsing', parseTaskId: 'parse-1' })
    const { props } = renderLibrary({ documents: [failed, parsing] })

    expect(screen.getByText('Operating Systems')).toBeVisible()
    expect(screen.getByText('Parsing…')).toBeVisible()
    expect(screen.getByText('Parsing failed: Page 3 layout failed')).toHaveAttribute('title', 'Page 3 layout failed')

    const retry = screen.getByRole('button', { name: 'Retry parsing Failed Paper' })
    expect(retry).toHaveTextContent('Retry')
    await user.click(retry)
    expect(props.onRetryParse).toHaveBeenCalledWith(failed)

    const menu = await openActions('Failed Paper')
    expect(within(menu).getAllByRole('menuitem').map((item) => item.textContent)).toEqual(
      expect.arrayContaining(['Rename', 'Move to folder', 'Move to course', 'Reparse', 'Select multiple', 'Delete']),
    )
    await user.click(within(menu).getByRole('menuitem', { name: 'Reparse' }))
    expect(props.onRetryParse).toHaveBeenCalledTimes(2)
  })

  it('disables retry while a reparse is running', () => {
    const failed = paper('failed', { title: 'Failed Paper', parseStatus: 'failed', parseError: 'bad' })
    renderLibrary({ documents: [failed], retryingDocumentIds: ['failed'] })
    expect(screen.getByRole('button', { name: 'Retry parsing Failed Paper' })).toBeDisabled()
  })

  it('renames inline and keeps the input and reason when saving fails', async () => {
    const user = userEvent.setup()
    const doc = paper('alpha', { title: 'Alpha' })
    const onRename = vi.fn().mockRejectedValue(new Error('server error'))
    renderLibrary({ documents: [doc], onRename })

    await user.click(within(await openActions('Alpha')).getByRole('menuitem', { name: 'Rename' }))
    const input = screen.getByRole('textbox', { name: 'New name' })
    expect(input).toHaveValue('Alpha')
    await user.clear(input)
    await user.type(input, 'Beta{Enter}')

    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent('Could not save the new name.')
    expect(alert).toHaveTextContent('server error')
    expect(screen.getByRole('textbox', { name: 'New name' })).toHaveValue('Beta')
    expect(onRename).toHaveBeenCalledWith(doc, 'Beta')
  })

  it('offers a rename, open, delete and move to course checked at the current course', async () => {
    const user = userEvent.setup()
    const doc = paper('alpha', { title: 'Alpha', courseId: 'os' })
    const { props } = renderLibrary({ documents: [doc] })

    await user.click(rowButton('alpha'))
    expect(props.onSelect).toHaveBeenCalledWith(doc)

    const menu = await openActions('Alpha')
    await user.click(within(menu).getByRole('menuitem', { name: 'Move to course: Alpha' }))
    expect(screen.getByRole('menuitemradio', { name: 'Operating Systems' })).toHaveAttribute('aria-checked', 'true')
    expect(screen.getByRole('menuitemradio', { name: 'Uncategorized' })).toHaveAttribute('aria-checked', 'false')
    await user.click(screen.getByRole('menuitemradio', { name: 'Deep Learning' }))
    await waitFor(() =>
      expect(props.onMovePapers).toHaveBeenCalledWith([
        { task_id: 'task-alpha', base_version: 0, folder_id: null, course_id: 'ml' },
      ]),
    )

    await user.click(within(await openActions('Alpha')).getByRole('menuitem', { name: 'Delete' }))
    expect(props.onDelete).toHaveBeenCalledWith(doc)
  })

  it('explains a failed single move without dropping the list', async () => {
    const user = userEvent.setup()
    const doc = paper('alpha', { title: 'Alpha' })
    const onMovePapers = vi.fn().mockRejectedValue(new Error('offline'))
    renderLibrary({ documents: [doc], onMovePapers })

    await user.click(within(await openActions('Alpha')).getByRole('menuitem', { name: 'Move to course: Alpha' }))
    await user.click(screen.getByRole('menuitemradio', { name: 'Operating Systems' }))

    expect(onMovePapers).toHaveBeenCalledWith([
      { task_id: 'task-alpha', base_version: 0, folder_id: null, course_id: 'os' },
    ])
    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent('Failed to move this paper.')
    expect(alert).toHaveTextContent('offline')
    await user.click(within(alert).getByRole('button', { name: 'Dismiss' }))
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })
})

describe('PaperReaderLibrary filters and selection', () => {
  const docs = [
    paper('alpha', { title: 'Alpha', courseId: 'os', mtime: 3 }),
    paper('beta', { title: 'Beta', courseId: 'ml', mtime: 2 }),
    paper('gamma', { title: 'Gamma', courseId: null, mtime: 1 }),
  ]

  it('filters by course in the filter popover and clears all conditions in one step', async () => {
    const user = userEvent.setup()
    renderLibrary({ documents: docs })

    const filter = await openFilter()
    await user.click(screen.getByRole('menuitemradio', { name: 'Name' }))
    await user.type(filter, 'a')
    await user.click(screen.getByRole('menuitemradio', { name: 'Operating Systems' }))
    expect(rowOrder()).toEqual(['alpha'])
    expect(
      screen.getByRole('button', { name: 'Filter and search' }).closest('[data-library-filter-active]'),
    ).toHaveAttribute('data-library-filter-active', 'true')

    await user.keyboard('{Escape}')
    await user.click(screen.getByRole('button', { name: 'Clear filters and search' }))
    expect(rowOrder()).toEqual(['alpha', 'beta', 'gamma'])
    expect(
      screen.getByRole('button', { name: 'Filter and search' }).closest('[data-library-filter-active]'),
    ).toBeNull()
    const reopened = await openFilter()
    expect(reopened).toHaveValue('')
    expect(screen.getByRole('menuitemradio', { name: 'Recent first' })).toHaveAttribute('aria-checked', 'true')
    expect(screen.getByRole('menuitemradio', { name: 'All courses' })).toHaveAttribute('aria-checked', 'true')
  })

  it('shows the paper parse state in the hover card without a progress ring', () => {
    vi.useFakeTimers()
    try {
      renderLibrary({
        documents: [paper('parsing', { title: 'Parsing Paper', parseStatus: 'parsing', parseTaskId: 'parse-1' })],
      })
      fireEvent.pointerOver(rowButton('parsing'), { pointerType: 'mouse' })
      act(() => {
        vi.advanceTimersByTime(500)
      })
      const card = screen.getByRole('tooltip')
      expect(card).toHaveTextContent('Parsing Paper')
      expect(card).toHaveTextContent('Parsing, not readable yet')
      expect(within(card).queryByRole('progressbar')).not.toBeInTheDocument()
    } finally {
      vi.useRealTimers()
    }
  })

  it('shows no matching items and clear conditions when a filter hides every paper', async () => {
    const user = userEvent.setup()
    renderLibrary({ documents: docs })
    const filter = await openFilter()
    await user.type(filter, 'zzz')
    expect(await screen.findByText('No matching items')).toBeVisible()
    await user.click(document.body)
    await user.click(screen.getByRole('button', { name: 'Clear conditions' }))
    await waitFor(() => expect(rowOrder()).toEqual(['alpha', 'beta', 'gamma']))
  })

  it('moves selected papers in one request', async () => {
    const user = userEvent.setup()
    const { props } = renderLibrary({ documents: docs })

    await user.click(within(await openActions('Alpha')).getByRole('menuitem', { name: 'Select multiple' }))
    await user.click(screen.getByRole('checkbox', { name: 'Select Beta' }))
    expect(screen.getByText('2 selected')).toBeVisible()
    const menu = await openSelectionMenu()
    expect(within(menu).getByRole('menuitem', { name: 'Move to course' })).toBeInTheDocument()
    expect(within(menu).getByRole('menuitem', { name: 'Delete 2 papers' })).toBeInTheDocument()
    expect(within(menu).queryByRole('menuitem', { name: 'Rename' })).not.toBeInTheDocument()

    await user.click(within(menu).getByRole('menuitem', { name: 'Move to course' }))
    await user.click(screen.getByRole('menuitemradio', { name: 'Uncategorized' }))
    await waitFor(() =>
      expect(props.onMovePapers).toHaveBeenCalledWith([
        { task_id: 'task-alpha', base_version: 0, folder_id: null, course_id: null },
        { task_id: 'task-beta', base_version: 0, folder_id: null, course_id: null },
      ]),
    )
    expect(props.onMovePapers).toHaveBeenCalledOnce()
    expect(screen.getByRole('button', { name: 'Upload PDF' })).toBeVisible()
  })

  it('keeps failed papers selected and names them when a multi move partly fails', async () => {
    const user = userEvent.setup()
    const onMovePapers = vi.fn().mockResolvedValueOnce([
      {
        task_id: 'task-alpha',
        ok: true,
        error: null,
        folder_id: null,
        course_id: null,
        placement_version: 1,
      },
      {
        task_id: 'task-beta',
        ok: false,
        error: 'failed',
        folder_id: null,
        course_id: null,
        placement_version: 0,
      },
    ])
    renderLibrary({ documents: docs, onMovePapers })

    await user.click(within(await openActions('Alpha')).getByRole('menuitem', { name: 'Select multiple' }))
    await user.click(screen.getByRole('checkbox', { name: 'Select Beta' }))
    await user.click(within(await openSelectionMenu()).getByRole('menuitem', { name: 'Move to course' }))
    await user.click(screen.getByRole('menuitemradio', { name: 'Uncategorized' }))

    expect(onMovePapers).toHaveBeenCalledWith([
      { task_id: 'task-alpha', base_version: 0, folder_id: null, course_id: null },
      { task_id: 'task-beta', base_version: 0, folder_id: null, course_id: null },
    ])
    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent('Could not update these papers: Beta. Retry the remaining selection.')
    expect(screen.getByText('1 selected')).toBeVisible()
    expect(screen.getByRole('checkbox', { name: 'Select Beta' })).toHaveAttribute('aria-checked', 'true')
  })

  it('deletes selected papers one by one, keeping the failed ones selected', async () => {
    const user = userEvent.setup()
    const onDeleteSelected = vi.fn().mockResolvedValue(['beta'])
    const { props } = renderLibrary({ documents: docs, onDeleteSelected })

    await user.click(within(await openActions('Alpha')).getByRole('menuitem', { name: 'Select multiple' }))
    await user.click(screen.getByRole('checkbox', { name: 'Select Beta' }))
    await user.click(within(await openSelectionMenu()).getByRole('menuitem', { name: 'Delete 2 papers' }))
    const dialog = await screen.findByRole('dialog', { name: 'Delete selected' })
    await user.click(within(dialog).getByRole('button', { name: 'Delete' }))

    await waitFor(() =>
      expect(onDeleteSelected).toHaveBeenCalledWith([
        expect.objectContaining({ id: 'alpha' }),
        expect.objectContaining({ id: 'beta' }),
      ]),
    )
    expect(props.onDelete).not.toHaveBeenCalled()
    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent('Could not update these papers: Beta. Retry the remaining selection.')
    expect(screen.getByText('1 selected')).toBeVisible()
    expect(screen.getByRole('checkbox', { name: 'Select Beta' })).toHaveAttribute('aria-checked', 'true')
  })
})

describe('PaperReaderLibrary manual order', () => {
  const docs = [
    paper('a', { title: 'Alpha', mtime: 3 }),
    paper('b', { title: 'Beta', mtime: 2 }),
    paper('c', { title: 'Gamma', mtime: 1 }),
  ]
  const rowRects = () => ({
    '[data-row="a"]': box(0, 10, 200, 44),
    '[data-row="b"]': box(0, 60, 200, 44),
    '[data-row="c"]': box(0, 110, 200, 44),
  })

  it('reads the uncached manual order before saving the paper move', async () => {
    savePaperSortMode('manual')
    const documents = [...docs, paper('d')]
    const readPlacements = vi.fn(async () =>
      placementsInOrder(['task-b', 'task-a', 'task-c', 'task-d'], documents),
    )
    const { props } = renderLibrary({ documents, readPlacements })
    fireEvent.keyDown(rowButton('d'), { key: 'ArrowUp', altKey: true })
    await waitFor(() =>
      expect(props.onReorder).toHaveBeenCalledWith(['task-b', 'task-a', 'task-d', 'task-c']),
    )
    expect(readPlacements).toHaveBeenCalled()
  })

  it('preserves another tab’s paper move on save and undo', async () => {
    savePaperSortMode('manual')
    const initial = ['a', 'b', 'c', 'd'].map((id) => paper(id))
    let saved = initial.map((doc) => doc.taskId)
    const props = {
      ...defaultProps(),
      readPlacements: async () => placementsInOrder(saved, initial),
      onReorder: vi.fn(async (ids: string[]) => { saved = ids }),
    }
    const tab = () => render(<StatefulLibrary {...props} initialDocuments={initial} />).container
    const first = tab()
    const second = tab()
    fireEvent.keyDown(first.querySelector('[data-row="b"] [data-row-open]')!, { key: 'ArrowUp', altKey: true })
    await waitFor(() => expect(notifications.notifySuccess).toHaveBeenCalledOnce())
    fireEvent.keyDown(second.querySelector('[data-row="d"] [data-row-open]')!, { key: 'ArrowUp', altKey: true })
    await waitFor(() => expect(notifications.notifySuccess).toHaveBeenCalledTimes(2))
    expect(saved).toEqual(['task-b', 'task-a', 'task-d', 'task-c'])
    await act(async () => notifications.notifySuccess.mock.calls[0][3].onClick())
    await waitFor(() => expect(saved).toEqual(['task-a', 'task-b', 'task-d', 'task-c']))
  })

  it('appends the moving paper if its target vanished while preserving newer entries', async () => {
    savePaperSortMode('manual')
    const props = {
      ...defaultProps(),
      readPlacements: async () => placementsInOrder(['task-b', 'task-new', 'task-c'], docs),
    }
    render(<StatefulLibrary {...props} initialDocuments={docs} />)
    fireEvent.keyDown(rowButton('b'), { key: 'ArrowUp', altKey: true })
    await waitFor(() =>
      expect(props.onReorder).toHaveBeenCalledWith(['task-new', 'task-c', 'task-b']),
    )
  })

  it.each(['drag', 'keyboard'])('keeps hidden slots after a filtered %s, clearing search and reloading', async (method) => {
    savePaperSortMode('manual')
    const initial = [
      paper('a', { title: 'Match 1', courseId: 'os' }),
      paper('b', { title: 'Hidden', courseId: 'os' }),
      paper('other', { title: 'Match elsewhere', courseId: 'ml' }),
      paper('c', { title: 'Match 2', courseId: 'os' }),
    ]
    const props = defaultProps()
    const view = render(<StatefulLibrary {...props} initialDocuments={initial} />)
    const search = await openFilter()
    await userEvent.click(screen.getByRole('menuitemradio', { name: 'Operating Systems' }))
    await userEvent.type(search, 'match')
    expect(search).toHaveValue('match')
    await userEvent.click(document.body)
    await waitFor(() => expect(rowOrder()).toEqual(['a', 'c']))
    if (method === 'drag') {
      placeRects(rowRects())
      mouseDrag(rowButton('c'), [50, 132], [50, 15])
      await dragClickGuardLifted()
    } else {
      fireEvent.keyDown(rowButton('c'), { key: 'ArrowUp', altKey: true })
    }
    await waitFor(() => expect(props.onReorder).toHaveBeenCalledOnce())
    const [saved] = props.onReorder.mock.calls[0] as [string[]]
    expect(saved).toEqual(['task-c', 'task-b', 'task-other', 'task-a'])
    expect(rowOrder()).toEqual(['c', 'a'])
    await userEvent.clear(await openFilter())
    await waitFor(() => expect(rowOrder()).toEqual(['c', 'b', 'a']))
    await userEvent.click(screen.getByRole('menuitemradio', { name: 'All courses' }))
    expect(rowOrder()).toEqual(['c', 'b', 'other', 'a'])
    view.unmount()
    const reloaded = initial.map((doc) => ({ ...doc, sortOrder: saved.indexOf(doc.taskId) }))
    renderLibrary({ documents: sortPapersInManualOrder(reloaded) })
    expect(rowOrder()).toEqual(['c', 'b', 'other', 'a'])
  })

  it('offers undo only after save and restores the state before the latest move', async () => {
    const props = defaultProps()
    const pending = Promise.withResolvers<void>()
    props.onReorder.mockReturnValueOnce(pending.promise)
    render(<StatefulLibrary {...props} initialDocuments={docs} />)
    fireEvent.keyDown(rowButton('b'), { key: 'ArrowUp', altKey: true })
    await waitFor(() => expect(props.onReorder).toHaveBeenCalledOnce())
    expect(notifications.notifySuccess).not.toHaveBeenCalled()
    await act(async () => pending.resolve())
    expect(notifications.notifySuccess).toHaveBeenCalledOnce()
    const first = notifications.notifySuccess.mock.calls[0][3]
    placeRects(rowRects())
    mouseDrag(rowButton('c'), [50, 132], [50, 15])
    await waitFor(() => expect(notifications.notifySuccess).toHaveBeenCalledTimes(2))
    const [title, , , second] = notifications.notifySuccess.mock.calls[1]
    expect(title).toBe('Saved')
    expect(second.label).toBe('Undo')
    await act(async () => first.onClick())
    expect(rowOrder()).toEqual(['b', 'c', 'a'])
    await act(async () => second.onClick())
    expect(props.onReorder).toHaveBeenLastCalledWith(['task-b', 'task-a', 'task-c'])
    expect(rowOrder()).toEqual(['b', 'a', 'c'])
    expect(loadPaperSortMode()).toBe('manual')
  })

  it('retires an undo on unmount and ignores a late save from a closed library', async () => {
    const props = defaultProps()
    const first = render(<StatefulLibrary {...props} initialDocuments={docs} />)
    fireEvent.keyDown(rowButton('b'), { key: 'ArrowUp', altKey: true })
    await waitFor(() => expect(notifications.notifySuccess).toHaveBeenCalledOnce())
    first.unmount()
    expect(notifications.removeNotification).toHaveBeenCalledWith('toast-1')
    await act(async () => notifications.notifySuccess.mock.calls[0][3].onClick())
    expect(props.onReorder).toHaveBeenCalledOnce()

    const pending = Promise.withResolvers<void>()
    props.onReorder.mockReturnValueOnce(pending.promise)
    const second = render(<StatefulLibrary {...props} initialDocuments={docs} />)
    fireEvent.keyDown(rowButton('c'), { key: 'ArrowUp', altKey: true })
    await waitFor(() => expect(props.onReorder).toHaveBeenCalledTimes(2))
    second.unmount()
    await act(async () => pending.resolve())
    expect(notifications.notifySuccess).toHaveBeenCalledOnce()
  })

  it('undoes only the latest queued move after both writes succeed', async () => {
    const props = defaultProps()
    const pending = Promise.withResolvers<void>()
    props.onReorder.mockReturnValueOnce(pending.promise)
    render(<StatefulLibrary {...props} initialDocuments={docs} />)
    fireEvent.keyDown(rowButton('b'), { key: 'ArrowUp', altKey: true })
    fireEvent.keyDown(rowButton('c'), { key: 'ArrowUp', altKey: true })
    await waitFor(() => expect(props.onReorder).toHaveBeenCalledOnce())
    await act(async () => pending.resolve())
    expect(props.onReorder).toHaveBeenLastCalledWith(['task-b', 'task-c', 'task-a'])
    const action = notifications.notifySuccess.mock.calls.at(-1)?.[3]
    expect(action.label).toBe('Undo')
    await act(async () => action.onClick())
    expect(props.onReorder).toHaveBeenLastCalledWith(['task-b', 'task-a', 'task-c'])
    expect(rowOrder()).toEqual(['b', 'a', 'c'])
    expect(loadPaperSortMode()).toBe('manual')
  })

  it('rolls back to the last saved state if both queued moves fail', async () => {
    const props = defaultProps()
    const pending = Promise.withResolvers<void>()
    props.onReorder.mockReturnValueOnce(pending.promise).mockRejectedValueOnce(new Error('offline'))
    render(<StatefulLibrary {...props} initialDocuments={docs} />)
    fireEvent.keyDown(rowButton('b'), { key: 'ArrowUp', altKey: true })
    fireEvent.keyDown(rowButton('c'), { key: 'ArrowUp', altKey: true })
    expect(rowOrder()).toEqual(['b', 'c', 'a'])
    await waitFor(() => expect(props.onReorder).toHaveBeenCalledOnce())
    await act(async () => pending.reject(new Error('offline')))
    expect(screen.getByRole('alert')).toHaveTextContent('offline')
    expect(rowOrder()).toEqual(['a', 'b', 'c'])
    expect(loadPaperSortMode()).toBe('modified')
    expect(notifications.notifySuccess).not.toHaveBeenCalled()
  })

  it('keeps the saved order and reports a failed undo', async () => {
    const props = defaultProps()
    render(<StatefulLibrary {...props} initialDocuments={docs} />)
    fireEvent.keyDown(rowButton('c'), { key: 'ArrowUp', altKey: true })
    await waitFor(() => expect(notifications.notifySuccess).toHaveBeenCalledOnce())
    props.onReorder.mockRejectedValueOnce(new Error('offline'))
    await act(async () => notifications.notifySuccess.mock.calls[0][3].onClick())
    expect(screen.getByRole('alert')).toHaveTextContent('offline')
    expect(rowOrder()).toEqual(['a', 'c', 'b'])
    expect(loadPaperSortMode()).toBe('manual')
  })

  it('keeps the recent order and the new paper’s slot when a drag switches to manual', async () => {
    savePaperSortMode('modified')
    placeRects(rowRects())
    const props = defaultProps()
    const readPlacements = async () =>
      placementsInOrder(['task-b', 'task-a', 'task-new', 'task-c'], docs)
    render(<StatefulLibrary {...props} initialDocuments={[docs[1], docs[0], docs[2]]} readPlacements={readPlacements} />)
    expect(rowOrder()).toEqual(['a', 'b', 'c'])

    mouseDrag(rowButton('c'), [50, 132], [50, 15])
    await waitFor(() => expect(notifications.notifySuccess).toHaveBeenCalledOnce())
    expect(props.onReorder).toHaveBeenCalledWith(['task-c', 'task-a', 'task-new', 'task-b'])
    expect(rowOrder()).toEqual(['c', 'a', 'b'])
    expect(loadPaperSortMode()).toBe('manual')
  })

  it('switches from recent order to manual on drop and undo restores the sort and order', async () => {
    placeRects(rowRects())
    const props = { ...defaultProps(), onReorder: vi.fn().mockResolvedValue(undefined) }
    const view = render(<StatefulLibrary {...props} initialDocuments={docs} />)
    expect(rowOrder()).toEqual(['a', 'b', 'c'])

    mouseDrag(rowButton('c'), [50, 132], [50, 15])
    await waitFor(() => expect(props.onReorder).toHaveBeenCalledWith(['task-c', 'task-a', 'task-b']))
    expect(rowOrder()).toEqual(['c', 'a', 'b'])
    expect(notifications.notifySuccess).toHaveBeenCalled()
    const [title, , , action] = notifications.notifySuccess.mock.calls[0]
    expect(title).toBe('Switched to manual order')
    expect(action.label).toBe('Undo')

    await act(async () => {
      await action.onClick()
    })
    expect(rowOrder()).toEqual(['a', 'b', 'c'])
    expect(props.onReorder).toHaveBeenLastCalledWith(['task-a', 'task-b', 'task-c'])
    await dragClickGuardLifted()
    await userEvent.click(screen.getByRole('button', { name: 'Filter and search' }))
    expect(screen.getByRole('menuitemradio', { name: 'Recent first' })).toHaveAttribute('aria-checked', 'true')

    await userEvent.click(screen.getByRole('menuitemradio', { name: 'Name' }))
    view.unmount()
    render(<StatefulLibrary {...props} initialDocuments={docs} />)
    await userEvent.click(screen.getByRole('button', { name: 'Filter and search' }))
    expect(screen.getByRole('menuitemradio', { name: 'Name' })).toHaveAttribute('aria-checked', 'true')
  })

  it('rolls back the list and sort when saving fails, and the next drag saves again', async () => {
    placeRects(rowRects())
    const onReorder = vi
      .fn()
      .mockRejectedValueOnce(new Error('Save failed'))
      .mockResolvedValue(undefined)
    render(<StatefulLibrary {...defaultProps()} onReorder={onReorder} initialDocuments={docs} />)
    expect(rowOrder()).toEqual(['a', 'b', 'c'])

    mouseDrag(rowButton('c'), [50, 132], [50, 15])
    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent('Could not save the new order.')
    expect(alert).toHaveTextContent('Save failed')
    expect(rowOrder()).toEqual(['a', 'b', 'c'])
    expect(notifications.notifySuccess).not.toHaveBeenCalled()
    await dragClickGuardLifted()
    await userEvent.click(screen.getByRole('button', { name: 'Filter and search' }))
    expect(screen.getByRole('menuitemradio', { name: 'Recent first' })).toHaveAttribute('aria-checked', 'true')
    await userEvent.keyboard('{Escape}')

    mouseDrag(rowButton('c'), [50, 132], [50, 15])
    await waitFor(() => expect(onReorder).toHaveBeenCalledTimes(2))
    expect(onReorder).toHaveBeenLastCalledWith(['task-c', 'task-a', 'task-b'])
    expect(rowOrder()).toEqual(['c', 'a', 'b'])
  })

  it('shows a failed list load with a retry that reloads', async () => {
    const user = userEvent.setup()
    const { props } = renderLibrary({ error: 'offline' })
    const alert = screen.getByRole('alert')
    expect(alert).toHaveTextContent('offline')
    await user.click(within(alert).getByRole('button', { name: 'Retry' }))
    expect(props.onRefresh).toHaveBeenCalledOnce()
  })
})
