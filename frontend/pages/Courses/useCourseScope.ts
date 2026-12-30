/**
 * Course scope for the notes sidebar: the course list, the selected course (shared with
 * the management page through `currentCourse.ts`), and the move-note action.
 */

import { useCallback, useEffect, useMemo, useRef, useState, type Dispatch, type SetStateAction } from 'react'
import type { CourseScope } from '../../components/CourseSwitcher'
import { apiService } from '../../services/api'
import { captureError } from '../../lib/errors'
import type { HtmlNoteView } from '../HtmlNotes/types'
import { setCurrentCourseId, useCurrentCourseId } from './currentCourse'
import { useCourses } from './useCourses'

interface NoteSelection {
  selectedNoteId: string | null
  setSelectedNoteId: (noteId: string | null) => void
}

export type CourseScopeWithCourseOf = CourseScope & {
  /** The course a note belongs to, including a move that is still being saved. */
  courseOf: (note: HtmlNoteView) => string | null
  /** The course list has loaded successfully at least once. */
  coursesLoaded: boolean
}

export function useCourseScope(
  notes: HtmlNoteView[],
  setNotes: Dispatch<SetStateAction<HtmlNoteView[]>>,
  selection?: NoteSelection,
  beforeMove?: (noteId: string, move: () => Promise<void>) => Promise<void>,
): CourseScopeWithCourseOf {
  const [moveError, setMoveError] = useState<string | null>(null)
  const { courses, loading, loaded, refresh } = useCourses()
  const storedCourseId = useCurrentCourseId()

  // A deleted or foreign course id falls back to Uncategorized once the list is known.
  const currentCourseId = loading || courses.some((course) => course.id === storedCourseId) ? storedCourseId : null

  const selectedCourseRef = useRef<{ id: string; courseId: string | null } | null>(null)
  useEffect(() => {
    const selectedId = selection?.selectedNoteId ?? null
    if (!selectedId) {
      selectedCourseRef.current = null
      return
    }
    const selected = notes.find((n) => n.id === selectedId)
    if (!selected) return
    const courseId = selected.courseId ?? null
    const previous = selectedCourseRef.current
    selectedCourseRef.current = { id: selectedId, courseId }
    if (previous?.id === selectedId && previous.courseId !== courseId && courseId !== currentCourseId) {
      selection?.setSelectedNoteId(null)
    }
  }, [notes, selection, currentCourseId])

  const selectCourse = useCallback((courseId: string | null) => {
    setCurrentCourseId(courseId)
  }, [])

  const selectionRef = useRef(selection)
  selectionRef.current = selection
  const currentCourseRef = useRef(currentCourseId)
  currentCourseRef.current = currentCourseId
  const movingRef = useRef(new Map<string, string | null>())

  const courseOf = useCallback(
    (note: HtmlNoteView): string | null => {
      if (movingRef.current.has(note.id)) return movingRef.current.get(note.id) ?? null
      const courseId = note.courseId ?? null
      return courseId !== null && courses.some((course) => course.id === courseId) ? courseId : null
    },
    [courses],
  )

  const moveNote = useCallback(
    async (noteId: string, courseId: string | null): Promise<void> => {
      if (movingRef.current.has(noteId)) return
      const note = notes.find((n) => n.id === noteId)
      if (!note?.taskId) return
      movingRef.current.set(noteId, courseId)
      setMoveError(null)
      const move = async (): Promise<void> => {
        await apiService.moveNoteToCourse(note.taskId, courseId)
        // The server also takes the note out of its folder.
        setNotes((prev) => prev.map((n) => (n.id === noteId ? { ...n, courseId, folderId: null } : n)))
        const latestSelection = selectionRef.current
        if (latestSelection?.selectedNoteId === noteId && courseId !== currentCourseRef.current) {
          latestSelection.setSelectedNoteId(null)
        }
      }
      try {
        await (beforeMove ? beforeMove(noteId, move) : move())
      } catch (error) {
        setMoveError(captureError(error, 'note-move-course'))
      } finally {
        movingRef.current.delete(noteId)
      }
    },
    [notes, setNotes, beforeMove],
  )

  return useMemo(
    () => ({
      courses,
      loading,
      currentCourseId,
      onSelectCourse: selectCourse,
      onMoveNoteToCourse: moveNote,
      moveError,
      onDismissMoveError: () => setMoveError(null),
      refresh,
      courseOf,
      coursesLoaded: loaded,
    }),
    [courses, loading, currentCourseId, selectCourse, moveNote, moveError, refresh, courseOf, loaded],
  )
}
