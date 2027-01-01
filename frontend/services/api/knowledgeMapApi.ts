import type { ApiClient } from './client'
import type {
  KnowledgeKind,
  KnowledgeSuggestion,
  RelationBlockedReason,
  RelationEnd,
  RelationKind,
  RelationSource,
} from './knowledgeApi'

/** A heading of the note that holds knowledge points; `id` is the reader's `sec=` slug. */
export interface MapSection {
  id: string
  title: string
  level: number
  parent_id: string | null
}

/** Where a point appears: a note, its section (null = before the first heading), a count. */
export interface MapOccurrence {
  task_id: string
  section_id: string | null
  count: number
}

/** The earliest earlier note of the course where a point already appeared. */
export interface MapLearnedIn {
  task_id: string
  title: string
  section_id: string | null
}

export interface MapPoint {
  id: string
  term: string
  kind: KnowledgeKind
  mastery: number
  needs_attention: boolean
}

/** `new`: first met in this note; `reviewed`: met in an earlier note; `unmet`: a prerequisite not met anywhere yet. */
export type NotePointStatus = 'new' | 'reviewed' | 'unmet'

export interface NoteMapPoint extends MapPoint {
  definition: string
  definition_source: KnowledgeSuggestion['definition_source']
  source_url: string | null
  in_note: boolean
  status: NotePointStatus
  occurrences: MapOccurrence[]
  learned_in: MapLearnedIn | null
}

export interface NoteMapSuggestion extends KnowledgeSuggestion {
  occurrences: MapOccurrence[]
}

/** A relation between two points of a map; the direction follows `RelationKind`. */
export interface MapEdge {
  from_id: string
  to_id: string
  kind: RelationKind
  source: RelationSource
  /** 0-100; null for a manual relation. */
  confidence: number | null
}

/** `to_id` requires `from_id`: the arrow points from prerequisite course to dependent course. */
export interface CourseEdge {
  from_id: string
  to_id: string
}

export interface NoteMap {
  task_id: string
  title: string
  course_id: string | null
  sections: MapSection[]
  points: NoteMapPoint[]
  /** Pending suggestions marked in the note, in order of first appearance. */
  suggestions: NoteMapSuggestion[]
  suggestions_enabled: boolean
  edges: MapEdge[]
  earlier_truncated: boolean
}

export interface CourseMapNote {
  task_id: string
  title: string
  point_count: number
}

export interface CourseMapPoint extends MapPoint {
  first_task_id: string
  occurrences: MapOccurrence[]
}

export interface CourseMap {
  course_id: string
  name: string
  notes: CourseMapNote[]
  points: CourseMapPoint[]
  edges: MapEdge[]
  notes_truncated: boolean
}

export interface GlobalMapCourse {
  id: string
  name: string
  note_count: number
  prerequisite_ids: string[]
}

export interface GlobalMap {
  courses: GlobalMapCourse[]
  edges: CourseEdge[]
  uncategorized_note_count: number
}

/** What a relation search reads: one note, or every note of a course. */
export interface RelationScope {
  scope_type: 'note' | 'course'
  scope_id: string
}

/** A relation the model proposed and the user has not decided on. */
export interface RelationSuggestion {
  kind: RelationKind
  from: RelationEnd
  to: RelationEnd
  /** 0-100. */
  confidence: number
  /** The sentence of the note that supports it. */
  quote: string
  note: { task_id: string; title: string }
  /** Why it cannot be accepted as things stand. */
  blocked_reason: RelationBlockedReason | null
  /** Fingerprint of the evidence; a decision sends it back. */
  version: string
}

export interface RelationSuggestions {
  /** Most confident first. */
  suggestions: RelationSuggestion[]
  running_task_id: string | null
}

export interface RelationSearchStart {
  task_id: string
  status: string
  /** True when a search of this scope was already in flight and its task was returned. */
  existing: boolean
}

export function registerKnowledgeMapApi(api: ApiClient) {
  return {
    getNoteMap(taskId: string, options: RequestInit = {}): Promise<NoteMap> {
      return api.get(`/knowledge-map/notes/${encodeURIComponent(taskId)}`, options)
    },

    getCourseMap(courseId: string, options: RequestInit = {}): Promise<CourseMap> {
      return api.get(`/knowledge-map/courses/${encodeURIComponent(courseId)}`, options)
    },

    getGlobalMap(options: RequestInit = {}): Promise<GlobalMap> {
      return api.get('/knowledge-map/global', options)
    },

    /** Queues a model search for relations; 402 without balance, 404 for an unknown note or course. */
    startRelationSearch(scope: RelationScope): Promise<RelationSearchStart> {
      return api.post('/knowledge-map/relation-searches', scope)
    },

    /** The pending suggestions of a scope and the search still running for it. */
    listRelationSuggestions(scope: RelationScope, options: RequestInit = {}): Promise<RelationSuggestions> {
      const query = new URLSearchParams({ scope_type: scope.scope_type, scope_id: scope.scope_id })
      return api.get(`/knowledge-map/relation-suggestions?${query}`, options)
    },
  }
}
