import type { Course } from '../services/api'

/** What the notes sidebar needs to scope itself to one course. */
export interface CourseScope {
  courses: Course[]
  loading: boolean
  /** null = the default "Uncategorized" entry */
  currentCourseId: string | null
  onSelectCourse: (courseId: string | null) => void
  /** Moves a note into a course (null = Uncategorized); the note leaves its folder. */
  onMoveNoteToCourse: (noteId: string, courseId: string | null) => Promise<void>
  /** Message of the last failed move, null when there is none. */
  moveError?: string | null
  onDismissMoveError?: () => void
  /** Reloads the course list (after a course came back from the Trash). */
  refresh?: () => Promise<void>
}
