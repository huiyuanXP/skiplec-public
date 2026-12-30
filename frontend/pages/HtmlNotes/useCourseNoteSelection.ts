import { useEffect, useRef, useState } from 'react'
import { loadNoteSortMode, sortNotes, type NoteSortMode } from '../../components/sidebarNotes'
import type { NoteFolder } from '../../services/api'
import type { HtmlNoteView } from './types'
import { lastNoteOfCourse, recordLastNoteOfCourse } from './noteRecents'

/**
 * The first note the sidebar shows for a course: pinned notes, then each expanded folder in order,
 * then the notes outside folders, every group in the sidebar's sort mode. Collapsed folders come
 * last, because their notes are hidden: they count only when the course has nothing else.
 */
function firstListedNote(
  notes: HtmlNoteView[],
  folders: NoteFolder[],
  courseId: string | null,
  sortMode: NoteSortMode,
): HtmlNoteView | undefined {
  const inCourse = notes.filter((note) => (note.courseId ?? null) === courseId)
  const courseFolders = folders.filter((folder) => (folder.course_id ?? null) === courseId)
  const folderIds = courseFolders.map((folder) => folder.id)
  const unpinned = inCourse.filter((note) => !note.pinned)
  const inFolders = (collapsed: boolean) =>
    courseFolders
      .filter((folder) => folder.is_collapsed === collapsed)
      .map((folder) => unpinned.filter((note) => note.folderId === folder.id))
  const groups = [
    inCourse.filter((note) => note.pinned),
    ...inFolders(false),
    unpinned.filter((note) => !note.folderId || !folderIds.includes(note.folderId)),
    ...inFolders(true),
  ]
  const first = groups.find((group) => group.length > 0)
  return first && sortNotes(first, sortMode)[0]
}

interface Options {
  notes: HtmlNoteView[]
  folders: NoteFolder[]
  /** The course the sidebar is scoped to. */
  courseId: string | null
  /** The course list and the folders have arrived, so the sidebar order is final. */
  ready: boolean
  /** The note list has loaded successfully at least once. */
  notesLoaded: boolean
  selectedNoteId: string | null
  /** A generating card is on screen instead of a note. */
  cardOpen: boolean
  courseOf: (note: HtmlNoteView) => string | null
  selectCourse: (courseId: string | null) => void
  /** Show this note, or the empty state for null, in place of what is open (a generating card included). */
  openNote: (noteId: string | null) => void
}

interface Settled {
  courseId: string | null
  noteId: string | null
}

/**
 * Keeps the open note and the sidebar course together, opening a course's last note when the course changes.
 * Returns true once the first choice is made, so a page with no open note is known to have none.
 */
export function useCourseNoteSelection({
  notes,
  folders,
  courseId,
  ready,
  notesLoaded,
  selectedNoteId,
  cardOpen,
  courseOf,
  selectCourse,
  openNote,
}: Options): boolean {
  const settledRef = useRef<Settled | null>(null)
  const [settled, setSettled] = useState(false)

  useEffect(() => {
    if (!ready) return
    if (notes.length === 0) {
      // Without any note only a card can be on screen: a course change closes it. The first note to arrive still opens by the rule.
      const settled = settledRef.current
      if (cardOpen && settled && settled.courseId !== courseId) openNote(null)
      settledRef.current = cardOpen ? { courseId, noteId: null } : null
      if (notesLoaded || cardOpen) setSettled(true)
      return
    }
    if (selectedNoteId && !notes.some((note) => note.id === selectedNoteId)) return
    // The choice and the open note land in one render, so callers never see a settled page without its note.
    setSettled(true)
    const selected = selectedNoteId ? notes.find((note) => note.id === selectedNoteId) : undefined
    const settled = settledRef.current

    if (selected && (!settled || settled.noteId !== selected.id)) {
      const noteCourseId = courseOf(selected)
      if (noteCourseId !== courseId) selectCourse(noteCourseId)
      settledRef.current = { courseId: noteCourseId, noteId: selected.id }
      return
    }

    const courseChanged = !settled || settled.courseId !== courseId
    if (!courseChanged) {
      settledRef.current = { courseId, noteId: selectedNoteId }
      return
    }

    if (selected && (selected.courseId ?? null) === courseId) {
      settledRef.current = { courseId, noteId: selected.id }
      return
    }
    if (!settled && cardOpen) {
      settledRef.current = { courseId, noteId: selectedNoteId }
      return
    }

    const target = lastNoteOfCourse(notes, courseId) ?? firstListedNote(notes, folders, courseId, loadNoteSortMode())
    openNote(target?.id ?? null)
    settledRef.current = { courseId, noteId: target?.id ?? null }
  }, [ready, notes, notesLoaded, folders, courseId, selectedNoteId, cardOpen, courseOf, selectCourse, openNote])

  useEffect(() => {
    if (!ready || cardOpen || !selectedNoteId) return
    const note = notes.find((entry) => entry.id === selectedNoteId)
    if (!note || (note.courseId ?? null) !== courseId) return
    recordLastNoteOfCourse(notes, courseId, note.taskId)
  }, [ready, cardOpen, selectedNoteId, notes, courseId])

  return settled
}
