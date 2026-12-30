import { act, renderHook, waitFor } from '@testing-library/react'
import { useCallback, useRef, useState } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { Course, NoteFolder } from '../../services/api'
import { CURRENT_COURSE_STORAGE_KEY } from '../Courses/currentCourse'
import { useCourseScope } from '../Courses/useCourseScope'
import {
  LAST_NOTE_BY_COURSE_STORAGE_KEY,
  recordRecentNote,
} from './noteRecents'
import { useCourseNoteSelection } from './useCourseNoteSelection'
import { useNoteManagement } from './useNoteManagement'

const h = vi.hoisted(() => ({
  openAI: {
    config: { apiKey: '', baseUrl: '', selectedModels: ['alpha-model'] },
    availableModels: [
      { id: 'alpha-model', name: 'Alpha' },
      { id: 'beta-model', name: 'Beta' },
    ],
  },
  cache: {
    fetchNotesList: vi.fn(),
    addNoteToCache: vi.fn(),
    removeNoteFromCache: vi.fn(),
    updateNoteInCache: vi.fn(),
    fetchAllPagesJson: vi.fn(),
  },
  api: {
    listCourses: vi.fn(),
    moveNoteToCourse: vi.fn(),
    renameNote: vi.fn(),
    deleteHtmlNote: vi.fn(),
    pinNote: vi.fn(),
    duplicateNote: vi.fn(),
    batchNotes: vi.fn(),
    restoreTrashItem: vi.fn(),
  },
  notify: { notifySuccess: vi.fn(), notifyError: vi.fn() },
}))

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, params?: Record<string, unknown>) =>
      params ? key.replace(/\{\{(\w+)\}\}/g, (_, name) => String(params[name] ?? '')) : key,
  }),
}))

vi.mock('../../contexts/EndpointConfigContext', () => ({
  useEndpointConfig: () => h.openAI,
}))

vi.mock('../../contexts/ModelDefaultsContext', () => ({
  useOptionalModelDefaults: () => null,
  useModelDefaults: () => null,
}))

vi.mock('../../contexts/CacheContext', () => ({ useCache: () => h.cache }))
vi.mock('../../components/NotificationSystem', () => ({ useTaskNotifications: () => h.notify }))
vi.mock('../../services/api', () => ({ apiService: h.api }))
vi.mock('../../services/noteContentService', () => ({ fetchNoteContent: vi.fn().mockResolvedValue(null) }))
vi.mock('../../services/cacheService', () => ({
  setCacheItem: vi.fn().mockResolvedValue(undefined),
  CacheKeys: { MARKDOWN_CONTENT: () => 'k' },
}))
vi.mock('../../lib/analytics', () => ({ trackNoteDeleted: vi.fn() }))
vi.mock('../../lib/errors', () => ({
  captureError: (error: unknown) => (error instanceof Error ? error.message : String(error)),
}))

const course = (id: string, name = id): Course => ({
  id,
  name,
  sort_order: 0,
  prerequisite_ids: [],
  created_at: '',
  updated_at: '',
})

const note = (taskId: string, extra: Record<string, unknown> = {}) => ({
  task_id: taskId,
  file_name: `${taskId}.md`,
  display_name: taskId,
  mtime: 1700000000,
  size: 1,
  note_type: 'markdown',
  ...extra,
})

const folder = (id: string, courseId: string | null = null, isCollapsed = false): NoteFolder =>
  ({ id, name: id, course_id: courseId, sort_order: 0, is_collapsed: isCollapsed }) as NoteFolder

const NO_FOLDERS: NoteFolder[] = []
interface Props {
  folders?: NoteFolder[]
  ready?: boolean
  initialTaskId?: string | null
  initialCardOpen?: boolean
}

function renderWorkbench(initial: Props = {}) {
  return renderHook(
    ({
      folders = NO_FOLDERS,
      ready = true,
      initialTaskId = null,
      initialCardOpen = false,
    }: Props) => {
      const management = useNoteManagement({ initialTaskId })
      const scope = useCourseScope(management.notes, management.setNotes, {
        selectedNoteId: management.selectedNoteId,
        setSelectedNoteId: management.setSelectedNoteId,
      })
      const [cardOpen, setCardOpen] = useState(initialCardOpen)
      const selectNote = management.setSelectedNoteId
      const openNote = useCallback(
        (noteId: string | null) => {
          selectNote(noteId)
          setCardOpen(false)
        },
        [selectNote],
      )
      const renders = useRef<{ settled: boolean; selectedNoteId: string | null }[]>([])
      const settled = useCourseNoteSelection({
        notes: management.notes,
        folders,
        courseId: scope.currentCourseId,
        ready: ready && !scope.loading,
        notesLoaded: management.notesLoaded,
        selectedNoteId: management.selectedNoteId,
        cardOpen,
        courseOf: scope.courseOf,
        selectCourse: scope.onSelectCourse,
        openNote,
      })
      renders.current.push({ settled, selectedNoteId: management.selectedNoteId })
      return {
        management,
        scope,
        settled,
        history: renders.current,
        cardOpen,
        setCardOpen,
        openCard: () => {
          setCardOpen(true)
          management.setSelectedNoteId(null)
        },
        showNote: (noteId: string) => {
          setCardOpen(false)
          management.setSelectedNoteId(noteId)
        },
      }
    },
    { initialProps: initial },
  )
}

describe('useCourseNoteSelection', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    localStorage.clear()
    h.api.listCourses.mockReset()
    h.api.listCourses.mockResolvedValue([course('c1'), course('c2'), course('c3')])
    h.api.moveNoteToCourse.mockReset()
    h.api.moveNoteToCourse.mockResolvedValue({ success: true })
    h.cache.fetchNotesList.mockReset()
    h.cache.fetchNotesList.mockResolvedValue([])
    h.cache.addNoteToCache.mockResolvedValue(undefined)
    h.cache.removeNoteFromCache.mockResolvedValue(undefined)
    h.cache.updateNoteInCache.mockResolvedValue(undefined)
    h.cache.fetchAllPagesJson.mockResolvedValue(null)
  })

  it('opens each course by its own last opened note', async () => {
    localStorage.setItem(CURRENT_COURSE_STORAGE_KEY, 'c1')
    h.cache.fetchNotesList.mockResolvedValue([
      note('a', { course_id: 'c1' }),
      note('b', { course_id: 'c1' }),
      note('c', { course_id: 'c2' }),
    ])
    const { result } = renderWorkbench()
    await waitFor(() => expect(result.current.management.selectedNoteId).toBe('a'))

    act(() => result.current.management.handleSelectNote('b'))
    await waitFor(() => expect(result.current.management.selectedNoteId).toBe('b'))

    act(() => result.current.scope.onSelectCourse('c2'))
    await waitFor(() => expect(result.current.management.selectedNoteId).toBe('c'))
    expect(result.current.scope.currentCourseId).toBe('c2')

    act(() => result.current.scope.onSelectCourse('c1'))
    await waitFor(() => expect(result.current.management.selectedNoteId).toBe('b'))
  })

  it('remembers the selected note of a course across a remount', async () => {
    localStorage.setItem(CURRENT_COURSE_STORAGE_KEY, 'c1')
    h.cache.fetchNotesList.mockResolvedValue([
      note('a', { course_id: 'c1' }),
      note('b', { course_id: 'c1' }),
    ])
    const first = renderWorkbench()
    await waitFor(() => expect(first.result.current.management.selectedNoteId).toBe('a'))
    act(() => first.result.current.management.handleSelectNote('b'))
    await waitFor(() => expect(first.result.current.management.selectedNoteId).toBe('b'))

    first.unmount()
    const second = renderWorkbench()
    await waitFor(() => expect(second.result.current.management.selectedNoteId).toBe('b'))
  })

  it('opens the first listed note when the recorded note was deleted or moved to another course', async () => {
    localStorage.setItem(CURRENT_COURSE_STORAGE_KEY, 'c1')
    h.cache.fetchNotesList.mockResolvedValue([note('gone', { course_id: 'c1' }), note('b', { course_id: 'c1' })])
    const first = renderWorkbench()
    await waitFor(() => expect(first.result.current.management.selectedNoteId).toBe('gone'))
    first.unmount()

    h.cache.fetchNotesList.mockResolvedValue([note('gone', { course_id: 'c2' }), note('b', { course_id: 'c1' })])
    const moved = renderWorkbench()
    await waitFor(() => expect(moved.result.current.management.selectedNoteId).toBe('b'))
    moved.unmount()

    h.cache.fetchNotesList.mockResolvedValue([note('b', { course_id: 'c1' }), note('c', { course_id: 'c1' })])
    const deleted = renderWorkbench()
    await waitFor(() => expect(deleted.result.current.management.selectedNoteId).toBe('b'))
  })

  it('opens the first listed note when the recorded note left, even with an older recent note', async () => {
    localStorage.setItem(CURRENT_COURSE_STORAGE_KEY, 'c1')
    h.cache.fetchNotesList.mockResolvedValue([
      note('first', { course_id: 'c1' }),
      note('older', { course_id: 'c1' }),
      note('last', { course_id: 'c1' }),
    ])
    const before = renderWorkbench()
    await waitFor(() => expect(before.result.current.management.selectedNoteId).toBe('first'))
    act(() => before.result.current.management.handleSelectNote('older'))
    await waitFor(() => expect(before.result.current.management.selectedNoteId).toBe('older'))
    act(() => before.result.current.management.handleSelectNote('last'))
    await waitFor(() => expect(before.result.current.management.selectedNoteId).toBe('last'))
    before.unmount()

    h.cache.fetchNotesList.mockResolvedValue([
      note('first', { course_id: 'c1' }),
      note('last', { course_id: 'c2' }),
      note('older', { course_id: 'c1' }),
    ])
    const after = renderWorkbench()
    await waitFor(() => expect(after.result.current.management.selectedNoteId).toBe('first'))
  })

  it.each([
    {
      name: 'the first note of the current course, not of the whole list',
      list: [note('other', { course_id: 'bio' }), note('mine', { course_id: 'math' })],
      folders: NO_FOLDERS,
      expected: 'mine',
    },
    {
      name: 'a pinned note ahead of folders',
      list: [
        note('filed', { course_id: 'math', folder_id: 'week' }),
        note('pinned', { course_id: 'math', pinned: true }),
      ],
      folders: [folder('week', 'math')],
      expected: 'pinned',
    },
    {
      name: 'the first folder in sidebar order ahead of top-level notes',
      list: [
        note('loose', { course_id: 'math' }),
        note('second', { course_id: 'math', folder_id: 'week-2' }),
        note('first', { course_id: 'math', folder_id: 'week-1' }),
      ],
      folders: [folder('week-1', 'math'), folder('week-2', 'math')],
      expected: 'first',
    },
    {
      name: 'a top-level note ahead of a collapsed folder',
      list: [note('hidden', { course_id: 'math', folder_id: 'week' }), note('loose', { course_id: 'math' })],
      folders: [folder('week', 'math', true)],
      expected: 'loose',
    },
    {
      name: 'an expanded folder ahead of a collapsed one listed before it',
      list: [
        note('hidden', { course_id: 'math', folder_id: 'week-1' }),
        note('shown', { course_id: 'math', folder_id: 'week-2' }),
      ],
      folders: [folder('week-1', 'math', true), folder('week-2', 'math')],
      expected: 'shown',
    },
    {
      name: 'a note of a collapsed folder when the course has nothing else',
      list: [
        note('first', { course_id: 'math', folder_id: 'week' }),
        note('next', { course_id: 'math', folder_id: 'week' }),
      ],
      folders: [folder('week', 'math', true)],
      expected: 'first',
    },
  ])('opens $name', async ({ list, folders, expected }) => {
    localStorage.setItem(CURRENT_COURSE_STORAGE_KEY, 'math')
    h.api.listCourses.mockResolvedValue([course('math'), course('bio')])
    h.cache.fetchNotesList.mockResolvedValue(list)
    const { result } = renderWorkbench({ folders })
    await waitFor(() => expect(result.current.management.selectedNoteId).toBe(expected))
  })

  it('follows the sort mode the sidebar uses', async () => {
    localStorage.setItem('skiplec.notes.sortMode', 'name')
    h.cache.fetchNotesList.mockResolvedValue([note('beta'), note('alpha')])
    const { result } = renderWorkbench()
    await waitFor(() => expect(result.current.management.selectedNoteId).toBe('alpha'))
  })

  it('selects nothing in a course without notes, and a later note does not get selected', async () => {
    localStorage.setItem(CURRENT_COURSE_STORAGE_KEY, 'math')
    h.api.listCourses.mockResolvedValue([course('math'), course('bio')])
    h.cache.fetchNotesList.mockResolvedValue([note('other', { course_id: 'bio' })])
    const { result } = renderWorkbench()
    await waitFor(() => expect(result.current.management.notes).toHaveLength(1))
    expect(result.current.management.selectedNoteId).toBeNull()

    h.cache.fetchNotesList.mockResolvedValue([note('new', { course_id: 'math' })])
    await act(() => result.current.management.fetchNotes())
    expect(result.current.management.notes[0].taskId).toBe('new')
    expect(result.current.management.selectedNoteId).toBeNull()
  })

  it('waits for the first non-empty list', async () => {
    h.cache.fetchNotesList.mockResolvedValue([])
    const { result } = renderWorkbench()
    await waitFor(() => expect(result.current.management.loadingNotes).toBe(false))
    h.cache.fetchNotesList.mockResolvedValue([note('a')])
    await act(() => result.current.management.fetchNotes())
    await waitFor(() => expect(result.current.management.selectedNoteId).toBe('a'))
  })

  it('waits until the course list and folders are known', async () => {
    h.cache.fetchNotesList.mockResolvedValue([note('loose'), note('filed', { folder_id: 'week' })])
    const { result, rerender } = renderWorkbench({ ready: false })
    await waitFor(() => expect(result.current.management.notes).toHaveLength(2))
    expect(result.current.management.selectedNoteId).toBeNull()

    rerender({ ready: true, folders: [folder('week')] })
    await waitFor(() => expect(result.current.management.selectedNoteId).toBe('filed'))
  })

  it('opens the course default when the URL names a note that is not in the list', async () => {
    h.cache.fetchNotesList.mockResolvedValue([note('a'), note('b')])
    const { result } = renderWorkbench({ initialTaskId: 'missing' })
    await waitFor(() => expect(result.current.management.selectedNoteId).toBe('a'))
  })

  it('follows the course of an initial URL note and of a note selected later', async () => {
    localStorage.setItem(CURRENT_COURSE_STORAGE_KEY, 'c1')
    h.cache.fetchNotesList.mockResolvedValue([
      note('a', { course_id: 'c1' }),
      note('named', { course_id: 'c2' }),
    ])
    const { result } = renderWorkbench({ initialTaskId: 'named' })
    await waitFor(() => expect(result.current.management.selectedNoteId).toBe('named'))
    await waitFor(() => expect(result.current.scope.currentCourseId).toBe('c2'))
    expect(localStorage.getItem(CURRENT_COURSE_STORAGE_KEY)).toBe('c2')
  })

  it('switches to Uncategorized when the initial URL note is uncategorized', async () => {
    localStorage.setItem(CURRENT_COURSE_STORAGE_KEY, 'c1')
    h.cache.fetchNotesList.mockResolvedValue([note('a', { course_id: 'c1' }), note('u')])
    const { result } = renderWorkbench({ initialTaskId: 'u' })
    await waitFor(() => expect(result.current.management.selectedNoteId).toBe('u'))
    await waitFor(() => expect(result.current.scope.currentCourseId).toBeNull())
    expect(localStorage.getItem(CURRENT_COURSE_STORAGE_KEY)).toBeNull()
  })

  it('switches the course when a note of another course is selected', async () => {
    localStorage.setItem(CURRENT_COURSE_STORAGE_KEY, 'c1')
    h.cache.fetchNotesList.mockResolvedValue([
      note('a', { course_id: 'c1' }),
      note('b', { course_id: 'c2' }),
    ])
    const { result } = renderWorkbench()
    await waitFor(() => expect(result.current.management.selectedNoteId).toBe('a'))

    act(() => result.current.management.handleSelectNote('b'))
    await waitFor(() => expect(result.current.scope.currentCourseId).toBe('c2'))
    expect(result.current.management.selectedNoteId).toBe('b')
  })

  it('opens the first note of another course when the sidebar switches with a card open', async () => {
    localStorage.setItem(CURRENT_COURSE_STORAGE_KEY, 'c1')
    h.cache.fetchNotesList.mockResolvedValue([
      note('a', { course_id: 'c1' }),
      note('b', { course_id: 'c2' }),
    ])
    const { result } = renderWorkbench()
    await waitFor(() => expect(result.current.management.selectedNoteId).toBe('a'))

    act(() => result.current.openCard())
    await waitFor(() => expect(result.current.cardOpen).toBe(true))
    expect(result.current.management.selectedNoteId).toBeNull()

    act(() => result.current.scope.onSelectCourse('c2'))
    await waitFor(() => expect(result.current.management.selectedNoteId).toBe('b'))
    expect(result.current.cardOpen).toBe(false)
  })

  it('closes a card on screen when switching courses with no notes', async () => {
    localStorage.setItem(CURRENT_COURSE_STORAGE_KEY, 'c1')
    const { result } = renderWorkbench({ initialCardOpen: true })
    await waitFor(() => expect(result.current.scope.loading).toBe(false))
    await waitFor(() => expect(result.current.management.notesLoaded).toBe(true))
    expect(result.current.cardOpen).toBe(true)

    act(() => result.current.scope.onSelectCourse('c2'))
    await waitFor(() => expect(result.current.scope.currentCourseId).toBe('c2'))
    expect(result.current.cardOpen).toBe(false)
    expect(result.current.management.selectedNoteId).toBeNull()
  })

  it('keeps a card on screen when the course stays the same with no notes', async () => {
    localStorage.setItem(CURRENT_COURSE_STORAGE_KEY, 'c1')
    const { result } = renderWorkbench({ initialCardOpen: true })
    await waitFor(() => expect(result.current.scope.loading).toBe(false))
    await waitFor(() => expect(result.current.management.notesLoaded).toBe(true))
    await act(() => result.current.management.fetchNotes())
    expect(result.current.cardOpen).toBe(true)
    expect(result.current.management.selectedNoteId).toBeNull()
  })

  it('opens the first note of the course when it arrives after a course switch with no notes', async () => {
    localStorage.setItem(CURRENT_COURSE_STORAGE_KEY, 'c1')
    const { result } = renderWorkbench()
    await waitFor(() => expect(result.current.scope.loading).toBe(false))
    await waitFor(() => expect(result.current.management.notesLoaded).toBe(true))

    act(() => result.current.scope.onSelectCourse('c2'))
    await waitFor(() => expect(result.current.scope.currentCourseId).toBe('c2'))
    h.cache.fetchNotesList.mockResolvedValue([note('new', { course_id: 'c2' })])
    await act(() => result.current.management.fetchNotes())
    await waitFor(() => expect(result.current.management.selectedNoteId).toBe('new'))
  })

  it('closes the card and selects nothing when switching to an empty course', async () => {
    localStorage.setItem(CURRENT_COURSE_STORAGE_KEY, 'c1')
    h.cache.fetchNotesList.mockResolvedValue([note('a', { course_id: 'c1' })])
    const { result } = renderWorkbench()
    await waitFor(() => expect(result.current.management.selectedNoteId).toBe('a'))

    act(() => result.current.openCard())
    await waitFor(() => expect(result.current.cardOpen).toBe(true))

    act(() => result.current.scope.onSelectCourse('c3'))
    await waitFor(() => expect(result.current.scope.currentCourseId).toBe('c3'))
    expect(result.current.management.selectedNoteId).toBeNull()
    expect(result.current.cardOpen).toBe(false)
  })

  it('keeps a card that is already open when the page mounts', async () => {
    localStorage.setItem(CURRENT_COURSE_STORAGE_KEY, 'c1')
    h.cache.fetchNotesList.mockResolvedValue([note('a', { course_id: 'c1' })])
    const { result } = renderWorkbench({ initialCardOpen: true })
    await waitFor(() => expect(result.current.management.notes).toHaveLength(1))
    await waitFor(() => expect(result.current.scope.loading).toBe(false))
    expect(result.current.management.selectedNoteId).toBeNull()
    expect(result.current.cardOpen).toBe(true)
  })

  it('keeps an explicit no-selection while the course stays the same', async () => {
    localStorage.setItem(CURRENT_COURSE_STORAGE_KEY, 'c1')
    h.cache.fetchNotesList.mockResolvedValue([note('a', { course_id: 'c1' }), note('b', { course_id: 'c1' })])
    const { result } = renderWorkbench()
    await waitFor(() => expect(result.current.management.selectedNoteId).toBe('a'))

    act(() => result.current.management.setSelectedNoteId(null))
    await waitFor(() => expect(result.current.management.selectedNoteId).toBeNull())
    await act(() => result.current.management.fetchNotes())
    expect(result.current.management.selectedNoteId).toBeNull()
  })

  it('keeps the course and selection when a generated note is opened', async () => {
    localStorage.setItem(CURRENT_COURSE_STORAGE_KEY, 'c1')
    h.cache.fetchNotesList.mockResolvedValue([])
    const { result } = renderWorkbench()
    await waitFor(() => expect(result.current.scope.loading).toBe(false))

    h.cache.fetchNotesList.mockResolvedValue([note('gen', { course_id: 'c1' })])
    await act(() => result.current.management.fetchNotes())

    act(() => result.current.showNote('gen'))
    await waitFor(() => expect(result.current.management.selectedNoteId).toBe('gen'))
    expect(result.current.scope.currentCourseId).toBe('c1')
    expect(h.api.moveNoteToCourse).not.toHaveBeenCalled()
  })

  it('returns to the generating course when the card finishes after switching courses', async () => {
    localStorage.setItem(CURRENT_COURSE_STORAGE_KEY, 'c1')
    h.cache.fetchNotesList.mockResolvedValue([
      note('a', { course_id: 'c1' }),
      note('b', { course_id: 'c2' }),
    ])
    const { result } = renderWorkbench()
    await waitFor(() => expect(result.current.management.selectedNoteId).toBe('a'))

    act(() => result.current.scope.onSelectCourse('c2'))
    await waitFor(() => expect(result.current.management.selectedNoteId).toBe('b'))

    act(() => result.current.openCard())
    await waitFor(() => expect(result.current.cardOpen).toBe(true))
    expect(result.current.management.selectedNoteId).toBeNull()

    h.cache.fetchNotesList.mockResolvedValue([
      note('a', { course_id: 'c1' }),
      note('b', { course_id: 'c2' }),
      note('gen', { course_id: 'c1' }),
    ])
    await act(() => result.current.management.fetchNotes())

    act(() => result.current.showNote('gen'))
    await waitFor(() => expect(result.current.management.selectedNoteId).toBe('gen'))
    await waitFor(() => expect(result.current.scope.currentCourseId).toBe('c1'))
    expect(result.current.cardOpen).toBe(false)
    expect(h.api.moveNoteToCourse).not.toHaveBeenCalled()
  })

  it('keeps the stored course when the course list fails to load', async () => {
    localStorage.setItem(CURRENT_COURSE_STORAGE_KEY, 'c1')
    h.api.listCourses.mockRejectedValue(new Error('offline'))
    h.cache.fetchNotesList.mockResolvedValue([note('u')])
    const { result } = renderWorkbench()
    await waitFor(() => expect(result.current.scope.loading).toBe(false))
    await waitFor(() => expect(result.current.management.notes).toHaveLength(1))
    await waitFor(() => expect(result.current.management.selectedNoteId).toBe('u'))
    expect(localStorage.getItem(CURRENT_COURSE_STORAGE_KEY)).toBe('c1')
  })

  it('settles in the same render as the note it opens', async () => {
    localStorage.setItem(CURRENT_COURSE_STORAGE_KEY, 'c1')
    let resolveList: (list: unknown[]) => void = () => {}
    h.cache.fetchNotesList.mockReturnValue(new Promise((resolve) => (resolveList = resolve)))
    const { result } = renderWorkbench()
    await waitFor(() => expect(result.current.scope.loading).toBe(false))
    await waitFor(() => expect(result.current.management.loadingNotes).toBe(true))
    expect(result.current.settled).toBe(false)

    await act(async () => {
      resolveList([note('a', { course_id: 'c1' })])
    })
    await waitFor(() => expect(result.current.settled).toBe(true))
    expect(result.current.management.selectedNoteId).toBe('a')
    expect(result.current.history.filter((entry) => entry.settled && entry.selectedNoteId === null)).toEqual([])
  })

  it('settles an account without notes once the empty list loads', async () => {
    localStorage.setItem(CURRENT_COURSE_STORAGE_KEY, 'c1')
    h.cache.fetchNotesList.mockResolvedValue([])
    const { result } = renderWorkbench()
    expect(result.current.settled).toBe(false)
    await waitFor(() => expect(result.current.management.notesLoaded).toBe(true))
    await waitFor(() => expect(result.current.settled).toBe(true))
    expect(result.current.management.selectedNoteId).toBeNull()
  })

  it('stays unsettled when the note list fails to load', async () => {
    localStorage.setItem(CURRENT_COURSE_STORAGE_KEY, 'c1')
    h.cache.fetchNotesList.mockRejectedValue(new Error('offline'))
    const { result } = renderWorkbench()
    await waitFor(() => expect(result.current.management.notesError).not.toBeNull())
    expect(result.current.management.notesLoaded).toBe(false)
    expect(result.current.settled).toBe(false)
  })

  it('migrates the old recent notes into per-course records on first open', async () => {
    localStorage.setItem(CURRENT_COURSE_STORAGE_KEY, 'c1')
    const a = note('a', { course_id: 'c1' })
    const b = note('b', { course_id: 'c1' })
    const c = note('c', { course_id: 'c2' })
    for (const entry of [b, c, a]) {
      recordRecentNote({ taskId: entry.task_id, fileName: entry.file_name })
    }
    h.cache.fetchNotesList.mockResolvedValue([a, b, c])
    const { result } = renderWorkbench()
    await waitFor(() => expect(result.current.management.selectedNoteId).toBe('a'))
    await waitFor(() =>
      expect(JSON.parse(localStorage.getItem(LAST_NOTE_BY_COURSE_STORAGE_KEY) as string)).toEqual({
        c1: 'a',
        c2: 'c',
      }),
    )
  })
})
