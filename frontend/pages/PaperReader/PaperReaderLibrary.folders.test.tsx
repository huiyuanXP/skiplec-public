import { useState, type ComponentProps } from 'react'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { I18nextProvider } from 'react-i18next'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createLocaleI18n } from '@/test/localeI18n'
import '../../test/pointerEvent'
import { dragClickGuardLifted } from '../../test/dragClickGuard'
import { loadPaperSortMode, orderPaperDocuments, savePaperSortMode } from '../../lib/paperReaderLibrary'
import type {
  Course,
  PaperFolder,
  PaperMove,
  PaperMoveResult,
} from '../../services/api/types'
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

type LibraryProps = ComponentProps<typeof PaperReaderLibrary>

interface ServerModel {
  order: string[]
  placements: Map<string, PaperPlacement>
}

function createServer(documents: PaperLibraryDocument[]): ServerModel {
  return {
    order: documents.map((document) => document.taskId),
    placements: new Map(
      documents.map((document) => [
        document.taskId,
        {
          taskId: document.taskId,
          folderId: document.folderId,
          courseId: document.courseId,
          placementVersion: document.placementVersion,
        },
      ]),
    ),
  }
}

function readServerPlacements(server: ServerModel, folders: PaperFolder[]): PaperPlacement[] {
  const known = new Set(folders.map((entry) => entry.id))
  return server.order.map((taskId) => {
    const placement = server.placements.get(taskId)
    if (!placement) return { taskId, folderId: null, courseId: null, placementVersion: 0 }
    return {
      ...placement,
      // The server lists a paper whose folder is gone at the top level.
      folderId: placement.folderId && known.has(placement.folderId) ? placement.folderId : null,
    }
  })
}

function applyServerMoves(
  server: ServerModel,
  moves: readonly PaperMove[],
  folders: PaperFolder[],
): PaperMoveResult[] {
  const folderById = new Map(folders.map((entry) => [entry.id, entry]))
  return moves.map((move) => {
    const current = server.placements.get(move.task_id)
    if (!current) {
      return {
        task_id: move.task_id,
        ok: false,
        error: 'not_found',
        folder_id: null,
        course_id: null,
        placement_version: 0,
      }
    }
    const targetFolder = move.folder_id ?? null
    const folder = targetFolder !== null ? folderById.get(targetFolder) : undefined
    if (targetFolder !== null && !folder) {
      return {
        task_id: move.task_id,
        ok: false,
        error: 'not_found',
        folder_id: current.folderId,
        course_id: current.courseId,
        placement_version: current.placementVersion,
      }
    }
    const explicitCourse = Object.prototype.hasOwnProperty.call(move, 'course_id')
    const targetCourse =
      targetFolder !== null
        ? (folder?.course_id ?? null)
        : explicitCourse
          ? (move.course_id ?? null)
          : current.courseId
    if (targetFolder === current.folderId && targetCourse === current.courseId) {
      return {
        task_id: move.task_id,
        ok: true,
        error: null,
        folder_id: current.folderId,
        course_id: current.courseId,
        placement_version: current.placementVersion,
      }
    }
    if (move.base_version !== current.placementVersion) {
      return {
        task_id: move.task_id,
        ok: false,
        error: 'conflict',
        folder_id: current.folderId,
        course_id: current.courseId,
        placement_version: current.placementVersion,
      }
    }
    const next: PaperPlacement = {
      taskId: move.task_id,
      folderId: targetFolder,
      courseId: targetCourse,
      placementVersion: current.placementVersion + 1,
    }
    server.placements.set(move.task_id, next)
    return {
      task_id: move.task_id,
      ok: true,
      error: null,
      folder_id: next.folderId,
      course_id: next.courseId,
      placement_version: next.placementVersion,
    }
  })
}

function makeProps(
  overrides: Partial<LibraryProps>,
  server: ServerModel,
  foldersBox: { current: PaperFolder[] },
): LibraryProps {
  let nextFolder = 1
  const base: LibraryProps = {
    documents: [],
    courses: [COURSE_OS, COURSE_ML],
    selectedDocumentId: null,
    loading: false,
    error: null,
    folders: [],
    foldersReady: true,
    foldersError: undefined,
    onSelect: vi.fn(),
    onUpload: vi.fn(),
    onUploadFiles: vi.fn(),
    onRefresh: vi.fn(),
    onRename: vi.fn().mockResolvedValue(undefined),
    onDelete: vi.fn(),
    onDeleteSelected: vi.fn().mockResolvedValue([]),
    onRetryParse: vi.fn(),
    onOpenTrash: vi.fn(),
    onCreateFolder: vi.fn(async (name: string, courseId: string | null) =>
      folder(`new-${nextFolder++}`, name, courseId, { sort_order: foldersBox.current.length }),
    ),
    onRenameFolder: vi.fn().mockResolvedValue(undefined),
    onDeleteFolder: vi.fn().mockResolvedValue(undefined),
    onToggleFolder: vi.fn(),
    onReorderFolders: vi.fn().mockResolvedValue(undefined),
    readPlacements: vi.fn(async () => readServerPlacements(server, foldersBox.current)),
    onMovePapers: vi.fn(async (moves: PaperMove[]) => applyServerMoves(server, moves, foldersBox.current)),
    onPlacementsChange: vi.fn(),
    onReorder: vi.fn().mockResolvedValue(undefined),
    onReorderDocuments: vi.fn(),
    highlightFolderId: null,
    filterResetToken: 0,
    retryingDocumentIds: [],
  }
  return { ...base, ...overrides }
}

function renderLibrary(overrides: Partial<LibraryProps> = {}) {
  const folders = overrides.folders ?? []
  const documents = overrides.documents ?? []
  const foldersBox = { current: folders }
  const server = createServer(documents)
  const props = makeProps(overrides, server, foldersBox)
  const i18n = createLocaleI18n('en')
  const view = render(
    <I18nextProvider i18n={i18n}>
      <PaperReaderLibrary {...props} />
    </I18nextProvider>,
  )
  const rerenderWith = (next: Partial<LibraryProps>) => {
    const nextProps = { ...props, ...next }
    view.rerender(
      <I18nextProvider i18n={i18n}>
        <PaperReaderLibrary {...nextProps} />
      </I18nextProvider>,
    )
    return nextProps
  }
  return { props, server, i18n, rerenderWith, ...view }
}

interface HarnessProps {
  initialDocuments: PaperLibraryDocument[]
  initialFolders: PaperFolder[]
  props: LibraryProps
  server: ServerModel
  foldersBox: { current: PaperFolder[] }
}

function StatefulHarness({
  initialDocuments,
  initialFolders,
  props,
  server,
  foldersBox,
}: HarnessProps) {
  const [documents, setDocuments] = useState(initialDocuments)
  const [folders, setFolders] = useState(initialFolders)
  foldersBox.current = folders

  const handlePlacementsChange = (changes: PaperPlacement[]) => {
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
  }
  const handleReorderDocuments = (ids: string[]) => {
    props.onReorderDocuments(ids)
    setDocuments((current) => orderPaperDocuments(current, ids))
  }
  const handleReorder = async (ids: string[]) => {
    await props.onReorder(ids)
    server.order = ids
  }
  const handleReorderFolders = async (ids: string[]) => {
    await props.onReorderFolders(ids)
    setFolders((current) => {
      const byId = new Map(current.map((entry) => [entry.id, entry]))
      return ids.flatMap((id, index) => {
        const entry = byId.get(id)
        return entry ? [{ ...entry, sort_order: index }] : []
      })
    })
  }
  const handleCreateFolder = async (name: string, courseId: string | null) => {
    const created = await props.onCreateFolder(name, courseId)
    setFolders((current) => (current.some((entry) => entry.id === created.id) ? current : [...current, created]))
    return created
  }
  const handleRenameFolder = async (id: string, name: string) => {
    await props.onRenameFolder(id, name)
    setFolders((current) => current.map((entry) => (entry.id === id ? { ...entry, name } : entry)))
  }
  const handleDeleteFolder = async (id: string) => {
    await props.onDeleteFolder(id)
    setFolders((current) => current.filter((entry) => entry.id !== id))
  }
  const handleToggleFolder = (id: string) => {
    props.onToggleFolder(id)
    setFolders((current) =>
      current.map((entry) => (entry.id === id ? { ...entry, is_collapsed: !entry.is_collapsed } : entry)),
    )
  }

  return (
    <I18nextProvider i18n={createLocaleI18n('en')}>
      <PaperReaderLibrary
        {...props}
        documents={documents}
        folders={folders}
        onPlacementsChange={handlePlacementsChange}
        onReorderDocuments={handleReorderDocuments}
        onReorder={handleReorder}
        onReorderFolders={handleReorderFolders}
        onCreateFolder={handleCreateFolder}
        onRenameFolder={handleRenameFolder}
        onDeleteFolder={handleDeleteFolder}
        onToggleFolder={handleToggleFolder}
      />
    </I18nextProvider>
  )
}

function setupLibrary({
  documents = [],
  folders = [],
  overrides = {},
}: {
  documents?: PaperLibraryDocument[]
  folders?: PaperFolder[]
  overrides?: Partial<LibraryProps>
} = {}) {
  const foldersBox = { current: folders }
  const server = createServer(documents)
  const props = makeProps(overrides, server, foldersBox)
  const view = render(
    <StatefulHarness
      initialDocuments={documents}
      initialFolders={folders}
      props={props}
      server={server}
      foldersBox={foldersBox}
    />,
  )
  return { props, server, foldersBox, ...view }
}

const rowOrder = () =>
  Array.from(document.querySelectorAll<HTMLElement>('[data-row]')).map((row) => row.dataset.row ?? '')
const folderOrder = () =>
  Array.from(document.querySelectorAll<HTMLElement>('[data-folder]')).map(
    (entry) => entry.dataset.folder ?? '',
  )
const rowButton = (id: string) => {
  const button = document.querySelector<HTMLButtonElement>(`[data-row="${id}"] [data-row-open]`)
  if (!button) throw new Error(`Missing row ${id}`)
  return button
}
const rowElement = (id: string) => {
  const row = document.querySelector<HTMLElement>(`[data-row="${id}"]`)
  if (!row) throw new Error(`Missing row ${id}`)
  return row
}
const openActions = async (title: string) => {
  await userEvent.click(screen.getByRole('button', { name: `More actions for ${title}` }))
  return screen.getByRole('menu', { name: 'More actions' })
}
const openFolderMenu = async (name: string) => {
  await userEvent.click(screen.getByRole('button', { name: `More actions for ${name}` }))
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
const startSelectionFromBlank = async () => {
  const list = document.querySelector<HTMLElement>('[data-list]')
  if (!list) throw new Error('Missing list')
  fireEvent.contextMenu(list, { clientX: 20, clientY: 20 })
  await userEvent.click(screen.getByRole('menuitem', { name: 'Select multiple' }))
}
const checkbox = (name: string) => screen.getByRole('checkbox', { name: `Select ${name}` })
const chooseCourse = async (name: string) => {
  const search = await openFilter()
  await userEvent.click(screen.getByRole('menuitemradio', { name }))
  await userEvent.keyboard('{Escape}')
  return search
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
async function undoLast() {
  const call = notifications.notifySuccess.mock.calls.at(-1)
  if (!call) throw new Error('Missing success toast')
  await act(async () => {
    await call[3].onClick()
  })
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

describe('PaperReaderLibrary folders', () => {
  it('lists folders with course details, filters by course and puts unknown folders at the top', async () => {
    const folders = [
      folder('f-os', 'Readings', 'os', { sort_order: 0 }),
      folder('f-none', 'Inbox', null, { sort_order: 1 }),
      folder('f-ml', 'Labs', 'ml', { sort_order: 2 }),
    ]
    renderLibrary({
      folders,
      documents: [
        paper('a', { title: 'Alpha', courseId: 'os', folderId: 'f-os', placementVersion: 2 }),
        paper('b', { title: 'Beta', courseId: null }),
        paper('c', { title: 'Gamma', courseId: 'os', folderId: 'ghost' }),
      ],
    })

    const osHead = document.querySelector<HTMLElement>('[data-folder-head="f-os"]')
    const noneHead = document.querySelector<HTMLElement>('[data-folder-head="f-none"]')
    const mlHead = document.querySelector<HTMLElement>('[data-folder-head="f-ml"]')
    expect(osHead).toHaveTextContent('Readings')
    expect(osHead).toHaveTextContent('Operating Systems')
    expect(noneHead).toHaveTextContent('Inbox')
    expect(noneHead).not.toHaveTextContent('Operating Systems')
    expect(mlHead).toHaveTextContent('Deep Learning')
    expect(document.querySelector('[data-folder="f-os"] [data-row="a"]')).not.toBeNull()
    expect(document.querySelector('[data-top] [data-row="b"]')).not.toBeNull()
    expect(document.querySelector('[data-top] [data-row="c"]')).not.toBeNull()

    await chooseCourse('Operating Systems')
    expect(rowOrder()).toEqual(['a', 'c'])
    expect(document.querySelector('[data-folder="f-os"]')).not.toBeNull()
    expect(document.querySelector('[data-folder="f-none"]')).toBeNull()
    expect(document.querySelector('[data-folder="f-ml"]')).toBeNull()

    await chooseCourse('Uncategorized')
    expect(rowOrder()).toEqual(['b'])
    expect(document.querySelector('[data-folder="f-none"]')).not.toBeNull()
    expect(document.querySelector('[data-folder="f-os"]')).toBeNull()

    await chooseCourse('All courses')
    expect(rowOrder()).toEqual(['a', 'b', 'c'])
    expect(folderOrder()).toEqual(['f-os', 'f-none', 'f-ml'])
  })

  it('waits for folders before showing the top level and keeps papers listed when folders fail', async () => {
    const documents = [paper('a', { title: 'Alpha' })]
    const first = renderLibrary({ documents, foldersReady: false })
    expect(screen.getByText('Loading papers')).toBeVisible()
    expect(screen.queryByText('Alpha')).not.toBeInTheDocument()
    first.unmount()

    const onRefresh = vi.fn()
    renderLibrary({
      documents,
      foldersReady: false,
      foldersError: new Error('offline'),
      onRefresh,
    })
    expect(screen.getByText('Alpha')).toBeVisible()
    const alert = screen.getByRole('alert')
    expect(alert).toHaveTextContent('Paper folders could not be loaded.')
    expect(alert).toHaveTextContent('offline')
    await userEvent.click(within(alert).getByRole('button', { name: 'Retry' }))
    expect(onRefresh).toHaveBeenCalledOnce()
  })

  it('clears the search and course filter when the reset token changes', async () => {
    const { props, rerenderWith } = renderLibrary({
      documents: [
        paper('a', { title: 'Alpha', courseId: 'os' }),
        paper('b', { title: 'Beta', courseId: 'ml' }),
      ],
    })
    const search = await openFilter()
    await userEvent.click(screen.getByRole('menuitemradio', { name: 'Operating Systems' }))
    await userEvent.type(search, 'alp')
    await userEvent.click(document.body)
    expect(rowOrder()).toEqual(['a'])

    rerenderWith({ filterResetToken: 1 })
    await waitFor(() => expect(rowOrder()).toEqual(['a', 'b']))
    const reopened = await openFilter()
    expect(reopened).toHaveValue('')
    expect(screen.getByRole('menuitemradio', { name: 'All courses' })).toHaveAttribute('aria-checked', 'true')
    expect(props.filterResetToken).toBe(0)
  })
})

describe('PaperReaderLibrary folder creation', () => {
  it('creates a folder in the filtered course from the header, the blank menu and the scope menu', async () => {
    const folders = [folder('f-os', 'Readings', 'os', { sort_order: 0 })]
    const { props } = setupLibrary({ folders })
    await chooseCourse('Operating Systems')
    await userEvent.click(screen.getByRole('button', { name: 'New Folder' }))
    const input = await screen.findByRole('textbox', { name: 'New name' })
    await userEvent.type(input, 'Fresh{Enter}')
    await waitFor(() => expect(props.onCreateFolder).toHaveBeenCalledWith('Fresh', 'os'))
    await waitFor(() => expect(screen.getByText('Fresh')).toBeVisible())

    const blank = document.querySelector<HTMLElement>('[data-blank]')
    if (!blank) throw new Error('Missing blank area')
    fireEvent.contextMenu(blank, { clientX: 20, clientY: 20 })
    await userEvent.click(screen.getByRole('menuitem', { name: 'New Folder' }))
    const blankInput = await screen.findByRole('textbox', { name: 'New name' })
    await userEvent.type(blankInput, 'Bottom{Enter}')
    await waitFor(() => expect(props.onCreateFolder).toHaveBeenLastCalledWith('Bottom', 'os'))

    await chooseCourse('All courses')
    await userEvent.click(screen.getByRole('button', { name: 'Paper library: Switch and list actions' }))
    await userEvent.click(screen.getByRole('menuitem', { name: 'New Folder' }))
    const scopeInput = await screen.findByRole('textbox', { name: 'New name' })
    await userEvent.type(scopeInput, 'Loose{Enter}')
    await waitFor(() => expect(props.onCreateFolder).toHaveBeenLastCalledWith('Loose', null))
  })

  it('creates a folder from moved papers with their shared course, or uncategorized when mixed', async () => {
    const onCreateFolder = vi.fn(async (name: string, courseId: string | null) =>
      folder('created', name, courseId, { sort_order: 0 }),
    )
    const first = setupLibrary({
      documents: [
        paper('a', { title: 'Alpha', courseId: 'os' }),
        paper('b', { title: 'Beta', courseId: 'os' }),
      ],
      overrides: { onCreateFolder },
    })
    await userEvent.click(within(await openActions('Alpha')).getByRole('menuitem', { name: 'Select multiple' }))
    await userEvent.click(checkbox('Beta'))
    await userEvent.click(within(await openSelectionMenu()).getByRole('menuitem', { name: 'Move to folder' }))
    await userEvent.click(screen.getByRole('menuitem', { name: 'New folder…' }))
    await userEvent.keyboard('Class{Enter}')
    await waitFor(() => expect(onCreateFolder).toHaveBeenCalledWith('Class', 'os'))
    await waitFor(() =>
      expect(first.props.onMovePapers).toHaveBeenCalledWith([
        { task_id: 'task-a', base_version: 0, folder_id: 'created' },
        { task_id: 'task-b', base_version: 0, folder_id: 'created' },
      ]),
    )
    await waitFor(() => expect(document.querySelector('[data-folder="created"] [data-row="a"]')).not.toBeNull())
    expect(document.querySelector('[data-folder="created"] [data-row="b"]')).not.toBeNull()
    expect(first.props.onPlacementsChange).toHaveBeenCalled()
    await waitFor(() => expect(screen.queryByRole('checkbox')).not.toBeInTheDocument())
    first.unmount()

    const second = setupLibrary({
      documents: [
        paper('a', { title: 'Alpha', courseId: 'os' }),
        paper('b', { title: 'Beta', courseId: 'ml' }),
      ],
      overrides: { onCreateFolder },
    })
    await userEvent.click(within(await openActions('Alpha')).getByRole('menuitem', { name: 'Select multiple' }))
    await userEvent.click(checkbox('Beta'))
    await userEvent.click(within(await openSelectionMenu()).getByRole('menuitem', { name: 'Move to folder' }))
    await userEvent.click(screen.getByRole('menuitem', { name: 'New folder…' }))
    await userEvent.keyboard('Mixed{Enter}')
    await waitFor(() => expect(onCreateFolder).toHaveBeenCalledWith('Mixed', null))
    await waitFor(() => expect(second.props.onMovePapers).toHaveBeenCalled())
  })

  it('forgets the papers to archive when a new-folder request is cancelled', async () => {
    const { props } = setupLibrary({
      documents: [paper('a', { title: 'Alpha' })],
    })
    await userEvent.click(within(await openActions('Alpha')).getByRole('menuitem', { name: 'Move to folder' }))
    await userEvent.click(screen.getByRole('menuitem', { name: 'New folder…' }))
    expect(await screen.findByRole('textbox', { name: 'New name' })).toHaveFocus()
    await userEvent.keyboard('{Escape}')
    expect(screen.queryByRole('textbox', { name: 'New name' })).not.toBeInTheDocument()

    await userEvent.click(screen.getByRole('button', { name: 'New Folder' }))
    await userEvent.type(await screen.findByRole('textbox', { name: 'New name' }), 'Plain{Enter}')
    await waitFor(() => expect(props.onCreateFolder).toHaveBeenCalledWith('Plain', null))
    expect(props.onMovePapers).not.toHaveBeenCalled()
    expect(document.querySelector('[data-folder="new-1"] [data-row="a"]')).toBeNull()
    expect(document.querySelector('[data-top] [data-row="a"]')).not.toBeNull()
  })
})

describe('PaperReaderLibrary folder menus and uploads', () => {
  it('checks the current folder and shows course hints only for all courses', async () => {
    const folders = [
      folder('f1', 'Readings', 'os', { sort_order: 0 }),
      folder('f2', 'Labs', 'ml', { sort_order: 1 }),
    ]
    const { props } = setupLibrary({
      documents: [paper('a', { title: 'Alpha', courseId: 'os', folderId: 'f1' })],
      folders,
    })
    let menu = await openActions('Alpha')
    await userEvent.click(within(menu).getByRole('menuitem', { name: 'Move to folder' }))
    expect(screen.getByRole('menuitemradio', { name: 'Readings' })).toHaveAttribute('aria-checked', 'true')
    expect(screen.getByRole('menuitemradio', { name: 'Readings' })).toHaveTextContent('Operating Systems')
    expect(screen.getByRole('menuitemradio', { name: 'Labs' })).toHaveAttribute('aria-checked', 'false')
    expect(screen.getByRole('menuitemradio', { name: 'Labs' })).toHaveTextContent('Deep Learning')
    expect(screen.getByRole('menuitemradio', { name: 'Top level' })).toHaveAttribute('aria-checked', 'false')
    expect(screen.getByRole('menuitem', { name: 'New folder…' })).toBeInTheDocument()
    await userEvent.keyboard('{Escape}')
    await userEvent.keyboard('{Escape}')

    await chooseCourse('Operating Systems')
    menu = await openActions('Alpha')
    await userEvent.click(within(menu).getByRole('menuitem', { name: 'Move to folder' }))
    expect(screen.queryByRole('menuitemradio', { name: 'Labs' })).not.toBeInTheDocument()
    expect(screen.getByRole('menuitemradio', { name: 'Readings' })).not.toHaveTextContent('Operating Systems')

    await userEvent.click(screen.getByRole('menuitemradio', { name: 'Top level' }))
    await waitFor(() =>
      expect(props.onMovePapers).toHaveBeenCalledWith([
        { task_id: 'task-a', base_version: 0, folder_id: null },
      ]),
    )
    const move = (props.onMovePapers.mock.calls[0] as [PaperMove[]])[0][0]
    expect(move).not.toHaveProperty('course_id')
    await waitFor(() => expect(screen.getByRole('button', { name: 'Upload PDF' })).toBeVisible())
    expect(notifications.notifySuccess.mock.calls[0][0]).toBe('Saved')
  })

  it('renames, uploads into and deletes a folder from its menu with confirmation', async () => {
    const folders = [folder('f1', 'Readings', 'os', { sort_order: 0 })]
    const { props } = setupLibrary({
      documents: [paper('a', { title: 'Alpha', courseId: 'os', folderId: 'f1' })],
      folders,
    })
    let menu = await openFolderMenu('Readings')
    expect(within(menu).getByRole('menuitem', { name: 'Rename' })).toBeInTheDocument()
    await userEvent.click(within(menu).getByRole('menuitem', { name: 'Rename' }))
    const input = await screen.findByRole('textbox', { name: 'New name' })
    expect(input).toHaveValue('Readings')
    await userEvent.clear(input)
    await userEvent.type(input, 'Fresh{Enter}')
    await waitFor(() => expect(props.onRenameFolder).toHaveBeenCalledWith('f1', 'Fresh'))

    menu = await openFolderMenu('Fresh')
    await userEvent.click(within(menu).getByRole('menuitem', { name: 'Upload PDF here' }))
    expect(props.onUpload).toHaveBeenCalledWith({ folderId: 'f1', courseId: null })

    await chooseCourse('Operating Systems')
    menu = await openFolderMenu('Fresh')
    await userEvent.click(within(menu).getByRole('menuitem', { name: 'Upload PDF here' }))
    expect(props.onUpload).toHaveBeenLastCalledWith({ folderId: 'f1', courseId: 'os' })

    menu = await openFolderMenu('Fresh')
    await userEvent.click(within(menu).getByRole('menuitem', { name: 'Delete Folder' }))
    const dialog = await screen.findByRole('dialog', { name: 'Delete Folder' })
    expect(dialog).toHaveTextContent('Its papers stay and move to the top level.')
    expect(dialog).toHaveTextContent('Fresh')
    await userEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }))
    expect(props.onDeleteFolder).not.toHaveBeenCalled()
    expect(screen.queryByRole('dialog', { name: 'Delete Folder' })).not.toBeInTheDocument()

    menu = await openFolderMenu('Fresh')
    await userEvent.click(within(menu).getByRole('menuitem', { name: 'Delete Folder' }))
    const confirm = await screen.findByRole('dialog', { name: 'Delete Folder' })
    await userEvent.click(within(confirm).getByRole('button', { name: 'Delete' }))
    await waitFor(() => expect(props.onDeleteFolder).toHaveBeenCalledWith('f1'))
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Delete Folder' })).not.toBeInTheDocument())
    expect(document.querySelector('[data-folder="f1"]')).toBeNull()
  })

  it('offers the selected paper folder and filter course as the upload target', async () => {
    const folders = [
      folder('f-os', 'Readings', 'os', { sort_order: 0 }),
      folder('f-ml', 'Labs', 'ml', { sort_order: 1 }),
    ]
    const { props } = renderLibrary({
      documents: [
        paper('a', { title: 'Alpha', courseId: 'os', folderId: 'f-os' }),
        paper('b', { title: 'Beta', courseId: 'ml', folderId: 'f-ml' }),
      ],
      folders,
      selectedDocumentId: 'a',
    })
    const upload = () => userEvent.click(screen.getByRole('button', { name: 'Upload PDF' }))
    await upload()
    expect(props.onUpload).toHaveBeenLastCalledWith({ folderId: 'f-os', courseId: null })

    await chooseCourse('Operating Systems')
    await upload()
    expect(props.onUpload).toHaveBeenLastCalledWith({ folderId: 'f-os', courseId: 'os' })

    await chooseCourse('Deep Learning')
    await upload()
    expect(props.onUpload).toHaveBeenLastCalledWith({ folderId: null, courseId: 'ml' })

    await chooseCourse('Uncategorized')
    await upload()
    expect(props.onUpload).toHaveBeenLastCalledWith({ folderId: null, courseId: null })

    await chooseCourse('All courses')
    await upload()
    expect(props.onUpload).toHaveBeenLastCalledWith({ folderId: 'f-os', courseId: null })
  })

  it('passes the folder and course filter for dropped files', async () => {
    const folders = [folder('f1', 'Readings', 'os', { sort_order: 0 })]
    const onUploadFiles = vi.fn()
    renderLibrary({
      documents: [paper('a', { title: 'Alpha', courseId: 'os', folderId: 'f1' })],
      folders,
      onUploadFiles,
    })
    const root = document.querySelector<HTMLElement>('[data-library="paper"]')
    const folderNode = document.querySelector<HTMLElement>('[data-folder="f1"]')
    if (!root || !folderNode) throw new Error('Missing library')
    const file = new File(['%PDF'], 'paper.pdf', { type: 'application/pdf' })
    const dataTransfer = { types: ['Files'], files: [file] }

    fireEvent.dragEnter(root, { dataTransfer })
    expect(screen.getByText('Drop files to upload')).toBeVisible()
    fireEvent.drop(root, { dataTransfer })
    expect(onUploadFiles).toHaveBeenLastCalledWith([file], { folderId: null, courseId: null })

    fireEvent.dragEnter(folderNode, { dataTransfer })
    fireEvent.dragOver(folderNode, { dataTransfer })
    fireEvent.drop(folderNode, { dataTransfer })
    expect(onUploadFiles).toHaveBeenLastCalledWith([file], { folderId: 'f1', courseId: null })

    await chooseCourse('Operating Systems')
    fireEvent.dragEnter(folderNode, { dataTransfer })
    fireEvent.dragOver(folderNode, { dataTransfer })
    fireEvent.drop(folderNode, { dataTransfer })
    expect(onUploadFiles).toHaveBeenLastCalledWith([file], { folderId: 'f1', courseId: 'os' })

    const blank = document.querySelector<HTMLElement>('[data-blank]')
    if (!blank) throw new Error('Missing blank area')
    fireEvent.dragEnter(blank, { dataTransfer })
    fireEvent.drop(blank, { dataTransfer })
    expect(onUploadFiles).toHaveBeenLastCalledWith([file], { folderId: null, courseId: 'os' })
  })
})

describe('PaperReaderLibrary folder moves and undo', () => {
  it('drags a paper into a folder, follows the folder course, and undo restores the course', async () => {
    const { props } = setupLibrary({
      documents: [paper('a', { title: 'Alpha', courseId: 'os' })],
      folders: [folder('f1', 'Labs', 'ml')],
    })
    placeRects({
      '[data-row="a"]': box(0, 10, 200, 44),
      '[data-folder="f1"]': box(0, 100, 200, 60),
      '[data-folder-head="f1"]': box(0, 100, 200, 44),
    })
    mouseDrag(rowButton('a'), [50, 32], [50, 130])
    await waitFor(() =>
      expect(props.onMovePapers).toHaveBeenCalledWith([
        { task_id: 'task-a', base_version: 0, folder_id: 'f1' },
      ]),
    )
    await waitFor(() => expect(document.querySelector('[data-folder="f1"] [data-row="a"]')).not.toBeNull())
    expect(notifications.notifySuccess.mock.calls.at(-1)?.[0]).toBe('Moved. The course is now Deep Learning.')

    await undoLast()
    await waitFor(() =>
      expect(props.onMovePapers).toHaveBeenLastCalledWith([
        { task_id: 'task-a', base_version: 1, folder_id: null, course_id: 'os' },
      ]),
    )
    await waitFor(() => expect(document.querySelector('[data-top] [data-row="a"]')).not.toBeNull())
    expect(screen.getByText('Operating Systems')).toBeVisible()
  })

  it('moves a paper to the top level without changing its course and to a course out of its folder', async () => {
    const folders = [folder('f1', 'Labs', 'ml', { sort_order: 0 })]
    const first = setupLibrary({
      documents: [paper('a', { title: 'Alpha', courseId: 'ml', folderId: 'f1' })],
      folders,
    })
    await userEvent.click(within(await openActions('Alpha')).getByRole('menuitem', { name: 'Move to folder' }))
    await userEvent.click(screen.getByRole('menuitemradio', { name: 'Top level' }))
    await waitFor(() =>
      expect(first.props.onMovePapers).toHaveBeenCalledWith([
        { task_id: 'task-a', base_version: 0, folder_id: null },
      ]),
    )
    const topMove = (first.props.onMovePapers.mock.calls[0] as [PaperMove[]])[0][0]
    expect(topMove).not.toHaveProperty('course_id')
    await waitFor(() => expect(document.querySelector('[data-top] [data-row="a"]')).not.toBeNull())
    expect(within(rowElement('a')).getByText('Deep Learning')).toBeVisible()
    expect(notifications.notifySuccess.mock.calls.at(-1)?.[0]).toBe('Saved')
    first.unmount()

    const second = setupLibrary({
      documents: [paper('a', { title: 'Alpha', courseId: 'ml', folderId: 'f1' })],
      folders,
    })
    await userEvent.click(within(await openActions('Alpha')).getByRole('menuitem', { name: 'Move to course: Alpha' }))
    await userEvent.click(screen.getByRole('menuitemradio', { name: 'Operating Systems' }))
    await waitFor(() =>
      expect(second.props.onMovePapers).toHaveBeenCalledWith([
        { task_id: 'task-a', base_version: 0, folder_id: null, course_id: 'os' },
      ]),
    )
    await waitFor(() => expect(document.querySelector('[data-top] [data-row="a"]')).not.toBeNull())
    expect(notifications.notifySuccess.mock.calls.at(-1)?.[0]).toBe(
      'Moved. The course is now Operating Systems.',
    )
    await undoLast()
    await waitFor(() =>
      expect(second.props.onMovePapers).toHaveBeenLastCalledWith([
        { task_id: 'task-a', base_version: 1, folder_id: 'f1' },
      ]),
    )
    await waitFor(() => expect(document.querySelector('[data-folder="f1"] [data-row="a"]')).not.toBeNull())
    const undoMove = (second.props.onMovePapers.mock.calls.at(-1) as [PaperMove[]])[0][0]
    expect(undoMove).not.toHaveProperty('course_id')
  })

  it('moves selected papers together, keeps failed papers selected and undoes only saved ones', async () => {
    const folders = [folder('f1', 'Labs', 'ml', { sort_order: 0 })]
    const initial = [
      paper('a', { title: 'Alpha', courseId: 'os' }),
      paper('b', { title: 'Beta', courseId: 'os' }),
    ]
    const foldersBox = { current: folders }
    const server = createServer(initial)
    const onMovePapers = vi.fn(async (moves: PaperMove[]) => {
      const results = applyServerMoves(
        server,
        moves.filter((move) => move.task_id === 'task-a'),
        foldersBox.current,
      )
      if (moves.some((move) => move.task_id === 'task-b')) {
        results.push({
          task_id: 'task-b',
          ok: false,
          error: 'failed',
          folder_id: null,
          course_id: null,
          placement_version: 0,
        })
      }
      return results
    })
    const props = makeProps({ documents: initial, folders, onMovePapers }, server, foldersBox)
    render(
      <StatefulHarness
        initialDocuments={initial}
        initialFolders={folders}
        props={props}
        server={server}
        foldersBox={foldersBox}
      />,
    )

    await userEvent.click(within(await openActions('Alpha')).getByRole('menuitem', { name: 'Select multiple' }))
    await userEvent.click(checkbox('Beta'))
    await userEvent.click(within(await openSelectionMenu()).getByRole('menuitem', { name: 'Move to folder' }))
    await userEvent.click(screen.getByRole('menuitemradio', { name: 'Labs' }))
    await waitFor(() => expect(onMovePapers).toHaveBeenCalledOnce())
    expect(onMovePapers.mock.calls[0][0]).toEqual([
      { task_id: 'task-a', base_version: 0, folder_id: 'f1' },
      { task_id: 'task-b', base_version: 0, folder_id: 'f1' },
    ])
    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent('Could not update these papers: Beta. Retry the remaining selection.')
    await waitFor(() => expect(document.querySelector('[data-folder="f1"] [data-row="a"]')).not.toBeNull())
    expect(document.querySelector('[data-top] [data-row="b"]')).not.toBeNull()
    expect(screen.getByText('1 selected')).toBeVisible()
    expect(checkbox('Beta')).toHaveAttribute('aria-checked', 'true')
    expect(checkbox('Alpha')).toHaveAttribute('aria-checked', 'false')

    await undoLast()
    await waitFor(() => expect(onMovePapers).toHaveBeenCalledTimes(2))
    expect(onMovePapers.mock.calls[1][0]).toEqual([
      { task_id: 'task-a', base_version: 1, folder_id: null, course_id: 'os' },
    ])
    await waitFor(() => expect(document.querySelector('[data-top] [data-row="a"]')).not.toBeNull())
    expect(document.querySelector('[data-top] [data-row="b"]')).not.toBeNull()
  })

  it('keeps a paper in its folder and selected when a move reports failed or not_found', async () => {
    for (const error of ['failed', 'not_found'] as const) {
      localStorage.clear()
      notifications.notifySuccess.mockReset().mockReturnValue('toast-1')
      notifications.notifyError.mockReset()
      notifications.removeNotification.mockReset()
      const folders = [
        folder('f1', 'F1', 'os', { sort_order: 0 }),
        folder('f2', 'F2', 'ml', { sort_order: 1 }),
      ]
      const initial = [
        paper('a', { title: 'Alpha', courseId: 'os', folderId: 'f1', placementVersion: 1 }),
        paper('b', { title: 'Beta', courseId: 'os', folderId: 'f1', placementVersion: 1 }),
      ]
      const onMovePapers = vi.fn(async (moves: PaperMove[]) =>
        moves.map((move): PaperMoveResult =>
          move.task_id === 'task-a'
            ? {
                task_id: 'task-a',
                ok: true,
                error: null,
                folder_id: 'f2',
                course_id: 'ml',
                placement_version: 2,
              }
            : { task_id: 'task-b', ok: false, error, folder_id: null, course_id: null, placement_version: 0 },
        ),
      )
      const view = setupLibrary({ documents: initial, folders, overrides: { onMovePapers } })
      await userEvent.click(within(await openActions('Alpha')).getByRole('menuitem', { name: 'Select multiple' }))
      await userEvent.click(checkbox('Beta'))
      await userEvent.click(within(await openSelectionMenu()).getByRole('menuitem', { name: 'Move to folder' }))
      await userEvent.click(screen.getByRole('menuitemradio', { name: 'F2' }))
      await waitFor(() => expect(onMovePapers).toHaveBeenCalledOnce())
      expect(onMovePapers.mock.calls[0][0]).toEqual([
        { task_id: 'task-a', base_version: 1, folder_id: 'f2' },
        { task_id: 'task-b', base_version: 1, folder_id: 'f2' },
      ])

      const alert = await screen.findByRole('alert')
      expect(alert).toHaveTextContent('Could not update these papers: Beta. Retry the remaining selection.')
      await waitFor(() => expect(document.querySelector('[data-folder="f1"] [data-row="b"]')).not.toBeNull())
      expect(document.querySelector('[data-folder="f2"] [data-row="b"]')).toBeNull()
      expect(within(rowElement('b')).getByText('Operating Systems')).toBeVisible()
      await waitFor(() => expect(document.querySelector('[data-folder="f2"] [data-row="a"]')).not.toBeNull())
      expect(document.querySelector('[data-folder="f1"] [data-row="a"]')).toBeNull()
      expect(screen.getByText('1 selected')).toBeVisible()
      expect(checkbox('Beta')).toHaveAttribute('aria-checked', 'true')
      expect(checkbox('Alpha')).toHaveAttribute('aria-checked', 'false')
      view.unmount()
    }
  })

  it('undoes a shared move back to each paper’s own folder and course', async () => {
    const folders = [
      folder('f1', 'Labs', 'ml', { sort_order: 0 }),
      folder('f2', 'Other', 'os', { sort_order: 1 }),
    ]
    const { props } = setupLibrary({
      documents: [
        paper('a', { title: 'Alpha', courseId: 'ml', folderId: 'f1' }),
        paper('b', { title: 'Beta', courseId: 'os' }),
      ],
      folders,
    })
    await userEvent.click(within(await openActions('Alpha')).getByRole('menuitem', { name: 'Select multiple' }))
    await userEvent.click(checkbox('Beta'))
    await userEvent.click(within(await openSelectionMenu()).getByRole('menuitem', { name: 'Move to folder' }))
    await userEvent.click(screen.getByRole('menuitemradio', { name: 'Other' }))
    await waitFor(() =>
      expect(props.onMovePapers).toHaveBeenCalledWith([
        { task_id: 'task-a', base_version: 0, folder_id: 'f2' },
        { task_id: 'task-b', base_version: 0, folder_id: 'f2' },
      ]),
    )
    await waitFor(() => expect(document.querySelectorAll('[data-folder="f2"] [data-row]').length).toBe(2))
    await undoLast()
    await waitFor(() =>
      expect(props.onMovePapers).toHaveBeenLastCalledWith([
        { task_id: 'task-a', base_version: 1, folder_id: 'f1' },
        { task_id: 'task-b', base_version: 1, folder_id: null, course_id: 'os' },
      ]),
    )
    await waitFor(() => expect(document.querySelector('[data-folder="f1"] [data-row="a"]')).not.toBeNull())
    expect(document.querySelector('[data-top] [data-row="b"]')).not.toBeNull()
    expect(within(rowElement('a')).getByText('Deep Learning')).toBeVisible()
    expect(within(rowElement('b')).getByText('Operating Systems')).toBeVisible()
  })

  it('describes a move into an uncategorized folder', async () => {
    const { props } = setupLibrary({
      documents: [paper('a', { title: 'Alpha', courseId: 'os' })],
      folders: [folder('f0', 'Inbox', null)],
    })
    await userEvent.click(within(await openActions('Alpha')).getByRole('menuitem', { name: 'Move to folder' }))
    await userEvent.click(screen.getByRole('menuitemradio', { name: 'Inbox' }))
    await waitFor(() =>
      expect(props.onMovePapers).toHaveBeenCalledWith([
        { task_id: 'task-a', base_version: 0, folder_id: 'f0' },
      ]),
    )
    await waitFor(() => expect(notifications.notifySuccess).toHaveBeenCalledOnce())
    expect(notifications.notifySuccess.mock.calls[0][0]).toBe('Moved. The paper is now uncategorized.')
    await waitFor(() => expect(document.querySelector('[data-folder="f0"] [data-row="a"]')).not.toBeNull())
  })

  it('applies the folder change before the save finishes', async () => {
    const pending = Promise.withResolvers<PaperMoveResult[]>()
    const onMovePapers = vi.fn(() => pending.promise)
    const { props } = setupLibrary({
      documents: [
        paper('a', { title: 'Alpha', courseId: 'os' }),
        paper('b', { title: 'Beta', courseId: 'os' }),
      ],
      folders: [folder('f1', 'Labs', 'ml')],
      overrides: { onMovePapers },
    })
    await userEvent.click(within(await openActions('Alpha')).getByRole('menuitem', { name: 'Move to folder' }))
    await userEvent.click(screen.getByRole('menuitemradio', { name: 'Labs' }))
    await waitFor(() => expect(onMovePapers).toHaveBeenCalledOnce())
    expect(props.onPlacementsChange).toHaveBeenCalledWith([
      expect.objectContaining({ taskId: 'task-a', folderId: 'f1', courseId: 'ml' }),
    ])
    await waitFor(() => expect(document.querySelector('[data-folder="f1"] [data-row="a"]')).not.toBeNull())
    expect(notifications.notifySuccess).not.toHaveBeenCalled()

    await act(async () => {
      pending.resolve([
        {
          task_id: 'task-a',
          ok: true,
          error: null,
          folder_id: 'f1',
          course_id: 'ml',
          placement_version: 1,
        },
      ])
    })
    await waitFor(() => expect(notifications.notifySuccess).toHaveBeenCalledOnce())
    expect(notifications.notifySuccess.mock.calls[0][0]).toBe('Moved. The course is now Deep Learning.')
  })

  it('shows a conflict result at its real location and undoes against the saved placement version', async () => {
    const folders = [
      folder('f1', 'Labs', 'ml', { sort_order: 0 }),
      folder('f2', 'Other', 'os', { sort_order: 1 }),
    ]
    const onMovePapers = vi.fn().mockResolvedValueOnce([
      {
        task_id: 'task-a',
        ok: false,
        error: 'conflict',
        folder_id: 'f2',
        course_id: 'os',
        placement_version: 5,
      },
    ])
    const { props, unmount } = setupLibrary({
      documents: [paper('a', { title: 'Alpha', courseId: 'os' })],
      folders,
      overrides: { onMovePapers },
    })
    await userEvent.click(within(await openActions('Alpha')).getByRole('menuitem', { name: 'Move to folder' }))
    await userEvent.click(screen.getByRole('menuitemradio', { name: 'Labs' }))
    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent(
      'These papers were moved in another tab: Alpha. The latest location is shown.',
    )
    expect(props.onMovePapers).toHaveBeenCalledWith([
      { task_id: 'task-a', base_version: 0, folder_id: 'f1' },
    ])
    await waitFor(() => expect(document.querySelector('[data-folder="f2"] [data-row="a"]')).not.toBeNull())
    expect(notifications.notifySuccess).not.toHaveBeenCalled()
    unmount()

    const second = setupLibrary({
      documents: [paper('a', { title: 'Alpha', courseId: 'ml', folderId: 'f1', placementVersion: 7 })],
      folders,
    })
    second.server.placements.set('task-a', {
      taskId: 'task-a',
      folderId: 'f1',
      courseId: 'ml',
      placementVersion: 8,
    })
    await userEvent.click(within(await openActions('Alpha')).getByRole('menuitem', { name: 'Move to folder' }))
    await userEvent.click(screen.getByRole('menuitemradio', { name: 'Other' }))
    await waitFor(() =>
      expect(second.props.onMovePapers).toHaveBeenCalledWith([
        { task_id: 'task-a', base_version: 8, folder_id: 'f2' },
      ]),
    )
    await waitFor(() => expect(document.querySelector('[data-folder="f2"] [data-row="a"]')).not.toBeNull())
    await undoLast()
    await waitFor(() =>
      expect(second.props.onMovePapers).toHaveBeenLastCalledWith([
        { task_id: 'task-a', base_version: 9, folder_id: 'f1' },
      ]),
    )
    await waitFor(() => expect(document.querySelector('[data-folder="f1"] [data-row="a"]')).not.toBeNull())
  })

  it('reports an undo conflict with its separate message and keeps the other tab position', async () => {
    const folders = [
      folder('f1', 'Labs', 'ml', { sort_order: 0 }),
      folder('f2', 'Other', 'os', { sort_order: 1 }),
    ]
    const { props, server } = setupLibrary({
      documents: [paper('a', { title: 'Alpha', courseId: 'os' })],
      folders,
    })
    await userEvent.click(within(await openActions('Alpha')).getByRole('menuitem', { name: 'Move to folder' }))
    await userEvent.click(screen.getByRole('menuitemradio', { name: 'Labs' }))
    await waitFor(() =>
      expect(props.onMovePapers).toHaveBeenCalledWith([
        { task_id: 'task-a', base_version: 0, folder_id: 'f1' },
      ]),
    )
    await waitFor(() => expect(document.querySelector('[data-folder="f1"] [data-row="a"]')).not.toBeNull())
    server.placements.set('task-a', {
      taskId: 'task-a',
      folderId: 'f2',
      courseId: 'os',
      placementVersion: 2,
    })

    await undoLast()
    await waitFor(() => expect(props.onMovePapers).toHaveBeenCalledTimes(2))
    expect(props.onMovePapers.mock.calls[1][0]).toEqual([
      { task_id: 'task-a', base_version: 1, folder_id: null, course_id: 'os' },
    ])
    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent(
      'These papers were moved in another tab: Alpha. The latest location is shown.',
    )
    await waitFor(() => expect(document.querySelector('[data-folder="f2"] [data-row="a"]')).not.toBeNull())
    expect(notifications.notifySuccess).toHaveBeenCalledOnce()
  })

  it('restores automatic sorting when the order write fails after switching to manual', async () => {
    savePaperSortMode('modified')
    const { props } = setupLibrary({
      documents: [
        paper('a', { title: 'Alpha', mtime: 3 }),
        paper('b', { title: 'Beta', mtime: 2 }),
        paper('c', { title: 'Gamma', mtime: 1 }),
      ],
      overrides: { onReorder: vi.fn().mockRejectedValue(new Error('Offline')) },
    })
    expect(rowOrder()).toEqual(['a', 'b', 'c'])
    placeRects({
      '[data-row="a"]': box(0, 10, 200, 44),
      '[data-row="b"]': box(0, 60, 200, 44),
      '[data-row="c"]': box(0, 110, 200, 44),
    })
    mouseDrag(rowButton('c'), [50, 130], [50, 15])
    await dragClickGuardLifted()
    expect(await screen.findByRole('alert')).toHaveTextContent('Offline')
    expect(props.onReorder).toHaveBeenCalledWith(['task-c', 'task-a', 'task-b'])
    await waitFor(() => expect(loadPaperSortMode()).toBe('modified'))
    await waitFor(() => expect(rowOrder()).toEqual(['a', 'b', 'c']))
    expect(notifications.notifySuccess).not.toHaveBeenCalled()
  })

  it('rolls back a failed move and explains the reason', async () => {
    const onMovePapers = vi.fn().mockRejectedValue(new Error('offline'))
    const { props } = setupLibrary({
      documents: [paper('a', { title: 'Alpha', courseId: 'os' })],
      folders: [folder('f1', 'Labs', 'ml')],
      overrides: { onMovePapers },
    })
    await userEvent.click(within(await openActions('Alpha')).getByRole('menuitem', { name: 'Move to folder' }))
    await userEvent.click(screen.getByRole('menuitemradio', { name: 'Labs' }))
    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent('Failed to move this paper.')
    expect(alert).toHaveTextContent('offline')
    await waitFor(() => expect(props.onMovePapers).toHaveBeenCalledOnce())
    expect(document.querySelector('[data-top] [data-row="a"]')).not.toBeNull()
    expect(notifications.notifySuccess).not.toHaveBeenCalled()
  })

  it('explains a failed move when rereading placements fails and returns the paper', async () => {
    const { props } = setupLibrary({
      documents: [paper('a', { title: 'Alpha', courseId: 'os' })],
      folders: [folder('f1', 'Labs', 'ml')],
      overrides: { readPlacements: vi.fn().mockRejectedValue(new Error('Offline')) },
    })
    await userEvent.click(within(await openActions('Alpha')).getByRole('menuitem', { name: 'Move to folder' }))
    await userEvent.click(screen.getByRole('menuitemradio', { name: 'Labs' }))
    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent('Failed to move this paper.')
    expect(alert).toHaveTextContent('Offline')
    expect(props.onMovePapers).not.toHaveBeenCalled()
    await waitFor(() => expect(document.querySelector('[data-top] [data-row="a"]')).not.toBeNull())
    expect(document.querySelector('[data-folder="f1"] [data-row="a"]')).toBeNull()
    expect(notifications.notifySuccess).not.toHaveBeenCalled()
  })

  it('keeps the order notice when rereading placements fails for a pure reorder', async () => {
    const { props } = setupLibrary({
      documents: [
        paper('b', { title: 'Beta', mtime: 2 }),
        paper('a', { title: 'Alpha', mtime: 1 }),
      ],
      overrides: { readPlacements: vi.fn().mockRejectedValue(new Error('Offline')) },
    })
    expect(rowOrder()).toEqual(['b', 'a'])
    placeRects({
      '[data-row="b"]': box(0, 10, 200, 44),
      '[data-row="a"]': box(0, 60, 200, 44),
    })
    mouseDrag(rowButton('a'), [50, 80], [50, 15])
    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent('Could not save the new order.')
    expect(alert).toHaveTextContent('Offline')
    expect(props.onReorder).not.toHaveBeenCalled()
    await waitFor(() => expect(rowOrder()).toEqual(['b', 'a']))
    expect(notifications.notifySuccess).not.toHaveBeenCalled()
  })

  it('keeps the saved folder and rolls back only the order when the order write fails', async () => {
    const folders = [folder('f1', 'Labs', 'ml', { sort_order: 0 })]
    const initial = [
      paper('b', { title: 'Beta', courseId: 'ml', folderId: 'f1' }),
      paper('a', { title: 'Alpha', courseId: 'os' }),
    ]
    const { props } = setupLibrary({
      documents: initial,
      folders,
      overrides: { onReorder: vi.fn().mockRejectedValue(new Error('Offline')) },
    })
    expect(rowOrder()).toEqual(['b', 'a'])
    placeRects({
      '[data-row="b"]': box(0, 10, 200, 44),
      '[data-row="a"]': box(0, 70, 200, 44),
    })
    mouseDrag(rowButton('a'), [50, 90], [50, 20])
    await waitFor(() => expect(props.onMovePapers).toHaveBeenCalledOnce())
    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent('Could not save the new order.')
    expect(alert).toHaveTextContent('Offline')
    expect(props.onReorder).toHaveBeenCalledWith(['task-a', 'task-b'])
    await waitFor(() => expect(rowOrder()).toEqual(['b', 'a']))
    expect(document.querySelector('[data-folder="f1"] [data-row="a"]')).not.toBeNull()
    expect(document.querySelector('[data-folder="f1"] [data-row="b"]')).not.toBeNull()
    expect(document.querySelector('[data-top] [data-row="a"]')).toBeNull()
    expect(notifications.notifySuccess).not.toHaveBeenCalled()
  })

  it('restores papers to the top level with their previous course when the original folder was deleted', async () => {
    const { props } = setupLibrary({
      documents: [paper('a', { title: 'Alpha', courseId: 'os' })],
      folders: [folder('f1', 'Labs', 'ml')],
    })
    await userEvent.click(within(await openActions('Alpha')).getByRole('menuitem', { name: 'Move to folder' }))
    await userEvent.click(screen.getByRole('menuitemradio', { name: 'Labs' }))
    await waitFor(() => expect(notifications.notifySuccess).toHaveBeenCalledOnce())
    await waitFor(() => expect(document.querySelector('[data-folder="f1"] [data-row="a"]')).not.toBeNull())

    const menu = await openFolderMenu('Labs')
    await userEvent.click(within(menu).getByRole('menuitem', { name: 'Delete Folder' }))
    const dialog = await screen.findByRole('dialog', { name: 'Delete Folder' })
    await userEvent.click(within(dialog).getByRole('button', { name: 'Delete' }))
    await waitFor(() => expect(props.onDeleteFolder).toHaveBeenCalledWith('f1'))
    await waitFor(() => expect(document.querySelector('[data-folder="f1"]')).toBeNull())

    await undoLast()
    await waitFor(() =>
      expect(props.onMovePapers).toHaveBeenLastCalledWith([
        { task_id: 'task-a', base_version: 1, folder_id: null, course_id: 'os' },
      ]),
    )
    await waitFor(() => expect(document.querySelector('[data-top] [data-row="a"]')).not.toBeNull())
    expect(screen.getByText('Operating Systems')).toBeVisible()
  })
})

describe('PaperReaderLibrary order and folder order', () => {
  it('keeps hidden papers and folders in place after a filtered drag', async () => {
    savePaperSortMode('manual')
    const folders = [
      folder('f-os', 'OS Folder', 'os', { sort_order: 0 }),
      folder('f-ml', 'ML Folder', 'ml', { sort_order: 1 }),
    ]
    const initial = [
      paper('a', { title: 'Match 1', courseId: 'os', folderId: 'f-os' }),
      paper('b', { title: 'Hidden', courseId: 'os', folderId: 'f-os' }),
      paper('other', { title: 'Match elsewhere', courseId: 'ml', folderId: 'f-ml' }),
      paper('c', { title: 'Match 2', courseId: 'os' }),
    ]
    const { props } = setupLibrary({ documents: initial, folders })
    expect(rowOrder()).toEqual(['a', 'b', 'other', 'c'])

    const search = await openFilter()
    await userEvent.click(screen.getByRole('menuitemradio', { name: 'Operating Systems' }))
    await userEvent.type(search, 'match')
    await userEvent.click(document.body)
    await waitFor(() => expect(rowOrder()).toEqual(['a', 'c']))
    placeRects({
      '[data-row="a"]': box(0, 60, 200, 44),
      '[data-row="c"]': box(0, 120, 200, 44),
    })
    mouseDrag(rowButton('c'), [50, 140], [50, 65])
    await dragClickGuardLifted()
    await waitFor(() => expect(props.onReorder).toHaveBeenCalledWith(['task-c', 'task-b', 'task-other', 'task-a']))
    expect(props.onMovePapers).toHaveBeenCalledWith([
      { task_id: 'task-c', base_version: 0, folder_id: 'f-os' },
    ])
    await waitFor(() => expect(rowOrder()).toEqual(['c', 'a']))

    await userEvent.clear(await openFilter())
    await waitFor(() => expect(rowOrder()).toEqual(['c', 'b', 'a']))
    expect(props.onReorderDocuments).toHaveBeenCalledWith(['c', 'b', 'other', 'a'])
    await userEvent.click(screen.getByRole('menuitemradio', { name: 'All courses' }))
    await waitFor(() => expect(rowOrder()).toEqual(['c', 'b', 'a', 'other']))
    expect(folderOrder()).toEqual(['f-os', 'f-ml'])
  })

  it('reorders folders while a course filter hides another folder and undo restores the hidden slot', async () => {
    savePaperSortMode('manual')
    const folders = [
      folder('f1', 'One', 'os', { sort_order: 0 }),
      folder('f2', 'Two', 'ml', { sort_order: 1 }),
      folder('f3', 'Three', 'os', { sort_order: 2 }),
    ]
    const { props } = renderLibrary({
      documents: [paper('a', { title: 'Alpha', courseId: 'os', folderId: 'f1' })],
      folders,
    })
    await chooseCourse('Operating Systems')
    expect(folderOrder()).toEqual(['f1', 'f3'])
    placeRects({
      '[data-folder="f1"]': box(0, 60, 200, 44),
      '[data-folder-head="f1"]': box(0, 60, 200, 44),
      '[data-folder="f3"]': box(0, 110, 200, 44),
      '[data-folder-head="f3"]': box(0, 110, 200, 44),
    })
    const head = document.querySelector<HTMLElement>('[data-folder-head="f3"]')
    if (!head) throw new Error('Missing folder head')
    mouseDrag(head, [50, 120], [50, 65])
    await waitFor(() => expect(props.onReorderFolders).toHaveBeenCalledWith(['f3', 'f2', 'f1']))
    await undoLast()
    await waitFor(() => expect(props.onReorderFolders).toHaveBeenLastCalledWith(['f1', 'f2', 'f3']))
  })
})

describe('PaperReaderLibrary selection inside folders', () => {
  it('opens the paper menu inside a folder and extends selection with Shift and the folder checkbox', async () => {
    const folders = [folder('f1', 'Readings', 'os', { sort_order: 0 })]
    renderLibrary({
      documents: [
        paper('a', { title: 'Alpha', courseId: 'os', folderId: 'f1' }),
        paper('b', { title: 'Beta', courseId: 'os', folderId: 'f1' }),
        paper('c', { title: 'Gamma', courseId: 'os' }),
      ],
      folders,
    })
    fireEvent.contextMenu(rowButton('a'), { clientX: 40, clientY: 40 })
    const context = screen.getByRole('menu', { name: 'More actions' })
    expect(within(context).getByRole('menuitem', { name: 'Move to folder' })).toBeInTheDocument()
    expect(within(context).getByRole('menuitem', { name: 'Rename' })).toBeInTheDocument()
    await userEvent.keyboard('{Escape}')

    await startSelectionFromBlank()
    expect(checkbox('Alpha')).toHaveAttribute('aria-checked', 'false')
    await userEvent.click(checkbox('Alpha'))
    fireEvent.click(checkbox('Beta'), { shiftKey: true })
    expect(checkbox('Alpha')).toHaveAttribute('aria-checked', 'true')
    expect(checkbox('Beta')).toHaveAttribute('aria-checked', 'true')
    expect(checkbox('Gamma')).toHaveAttribute('aria-checked', 'false')
    const folderBox = screen.getByRole('checkbox', { name: 'Select Readings' })
    expect(folderBox).toHaveAttribute('aria-checked', 'true')

    await userEvent.click(folderBox)
    expect(checkbox('Alpha')).toHaveAttribute('aria-checked', 'false')
    expect(checkbox('Beta')).toHaveAttribute('aria-checked', 'false')
    expect(folderBox).toHaveAttribute('aria-checked', 'false')

    await userEvent.click(folderBox)
    expect(checkbox('Alpha')).toHaveAttribute('aria-checked', 'true')
    expect(checkbox('Beta')).toHaveAttribute('aria-checked', 'true')
    expect(folderBox).toHaveAttribute('aria-checked', 'true')
  })

  it('sends a double-clicked menu move only once', async () => {
    const { props } = setupLibrary({
      documents: [paper('a', { title: 'Alpha', courseId: 'os' })],
      folders: [folder('f1', 'Labs', 'ml')],
    })
    await userEvent.click(within(await openActions('Alpha')).getByRole('menuitem', { name: 'Move to course: Alpha' }))
    const item = screen.getByRole('menuitemradio', { name: 'Deep Learning' })
    fireEvent.click(item)
    fireEvent.click(item)
    await waitFor(() => expect(props.onMovePapers).toHaveBeenCalledOnce())
    await waitFor(() => expect(document.querySelector('[data-top] [data-row="a"]')).not.toBeNull())
    expect(within(rowElement('a')).getByText('Deep Learning')).toBeVisible()
  })
})
