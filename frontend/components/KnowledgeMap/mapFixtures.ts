import type {
  CourseMap,
  GlobalMap,
  MapEdge,
  NoteMap,
  NoteMapPoint,
  NoteMapSuggestion,
  RelationSuggestion,
} from '../../services/api/knowledgeMapApi'

/** A prerequisite edge drawn by the user: `from` is required by `to`. */
export function requires(from_id: string, to_id: string): MapEdge {
  return { from_id, to_id, kind: 'prerequisite', source: 'manual', confidence: null }
}

export function notePoint(overrides: Partial<NoteMapPoint> & Pick<NoteMapPoint, 'id' | 'term'>): NoteMapPoint {
  return {
    kind: 'concept',
    mastery: 0,
    needs_attention: true,
    definition: '',
    definition_source: 'note',
    source_url: null,
    in_note: true,
    status: 'new',
    occurrences: [],
    learned_in: null,
    ...overrides,
  }
}

/** A pending suggestion on a note map. */
export function noteSuggestion(
  overrides: Partial<NoteMapSuggestion> & Pick<NoteMapSuggestion, 'id' | 'term'>,
): NoteMapSuggestion {
  return {
    kind: 'concept',
    definition: '',
    aliases: [],
    source_url: null,
    definition_source: 'note',
    occurrences: [],
    ...overrides,
  }
}

/** Lecture 2 of a course: Eigenvalue (new) and Matrix (met in lecture 1), with Field as a prerequisite never met. */
export function noteMapFixture(): NoteMap {
  return {
    task_id: 'task-2',
    title: 'Lecture 2',
    course_id: 'course-1',
    sections: [
      { id: 'spectra', title: 'Spectra', level: 2, parent_id: null },
      { id: 'eigenvalues', title: 'Eigenvalues', level: 3, parent_id: 'spectra' },
    ],
    points: [
      notePoint({
        id: 'p-eigen',
        term: 'Eigenvalue',
        occurrences: [{ task_id: 'task-2', section_id: 'eigenvalues', count: 2 }],
      }),
      notePoint({
        id: 'p-matrix',
        term: 'Matrix',
        mastery: 100,
        needs_attention: false,
        status: 'reviewed',
        occurrences: [{ task_id: 'task-2', section_id: 'spectra', count: 1 }],
        learned_in: { task_id: 'task-1', title: 'Lecture 1', section_id: 'matrices' },
      }),
      notePoint({
        id: 'p-vector',
        term: 'Vector',
        in_note: false,
        status: 'reviewed',
        learned_in: { task_id: 'task-1', title: 'Lecture 1', section_id: null },
      }),
      notePoint({ id: 'p-field', term: 'Field', in_note: false, status: 'unmet' }),
    ],
    edges: [requires('p-matrix', 'p-eigen'), requires('p-vector', 'p-matrix'), requires('p-field', 'p-eigen')],
    suggestions: [],
    suggestions_enabled: true,
    earlier_truncated: false,
  }
}

export function courseMapFixture(): CourseMap {
  const base = { kind: 'concept' as const, mastery: 40, needs_attention: true }
  return {
    course_id: 'course-1',
    name: 'Linear algebra',
    notes: [
      { task_id: 'task-1', title: 'Lecture 1', point_count: 2 },
      { task_id: 'task-2', title: 'Lecture 2', point_count: 2 },
    ],
    points: [
      {
        ...base,
        id: 'p-vector',
        term: 'Vector',
        first_task_id: 'task-1',
        occurrences: [{ task_id: 'task-1', section_id: 'vectors', count: 1 }],
      },
      {
        ...base,
        id: 'p-matrix',
        term: 'Matrix',
        first_task_id: 'task-1',
        occurrences: [
          { task_id: 'task-1', section_id: 'matrices', count: 1 },
          { task_id: 'task-2', section_id: 'spectra', count: 1 },
        ],
      },
      {
        ...base,
        id: 'p-eigen',
        term: 'Eigenvalue',
        first_task_id: 'task-2',
        occurrences: [{ task_id: 'task-2', section_id: 'eigenvalues', count: 2 }],
      },
    ],
    edges: [requires('p-vector', 'p-matrix'), requires('p-matrix', 'p-eigen')],
    notes_truncated: false,
  }
}

export function globalMapFixture(): GlobalMap {
  return {
    courses: [
      { id: 'calc', name: 'Calculus', note_count: 3, prerequisite_ids: [] },
      { id: 'la', name: 'Linear algebra', note_count: 2, prerequisite_ids: ['calc'] },
      { id: 'ml', name: 'Machine learning', note_count: 0, prerequisite_ids: ['la', 'calc'] },
      { id: 'art', name: 'Art history', note_count: 1, prerequisite_ids: [] },
    ],
    edges: [
      { from_id: 'calc', to_id: 'la' },
      { from_id: 'la', to_id: 'ml' },
      { from_id: 'calc', to_id: 'ml' },
    ],
    uncategorized_note_count: 0,
  }
}

/** Two suggestions waiting on the points of either fixture map. */
export function suggestionsFixture(): [RelationSuggestion, RelationSuggestion] {
  const base = { confidence: 61, quote: 'A vector is a row of a matrix.', blocked_reason: null, version: 'v1' }
  const note = { task_id: 'task-1', title: 'Lecture 1' }
  const vector = { id: 'p-vector', term: 'Vector' }
  return [
    { ...base, note, kind: 'contains', from: { id: 'p-matrix', term: 'Matrix' }, to: vector },
    { ...base, note, kind: 'similar', from: vector, to: { id: 'p-eigen', term: 'Eigenvalue' } },
  ]
}
