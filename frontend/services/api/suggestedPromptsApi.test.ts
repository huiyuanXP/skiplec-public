import { describe, expect, it, vi } from 'vitest'
import { registerSuggestedPromptsApi } from './suggestedPromptsApi'

describe('suggestedPromptsApi', () => {
  it('reads and saves suggested prompts', async () => {
    const preferences = { version: 1, from_chapters: false, prompts: [{ id: 'explain', text: 'Explain this.' }] }
    const client = {
      get: vi.fn().mockResolvedValue({ preferences: null, base_version: 0 }),
      put: vi.fn().mockResolvedValue({ preferences, base_version: 3 }),
    }
    const api = registerSuggestedPromptsApi(client as never)

    const initial = await api.getSuggestedPrompts()
    expect(initial).toEqual({ preferences: null, base_version: 0 })
    const saved = await api.saveSuggestedPrompts({ ...preferences, base_version: initial.base_version })
    expect(saved).toEqual({ preferences, base_version: 3 })

    expect(client.get).toHaveBeenCalledWith('/settings/suggested-prompts')
    expect(client.put).toHaveBeenCalledWith('/settings/suggested-prompts', { ...preferences, base_version: 0 })
  })
})
