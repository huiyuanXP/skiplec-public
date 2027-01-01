import { ApiError, type ApiClient } from './client'

export type KnowledgeKind = 'memory' | 'concept' | 'procedure' | 'design'
/** low explains in detail, partial gives the summary, mastered highlights only when review is due; mastery.py owns the thresholds. */
export type MasteryLevel = 'low' | 'partial' | 'mastered'
export type KnowledgeErrorCause = 'structural_gap' | 'misunderstanding' | 'application_error' | 'metacognitive_error'

export interface KnowledgeSuggestion {
  id: string
  term: string
  kind: KnowledgeKind
  definition: string
  aliases: string[]
  source_url: string | null
  definition_source: 'note' | 'wikipedia' | 'user'
}

export type SuggestionDecision = 'accept' | 'ignore' | 'restore'

export interface SuggestionDecisionResult {
  suggestion_id: string
  state: 'accepted' | 'ignored' | 'suggested'
  point: KnowledgePoint | null
}

export interface KnowledgePoint extends Pick<KnowledgeSuggestion, 'id' | 'term' | 'kind' | 'definition'> {
  aliases?: string[]
  source_url?: string | null
  definition_source?: KnowledgeSuggestion['definition_source']
  source_task_id: string | null
  course_id?: string | null
  /** Changes with the term, kind, definition or course; an edit sends the one it started from. */
  version: string
  /** 0-100; 100 means mastered. */
  mastery: number
  mastery_level: MasteryLevel
  mastery_source: 'computed' | 'manual'
  /** True while the point is unmastered or its review is due; only then does the note body highlight it. */
  needs_attention: boolean
  review_step: number
  next_review_at: string | null
  created_at: string
  updated_at: string
}

export interface KnowledgeAnswer {
  id: string
  question_type: 'choice' | 'numeric' | 'open'
  stem: string
  expected_answer: string
  user_answer: string
  correct: boolean
  grade: 'again' | 'hard' | 'good' | 'easy'
  error_cause: KnowledgeErrorCause | null
  task_id: string | null
  source_sentence: string | null
  source_start: number | null
  source_end: number | null
  answered_at: string
  counts_toward_mastery: boolean
  voided_at?: string | null
}

/** An answer listed with the point it belongs to. */
export interface LoggedAnswer extends KnowledgeAnswer {
  point_id: string
  term: string
}

/** One field change of a point, stored as the values before and after the edit. */
export interface PointChangeSummary {
  change_id: string
  at: string
  writer_label: string | null
  by_user: boolean
  before: Record<string, string | null>
  after: Record<string, string | null>
  point_count: number
}

export interface KnowledgePointDetail extends KnowledgePoint {
  answers: KnowledgeAnswer[]
  answers_truncated: boolean
  explanation: PointExplanation | null
  explanation_unavailable: boolean
  /** True while an explanation is being written; a request with this response's explanation id as `replaces` waits for that writing. */
  explaining: boolean
  changes: PointChangeSummary[]
}

export interface PointExplanation {
  id: string
  text: string
  /** The first paragraph of the text. */
  summary: string
  created_at: string
  stale: boolean
  has_previous: boolean
}

export interface MasteryState {
  mastery: number
  mastery_source: KnowledgePoint['mastery_source']
  reset_at: string | null
  review_step: number
  next_review_at: string | null
}

export interface MasteryUndo {
  before: MasteryState
  after: MasteryState
}

export interface PointNotes {
  notes: Array<{
    task_id: string
    title: string
    is_source: boolean
    count: number
    sections: Array<{ section_id: string | null; title: string; count: number }>
  }>
  truncated: boolean
  index_building: boolean
}

/** The columns of a point that note matching returns; the popover loads the rest on demand. */
export interface KnowledgeMatchedPoint {
  id: string
  term: string
  kind: KnowledgeKind
  mastery: number
  /** True while the point is unmastered or its review is due; only then does the note body highlight it. */
  needs_attention: boolean
}

export interface KnowledgeMatch {
  point: KnowledgeMatchedPoint
  /** Offsets into the text that was sent for matching. */
  occurrences: Array<{ start: number; end: number }>
}

export interface KnowledgeMatchResult {
  /** Totals across all notes, including terms absent from the matched text. */
  point_count: number
  suggestion_count: number
  matches: KnowledgeMatch[]
  suggestions: Array<{ suggestion: KnowledgeSuggestion; occurrences: KnowledgeMatch['occurrences'] }>
}

export type ReviewGrade = 'again' | 'hard' | 'good' | 'easy'

export interface KnowledgeReview {
  id: string
  /** Null once the reviewed point has been purged from the trash. */
  point_id: string | null
  grade: ReviewGrade
  review_step: number
  reviewed_at: string
  next_review_at: string | null
}

/** One card presented by a review session; `review_id` makes its grade submission idempotent. */
export interface ReviewCard {
  review_id: string
  card_version: string
  point: KnowledgePoint
  /** True for a never-scheduled point introduced today; false for a scheduled review. */
  is_new: boolean
}

export interface ReviewDue {
  items: ReviewCard[]
  course_id: string | null
  limit: number
}

export interface ReviewOutcome {
  review_id: string
  point: KnowledgePoint
  review: KnowledgeReview
  created: boolean
}

export interface ReviewDay {
  /** Local date in the requested timezone, `YYYY-MM-DD`. */
  date: string
  count: number
}

export interface ReviewStats {
  timezone: string
  today: string
  current_streak: number
  longest_streak: number
  total_reviews: number
  days: ReviewDay[]
}

export interface ImportCardRow {
  line: number
  term: string
  definition: string
  tags: string
  status: 'new' | 'kept' | 'trashed' | 'update' | 'restore' | 'duplicate'
  course?: string | null
  kind?: KnowledgeKind | null
}

export interface ImportCardError {
  line: number
  message: string
}

export interface ImportPlan {
  plan_version: string
  course_id: string
  total_rows: number
  new_rows: number
  update_rows: number
  restore_rows: number
  kept_rows: number
  trashed_rows: number
  duplicate_rows: number
  error_rows: number
  rows: ImportCardRow[]
  errors: ImportCardError[]
  unknown_courses?: string[]
}

/** What an import does with a term the user already has. */
export type ImportOnExisting = 'keep' | 'update'

type ImportCardsInput = {
  courseId?: string
  file: File
  onExisting?: ImportOnExisting
} & (
  | { commit?: false; importId?: string }
  | { commit: true; importId: string; planVersion: string }
)

export interface ImportResult {
  plan: ImportPlan
  created: number
  updated: number
  imported: number
}

/** The server rejects longer text with a 422; clients check against it before sending. */
export const MAX_KNOWLEDGE_MATCH_CHARS = 500_000

/** One row of the point table; the full definition comes from `getKnowledgePoint`. */
export interface KnowledgePointListItem {
  id: string
  term: string
  kind: KnowledgeKind
  definition_excerpt: string
  mastery: number
  mastery_source: 'computed' | 'manual'
  needs_attention: boolean
  review_step: number
  next_review_at: string | null
  last_answered_at: string | null
  updated_at: string
  course_id: string | null
}

export interface KnowledgePointPage {
  items: KnowledgePointListItem[]
  /** Points matching the filters across all pages. */
  total: number
  limit: number
  offset: number
}

export type KnowledgePointSort = 'term' | 'mastery' | 'next_review' | 'last_answered'

export interface KnowledgePointQuery {
  /** Substring of the term or definition. */
  q?: string
  kind?: KnowledgeKind
  minMastery?: number
  maxMastery?: number
  /** Only points whose review is due. */
  due?: boolean
  /** Course id, or `none` for points without a course. */
  courseId?: string
  sort?: KnowledgePointSort
  descending?: boolean
  limit?: number
  offset?: number
}

export interface KnowledgePointDraft {
  term: string
  kind?: KnowledgeKind
  definition?: string
  course_id?: string | null
}

/** Why a create or edit was refused, with the point that holds the term or its latest content. */
export interface PointConflict {
  reason: 'term_exists' | 'term_in_trash' | 'version_changed' | 'in_trash'
  point: KnowledgePoint
}

export function pointConflict(error: unknown): PointConflict | null {
  if (!(error instanceof ApiError) || error.statusCode !== 409) return null
  const { reason, point } = (error.detail ?? {}) as Partial<PointConflict>
  return reason && point ? { reason, point } : null
}

export type UndoConflictReason = 'term_taken' | 'target_missing' | 'merged_again' | 'relation_cycle'

const UNDO_CONFLICT_REASONS: readonly UndoConflictReason[] = [
  'term_taken',
  'target_missing',
  'merged_again',
  'relation_cycle',
]

/** Why undoing an edit, bulk change or merge was refused; `null` for other failures. */
export function undoConflictReason(error: unknown): UndoConflictReason | null {
  if (!(error instanceof ApiError) || error.statusCode !== 409) return null
  const reason = ((error.detail ?? {}) as { reason?: unknown }).reason
  return UNDO_CONFLICT_REASONS.find((known) => known === reason) ?? null
}

export interface ChangeUndoResult {
  kind: 'edit' | 'merge'
  change_id: string | null
  restored: string[]
  changed: string[]
  missing: string[]
}

export function knowledgeConflictCode(error: unknown): string | undefined {
  if (!(error instanceof ApiError) || error.statusCode !== 409) return
  const code = (error.detail as { code?: unknown } | null)?.code
  return typeof code === 'string' ? code : undefined
}

/** The points a knowledge point requires; dependencies only, no display order. */
export interface KnowledgePrerequisites {
  point_id: string
  prerequisite_ids: string[]
}

/** `prerequisite`: `to` requires `from`. `contains`: `from` is the whole. `similar` has no direction. */
export type RelationKind = 'prerequisite' | 'contains' | 'similar'
export type RelationSource = 'manual' | 'model'
export const RELATION_KINDS: readonly RelationKind[] = ['prerequisite', 'contains', 'similar']

export interface RelationRef {
  kind: RelationKind
  from_id: string
  to_id: string
}

export interface RelationEnd {
  id: string
  term: string
}

/** An accepted relation of a point; a manual one has no confidence or quote. */
export interface PointRelation {
  kind: RelationKind
  from: RelationEnd
  to: RelationEnd
  source: RelationSource
  /** 0-100. */
  confidence: number | null
  quote: string | null
  quote_task_id: string | null
}

export interface PointRelations {
  point_id: string
  relations: PointRelation[]
}

export type RelationBlockedReason = 'cycle' | 'too_many_prerequisites'

/** A decision on a suggestion; `version` names the evidence the reader saw. */
export interface RelationDecisionRef extends RelationRef {
  version: string
}

export interface RelationDecisions {
  accepted: RelationRef[]
  rejected: RelationRef[]
  /** Still pending: accepting them would break the prerequisite graph. */
  blocked: Array<RelationRef & { reason: RelationBlockedReason }>
  /**
   * Nothing was decided: decided elsewhere, an end is gone, or a newer search replaced the
   * evidence (such a suggestion stays pending under its new version).
   */
  stale: RelationRef[]
}

export interface SavedPrerequisites extends KnowledgePrerequisites {
  /** The Trash entries of the prerequisites this save removed. */
  trash_ids: string[]
}

/** The server takes at most this many relations in each of `accept` and `reject`. */
export const MAX_RELATION_DECISIONS = 200

const STALE_PREREQUISITES_DETAIL = 'The prerequisites changed since they were loaded'

/** The prerequisites changed after they were loaded; read them again before saving. */
export class StalePrerequisitesError extends Error {
  constructor() {
    super(STALE_PREREQUISITES_DETAIL)
    this.name = 'StalePrerequisitesError'
  }
}

function pointListParams(query: KnowledgePointQuery): string {
  const params = new URLSearchParams()
  if (query.q) params.set('q', query.q)
  if (query.kind) params.set('kind', query.kind)
  if (query.minMastery !== undefined) params.set('min_mastery', String(query.minMastery))
  if (query.maxMastery !== undefined) params.set('max_mastery', String(query.maxMastery))
  if (query.due) params.set('due', 'true')
  if (query.courseId) params.set('course_id', query.courseId)
  if (query.sort) params.set('sort', query.sort)
  if (query.descending) params.set('descending', 'true')
  if (query.limit !== undefined) params.set('limit', String(query.limit))
  if (query.offset !== undefined) params.set('offset', String(query.offset))
  const text = params.toString()
  return text ? `?${text}` : ''
}

export function registerKnowledgeApi(api: ApiClient) {
  return {
    /** One page of the user's points with the total number of matches. */
    listKnowledgePoints(query: KnowledgePointQuery = {}, options: RequestInit = {}): Promise<KnowledgePointPage> {
      return api.get(`/knowledge/points${pointListParams(query)}`, options)
    },

    /**
     * Adds a point; a held term is refused (see `pointConflict`). Repeating a `submission_id`
     * with the same content returns the point that submission created.
     */
    createKnowledgePoint(
      draft: KnowledgePointDraft & { submission_id?: string; source_task_id?: string | null },
    ): Promise<KnowledgePoint> {
      return api.post('/knowledge/points', draft)
    },

    /**
     * Edits term, kind, definition or course; refused when `base_version` is stale, the term is
     * held or the point is in Trash. `change_id` names the recorded change for Undo.
     */
    updateKnowledgePoint(
      pointId: string,
      changes: Partial<KnowledgePointDraft> & { base_version: string },
    ): Promise<KnowledgePoint & { change_id: string | null }> {
      return api.patch(`/knowledge/points/${encodeURIComponent(pointId)}`, changes)
    },

    deleteKnowledgePoint(pointId: string): Promise<{ success: boolean }> {
      return api.deleteRequest(`/knowledge/points/${encodeURIComponent(pointId)}`)
    },

    /** Moves the valid ids to Trash and reports the ids that were already gone as missing. */
    deleteKnowledgePoints(ids: string[]): Promise<{ deleted: string[]; missing: string[] }> {
      return api.post('/knowledge/points/bulk-delete', { ids })
    },

    /** Restores the ids that are still in Trash and reports the rest as missing. */
    restoreKnowledgePoints(ids: string[]): Promise<{ restored: string[]; missing: string[] }> {
      return api.post('/knowledge/points/bulk-restore', { ids })
    },

    /** Applies the same kind or course to the valid ids and reports the rest as missing. */
    bulkUpdateKnowledgePoints(
      ids: string[],
      changes: { kind?: KnowledgeKind; course_id?: string | null },
    ): Promise<{ change_id: string | null; updated: string[]; missing: string[] }> {
      return api.post('/knowledge/points/bulk-update', { ids, ...changes })
    },

    /**
     * Folds `sourceId` into `targetId`; 409 when the merge would close a cycle of relations.
     * `change_id` names the merge record for Undo.
     */
    mergeKnowledgePoints(
      targetId: string,
      sourceId: string,
    ): Promise<KnowledgePoint & { change_id: string | null }> {
      return api.post(`/knowledge/points/${encodeURIComponent(targetId)}/merge`, { source_id: sourceId })
    },

    /** Undoes a recorded edit, bulk change or merge; 404 when it was undone or is over 7 days old. */
    undoKnowledgeChange(changeId: string): Promise<ChangeUndoResult> {
      return api.post(`/knowledge/changes/${encodeURIComponent(changeId)}/undo`)
    },

    /** Exports every point (`null`) or the listed ids as CSV; reports ids already gone as missing. */
    exportKnowledgePoints(ids: string[] | null): Promise<{
      filename: string
      content: string
      count: number
      missing: string[]
    }> {
      return api.post('/knowledge/export', { ids })
    },

    /** Lists answers of active points, newest first, including voided ones; the server defaults `wrongOnly` to true. */
    listKnowledgeAnswers(
      query: { pointId?: string; wrongOnly?: boolean; limit?: number; offset?: number } = {},
      options: RequestInit = {},
    ): Promise<{ items: LoggedAnswer[]; total: number }> {
      const params = new URLSearchParams()
      if (query.pointId) params.set('point_id', query.pointId)
      if (query.wrongOnly !== undefined) params.set('wrong_only', String(query.wrongOnly))
      if (query.limit !== undefined) params.set('limit', String(query.limit))
      if (query.offset !== undefined) params.set('offset', String(query.offset))
      const text = params.toString()
      return api.get(`/knowledge/answers${text ? `?${text}` : ''}`, options)
    },

    /** Voids an answer or counts it toward mastery again; `voided` in the result is the current state. */
    voidKnowledgeAnswer(
      pointId: string,
      answerId: string,
      voided = true,
    ): Promise<{ point: KnowledgePoint; answer_id: string; voided: boolean }> {
      return api.post(
        `/knowledge/points/${encodeURIComponent(pointId)}/answers/${encodeURIComponent(answerId)}/void`,
        { voided },
      )
    },

    matchKnowledgeText(
      text: string,
      { taskId, ...options }: RequestInit & { taskId: string },
    ): Promise<KnowledgeMatchResult> {
      return api.post('/knowledge/match', { text, task_id: taskId }, options)
    },

    scanNoteSuggestions(
      taskId: string,
      { changed, enable }: { changed: boolean; enable?: boolean },
      signal: AbortSignal,
    ): Promise<{ state: 'idle' | 'running' | 'off'; job_id: string | null; error?: string | null }> {
      const body = enable ? { changed, enable: true } : { changed }
      return api.post(`/knowledge/notes/${encodeURIComponent(taskId)}/suggestions`, body, { signal })
    },

    decideKnowledgeSuggestion(id: string, decision: SuggestionDecision): Promise<SuggestionDecisionResult> {
      return api.post(`/knowledge/suggestions/${encodeURIComponent(id)}/decision`, { decision })
    },

    getKnowledgePoint(pointId: string): Promise<KnowledgePointDetail> {
      return api.get(`/knowledge/points/${encodeURIComponent(pointId)}`)
    },

    listPointNotes(pointId: string, options: RequestInit = {}): Promise<PointNotes> {
      return api.get(`/knowledge-map/points/${encodeURIComponent(pointId)}/notes`, options)
    },

    explainKnowledgePoint(
      pointId: string,
      input: { replaces: string | null; task_id?: string | null; language?: 'en' | 'zh' },
    ): Promise<PointExplanation> {
      return api.post(`/knowledge/points/${encodeURIComponent(pointId)}/explanation`, input)
    },

    restoreKnowledgeExplanation(pointId: string, replaces: string): Promise<PointExplanation> {
      return api.post(`/knowledge/points/${encodeURIComponent(pointId)}/explanation/restore`, { replaces })
    },

    undoKnowledgeMastery(pointId: string, undo: MasteryUndo): Promise<KnowledgePoint> {
      return api.post(`/knowledge/points/${encodeURIComponent(pointId)}/mastery/undo`, undo)
    },

    setKnowledgeMastery(pointId: string, action: 'mark_mastered' | 'reset'): Promise<KnowledgePoint & { undo: MasteryUndo }> {
      return api.post(`/knowledge/points/${encodeURIComponent(pointId)}/mastery`, { action })
    },

    getKnowledgePrerequisites(pointId: string): Promise<KnowledgePrerequisites> {
      return api.get(`/knowledge/points/${encodeURIComponent(pointId)}/prerequisites`)
    },

    /**
     * Replace the set loaded as `baseIds`. Repeating the same request after a lost response is safe:
     * if the requested set is already stored, the server returns the Trash ids for Undo again.
     * A set matching neither the base nor the request raises `StalePrerequisitesError`.
     * The server answers 422 for a self-loop, 404 for an unknown point and 409 for a cycle.
     */
    async setKnowledgePrerequisites(
      pointId: string,
      prerequisiteIds: string[],
      baseIds: string[],
    ): Promise<SavedPrerequisites> {
      try {
        return await api.put(`/knowledge/points/${encodeURIComponent(pointId)}/prerequisites`, {
          prerequisite_ids: prerequisiteIds,
          base_prerequisite_ids: baseIds,
        })
      } catch (error) {
        if (error instanceof ApiError && error.statusCode === 409 && error.detail === STALE_PREREQUISITES_DETAIL) {
          throw new StalePrerequisitesError()
        }
        throw error
      }
    },

    /** Accepted relations with the point at either end. */
    listPointRelations(pointId: string, options: RequestInit = {}): Promise<PointRelations> {
      return api.get(`/knowledge/points/${encodeURIComponent(pointId)}/relations`, options)
    },

    /** Moves one accepted relation to Trash; 404 when it is not there. */
    deleteRelation({ kind, from_id, to_id }: RelationRef): Promise<{ deleted: boolean; trash_id: string }> {
      const path = [kind, from_id, to_id].map(encodeURIComponent).join('/')
      return api.deleteRequest(`/knowledge/relations/${path}`)
    },

    /** Accepts and rejects pending suggestions, each on its own. */
    decideRelations(decisions: {
      accept: RelationDecisionRef[]
      reject: RelationDecisionRef[]
    }): Promise<RelationDecisions> {
      return api.post('/knowledge/relations/decisions', decisions)
    },

    /** Due cards followed by today's new cards; `timeZone` sets the local day for the new-card limit. */
    getDueReviews(
      courseId?: string,
      limit = 50,
      timeZone?: string,
      options: RequestInit = {},
    ): Promise<ReviewDue> {
      const params = new URLSearchParams()
      if (courseId) params.set('course_id', courseId)
      if (limit !== 50) params.set('limit', String(limit))
      if (timeZone) params.set('tz', timeZone)
      const query = params.toString()
      return api.get(`/knowledge/reviews/due${query ? `?${query}` : ''}`, options)
    },

    /** Grades one presented card; repeating the same `reviewId` returns the stored result. */
    gradeReview(
      reviewId: string,
      pointId: string,
      grade: ReviewGrade,
      cardVersion: string,
      tz: string,
    ): Promise<ReviewOutcome> {
      return api.post(`/knowledge/reviews/${encodeURIComponent(reviewId)}/grade`, {
        point_id: pointId,
        grade,
        card_version: cardVersion,
        tz,
      })
    },

    /** Daily review counts for the last 365 local days in `tz` and the streaks they imply. */
    getReviewStats(tz: string): Promise<ReviewStats> {
      return api.get(`/knowledge/reviews/stats?tz=${encodeURIComponent(tz)}`)
    },

    /** Previews or commits a CSV / Anki text card file, with an optional course. */
    importKnowledgeCards(input: ImportCardsInput): Promise<ImportResult> {
      const form = new FormData()
      form.append('file', input.file)
      if (input.courseId) form.append('course_id', input.courseId)
      form.append('commit', input.commit ? 'true' : 'false')
      form.append('on_existing', input.onExisting ?? 'keep')
      if (input.importId) form.append('import_id', input.importId)
      if (input.commit) form.append('plan_version', input.planVersion)
      return api.postForm('/knowledge/import', form)
    },
  }
}
