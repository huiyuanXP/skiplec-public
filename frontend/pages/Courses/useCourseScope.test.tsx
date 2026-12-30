import { act, renderHook, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { Course } from '../../services/api'
import type { HtmlNoteView } from '../HtmlNotes/types'
import { CURRENT_COURSE_STORAGE_KEY } from './currentCourse'
import { useCourseScope } from './useCourseScope'

const { api } = vi.hoisted(() => ({
  api: { listCourses: vi.fn(), moveNoteToCourse: vi.fn() },
}))

vi.mock('../../services/api', () => ({ apiService: api }))
vi.mock('../../lib/errors', () => ({
  captureError: (error: unknown) => (error instanceof Error ? error.message : String(error)),
}))

const course = (id: string, name: string): Course => ({
  id,
  name,
  sort_order: 0,
  prerequisite_ids: [],
  created_at: '',
  updated_at: '',
})

const note = (taskId: string, courseId: string | null = null, folderId: string | null = null): HtmlNoteView =>
  ({ id: `${taskId}-note.md`, title: taskId, taskId, courseId, folderId }) as HtmlNoteView

describe('useCourseScope', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    localStorage.clear()
    api.listCourses.mockResolvedValue([course('c1', 'Calculus I'), course('c2', 'Linear Algebra')])
    api.moveNoteToCourse.mockResolvedValue({ success: true })
  })

  it('defaults to Uncategorized and follows the stored course once it is known', async () => {
    localStorage.setItem(CURRENT_COURSE_STORAGE_KEY, 'c2')
    const { result } = renderHook(() => useCourseScope([], vi.fn()))

    await waitFor(() => expect(result.current.loading).toBe(false))
    expect(result.current.courses.map((c) => c.id)).toEqual(['c1', 'c2'])
    expect(result.current.currentCourseId).toBe('c2')
  })

  it('falls back to Uncategorized when the stored course no longer exists', async () => {
    localStorage.setItem(CURRENT_COURSE_STORAGE_KEY, 'deleted')
    const { result } = renderHook(() => useCourseScope([], vi.fn()))

    await waitFor(() => expect(result.current.loading).toBe(false))
    expect(result.current.currentCourseId).toBeNull()
  })

  it('selecting a course persists it', async () => {
    const { result } = renderHook(() => useCourseScope([], vi.fn()))
    await waitFor(() => expect(result.current.loading).toBe(false))

    act(() => result.current.onSelectCourse('c1'))

    expect(localStorage.getItem(CURRENT_COURSE_STORAGE_KEY)).toBe('c1')
    await waitFor(() => expect(result.current.currentCourseId).toBe('c1'))
  })

  it('moves a note, then updates the note locally and clears its folder', async () => {
    const setNotes = vi.fn()
    const { result } = renderHook(() => useCourseScope([note('t1', null, 'f1')], setNotes))
    await waitFor(() => expect(result.current.loading).toBe(false))

    await act(() => result.current.onMoveNoteToCourse('t1-note.md', 'c1'))

    expect(api.moveNoteToCourse).toHaveBeenCalledWith('t1', 'c1')
    const update = setNotes.mock.calls[0][0] as (prev: HtmlNoteView[]) => HtmlNoteView[]
    expect(update([note('t1', null, 'f1'), note('t2')])).toEqual([
      expect.objectContaining({ taskId: 't1', courseId: 'c1', folderId: null }),
      expect.objectContaining({ taskId: 't2', courseId: null }),
    ])
  })

  it('leaves the note untouched and exposes the error when the move fails', async () => {
    api.moveNoteToCourse.mockRejectedValue(new Error('Course not found'))
    const setNotes = vi.fn()
    const { result } = renderHook(() => useCourseScope([note('t1')], setNotes))
    await waitFor(() => expect(result.current.loading).toBe(false))

    await act(() => result.current.onMoveNoteToCourse('t1-note.md', 'c1'))

    expect(setNotes).not.toHaveBeenCalled()
    expect(result.current.moveError).toBe('Course not found')

    act(() => result.current.onDismissMoveError?.())
    expect(result.current.moveError).toBeNull()
  })

  it('uses the placement returned by the list even for newly finished notes', async () => {
    localStorage.setItem(CURRENT_COURSE_STORAGE_KEY, 'c1')
    const { result, rerender } = renderHook(
      ({ notes }) => useCourseScope(notes, vi.fn()),
      { initialProps: { notes: [] as HtmlNoteView[] } },
    )
    await waitFor(() => expect(result.current.loading).toBe(false))
    const notes = [note('one', 'c1', 'f1'), note('two', 'c2'), note('three')]
    rerender({ notes })
    expect(notes.map(result.current.courseOf)).toEqual(['c1', 'c2', null])
    expect(api.moveNoteToCourse).not.toHaveBeenCalled()
  })
})

describe('useCourseScope selection on course switch', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    localStorage.clear()
    api.listCourses.mockResolvedValue([course('c1', 'Calculus I'), course('c2', 'Linear Algebra')])
    api.moveNoteToCourse.mockResolvedValue({ success: true })
  })

  const setup = async (selectedNoteId: string | null) => {
    const setSelectedNoteId = vi.fn()
    const notes = [note('t1', 'c2'), note('t2', 'c1'), note('t3', null)]
    const hook = renderHook(() => useCourseScope(notes, vi.fn(), { selectedNoteId, setSelectedNoteId }))
    await waitFor(() => expect(hook.result.current.loading).toBe(false))
    return { ...hook, setSelectedNoteId }
  }

  it('switches the course without clearing the selected note', async () => {
    const { result, setSelectedNoteId } = await setup('t1-note.md')

    act(() => result.current.onSelectCourse('c1'))

    expect(result.current.currentCourseId).toBe('c1')
    expect(setSelectedNoteId).not.toHaveBeenCalled()
  })

  it('keeps the selected note when it belongs to the newly selected course', async () => {
    const { result, setSelectedNoteId } = await setup('t2-note.md')

    act(() => result.current.onSelectCourse('c1'))

    expect(setSelectedNoteId).not.toHaveBeenCalled()
  })

  it('keeps an uncategorized selected note when switching to Uncategorized', async () => {
    const { result, setSelectedNoteId } = await setup('t3-note.md')

    act(() => result.current.onSelectCourse(null))

    expect(setSelectedNoteId).not.toHaveBeenCalled()
  })

  it('does nothing when no note is selected', async () => {
    const { result, setSelectedNoteId } = await setup(null)

    act(() => result.current.onSelectCourse('c1'))

    expect(setSelectedNoteId).not.toHaveBeenCalled()
  })

  it('clears the selection when a list refresh shows it left the current course', async () => {
    localStorage.setItem(CURRENT_COURSE_STORAGE_KEY, 'c1')
    const setSelectedNoteId = vi.fn()
    const selection = { selectedNoteId: 't1-note.md', setSelectedNoteId }
    const { result, rerender } = renderHook(
      ({ notes }) => useCourseScope(notes, vi.fn(), selection),
      { initialProps: { notes: [note('t1', 'c1'), note('t2', 'c1')] } },
    )
    await waitFor(() => expect(result.current.loading).toBe(false))

    rerender({ notes: [note('t1', 'c2'), note('t2', 'c1')] })

    await waitFor(() => expect(setSelectedNoteId).toHaveBeenCalledWith(null))
  })

  it('keeps a later selection when a stale refresh confirms the old note moved out', async () => {
    localStorage.setItem(CURRENT_COURSE_STORAGE_KEY, 'c1')
    const setSelectedNoteId = vi.fn()
    let selection = { selectedNoteId: 't1-note.md', setSelectedNoteId }
    const { result, rerender } = renderHook(
      ({ notes, currentSelection }) => useCourseScope(notes, vi.fn(), currentSelection),
      {
        initialProps: {
          notes: [note('t1', 'c1'), note('t2', 'c1')],
          currentSelection: selection,
        },
      },
    )
    await waitFor(() => expect(result.current.loading).toBe(false))
    selection = { selectedNoteId: 't2-note.md', setSelectedNoteId }

    rerender({
      notes: [note('t1', 'c2'), note('t2', 'c1')],
      currentSelection: selection,
    })

    expect(setSelectedNoteId).not.toHaveBeenCalled()
  })

  it('clears the selection when the selected note is moved out of the current course', async () => {
    localStorage.setItem(CURRENT_COURSE_STORAGE_KEY, 'c2')
    const { result, setSelectedNoteId } = await setup('t1-note.md')

    await act(() => result.current.onMoveNoteToCourse('t1-note.md', 'c1'))

    expect(setSelectedNoteId).toHaveBeenCalledWith(null)
  })
})

describe('useCourseScope courseOf', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    localStorage.clear()
    api.listCourses.mockResolvedValue([course('c1', 'Calculus I'), course('c2', 'Linear Algebra')])
    api.moveNoteToCourse.mockResolvedValue({ success: true })
  })

  it('returns the note course when that course is listed', async () => {
    const notes = [note('t1', 'c1'), note('t2', null), note('t3', 'gone')]
    const { result } = renderHook(() => useCourseScope(notes, vi.fn()))
    await waitFor(() => expect(result.current.loading).toBe(false))

    expect(result.current.courseOf(notes[0])).toBe('c1')
    expect(result.current.courseOf(notes[1])).toBeNull()
    expect(result.current.courseOf(notes[2])).toBeNull()
  })

  it('keeps the target course while a move is in flight and drops it when the move fails', async () => {
    let rejectMove!: (error: Error) => void
    api.moveNoteToCourse.mockReturnValue(
      new Promise((_, reject) => {
        rejectMove = reject
      }),
    )
    const notes = [note('t1')]
    const { result } = renderHook(() => useCourseScope(notes, vi.fn()))
    await waitFor(() => expect(result.current.loading).toBe(false))

    let moving!: Promise<void>
    act(() => {
      moving = result.current.onMoveNoteToCourse('t1-note.md', 'c1')
    })
    expect(result.current.courseOf(notes[0])).toBe('c1')

    await act(async () => {
      rejectMove(new Error('offline'))
      await moving
    })
    expect(result.current.courseOf(notes[0])).toBeNull()
  })

  it('saves before moving when a beforeMove guard is given', async () => {
    const order: string[] = []
    const beforeMove = vi.fn(async (_noteId: string, move: () => Promise<void>) => {
      order.push('save')
      await move()
      order.push('moved')
    })
    api.moveNoteToCourse.mockImplementation(async () => {
      order.push('api')
      return { success: true }
    })
    const { result } = renderHook(() => useCourseScope([note('t1')], vi.fn(), undefined, beforeMove))
    await waitFor(() => expect(result.current.loading).toBe(false))

    await act(() => result.current.onMoveNoteToCourse('t1-note.md', 'c1'))

    expect(beforeMove).toHaveBeenCalledWith('t1-note.md', expect.any(Function))
    expect(order).toEqual(['save', 'api', 'moved'])
  })

  it('shows the beforeMove error and leaves the note untouched when saving fails', async () => {
    const beforeMove = vi.fn().mockRejectedValue(new Error('Could not save the open note.'))
    const setNotes = vi.fn()
    const setSelectedNoteId = vi.fn()
    const notes = [note('t1', 'c2')]
    localStorage.setItem(CURRENT_COURSE_STORAGE_KEY, 'c2')
    const { result } = renderHook(() =>
      useCourseScope(notes, setNotes, { selectedNoteId: 't1-note.md', setSelectedNoteId }, beforeMove),
    )
    await waitFor(() => expect(result.current.loading).toBe(false))

    await act(() => result.current.onMoveNoteToCourse('t1-note.md', 'c1'))

    expect(api.moveNoteToCourse).not.toHaveBeenCalled()
    expect(setNotes).not.toHaveBeenCalled()
    expect(setSelectedNoteId).not.toHaveBeenCalledWith(null)
    expect(result.current.moveError).toBe('Could not save the open note.')
    expect(result.current.courseOf(notes[0])).toBe('c2')
  })

  it('sends one PATCH per note while its move is in flight', async () => {
    let resolveMove!: (value: unknown) => void
    api.moveNoteToCourse.mockReturnValue(
      new Promise((resolve) => {
        resolveMove = resolve
      }),
    )
    const notes = [note('t1')]
    const { result } = renderHook(() => useCourseScope(notes, vi.fn()))
    await waitFor(() => expect(result.current.loading).toBe(false))

    let first!: Promise<void>
    act(() => {
      first = result.current.onMoveNoteToCourse('t1-note.md', 'c1')
      void result.current.onMoveNoteToCourse('t1-note.md', 'c2')
    })
    expect(api.moveNoteToCourse).toHaveBeenCalledTimes(1)

    await act(async () => {
      resolveMove({ success: true })
      await first
    })
  })
})
