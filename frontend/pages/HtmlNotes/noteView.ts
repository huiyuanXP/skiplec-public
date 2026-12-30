import type { HtmlNoteItem } from '../../services/api'
import type { HtmlNoteView, NoteType } from './types'

/** The sidebar's view of one note-list entry returned by the server. */
export function noteViewFromItem(item: HtmlNoteItem): HtmlNoteView {
  const modifiedAt = new Date(item.mtime * 1000)
  return {
    id: item.task_id,
    title: item.display_name || item.task_id,
    heading: item.heading,
    htmlContent: '',
    createdAt: item.created_at ? new Date(item.created_at * 1000) : modifiedAt,
    modifiedAt,
    pinned: item.pinned ?? false,
    hasRecording: true,
    hasSlides: true,
    hasSubtitle: false,
    taskId: item.task_id,
    fileName: item.file_name,
    noteType: (item.note_type || (item.file_name.endsWith('.md') ? 'markdown' : 'html')) as NoteType,
    folderId: item.folder_id ?? null,
    courseId: item.course_id ?? null,
    sharedSourceTaskId: item.shared_source_task_id ?? null,
  }
}
