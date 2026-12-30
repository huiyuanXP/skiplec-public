/** Reading status of a note's chapters (its H2 sections), shared by the reader's progress views. */

/** The server tracks this many chapters (H2 sections) per note. */
export const MAX_CHAPTERS = 60
/** A chapter read up to this fraction counts as read; mirrors the completion model on the server. */
export const READ_DONE_AT = 0.9

export type ChapterReadStatus = 'unread' | 'in_progress' | 'done'

export function chapterReadStatus(read: number): ChapterReadStatus {
  if (read <= 0) return 'unread'
  return read >= READ_DONE_AT ? 'done' : 'in_progress'
}

/** Where a view reads the chapters' furthest reads from; the reader's progress store satisfies it. */
export interface ChapterReadSource {
  subscribe: (listener: () => void) => () => void
  get: () => { taskId: string | null; reads: number[] }
}

/** Reading progress of the note the outline or list card belongs to, in chapter order. */
export interface ChapterProgress {
  source: ChapterReadSource
  taskId: string
}

export type ProgressTranslate = (key: string, values?: Record<string, unknown>) => string

export function chapterTitleLabel(title: string, t: ProgressTranslate): string {
  return title.trim() || t('Full text')
}

/** One chapter's reading state in the outline's wording: Read, a percentage or Unread. */
export function chapterReadLabel(read: number, t: ProgressTranslate): string {
  const status = chapterReadStatus(read)
  if (status === 'done') return t('Read')
  if (status === 'in_progress') return t('{{percent}}%', { percent: Math.round(read * 100) })
  return t('Unread')
}

/** How many chapters reached the read-done threshold. */
export function completedReadChapters(reads: readonly number[]): number {
  return reads.filter((read) => chapterReadStatus(read) === 'done').length
}

/** The outline and list card summary of chapters read. */
export function readChaptersLabel(done: number, total: number, t: ProgressTranslate): string {
  return t('Read {{done}}/{{total}} chapters', { done, total })
}

/** The outline and list card summary of finished quizzes. */
export function quizCountLabel(done: number, total: number, t: ProgressTranslate): string {
  return t('Quizzes {{done}}/{{total}}', { done, total })
}

export function scoreLabel(score: number, total: number, t: ProgressTranslate): string {
  return t('Score {{score}}/{{total}}', { score, total })
}

export interface QuizCompletion {
  total: number
  closed: number
  stale?: boolean
}

/** A quiz counts as done when it has questions, none are stale and every question is settled. */
export function quizComplete(quiz: QuizCompletion | null | undefined): boolean {
  return Boolean(quiz && !quiz.stale && quiz.total > 0 && quiz.closed >= quiz.total)
}
