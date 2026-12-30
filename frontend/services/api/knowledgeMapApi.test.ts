import { describe, expect, it, vi } from 'vitest'
import { registerKnowledgeMapApi } from './knowledgeMapApi'

describe('knowledge map API', () => {
  it('reads the note, course and global maps with encoded ids and request options', async () => {
    const client = { get: vi.fn().mockResolvedValue({}) }
    const api = registerKnowledgeMapApi(client as never)
    const signal = new AbortController().signal

    await api.getNoteMap('task/1', { signal })
    await api.getCourseMap('c 1')
    await api.getGlobalMap()

    expect(client.get).toHaveBeenNthCalledWith(1, '/knowledge-map/notes/task%2F1', { signal })
    expect(client.get).toHaveBeenNthCalledWith(2, '/knowledge-map/courses/c%201', {})
    expect(client.get).toHaveBeenNthCalledWith(3, '/knowledge-map/global', {})
  })

  it('starts a relation search and reads the suggestions of a scope', async () => {
    const client = { get: vi.fn().mockResolvedValue({}), post: vi.fn().mockResolvedValue({}) }
    const api = registerKnowledgeMapApi(client as never)

    await api.startRelationSearch({ scope_type: 'course', scope_id: 'c 1' })
    await api.listRelationSuggestions({ scope_type: 'course', scope_id: 'c 1' })

    expect(client.post).toHaveBeenCalledWith('/knowledge-map/relation-searches', {
      scope_type: 'course',
      scope_id: 'c 1',
    })
    expect(client.get).toHaveBeenCalledWith('/knowledge-map/relation-suggestions?scope_type=course&scope_id=c+1', {})
  })
})
