import type { ApiClient } from './client'
import type { SaveSuggestedPromptsRequest, SuggestedPromptsResponse } from './types'

export function registerSuggestedPromptsApi(api: ApiClient) {
  return {
    getSuggestedPrompts(): Promise<SuggestedPromptsResponse> {
      return api.get<SuggestedPromptsResponse>('/settings/suggested-prompts')
    },

    saveSuggestedPrompts(preferences: SaveSuggestedPromptsRequest): Promise<SuggestedPromptsResponse> {
      return api.put<SuggestedPromptsResponse>('/settings/suggested-prompts', preferences)
    },
  }
}
