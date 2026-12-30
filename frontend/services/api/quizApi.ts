import type { ApiClient } from './client'

/** Quick Check: the questions at the end of a chapter. The server holds the answer keys and grades. */

export interface QuizExample {
  stem: string
  steps: Array<{ step: string; reason: string }>
  answer: string
}

/** How a question was closed; the server sends it only once the question is answered or revealed. */
export interface QuizResult {
  user_answer: string | null
  correct: boolean | null
  reason: string | null
  error_cause: string | null
  feedback: string
  expected_answer: string
  explanation: string
  key_points: string[]
  source_sentence: string
  source_start: number
  source_end: number
  answered_at: string | null
  revealed_at: string | null
}

export interface QuizQuestion {
  id: string
  position: number
  stage: 'completion' | 'variation'
  question_type: 'choice' | 'numeric' | 'open'
  stem: string
  options: Array<{ label: string; text: string }>
  multiple: boolean
  decimals: number | null
  /** The unit of a numeric answer; the learner may type the number with or without it. */
  unit: string | null
  status: 'open' | 'answered' | 'revealed'
  result: QuizResult | null
}

export interface QuizSet {
  id: string
  chapter_index: number
  chapter_title: string
  /** The chapter's text has changed since the questions were written. */
  stale: boolean
  created_at: string
  model: string
  /** Questions the model wrote that did not pass the server’s checks and were left out. */
  dropped: number
  example: QuizExample | null
  questions: QuizQuestion[]
}

export interface QuizAnswerResult {
  question: QuizQuestion
  mastery: { point_id: string; term: string; before: number; after: number } | null
  /** The question restates one already answered correctly, so it does not count again. */
  restated: boolean
}

export function registerQuizApi(api: ApiClient) {
  const question = (questionId: string) => `/quiz/questions/${encodeURIComponent(questionId)}`
  return {
    /** The current set of each chapter of a note. */
    getQuiz(taskId: string, options: RequestInit = {}): Promise<{ task_id: string; chapters: QuizSet[] }> {
      return api.get(`/quiz/notes/${encodeURIComponent(taskId)}`, options)
    },

    /**
     * Writes a set of questions for a chapter. `replaces` names the set the reader sees; when the
     * chapter's current set is another one, the server returns that one instead of writing.
     */
    createQuizSet(
      taskId: string,
      chapterIndex: number,
      body: { replaces: string | null; note_digest: string; chapter_count: number },
      options: RequestInit = {},
    ): Promise<QuizSet> {
      return api.post(`/quiz/notes/${encodeURIComponent(taskId)}/chapters/${chapterIndex}/sets`, body, options)
    },

    /** Choice answers are comma-separated option labels ("A" or "A,C"). */
    answerQuizQuestion(questionId: string, answer: string, options: RequestInit = {}): Promise<QuizAnswerResult> {
      return api.post(`${question(questionId)}/answer`, { answer }, options)
    },

    revealQuizQuestion(questionId: string, options: RequestInit = {}): Promise<{ question: QuizQuestion }> {
      return api.post(`${question(questionId)}/reveal`, undefined, options)
    },
  }
}
