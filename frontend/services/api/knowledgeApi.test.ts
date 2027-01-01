import { describe, expect, it, vi } from 'vitest'
import { ApiError } from './client'
import { pointConflict, registerKnowledgeApi, StalePrerequisitesError, undoConflictReason } from './knowledgeApi'

function fakeClient() {
  return {
    get: vi.fn().mockResolvedValue({}),
    post: vi.fn().mockResolvedValue({}),
    put: vi.fn().mockResolvedValue({}),
    patch: vi.fn().mockResolvedValue({}),
    deleteRequest: vi.fn().mockResolvedValue({}),
  }
}

describe('knowledge API', () => {
  it('posts note text for matching and forwards request options', async () => {
    const client = fakeClient()
    const signal = new AbortController().signal

    await registerKnowledgeApi(client as never).matchKnowledgeText('Gradient descent', { taskId: 'n1', signal })

    expect(client.post).toHaveBeenCalledWith('/knowledge/match', { text: 'Gradient descent', task_id: 'n1' }, { signal })
  })

  it('starts a cancellable scan and sends decisions with encoded ids', async () => {
    const client = fakeClient()
    const api = registerKnowledgeApi(client as never)
    const signal = new AbortController().signal
    await api.scanNoteSuggestions('a/b', { changed: true }, signal)
    expect(client.post).toHaveBeenCalledWith('/knowledge/notes/a%2Fb/suggestions', { changed: true }, { signal })
    await api.decideKnowledgeSuggestion('s/1', 'restore')
    expect(client.post).toHaveBeenCalledWith('/knowledge/suggestions/s%2F1/decision', { decision: 'restore' })
  })

  it('sends enable only when turning automatic annotation on', async () => {
    const client = fakeClient()
    const api = registerKnowledgeApi(client as never)
    const signal = new AbortController().signal

    await api.scanNoteSuggestions('n1', { changed: true, enable: false }, signal)
    await api.scanNoteSuggestions('n1', { changed: false, enable: true }, signal)

    expect(client.post).toHaveBeenNthCalledWith(
      1, '/knowledge/notes/n1/suggestions', { changed: true }, { signal },
    )
    expect(client.post).toHaveBeenNthCalledWith(
      2, '/knowledge/notes/n1/suggestions', { changed: false, enable: true }, { signal },
    )
  })

  it('reads one point by encoded id', async () => {
    const client = fakeClient()

    await registerKnowledgeApi(client as never).getKnowledgePoint('a/b')

    expect(client.get).toHaveBeenCalledWith('/knowledge/points/a%2Fb')
  })

  it('loads note mentions and passes through cancellation', async () => {
    const client = fakeClient()
    const signal = new AbortController().signal
    await registerKnowledgeApi(client as never).listPointNotes('a/b', { signal })
    expect(client.get).toHaveBeenCalledWith('/knowledge-map/points/a%2Fb/notes', { signal })
  })

  it('identifies the version being replaced when generating or restoring', async () => {
    const client = fakeClient()
    const api = registerKnowledgeApi(client as never)
    await api.explainKnowledgePoint('a/b', { replaces: null, task_id: 'n1', language: 'zh' })
    await api.restoreKnowledgeExplanation('a/b', 'e2')
    expect(client.post).toHaveBeenCalledWith('/knowledge/points/a%2Fb/explanation', {
      replaces: null, task_id: 'n1', language: 'zh',
    })
    expect(client.post).toHaveBeenCalledWith('/knowledge/points/a%2Fb/explanation/restore', { replaces: 'e2' })
  })

  it('round-trips mastery timestamps at server precision', async () => {
    const client = fakeClient()
    const api = registerKnowledgeApi(client as never)
    const before = {
      mastery: 20, mastery_source: 'computed', review_step: 1, reset_at: null,
      next_review_at: '2026-12-15T00:00:00.123456Z',
    }
    const undo = { before, after: { ...before, mastery: 100, mastery_source: 'manual' } }
    client.post.mockResolvedValueOnce({ undo })
    const result = await api.setKnowledgeMastery('a/b', 'mark_mastered')
    await api.undoKnowledgeMastery('a/b', result.undo)
    expect(client.post).toHaveBeenCalledWith('/knowledge/points/a%2Fb/mastery/undo', undo)
  })

  it('posts the mastery override action', async () => {
    const client = fakeClient()

    await registerKnowledgeApi(client as never).setKnowledgeMastery('p1', 'mark_mastered')

    expect(client.post).toHaveBeenCalledWith('/knowledge/points/p1/mastery', { action: 'mark_mastered' })
  })

  it('reads and replaces the prerequisites of one point', async () => {
    const client = fakeClient()
    const api = registerKnowledgeApi(client as never)

    await api.getKnowledgePrerequisites('a/b')
    await api.setKnowledgePrerequisites('p1', ['p2', 'p3'], ['p2'])

    expect(client.get).toHaveBeenCalledWith('/knowledge/points/a%2Fb/prerequisites')
    expect(client.put).toHaveBeenCalledWith('/knowledge/points/p1/prerequisites', {
      prerequisite_ids: ['p2', 'p3'],
      base_prerequisite_ids: ['p2'],
    })
  })

  it('tells a stale prerequisite base apart from a cycle', async () => {
    const client = fakeClient()
    const api = registerKnowledgeApi(client as never)
    const stale = 'The prerequisites changed since they were loaded'
    const cycle = new ApiError('These prerequisites would create a cycle', 409, 'Conflict', 'These prerequisites would create a cycle')

    client.put.mockRejectedValueOnce(new ApiError(stale, 409, 'Conflict', stale)).mockRejectedValueOnce(cycle)

    await expect(api.setKnowledgePrerequisites('p1', [], [])).rejects.toBeInstanceOf(StalePrerequisitesError)
    await expect(api.setKnowledgePrerequisites('p1', [], [])).rejects.toBe(cycle)
  })

  it('lists, decides and deletes relations', async () => {
    const client = fakeClient()
    const api = registerKnowledgeApi(client as never)
    const relation = { kind: 'contains' as const, from_id: 'a/b', to_id: 'c', version: 'v1' }

    await api.listPointRelations('a/b')
    await api.decideRelations({ accept: [relation], reject: [] })
    await api.deleteRelation(relation)

    expect(client.get).toHaveBeenCalledWith('/knowledge/points/a%2Fb/relations', {})
    expect(client.post).toHaveBeenCalledWith('/knowledge/relations/decisions', { accept: [relation], reject: [] })
    expect(client.deleteRequest).toHaveBeenCalledWith('/knowledge/relations/contains/a%2Fb/c')
  })

  it('lists points with only the filters that are set, encoded as query parameters', async () => {
    const client = fakeClient()
    const api = registerKnowledgeApi(client as never)

    await api.listKnowledgePoints()
    await api.listKnowledgePoints({
      q: 'a&b',
      kind: 'procedure',
      minMastery: 1,
      maxMastery: 99,
      due: true,
      courseId: 'none',
      sort: 'mastery',
      descending: true,
      limit: 25,
      offset: 50,
    })

    expect(client.get).toHaveBeenNthCalledWith(1, '/knowledge/points', {})
    expect(client.get).toHaveBeenNthCalledWith(
      2,
      '/knowledge/points?q=a%26b&kind=procedure&min_mastery=1&max_mastery=99&due=true&course_id=none&sort=mastery&descending=true&limit=25&offset=50',
      {},
    )
  })

  it('creates, edits, deletes and merges points', async () => {
    const client = fakeClient()
    const api = registerKnowledgeApi(client as never)

    await api.createKnowledgePoint({ term: 'TLB', kind: 'memory', definition: 'Cache', submission_id: 's1', source_task_id: 'n1' })
    await api.updateKnowledgePoint('a/b', { base_version: 'v1', term: 'TLB cache' })
    await api.deleteKnowledgePoint('p1')
    await api.deleteKnowledgePoints(['p1', 'p2'])
    await api.mergeKnowledgePoints('keep', 'drop')

    expect(client.post).toHaveBeenCalledWith('/knowledge/points', {
      term: 'TLB',
      kind: 'memory',
      definition: 'Cache',
      submission_id: 's1',
      source_task_id: 'n1',
    })
    expect(client.patch).toHaveBeenCalledWith('/knowledge/points/a%2Fb', { base_version: 'v1', term: 'TLB cache' })
    expect(client.deleteRequest).toHaveBeenCalledWith('/knowledge/points/p1')
    expect(client.post).toHaveBeenCalledWith('/knowledge/points/bulk-delete', { ids: ['p1', 'p2'] })
    expect(client.post).toHaveBeenCalledWith('/knowledge/points/keep/merge', { source_id: 'drop' })
  })

  it('edits the course and bulk-changes, restores, undoes and exports points', async () => {
    const client = fakeClient()
    const api = registerKnowledgeApi(client as never)

    await api.updateKnowledgePoint('p1', { base_version: 'v1', course_id: null })
    await api.bulkUpdateKnowledgePoints(['p1', 'p2'], { kind: 'concept', course_id: null })
    await api.restoreKnowledgePoints(['p1', 'p3'])
    await api.undoKnowledgeChange('a/b')
    await api.exportKnowledgePoints(null)
    await api.exportKnowledgePoints(['p1'])

    expect(client.patch).toHaveBeenCalledWith('/knowledge/points/p1', { base_version: 'v1', course_id: null })
    expect(client.post).toHaveBeenCalledWith('/knowledge/points/bulk-update', {
      ids: ['p1', 'p2'],
      kind: 'concept',
      course_id: null,
    })
    expect(client.post).toHaveBeenCalledWith('/knowledge/points/bulk-restore', { ids: ['p1', 'p3'] })
    expect(client.post).toHaveBeenCalledWith('/knowledge/changes/a%2Fb/undo')
    expect(client.post).toHaveBeenCalledWith('/knowledge/export', { ids: null })
    expect(client.post).toHaveBeenCalledWith('/knowledge/export', { ids: ['p1'] })
  })

  it('lists answers with only the filters that are set and voids or recounts one', async () => {
    const client = fakeClient()
    const api = registerKnowledgeApi(client as never)

    await api.listKnowledgeAnswers()
    await api.listKnowledgeAnswers({ pointId: 'a/b', wrongOnly: true, limit: 20, offset: 40 })
    await api.listKnowledgeAnswers({ wrongOnly: false })
    await api.voidKnowledgeAnswer('a/b', 'r/1')
    await api.voidKnowledgeAnswer('a/b', 'r/1', false)

    expect(client.get).toHaveBeenNthCalledWith(1, '/knowledge/answers', {})
    expect(client.get).toHaveBeenNthCalledWith(
      2,
      '/knowledge/answers?point_id=a%2Fb&wrong_only=true&limit=20&offset=40',
      {},
    )
    expect(client.get).toHaveBeenNthCalledWith(3, '/knowledge/answers?wrong_only=false', {})
    expect(client.post).toHaveBeenCalledWith('/knowledge/points/a%2Fb/answers/r%2F1/void', { voided: true })
    expect(client.post).toHaveBeenCalledWith('/knowledge/points/a%2Fb/answers/r%2F1/void', { voided: false })
  })
})

describe('pointConflict', () => {
  const point = { id: 'p1', term: 'TLB', version: 'v2' }

  it('reads the reason and the point of a refused write', () => {
    const detail = { message: 'This knowledge point changed since it was loaded', reason: 'version_changed', point }

    expect(pointConflict(new ApiError(detail.message, 409, 'Conflict', detail))).toEqual({
      reason: 'version_changed',
      point,
    })
  })

  it('leaves every other failure to the general error display', () => {
    const detail = { reason: 'term_exists', point }

    expect(pointConflict(new ApiError('Conflict', 409, 'Conflict', 'Conflict'))).toBeNull()
    expect(pointConflict(new ApiError('Conflict', 409, 'Conflict'))).toBeNull()
    expect(pointConflict(new ApiError('Invalid', 422, 'Unprocessable Entity', detail))).toBeNull()
    expect(pointConflict(new TypeError('Failed to fetch'))).toBeNull()
  })

  it('reports a point in the trash', () => {
    const detail = { message: 'This knowledge point is in the trash', reason: 'in_trash', point }

    expect(pointConflict(new ApiError(detail.message, 409, 'Conflict', detail))).toEqual({
      reason: 'in_trash',
      point,
    })
  })
})

describe('undoConflictReason', () => {
  it('reads each reason of a refused undo', () => {
    for (const reason of ['term_taken', 'target_missing', 'merged_again', 'relation_cycle'] as const) {
      const detail = { message: 'Conflict', reason }

      expect(undoConflictReason(new ApiError(detail.message, 409, 'Conflict', detail))).toBe(reason)
    }
  })

  it('returns null for other failures and unknown reasons', () => {
    expect(undoConflictReason(new ApiError('Conflict', 409, 'Conflict', { message: 'Conflict', reason: 'other' })))
      .toBeNull()
    expect(undoConflictReason(new ApiError('Conflict', 409, 'Conflict'))).toBeNull()
    expect(undoConflictReason(new ApiError('Gone', 404, 'Not Found', { reason: 'term_taken' }))).toBeNull()
    expect(undoConflictReason(new TypeError('Failed to fetch'))).toBeNull()
  })
})

describe('review and import API', () => {
  it('reads due cards with an optional course filter and limit', async () => {
    const client = fakeClient()
    const api = registerKnowledgeApi(client as never)

    await api.getDueReviews()
    await api.getDueReviews('c 1', 20)
    await api.getDueReviews('c 1', 20, 'Asia/Shanghai')

    expect(client.get).toHaveBeenNthCalledWith(1, '/knowledge/reviews/due', {})
    expect(client.get).toHaveBeenNthCalledWith(2, '/knowledge/reviews/due?course_id=c+1&limit=20', {})
    expect(client.get).toHaveBeenNthCalledWith(
      3,
      '/knowledge/reviews/due?course_id=c+1&limit=20&tz=Asia%2FShanghai',
      {},
    )
  })

  it('grades the presented card version in the same timezone as the due queue and stats', async () => {
    const client = fakeClient()
    const api = registerKnowledgeApi(client as never)

    await api.getDueReviews(undefined, 50, 'Asia/Shanghai')
    await api.gradeReview('r/1', 'p1', 'easy', 'v1', 'Asia/Shanghai')
    await api.getReviewStats('Asia/Shanghai')

    expect(client.get).toHaveBeenCalledWith('/knowledge/reviews/due?tz=Asia%2FShanghai', {})
    expect(client.post).toHaveBeenCalledWith('/knowledge/reviews/r%2F1/grade', {
      point_id: 'p1', grade: 'easy', card_version: 'v1', tz: 'Asia/Shanghai',
    })
    expect(client.get).toHaveBeenCalledWith('/knowledge/reviews/stats?tz=Asia%2FShanghai')
  })

  it('uploads an import preview or commit as multipart form data', async () => {
    const client = {
      ...fakeClient(),
      postForm: vi.fn().mockResolvedValue({}),
    }
    const api = registerKnowledgeApi(client as never)
    const file = new File(['G1,D1\n'], 'cards.csv', { type: 'text/csv' })

    await api.importKnowledgeCards({ courseId: 'c1', file })
    await api.importKnowledgeCards({
      courseId: 'c1', file, commit: true, onExisting: 'update', importId: 'import-1', planVersion: 'preview-1',
    })
    await api.importKnowledgeCards({ file })

    const first = client.postForm.mock.calls[0][1] as FormData
    const second = client.postForm.mock.calls[1][1] as FormData
    const third = client.postForm.mock.calls[2][1] as FormData
    expect(client.postForm.mock.calls[0][0]).toBe('/knowledge/import')
    expect(first.get('course_id')).toBe('c1')
    expect(first.get('commit')).toBe('false')
    expect(first.get('file')).toBe(file)
    expect(first.get('on_existing')).toBe('keep')
    expect(first.has('import_id')).toBe(false)
    expect(first.has('plan_version')).toBe(false)
    expect(second.get('commit')).toBe('true')
    expect(second.get('on_existing')).toBe('update')
    expect(second.get('import_id')).toBe('import-1')
    expect(second.get('plan_version')).toBe('preview-1')
    expect(third.has('course_id')).toBe(false)
  })
})
