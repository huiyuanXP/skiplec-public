import type { ApiClient } from './client'

export type ProgressStatus = 'unread' | 'in_progress' | 'done'
export type ReviewStatus = 'none' | 'on_track' | 'at_risk' | 'due'

/** Completion of a parent over its children (chapters of a note, lessons of a course). */
export interface ProgressSummary {
  /** 0-1. */
  completion: number
  status: ProgressStatus
  /** True while no child has a real answer behind it. */
  to_verify: boolean
  total: number
  done: number
  started: number
  to_verify_count: number
}

export interface PointProgress {
  id: string
  term: string
  kind: 'memory' | 'concept' | 'procedure' | 'design'
  /** Stored mastery, 0-100. */
  mastery: number
  /** Mastery after forgetting: an overdue review lowers it. */
  effective_mastery: number
  /** True when a recorded answer (not a manual mark) stands behind the mastery. */
  verified: boolean
  mastery_source: 'computed' | 'manual'
  review: ReviewStatus
  next_review_at: string | null
}

export interface ChapterQuizSummary {
  total: number
  /** Questions answered or revealed. */
  closed: number
  correct: number
  /** True when the chapter's text changed since the current set was written. */
  stale: boolean
}

export interface ChapterProgress {
  index: number
  title: string
  /** 0-1: how much of the chapter was read. */
  read_fraction: number
  read_status: ProgressStatus
  /** 0-1: reading, mastery and quiz combined. */
  completion: number
  status: ProgressStatus
  to_verify: boolean
  mastery_score: number | null
  quiz_score: number | null
  due_count: number
  at_risk_count: number
  /** True when the learner marked this chapter complete by hand. */
  manual_complete: boolean
  /** The chapter's current quiz set; null when it has no questions. */
  quiz: ChapterQuizSummary | null
  points: PointProgress[]
}

export interface NoteProgress {
  task_id: string
  title: string
  /** The text the chapters were read from. */
  note_digest: string
  /** False until the reader reported on the note once; an unopened note has no chapters yet. */
  opened: boolean
  furthest_fraction: number
  summary: ProgressSummary
  chapters: ChapterProgress[]
  due_count: number
  at_risk_count: number
  review_queue: PointProgress[]
}

export interface PaperProgress {
  paper_id: string
  /** 0-1: the furthest fraction of the paper read. */
  read_fraction: number
  /** False until the reader reported on the paper once. */
  opened: boolean
}

export interface LessonProgress {
  task_id: string
  title: string
  opened: boolean
  last_read_at: string | null
  summary: ProgressSummary
  due_count: number
  at_risk_count: number
}

export interface QueuedPoint {
  task_id: string
  lesson_title: string
  point: PointProgress
}

export interface CourseProgress {
  id: string
  name: string
  summary: ProgressSummary
  lessons: LessonProgress[]
  due_count: number
  at_risk_count: number
  review_queue: QueuedPoint[]
  /** True when the course has more lessons than one report covers. */
  truncated: boolean
}

export interface CourseCardLesson {
  task_id: string
  title: string
  completion: number
  status: ProgressStatus
}

export interface CourseCard {
  id: string
  name: string
  summary: ProgressSummary
  lesson_count: number
  last_read: { task_id: string; title: string; completion: number; at: string } | null
  due_count: number
  at_risk_count: number
  lessons: CourseCardLesson[]
}

/** Unreported chapter readings measured on a previous version of the note's text. */
export interface EarlierReadingReport {
  note_digest: string
  chapter_count: number
  chapters: Array<{ index: number; read_fraction: number }>
}

/** What the reader reports: the furthest viewport bottom and, for chapters in view, how much was read. */
export interface ReadingReport extends EarlierReadingReport {
  furthest_fraction: number
  /** Unsent readings of earlier body versions, oldest first; the server applies them before this report's chapters. */
  earlier?: EarlierReadingReport[]
  /** Ask the server to re-derive chapter titles and knowledge-point links from the note. */
  relink?: boolean
}

/** Everything read of the note once the report is merged; the reader seeds its chapter status from it. */
export interface ReadingSaved {
  success: boolean
  furthest_fraction: number
  chapters: Array<{ index: number; read_fraction: number }>
  /** The text the returned chapters belong to. */
  note_digest: string
}

export function registerProgressApi(api: ApiClient) {
  return {
    reportReading(taskId: string, report: ReadingReport, options: RequestInit = {}): Promise<ReadingSaved> {
      return api.request(`/progress/notes/${encodeURIComponent(taskId)}/reading`, {
        ...options,
        method: 'PUT',
        body: JSON.stringify(report),
      })
    },

    /** Clears a note's reading progress and manual chapter completions; returns the refreshed progress. */
    resetReading(taskId: string): Promise<NoteProgress> {
      return api.post(`/progress/notes/${encodeURIComponent(taskId)}/reading/reset`)
    },

    /** Marks one chapter complete by hand or clears the mark; returns the refreshed note progress. */
    setChapterCompletion(
      taskId: string,
      chapterIndex: number,
      complete: boolean,
      noteDigest: string,
      chapterCount: number,
    ): Promise<NoteProgress> {
      return api.put(`/progress/notes/${encodeURIComponent(taskId)}/chapters/${chapterIndex}/completion`, {
        complete,
        note_digest: noteDigest,
        chapter_count: chapterCount,
      })
    },

    getNoteProgress(taskId: string): Promise<NoteProgress> {
      return api.get(`/progress/notes/${encodeURIComponent(taskId)}`)
    },

    getPaperProgress(paperId: string): Promise<PaperProgress> {
      return api.get(`/progress/papers/${encodeURIComponent(paperId)}`)
    },

    reportPaperReading(paperId: string, furthestFraction: number, init: RequestInit = {}): Promise<PaperProgress> {
      return api.request(`/progress/papers/${encodeURIComponent(paperId)}/reading`, {
        ...init,
        method: 'PUT',
        body: JSON.stringify({ furthest_fraction: furthestFraction }),
      })
    },

    getCourseProgress(courseId: string): Promise<CourseProgress> {
      return api.get(`/progress/courses/${encodeURIComponent(courseId)}`)
    },

    listCourseProgress(): Promise<CourseCard[]> {
      return api.get('/progress/courses')
    },
  }
}
